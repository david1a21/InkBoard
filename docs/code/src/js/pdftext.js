/* InkBoard - pdftext.js
 * PDF 的文字层：能把课本上的字选中、复制，也能点目录里的链接跳过去。
 *
 * 为什么单独一层、而不是把这些东西画进 canvas：
 * canvas 上的字是位图，选不了、也点不了。要让「选中 / 复制 / 链接」像真的文档，
 * 唯一的路是在纸面上叠一层真正的 DOM —— 和 pdf.js 自己的 viewer 一个思路。
 *
 * 三个取舍：
 *
 * ① 这层默认不接事件（pointer-events:none），只有切到「手」工具才打开。
 *    否则笔尖落在哪一行字上都会被这层吃掉，写不了字。写字的人占 95% 的时间，
 *    读 PDF 摘句子是偶尔做的事，默认状态应该服务多数。
 *
 * ② 位置用 PDF 的 pt 坐标，整层用 transform:scale 跟着缩放走。
 *    这样缩放/平移时只改一个 transform，不用重建几百个 span。
 *    代价是文字被 CSS 拉伸后不参与排版 —— 但我们只要它「能被选」，不要它好看，
 *    真正的字是下面 canvas 画出来的。
 *
 * ③ 字体度量对不上时横向拉一把。PDF 里的字宽是嵌入字体算出来的，浏览器用系统字体
 *    排同样一串字，宽度经常差 5~8%。不校正的话，选中高亮会盖到旁边一行去。
 *
 * ④ 双页并排时，同屏的两页各建一层。以前只铺「当前页」，摊开课本时右页永远选不了字；
 *    现在一层容器里按页分组，谁在屏幕上就给谁铺。
 */
