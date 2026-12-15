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
  /* 页面位图缓存的像素上限。以前桌面给到 34e6（≈136MB 显存位图常驻），
     翻过一本 600 页的书之后这块会一直占着，写字时和笔迹一起挤内存。
     降到 12e6（≈48MB）后，一屏能看到的高清页依旧都在，多出来的滑走就淘汰。 */
  const MAX_PX = TOUCH ? 8e6 : 12e6;

  const CACHE = new Map();     // key 'pdfId|n|bucket' → { cv, w, h, px }
  const PENDING = new Map();   // key → true（正在渲染，别重复排队）
  const DOCS = Object.create(null);    // pdfId → { pdf, task }
  const DOC_KEYS = [];                 // 最近用过的顺序，最多留 2 份（一份 600 页的解析结构不小）
  const BYTES = Object.create(null);   // pdfId → Uint8Array（只留最近用的那一份）
  const PUTS = Object.create(null);    // pdfId → Promise（正在把字节写到磁盘）
  let bytesKey = null;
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

  /* 两级存储：
     file   —— 桌面端有 pdfs/*.pdf 主进程通道时优先用（用户看得见、能备份）
     blob   —— 没有通道时退回渲染进程自己的 IndexedDB（热更新就能生效）
     两者的共同点：笔记 JSON 里都不再背 base64。 */
  let forceBlob = false;
  P.useBlobStore = function (v) { forceBlob = !!v; };
  function fileStoreOk() {
    return !forceBlob && !!(window.inkboard && window.inkboard.pdfPut && window.inkboard.pdfGet);
  }
  function blobStoreOk() {
    return !!(IB.pdfstore && IB.pdfstore.ok());
  }
  /* 内存里只留最近用过的这一份：字节就在磁盘上，重新读一次是几十毫秒的事，
     留着好几本 PDF 的 Uint8Array 才是真占内存。 */
  function keepBytes(id, b) {
    if (bytesKey && bytesKey !== id) delete BYTES[bytesKey];
    BYTES[id] = b;
    bytesKey = id;
  }
  /* 统一写入：优先文件，其次 IndexedDB，都不行就退回 base64 */
  function storeBytes(id, rec, bytes) {
    if (fileStoreOk()) {
      return window.inkboard.pdfPut(id, bytes).then(function (r) {
        rec.file = r.file;
        rec.size = r.size;
        delete rec.blob;
        rec.__mig = 0;
        return r;
      });
    }
    if (blobStoreOk()) {
      return IB.pdfstore.put(id, bytes).then(function (r) {
        rec.blob = id;
        rec.size = r.size;
        delete rec.file;
        rec.__mig = 0;
        return r;
      });
    }
    return Promise.reject(new Error('no-store'));
  }
  /* 老笔记里 PDF 是 base64 内嵌的：读到就顺手搬出去，成功后把 base64 删掉，
     下次保存这份笔记就小几十 MB。失败就保持原样，不影响打开。 */
  function migrate(id, rec, bytes) {
    if (rec.__mig) return;
    if (!fileStoreOk() && !blobStoreOk()) return;
    rec.__mig = 1;
    storeBytes(id, rec, bytes).then(function (r) {
      delete rec.data;
      if (IB.doc && IB.doc.touch) { IB.doc.touch(); IB.doc.scheduleSave(900); }
      try { console.log('[pdf] 已外置 ' + id + ' ' + Math.round((r.size || 0) / 1048576) + 'MB'); } catch (_) { }
    }).catch(function () { rec.__mig = 0; });
  }
  async function bytesOf(pdfId) {
    if (BYTES[pdfId]) return BYTES[pdfId];
    const rec = IB.doc && IB.doc.doc && IB.doc.doc.pdfs && IB.doc.doc.pdfs[pdfId];
    if (!rec) return null;
    if (PUTS[pdfId]) { try { await PUTS[pdfId]; } catch (_) { } }
    let b = null;
    if (rec.file && fileStoreOk()) {
      try {
        const r = await window.inkboard.pdfGet(rec.file);
        if (r && r.ok && r.bytes) b = new Uint8Array(r.bytes);
      } catch (_) { }
    }
    if (!b && rec.blob && blobStoreOk()) {
      try { b = await IB.pdfstore.get(rec.blob); } catch (_) { b = null; }
      /* 之后如果装上了带文件通道的新版，顺手把 IndexedDB 里的搬到文件上，
         两种存储就不会一直并存 */
      if (b && fileStoreOk()) {
        window.inkboard.pdfPut(pdfId, b).then(function (r) {
          rec.file = r.file; rec.size = r.size; delete rec.blob;
          if (IB.doc && IB.doc.touch) { IB.doc.touch(); IB.doc.scheduleSave(900); }
        }).catch(function () { });
      }
    }
    if (!b && rec.data) {
      b = b64ToBytes(rec.data);
      migrate(pdfId, rec, b);
    }
    if (!b) {
      /* 原件真的找不到了（老笔记迁移失败、或者换了设备没同步原件）：
         只提示一次，别每渲染一页都弹 */
      if (!rec.__lost) {
        rec.__lost = 1;
        try {
          if (IB.ui && IB.ui.toast) {
            IB.ui.toast('「' + (rec.name || 'PDF') + '」的原件不在这台设备上，重新导入一次就能恢复显示', 4600);
          }
        } catch (_) { }
      }
      return null;
    }
    keepBytes(pdfId, b);
    return b;
  }

  /* 等所有「正在写盘」的 PDF 都落地。
     导入一份 600 页 PDF 后立刻切书/退出，保存可能跑在写盘前面，
     那本笔记就会记下一个没有原件的引用——页面在、翻到却是白页。 */
  P.flushPending = function () {
    const keys = Object.keys(PUTS);
    if (!keys.length) return Promise.resolve();
    return Promise.all(keys.map(function (k) { return PUTS[k].catch(function () { }); })).then(function () { });
  };

  /* 保存之前把所有还内嵌着 base64 的老记录一次性搬出去。
     不搬的话，序列化出来的 JSON 会有几十 MB：主进程读回来的时候
     字符串在 2MB 处被截断，整本笔记就变成「打不开」。
     返回 { moved, failed }，failed 里的记录会在 JSON 里标 missing。 */
  P.migrateAll = async function () {
    const d = IB.doc && IB.doc.doc;
    if (!d || !d.pdfs) return { moved: 0, failed: [] };
    if (!fileStoreOk() && !blobStoreOk()) return { moved: 0, failed: Object.keys(d.pdfs).filter(function (k) { return d.pdfs[k].data; }) };
    const ids = Object.keys(d.pdfs).filter(function (k) { return d.pdfs[k].data; });
    let moved = 0;
    const failed = [];
    for (let i = 0; i < ids.length; i++) {
      const k = ids[i];
      const rec = d.pdfs[k];
      try {
        const b = rec.data ? b64ToBytes(rec.data) : null;
        if (!b || !b.length) { failed.push(k); continue; }
        await storeBytes(k, rec, b);
        delete rec.data;
        delete rec.__mig;
        keepBytes(k, b);
        moved++;
      } catch (e) { failed.push(k); }
    }
    if (moved) { try { console.log('[pdf] 保存前外置 ' + moved + ' 份原件'); } catch (_) { } }
    return { moved: moved, failed: failed };
  };

  P._bytesOf = bytesOf;      // 只给自检脚本用

  /* 一份解析好的 PDF 实例本身就是几十 MB 的常驻结构。
     同一本笔记里塞了两三份 PDF 时，全留着毫无意义——只留最近打开的两份，
     换回来再解析一次是几百毫秒，但换回来的时候你本来也在等它。 */
  function keepDoc(id, rec) {
    DOCS[id] = rec;
    DOC_KEYS.push(id);
    while (DOC_KEYS.length > 2) {
      const k = DOC_KEYS.shift();
      if (k === id || !DOCS[k]) continue;
      try { DOCS[k].task && DOCS[k].task.destroy(); } catch (_) { }
      try { DOCS[k].pdf && DOCS[k].pdf.cleanup(); } catch (_) { }
      delete DOCS[k];
      try { console.log('[pdf] 释放旧实例 ' + k); } catch (_) { }
    }
  }

  async function pdfOf(pdfId) {
    if (DOCS[pdfId] && DOCS[pdfId].pdf) return DOCS[pdfId].pdf;
    if (!P.ready()) throw new Error('pdf.js 未加载');
    const bytes = await bytesOf(pdfId);
    if (!bytes) throw new Error('PDF 数据不在文档里');
    /* getDocument 会把 buffer 转移走，必须传副本，否则同一份 PDF 第二次打开就废了 */
    const task = window.pdfjsLib.getDocument({
      data: new Uint8Array(bytes),
      isEvalSupported: false,
      useWorkerFetch: false,
      disableFontFace: false
    });
    const pdf = await task.promise;
    keepDoc(pdfId, { pdf: pdf, task: task });
    return pdf;
  }

  /* 文档里存了哪些 PDF（管理面板/清理用） */
  P.list = function () {
    const d = (IB.doc && IB.doc.doc && IB.doc.doc.pdfs) || {};
    return Object.keys(d).map(function (id) {
      const r = d[id];
      return { id: id, name: r.name, bytes: r.size || (r.data ? Math.round(r.data.length * 0.75) : 0), file: r.file || '', blob: r.blob || '', pages: (r.pages || []).length };
    });
  };

  /* 把一份 PDF 挂到当前文档上（不挂就用不了，页面里只有个 id） */
  P.attach = function (pack) {
    const doc = IB.doc && IB.doc.doc;
    if (!doc || !pack) return null;
    doc.pdfs = doc.pdfs || {};
    const rec = {
      name: pack.name || 'PDF',
      pages: (pack.pages || []).map(function (p) { return { w: p.w, h: p.h }; })
    };
    doc.pdfs[pack.id] = rec;
    /* 桌面端把原始字节搬去 pdfs/<id>.pdf，笔记里只记一个相对路径。
       写盘是异步的，但 P.attach 必须同步返回 id（调用方马上要用），
       所以把 Promise 挂在 PUTS 上，bytesOf 会先等它。 */
    if (pack.bytes && (fileStoreOk() || blobStoreOk())) {
      const bytes = pack.bytes;
      rec.size = bytes.length;
      PUTS[pack.id] = storeBytes(pack.id, rec, bytes).then(function (r) {
        delete PUTS[pack.id];
        /* 已经落盘了：立刻存一次，让笔记里写入 file 字段。
           这一步以前要等用户下一次编辑，中途崩掉就会「有页面没原件」。 */
        if (IB.doc && IB.doc.touch) { IB.doc.touch(); IB.doc.scheduleSave(500); }
        return r;
      }).catch(function (e) {
        console.error('[pdf:store]', e);
        delete PUTS[pack.id];
        /* 写盘失败就退回内嵌，至少不丢原件 */
        if (pack.data) rec.data = pack.data;
      });
      pack.bytes = null;
      pack.data = null;
    } else if (pack.data) {
      rec.data = pack.data;
      rec.size = Math.round(pack.data.length * 0.75);
    }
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
    keepDoc(id, { pdf: pdf, task: task });
    pages.outline = outline;
    /* 桌面端：原始字节直接交给 attach 写盘，笔记里一个 base64 都不留。
       以前这里无条件 b64Of(bytes)，一份 40MB 的 PDF 光是转 base64
       就要在内存里多占 55MB（字符串还是 UTF-16），转完还得再 stringify 一次。
       浏览器端没有文件仓，才退回内嵌 base64。 */
    pages.pack = {
      id: id,
      name: opts.name || 'PDF',
      pages: pages.map(function (p) { return { w: p.w, h: p.h }; })
    };
    if (fileStoreOk() || blobStoreOk()) pages.pack.bytes = bytes;
    else pages.pack.data = opts.b64 || b64Of(bytes);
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

  /* 屏幕上正在显示的页：淘汰时一律不碰。
     否则大页在高倍缩放下会互相挤——刚渲染好的一页被另一页顶掉，
     下一帧又得重排，两页交替重建，看着就是「一页闪到另一页」。 */
  let PINNED = [];
  function isPinned(key) {
    for (let i = 0; i < PINNED.length; i++) {
      const k = PINNED[i];
      if (!k) continue;
      if (k.charAt(k.length - 1) === '|' ? key.indexOf(k) === 0 : key === k) return true;
    }
    return false;
  }
  /* 告诉 PDF 层「这几页现在就在屏幕上」，收 'pdfId|n|' 形式，末尾带 | 表示前缀匹配 */
  P.pin = function (keys) { PINNED = keys && keys.length ? keys.slice() : []; };

  function evict() {
    while (cachePx > MAX_PX && CACHE.size > 1) {
      let victim = null;
      for (const key of CACHE.keys()) {
        if (!isPinned(key)) { victim = key; break; }
      }
      if (!victim) break;      // 全都在屏幕上，宁可暂时超预算也别把画面拆了
      const rec = CACHE.get(victim);
      CACHE.delete(victim);
      cachePx -= rec.px || 0;
      /* 主动缩到 0 让 GPU/内存早点回收；不改宽高是因为有的浏览器会报错 */
      try { rec.cv.width = 0; rec.cv.height = 0; } catch (_) { }
    }
  }

  /* 只留指定页的位图，其余立刻放开。
     翻页翻得远了，旧页的位图留着只占内存不会再被画到 —— 但也不能像以前那样
     只靠 LRU 硬顶：在几份 PDF 之间来回跳时，缓存里会同时躺着好几份的页。 */
  P.trim = function (keepKeys, opts) {
    if (!CACHE.size) return 0;
    const keep = keepKeys || [];
    /* 条目以 '|' 结尾时按前缀匹配（一个页面有好几档分辨率 bucket） */
    function keepIt(key) {
      for (let i = 0; i < keep.length; i++) {
        const k = keep[i];
        if (k.charAt(k.length - 1) === '|' ? key.indexOf(k) === 0 : key === k) return true;
      }
      return false;
    }
    let freed = 0, any = false;
    CACHE.forEach(function (rec, key) {
      if (keepIt(key)) return;
      CACHE.delete(key);
      cachePx -= rec.px || 0;
      freed += rec.px || 0;
      any = true;
      try { rec.cv.width = 0; rec.cv.height = 0; } catch (_) { }
    });
    /* silent：调用方只放掉了屏幕外的页，没有必要把整层静态层拆掉重铺。
       不传就保持原来的行为（切笔记本这类需要清空画面的场景）。 */
    if (any && !(opts && opts.silent)) {
      try { IB.render && IB.render.pdfArrived && IB.render.pdfArrived(); } catch (_) { }
    }
    if (cachePx < 0) cachePx = 0;
    return freed;
  };

  /* 全部放开（切笔记本、窗口长时间不用时调用） */
  P.trimAll = function () { return P.trim([]); };

  P.cacheStats = function () {
    let n = 0, px = 0;
    CACHE.forEach(function (rec) { n++; px += rec.px || 0; });
    return { entries: n, px: px, mb: +(px * 4 / 1048576).toFixed(1) };
  };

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
    DOC_KEYS.length = 0;
    Object.keys(BYTES).forEach(function (k) { delete BYTES[k]; });
    bytesKey = null;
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