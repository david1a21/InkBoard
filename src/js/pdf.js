/* InkBoard - pdf.js
 * PDF 导入（v1.14 起重做）
 *
 * 旧做法：导入时把每一页都用 pdf.js 渲染成 2480px 宽的 JPEG，塞进文档 JSON。
 *   600 页 = 渲染 100 多秒 + 740MB 文档 + 存盘几十秒，基本等于把软件弄死。
 * 新做法：文档里只保存「原始 PDF 字节 + 页尺寸」，翻到哪一页才渲染哪一页，
 *   渲染结果按 LRU 缓存（像素预算封顶），滚出视野就淘汰。
 *   600 页的文档体积 ≈ 原 PDF 本身（几百 KB ~ 几 MB），导入 1 秒级完成。
 *
 * 页面引用两种形式，都靠这两个字段找回位图：
 *   page.bg = { type:'pdfpage', pdf:<id>, n:<页索引 0 起> }    分页模式的底图
 *   shape   = { kind:'image', pdf:<id>, n:<页索引> }            画布里的页对象
 * 老文档（bg.type === 'pdf' 且带 src）照旧走图片路径，不受影响。
 */
window.IB = window.IB || {};
(function (IB) {
  'use strict';
  const P = (IB.pdf = {});

  /* 渲染档位（目标像素宽）。屏幕上需要多宽就取「不小于它的最小档」，
     缩放放大到 200% 也不会糊成一团，同时避免每帧都重新渲染。 */
  const BUCKETS = [480, 800, 1280, 1900, 2600, 3400];
  /* 位图缓存预算：按像素算（1px = 4B）。
     桌面 34MP ≈ 136MB：当前页 1 张高清 + 前后几页中清，滚回去不用重渲染。
     手机得收紧——WebView 的绘制内存本来就紧，同一套 136MB 在 600 页课本上
     翻十几页就会把老设备顶到 OOM，所以按粗指针/小屏降一档（14MP ≈ 56MB）。 */
  const TOUCH = (typeof window !== 'undefined') && (
    (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) ||
    /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '')
  );
  const MAX_PX = TOUCH ? 14e6 : 34e6;

  const CACHE = new Map();     // key 'pdfId|n|bucket' → { cv, w, h, px }
  const PENDING = new Map();   // key → true（正在渲染，别重复排队）
  const DOCS = Object.create(null);    // pdfId → { pdf, task }
  const BYTES = Object.create(null);   // pdfId → Uint8Array（解码后复用）
  const FAILED = Object.create(null);// pdfId|n → 1（渲染失败过，别再反复试）
  let cachePx = 0;
  let busy = 0;
  const QUEUE = [];            // { pdfId, n, bucket }
  const QUEUED = new Set();    // 已排队但还没开始的 key（防止每帧重复塞）
  let readyCb = null;

  /* 渲染完成后通知界面：底图是从静态层铺的，静态层必须整个重铺一次 */
  function done() {
    try {
      if (IB.render && IB.render.pdfArrived) IB.render.pdfArrived();
      else if (IB.render) IB.render.invalidate();
    } catch (_) { }
    for (let i = 0; i < arrivals.length; i++) {
      try { arrivals[i](); } catch (_) { }
    }
    if (readyCb) { const f = readyCb; readyCb = null; try { f(); } catch (_) { } }
  }
  /* 谁想「渲染完叫我一声」，注册一个一次性回调（多次注册会叠加，用数组更稳） */
  const waiters = [];
  const arrivals = [];   // 永久监听：每渲染好一页都通知（页面条缩略图靠它回填）
  P.onReady = function (fn) { if (typeof fn === 'function') waiters.push(fn); };
  P.onArrive = function (fn) { if (typeof fn === 'function' && arrivals.indexOf(fn) < 0) arrivals.push(fn); };
  function flushWaiters() {
    while (waiters.length) { const f = waiters.shift(); try { f(); } catch (_) { } }
  }

  P.ready = function () {
    if (typeof window.pdfjsLib === 'undefined') return false;
    try {
      /* 桌面是 app://bundle/ 特权协议；手机端（Capacitor）是普通 http(s) 或 file，
         沿用页面自己的相对路径，否则 worker 拉不到，pdf.js 会退回假慢的单线程解析。 */
      const base = (location.protocol === 'app:')
        ? 'app://bundle/vendor/pdfjs/'
        : new URL('vendor/pdfjs/', location.href).href;
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = base + 'pdf.worker.min.js';
    } catch (_) { }
    return true;
  };

  /* ---------------- 元信息与字节 ---------------- */

  function b64ToBytes(b64) {
    if (IB.storage && IB.storage.b64ToBytes) return IB.storage.b64ToBytes(b64);
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function bytesOf(pdfId) {
    if (BYTES[pdfId]) return BYTES[pdfId];
    const rec = IB.doc && IB.doc.doc && IB.doc.doc.pdfs && IB.doc.doc.pdfs[pdfId];
    if (!rec || !rec.data) return null;
    const b = b64ToBytes(rec.data);
    BYTES[pdfId] = b;
    return b;
  }

  async function pdfOf(pdfId) {
    if (DOCS[pdfId] && DOCS[pdfId].pdf) return DOCS[pdfId].pdf;
    if (!P.ready()) throw new Error('pdf.js 未加载');
    const bytes = bytesOf(pdfId);
    if (!bytes) throw new Error('PDF 数据不在文档里');
    /* getDocument 会把 buffer 转移走，必须传副本，否则同一份 PDF 第二次打开就废了 */
    const task = window.pdfjsLib.getDocument({
      data: new Uint8Array(bytes),
      isEvalSupported: false,
      useWorkerFetch: false,
      disableFontFace: false
    });
    const pdf = await task.promise;
    DOCS[pdfId] = { pdf: pdf, task: task };
    return pdf;
  }

  /* 文档里存了哪些 PDF（管理面板/清理用） */
  P.list = function () {
    const d = (IB.doc && IB.doc.doc && IB.doc.doc.pdfs) || {};
    return Object.keys(d).map(function (id) {
      return { id: id, name: d[id].name, bytes: d[id].data ? d[id].data.length * 0.75 : 0, pages: (d[id].pages || []).length };
    });
  };

  /* 把一份 PDF 挂到当前文档上（不挂就用不了，页面里只有个 id） */
  P.attach = function (pack) {
    const doc = IB.doc && IB.doc.doc;
    if (!doc || !pack) return null;
    doc.pdfs = doc.pdfs || {};
    doc.pdfs[pack.id] = {
      name: pack.name || 'PDF',
      data: pack.data,
      pages: (pack.pages || []).map(function (p) { return { w: p.w, h: p.h }; })
    };
    return pack.id;
  };

  /* ---------------- 打开：只读元信息，不渲染 ---------------- */

  /* 返回一个数组（保持老的 pages.forEach / pages.length 用法），
     元素形如 { w, h, pdfId, n }，数组上额外挂 pack（原文件）与 outline。 */
  P.open = async function (bytes, onProgress, opts) {
    opts = opts || {};
    if (!P.ready() && typeof window.pdfjsLib === 'undefined') throw new Error('pdf.js 未加载');
    const task = window.pdfjsLib.getDocument({
      data: new Uint8Array(bytes),
      isEvalSupported: false,
      useWorkerFetch: false,
      disableFontFace: false
    });
    const pdf = await task.promise;
    const total = pdf.numPages;
    const pages = [];
    const id = IB.util.uid('pdf');
    for (let i = 1; i <= total; i++) {
      /* 只取视口尺寸，一页 1~2ms；这一步以前是「整页渲染」，一页 170~300ms */
      const page = await pdf.getPage(i);
      const vp1 = page.getViewport({ scale: 1 });
      pages.push({ w: Math.round(vp1.width * 1.6), h: Math.round(vp1.height * 1.6), pdfId: id, n: i - 1 });
      if (page.cleanup) { try { page.cleanup(); } catch (_) { } }
      if (onProgress && (i % 12 === 0 || i === total)) onProgress(i, total);
    }
    let outline = [];
    try { outline = await readOutline(pdf); } catch (_) { outline = []; }
    /* 把这份 pdf.js 实例留着：600 页的 PDF 光解析结构就要几百毫秒，
       如果每次翻页都重新 getDocument 一次，第一次翻页会明显发滞。
       实例在换文档时由 reset() 统一释放。 */
    DOCS[id] = { pdf: pdf, task: task };
    pages.outline = outline;
    pages.pack = {
      id: id,
      name: opts.name || 'PDF',
      data: opts.b64 || b64Of(bytes),
      pages: pages.map(function (p) { return { w: p.w, h: p.h }; })
    };
    /* 先别挂到文档上：用户可能在「放哪」里取消，
       取消后文档里留一份没人用的 PDF 就是白占体积。真正落地时再 attach。 */
    return pages;
  };

  function b64Of(bytes) {
    if (IB.storage && IB.storage.bytesToB64) return IB.storage.bytesToB64(bytes);
    let s = '';
    const CH = 0x8000;
    for (let i = 0; i < bytes.length; i += CH) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    }
    return btoa(s);
  }

  /* [{t 标题, p 页索引(0 起), lv 层级}]，扁平化，界面按 lv 缩进画树 */
  async function readOutline(pdf) {
    const ol = await pdf.getOutline();
    const out = [];
    if (!ol || !ol.length) return out;
    async function walk(items, lv, depth) {
      if (depth > 6) return;
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        let page = null;
        try {
          let dest = it.dest;
          if (typeof dest === 'string') dest = await pdf.getDestination(dest);
          if (Array.isArray(dest) && dest[0]) {
            const idx = await pdf.getPageIndex(dest[0]);
            if (typeof idx === 'number' && idx >= 0) page = idx;
          }
        } catch (_) { page = null; }
        out.push({ t: String(it.title || '').slice(0, 120), p: page, lv: lv });
        if (it.items && it.items.length) await walk(it.items, lv + 1, depth + 1);
      }
    }
    await walk(ol, 0, 0);
    return out;
  }

  /* ---------------- 按需渲染 + LRU ---------------- */

  function keyOf(pdfId, n, bucket) { return pdfId + '|' + n + '|' + bucket; }

  function pickBucket(wantW) {
    for (let i = 0; i < BUCKETS.length; i++) if (BUCKETS[i] >= wantW) return BUCKETS[i];
    return BUCKETS[BUCKETS.length - 1];
  }

  function touch(key, rec) {
    /* Map 保序：删了再塞就跑到队尾，队头永远是最久没用的 */
    CACHE.delete(key);
    CACHE.set(key, rec);
  }

  function evict() {
    while (cachePx > MAX_PX && CACHE.size > 1) {
      const first = CACHE.keys().next();
      if (first.done) break;
      const rec = CACHE.get(first.value);
      CACHE.delete(first.value);
      cachePx -= rec.px || 0;
      /* 主动缩到 0 让 GPU/内存早点回收；不改宽高是因为有的浏览器会报错 */
      try { rec.cv.width = 0; rec.cv.height = 0; } catch (_) { }
    }
  }

  function pump() {
    while (busy < 2 && QUEUE.length) {
      const job = QUEUE.shift();
      const key = keyOf(job.pdfId, job.n, job.bucket);
      QUEUED.delete(key);
      if (CACHE.has(key) || PENDING.has(key)) continue;
      PENDING.set(key, true);
      busy++;
      renderPage(job, key).catch(function (e) {
        FAILED[`${job.pdfId}|${job.n}`] = 1;
        try { console.warn('[pdf] 渲染失败', job.n, e && e.message); } catch (_) { }
      }).then(function () {
        busy--;
        PENDING.delete(key);
        pump();
        done();
      });
    }
    if (!busy && !QUEUE.length) flushWaiters();
  }

  async function renderPage(job, key) {
    const pdf = await pdfOf(job.pdfId);
    const idx = job.n + 1;
    if (idx < 1 || idx > pdf.numPages) throw new Error('页号越界');
    const page = await pdf.getPage(idx);
    const vp1 = page.getViewport({ scale: 1 });
    const scale = job.bucket / vp1.width;
    const vp = page.getViewport({ scale: scale });
    const cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.round(vp.width));
    cv.height = Math.max(1, Math.round(vp.height));
    const ctx = cv.getContext('2d', { alpha: false });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, cv.width, cv.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    const px = cv.width * cv.height;
    CACHE.set(key, { cv: cv, w: cv.width, h: cv.height, px: px, bucket: job.bucket });
    cachePx += px;
    evict();
    if (page.cleanup) { try { page.cleanup(); } catch (_) { } }
    return cv;
  }

  /* 同步取位图：
     命中就返回 canvas；没命中返回 null 并把这一档排进渲染队列（回来后再重画）。
     会优先挑「够用的最小档」，也能用小档顶一帧（放大画，先别白屏）。 */
  /* 文字层/链接要按 id 拿回同一个 pdf.js 实例：
     几百页的 PDF 重新 getDocument 一次几百毫秒，翻页会明显发滞 */
  P.docOf = function (pdfId) { const r = DOCS[pdfId]; return r ? r.pdf : null; };

  P.get = function (pdfId, n, wantW) {
    if (!pdfId || n == null) return null;
    const want = Math.max(120, Math.round(wantW || 800));
    const wantBucket = pickBucket(want);
    /* 1) 找够用的最小档 */
    let best = null, bestBucket = Infinity;
    for (let i = 0; i < BUCKETS.length; i++) {
      const b = BUCKETS[i];
      if (b < wantBucket) continue;
      const key = keyOf(pdfId, n, b);
      const rec = CACHE.get(key);
      if (rec) { best = rec; bestBucket = b; touch(key, rec); break; }
    }
    /* 2) 没有更高的，退而求其次用现有的最大档（放大一帧，比空白好） */
    if (!best) {
      for (let i = BUCKETS.length - 1; i >= 0; i--) {
        const b = BUCKETS[i];
        const key = keyOf(pdfId, n, b);
        const rec = CACHE.get(key);
        if (rec) { best = rec; bestBucket = b; touch(key, rec); break; }
      }
    }
    /* 3) 该档没渲染过就排队。
       一页都没缓存时先排一个低清档「顶一帧」：低清档渲染只要一百多毫秒，
       先让字出来，高清档随后替换。直接从高清档开始的话，无 GPU 的机器上
       翻页会先白半秒——这正是「翻页要等一下」那种体感。 */
    if (!best) {
      P.prefetch(pdfId, n, Math.min(wantBucket, 800));
      if (wantBucket > 800) P.prefetch(pdfId, n, wantBucket);
    } else if (bestBucket < wantBucket) {
      P.prefetch(pdfId, n, wantBucket);
    }
    return best ? best.cv : null;
  };

  /* 只读缓存，不触发渲染（缩略图/页面条用） */
  P.peek = function (pdfId, n) {
    if (!pdfId || n == null) return null;
    for (let i = BUCKETS.length - 1; i >= 0; i--) {
      const key = keyOf(pdfId, n, BUCKETS[i]);
      const rec = CACHE.get(key);
      if (rec) { touch(key, rec); return rec.cv; }
    }
    return null;
  };

  /* 明确要一页（导出/打印用）：等它渲染好，直接拿到 canvas */
  P.renderNow = async function (pdfId, n, targetW) {
    const bucket = pickBucket(Math.max(120, Math.round(targetW || 1200)));
    const key = keyOf(pdfId, n, bucket);
    const hit = CACHE.get(key);
    if (hit) { touch(key, hit); return hit.cv; }
    const cv = await renderPage({ pdfId: pdfId, n: n, bucket: bucket }, key);
    return cv;
  };

  /* 导出前预渲染：这一页如果是 PDF 页，先把位图烤好，同步渲染才不会白页 */
  P.ensurePage = async function (page, scale) {
    if (!page) return null;
    const bg = page.bg;
    if (!bg || bg.type !== 'pdfpage' || !bg.pdf) return null;
    const w = Math.round((page.w || 900) * (scale || 2));
    try { return await P.renderNow(bg.pdf, bg.n, w); } catch (e) { console.warn('[pdf]', e); return null; }
  };

  /* 预热当前视野附近的页（滚动前先把下一张排上，手感更顺） */
  P.prefetch = function (pdfId, n, wantW) {
    if (!pdfId || n == null) return;
    const bucket = pickBucket(Math.max(120, Math.round(wantW || 800)));
    const key = keyOf(pdfId, n, bucket);
    if (CACHE.has(key) || PENDING.has(key) || QUEUED.has(key) || FAILED[`${pdfId}|${n}`]) return;
    if (QUEUE.length > 8) return;
    QUEUE.push({ pdfId: pdfId, n: n, bucket: bucket });
    QUEUED.add(key);
    pump();
  };

  P.stats = function () {
    return { entries: CACHE.size, px: cachePx, MB: Math.round(cachePx * 4 / 1048576), queue: QUEUE.length, busy: busy };
  };
  P.clearCache = function () {
    CACHE.forEach(function (r) { try { r.cv.width = 0; r.cv.height = 0; } catch (_) { } });
    CACHE.clear(); cachePx = 0; QUEUE.length = 0;
  };
  /* 文档切换/卸载时把 pdf.js 实例和字节一起丢掉，免得换一份笔记还占着上一份的内存 */
  P.reset = function () {
    Object.keys(DOCS).forEach(function (k) {
      try { DOCS[k].task && DOCS[k].task.destroy(); } catch (_) { }
      try { DOCS[k].pdf && DOCS[k].pdf.cleanup(); } catch (_) { }
    });
    Object.keys(DOCS).forEach(function (k) { delete DOCS[k]; });
    Object.keys(BYTES).forEach(function (k) { delete BYTES[k]; });
    Object.keys(FAILED).forEach(function (k) { delete FAILED[k]; });
    PENDING.clear();
    P.clearCache();
  };

  /* ---------------- 写进文档 ---------------- */

  /* 把 PDF 页插入文档：替换当前页 / 追加在后面 */
  P.applyToDoc = function (pages, mode) {
    const doc = IB.doc.doc;
    if (pages && pages.pack) P.attach(pages.pack);
    const pageIndex0 = IB.doc.pageIndex;
    const beforePages = doc.pages.slice();          // 页对象本身没被改，只记数组顺序
    const replaced = mode === 'replace' ? doc.pages[IB.doc.pageIndex] : null;
    const replacedSnap = replaced ? { w: replaced.w, h: replaced.h, bg: replaced.bg, template: replaced.template } : null;
    const firstIndex = doc.pages.length;   // 追加时的第一页
    if (mode === 'replace') {
      const p = doc.pages[IB.doc.pageIndex];
      p.w = pages[0].w; p.h = pages[0].h;
      p.bg = bgOf(pages[0]);
      p.template = 'blank';
      pages.slice(1).forEach(function (pg) { appendPage(pg); });
    } else {
      pages.forEach(function (pg) { appendPage(pg); });
    }
    const afterPages = doc.pages.slice();
    /* 这里以前是 history.clear()：导错文件撤不回来，连导入前的手写也一起丢了。
       现在给「导入」本身记一条撤销，导错了按一下就能整批退回。 */
    IB.doc.history.push({
      label: '导入 ' + pages.length + ' 页',
      undo: function () {
        if (replaced && replacedSnap) {
          replaced.w = replacedSnap.w || replaced.w;
          replaced.h = replacedSnap.h || replaced.h;
          replaced.bg = replacedSnap.bg || null;
          replaced.template = replacedSnap.template || 'blank';
        }
        doc.pages.length = 0;
        beforePages.forEach(function (p) { doc.pages.push(p); });
        IB.doc.pageIndex = Math.min(pageIndex0, doc.pages.length - 1);
        IB.shapes && IB.shapes.clear && IB.shapes.clear();
        IB.doc.emit('pages'); IB.doc.emit('invalidate');
      },
      redo: function () {
        doc.pages.length = 0;
        afterPages.forEach(function (p) { doc.pages.push(p); });
        IB.doc.emit('pages'); IB.doc.emit('invalidate');
      }
    });
    IB.doc.touch();
    IB.doc.emit('pages');
    IB.doc.emit('invalidate');
    IB.doc.emit('change', { reason: 'pdf-import' });
    IB.doc.saveNow('pdf');
    return { firstIndex: mode === 'replace' ? IB.doc.pageIndex : firstIndex };
  };

  /* 一页 PDF → 底图描述。老文档的 dataURL 形式也兼容（传 src 时走图片）。 */
  function bgOf(pg) {
    if (pg && pg.src) return { src: pg.src, type: 'pdf' };
    return { type: 'pdfpage', pdf: pg.pdfId, n: pg.n };
  }
  P.bgOf = bgOf;

  function appendPage(pg) {
    const doc = IB.doc.doc;
    const page = { id: IB.util.uid('pg'), w: pg.w, h: pg.h, template: 'blank', bg: bgOf(pg), ink: {} };
    doc.layers.forEach(function (l) { page.ink[l.id] = []; });
    doc.pages.push(page);
    return page;
  }
})(window.IB);