window.IB = window.IB || {};
(function (IB) {
  'use strict';

  const X = (IB.pdftext = {});
  const FONT = '-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",system-ui,sans-serif';

  let layer = null;
  let active = false;
  let curKey = '';
  let measure = null;

  /* 'pdfId|n' → {w,h,items,links} 或 null（这页没有文字层）。
     一页几十到几百个字，一本六百页的书全算一遍也就几 MB，翻回去不用再解。 */
  const CACHE = new Map();
  let lastErr = '';

  /* 现在铺出来的页：[{ rect, el, pageIndex }]。el 是每页自己的 div，页内坐标互不干扰。 */
  let blocks = [];

  function toast(msg, ms) {
    if (IB.ui && IB.ui.toast) IB.ui.toast(msg, ms || 2200);
  }

  function ensureCss() {
    if (document.getElementById('ibPdfTextCss')) return;
    const st = document.createElement('style');
    st.id = 'ibPdfTextCss';
    st.textContent = [
      '#pdfTextLayer{position:absolute;left:0;top:0;transform-origin:0 0;pointer-events:none;z-index:4}',
      '#pdfTextLayer[hidden]{display:none}',
      '#pdfTextLayer.on{pointer-events:auto;cursor:text;-webkit-user-select:text;user-select:text}',
      '#pdfTextLayer .pt-page{position:absolute;left:0;top:0}',
      '#pdfTextLayer .pt-s{position:absolute;color:transparent;white-space:pre;transform-origin:0 0;',
      'line-height:1;cursor:text;-webkit-user-select:text;user-select:text}',
      '#pdfTextLayer .pt-s::selection{background:rgba(200,146,90,.34)}',
      '#pdfTextLayer .pt-link{position:absolute;border-radius:3px;cursor:pointer}',
      '#pdfTextLayer.on .pt-link:hover{background:rgba(200,146,90,.13);box-shadow:inset 0 -1px 0 rgba(200,146,90,.7)}',
      '#pdfTextLayer .pt-flash{position:absolute;pointer-events:none;border-radius:3px;',
      'background:rgba(200,146,90,.22);box-shadow:0 0 0 1.5px rgba(200,146,90,.75);',
      'animation:ptflash 1.7s ease-out forwards}',
      '@keyframes ptflash{0%{opacity:0;transform:scaleX(.96)}12%{opacity:1;transform:none}',
      '70%{opacity:1}100%{opacity:0}}'
    ].join('');
    document.head.appendChild(st);
  }

  function mount() {
    if (layer) return layer;
    ensureCss();
    layer = document.createElement('div');
    layer.id = 'pdfTextLayer';
    layer.hidden = true;
    /* 贴在 board 里、canvas 之后：坐标就是屏幕 CSS 坐标，和渲染层同一套 */
    const board = document.getElementById('board') || document.body;
    board.appendChild(layer);
    if (!measure) {
      const cv = document.createElement('canvas');
      measure = cv.getContext('2d');
    }
    return layer;
  }

  /* ---------------- 取一页的文字与链接 ---------------- */
  function destPage(pdf, dest) {
    return (async function () {
      try {
        let d = dest;
        if (typeof d === 'string') d = await pdf.getDestination(d);
        if (Array.isArray(d) && d[0]) {
          const i = await pdf.getPageIndex(d[0]);
          return (typeof i === 'number' && i >= 0) ? i : null;
        }
      } catch (_) { }
      return null;
    })();
  }

  async function contentOf(pdfId, n) {
    const key = pdfId + '|' + n;
    if (CACHE.has(key)) return CACHE.get(key);
    const pdf = IB.pdf.docOf ? IB.pdf.docOf(pdfId) : null;
    if (!pdf) { CACHE.set(key, null); return null; }
    let out = null;
    try {
      const page = await pdf.getPage(n + 1);
      const vp = page.getViewport({ scale: 1 });
      const U = window.pdfjsLib.Util;
      const tc = await page.getTextContent();
      const items = [];
      for (let i = 0; i < tc.items.length; i++) {
        const it = tc.items[i];
        const s = it.str;
        if (!s || !s.trim()) continue;
        const m = U.transform(vp.transform, it.transform);
        const fs = Math.hypot(m[2], m[3]);
        if (!fs || fs < 1) continue;
        items.push({
          s: s,
          x: m[4],
          y: m[5] - fs,
          w: it.width || 0,
          fs: fs
        });
      }
      const links = [];
      try {
        const anns = await page.getAnnotations({ intent: 'display' });
        for (let i = 0; i < anns.length; i++) {
          const a = anns[i];
          if (a.subtype !== 'Link' || !a.rect) continue;
          const r = vp.convertToViewportRectangle(a.rect);
          const x = Math.min(r[0], r[2]), y = Math.min(r[1], r[3]);
          const w = Math.abs(r[2] - r[0]), h = Math.abs(r[3] - r[1]);
          if (w < 1 || h < 1) continue;
          let dp = null;
          if (a.dest) dp = await destPage(pdf, a.dest);
          links.push({ x: x, y: y, w: w, h: h, url: a.url || '', destPage: dp });
        }
      } catch (_) { }
      out = { w: vp.width, h: vp.height, items: items, links: links };
      /* 一页几百个 span 的字符串会一直挂在 pdf.js 的页对象上，翻完就放掉 */
      if (page.cleanup) { try { page.cleanup(); } catch (_) { } }
    } catch (e) {
      lastErr = String((e && e.message) || e);
      out = null;
    }
    CACHE.set(key, out);
    return out;
  }

  /* ---------------- 铺层 ---------------- */
  function build(cont, rect, el, k) {
    el.textContent = '';
    const frag = document.createDocumentFragment();

    for (let i = 0; i < cont.items.length; i++) {
      const it = cont.items[i];
      const fs = it.fs * k;
      if (!fs || fs < 1) continue;
      const sp = document.createElement('span');
      sp.className = 'pt-s';
      sp.textContent = it.s;
      sp.style.left = (it.x * k).toFixed(2) + 'px';
      sp.style.top = (it.y * k).toFixed(2) + 'px';
      sp.style.fontSize = fs.toFixed(2) + 'px';
      if (measure) {
        measure.font = fs.toFixed(2) + 'px ' + FONT;
        const mw = measure.measureText(it.s).width || 0;
        const tw = it.w * k;
        if (mw > 0.5 && tw > 0.5 && Math.abs(tw / mw - 1) > 0.02) {
          sp.style.transform = 'scaleX(' + (tw / mw).toFixed(3) + ')';
        }
      }
      frag.appendChild(sp);
    }

    for (let i = 0; i < cont.links.length; i++) {
      const l = cont.links[i];
      const a = document.createElement('a');
      a.className = 'pt-link';
      a.style.left = (l.x * k).toFixed(2) + 'px';
      a.style.top = (l.y * k).toFixed(2) + 'px';
      a.style.width = (l.w * k).toFixed(2) + 'px';
      a.style.height = (l.h * k).toFixed(2) + 'px';
      a.title = l.destPage != null ? ('跳到第 ' + (l.destPage + 1) + ' 页') : (l.url || '');
      a.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        openLink(l);
      });
      frag.appendChild(a);
    }
    el.appendChild(frag);
  }

  function openLink(l) {
    if (l.destPage != null) {
      const max = IB.doc.doc.pages.length - 1;
      const idx = Math.max(0, Math.min(max, l.destPage));
      IB.doc.pageIndex = idx;
      if (IB.ui && IB.ui.updatePageInfo) IB.ui.updatePageInfo();
      if (IB.render.centerOnPage) IB.render.centerOnPage(idx);
      IB.render.invalidate();
      IB.render.invalidateLive();
      return;
    }
    if (!l.url) return;
    if (!/^(https?:|mailto:)/i.test(l.url)) {
      toast('这个链接指向 PDF 内部的资源，暂时打不开');
      return;
    }
    if (window.inkboard && window.inkboard.openLink) {
      window.inkboard.openLink(l.url);
      return;
    }
    /* 手机上（热更进来的网页壳）没有开外链的通道，退一步复制，别让人点了没反应 */
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(l.url).then(function () {
        toast('链接已复制：' + l.url.slice(0, 46), 3000);
      }).catch(function () { toast(l.url, 4000); });
    } else {
      toast(l.url, 4000);
    }
  }

  function hide() {
    if (layer) layer.hidden = true;
    curKey = '';
    blocks = [];
    if (layer) layer.textContent = '';
  }

  /* 每个页块摆到它在整块里的相对位置，整块再跟视图走 */
  function position() {
    if (!blocks.length) { if (layer) layer.hidden = true; return; }
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < blocks.length; i++) {
      const r = blocks[i].rect;
      x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y);
      x1 = Math.max(x1, r.x + r.w); y1 = Math.max(y1, r.y + r.h);
    }
    for (let i = 0; i < blocks.length; i++) {
      blocks[i].el.style.left = (blocks[i].rect.x - x0) + 'px';
      blocks[i].el.style.top = (blocks[i].rect.y - y0) + 'px';
    }
    const s = IB.render.view.scale;
    layer.hidden = false;
    layer.style.width = (x1 - x0) + 'px';
    layer.style.height = (y1 - y0) + 'px';
    layer.style.transform = 'translate3d(' + (IB.render.view.x + x0 * s).toFixed(2) + 'px,' +
      (IB.render.view.y + y0 * s).toFixed(2) + 'px,0) scale(' + s.toFixed(4) + ')';
  }

  /* 该铺哪几页：单页 = 当前页；双页 = 这一行的两页 */
  function pagesToLay() {
    const d = IB.doc.doc;
    const cols = IB.render.colsNow ? IB.render.colsNow() : 1;
    const out = [];
    if (cols > 1) {
      const i0 = Math.floor(IB.doc.pageIndex / cols) * cols;
      for (let k = 0; k < cols; k++) {
        const i = i0 + k;
        if (i < d.pages.length) out.push(i);
      }
    } else {
      out.push(Math.min(IB.doc.pageIndex, d.pages.length - 1));
    }
    /* 只有底图是 PDF 页的那些才有字可读 */
    return out.filter(function (i) {
      const bg = d.pages[i] && d.pages[i].bg;
      return bg && bg.type === 'pdfpage';
    });
  }

  /* 每帧调一次：位置便宜、重建 DRY（只在换页 / 换 PDF / 切并排时发生） */
  X.sync = function () {
    if (!active) return;
    if (!layer) mount();
    const d = IB.doc && IB.doc.doc;
    if (!d || !d.pages) { hide(); return; }
    const idxs = pagesToLay();
    if (!idxs.length) { hide(); return; }
    const key = idxs.map(function (i) { return d.pages[i].bg.pdf + '|' + d.pages[i].bg.n; }).join(',');
    if (key !== curKey) {
      curKey = key;
      blocks = [];
      layer.textContent = '';
      const rects = IB.render.pageRects.length ? IB.render.pageRects : IB.render.layout();
      /* 先把每页的壳建好，字异步解出来再塞；页与页之间互不等待 */
      idxs.forEach(function (i) {
        const r = rects[i];
        if (!r) return;
        const el = document.createElement('div');
        el.className = 'pt-page';
        el.style.width = r.w + 'px';
        el.style.height = r.h + 'px';
        layer.appendChild(el);
        const bg = d.pages[i].bg;
        blocks.push({ rect: r, el: el, pageIndex: i });
        contentOf(bg.pdf, bg.n).then(function (cont) {
          if (key !== curKey || !cont) return;
          /* PDF 的 pt → 文档单位：页面可能被缩过，不能只按 cont.w 算 */
          const k = r.w / cont.w;
          build(cont, r, el, k);
          el.dataset.k = String(k);
          position();
        });
      });
      position();
      return;
    }
    position();
  };

  X.setActive = function (on) {
    on = !!on;
    if (on === active) { if (on) X.sync(); return; }
    active = on;
    if (!layer) mount();
    layer.classList.toggle('on', active);
    if (!active) hide();
    else X.sync();
  };

  X.isActive = function () { return active; };

  /* ---------------- 在 PDF 原文里找字 ----------------
     手写的字在 canvas 上，找不了；PDF 原文的字我们已经有一份文本层，
     顺手就能当索引用。一本六百页的书不能一口气全解，这里按页串行、
     每二十页让一次事件循环，结果一有就往回调里塞。 */
  X.search = function (needle, opt) {
    const o = opt || {};
    const q = String(needle || '').toLowerCase();
    if (q.length < 1) return Promise.resolve([]);
    const d = IB.doc && IB.doc.doc;
    if (!d || !d.pages) return Promise.resolve([]);
    const maxPages = o.maxPages || d.pages.length;
    const want = o.limit || 60;
    const out = [];
    let i = 0;
    const seen = new Set();
    return new Promise(function (resolve) {
      function step() {
        let budget = 20;
        (async function () {
          while (i < d.pages.length && i < maxPages && out.length < want && budget-- > 0) {
            const p = d.pages[i];
            const bg = p && p.bg;
            const idx = i;
            i++;
            if (!bg || bg.type !== 'pdfpage') continue;
            const cont = await contentOf(bg.pdf, bg.n);
            if (!cont) continue;
            for (let k = 0; k < cont.items.length && out.length < want; k++) {
              const it = cont.items[k];
              if (it.s.toLowerCase().indexOf(q) < 0) continue;
              const sig = idx + '|' + it.s + '|' + Math.round(it.y);
              if (seen.has(sig)) continue;   /* 同一行被切成几个 item 时别报重复 */
              seen.add(sig);
              out.push({
                index: idx, page: idx, text: it.s, x: it.x, y: it.y, w: it.w, h: it.fs,
                kx: (p.w / cont.w) || 1
              });
              if (o.onHit) { try { o.onHit(out[out.length - 1]); } catch (_) { } }
            }
          }
          if (i >= d.pages.length || i >= maxPages || out.length >= want) resolve(out);
          else setTimeout(step, 0);
        })();
      }
      step();
    });
  };

  /* 跳到某一页并让命中的那一行亮一下（暖铜描边，1.6 秒后自己退场） */
  X.flash = function (hit) {
    if (!hit) return;
    const d = IB.doc.doc;
    const max = d.pages.length - 1;
    const idx = Math.max(0, Math.min(max, hit.index));
    IB.doc.pageIndex = idx;
    if (IB.ui && IB.ui.updatePageInfo) IB.ui.updatePageInfo();
    if (IB.render.centerOnPage) IB.render.centerOnPage(idx);
    IB.render.invalidate();
    IB.render.invalidateLive();
    X.setActive(true);
    setTimeout(function () {
      if (!layer) return;
      const b = blocks.filter(function (x) { return x.pageIndex === idx; })[0] || blocks[0];
      if (!b) return;
      const k = parseFloat(b.el.dataset.k) || hit.kx || 1;
      const box = document.createElement('div');
      box.className = 'pt-flash';
      box.style.left = (hit.x * k).toFixed(1) + 'px';
      box.style.top = ((hit.y * k) - 2).toFixed(1) + 'px';
      box.style.width = Math.max(24, (hit.w || 80) * k).toFixed(1) + 'px';
      box.style.height = ((hit.h || 12) * k + 4).toFixed(1) + 'px';
      b.el.appendChild(box);
      setTimeout(function () { if (box.parentNode) box.parentNode.removeChild(box); }, 1700);
    }, 120);
  };

  /* 给验收脚本用：拿当前铺了多少个可选的文字块 */
  X.count = function () { return layer ? layer.querySelectorAll('.pt-s').length : 0; };
  X.links = function () { return layer ? layer.querySelectorAll('.pt-link').length : 0; };
  X.pages = function () { return blocks.map(function (b) { return b.pageIndex; }); };
  X.mount = mount;
  X.lastError = function () { return lastErr; };
})(window.IB);