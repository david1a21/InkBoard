/* InkBoard - pdf.js
 * PDF 导入：pdf.js 逐页渲染为底图，页面尺寸按 PDF 原始比例映射到画布。
 * 渲染在 2x 尺寸上做，放大 200% 内依然清晰。
 */
window.IB = window.IB || {};
(function (IB) {
  'use strict';
  const P = (IB.pdf = {});

  P.ready = function () {
    if (typeof window.pdfjsLib === 'undefined') return false;
    try {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'app://bundle/vendor/pdfjs/pdf.worker.min.js';
    } catch (_) { }
    return true;
  };

  P.open = async function (bytes, onProgress) {
    if (!P.ready() && typeof window.pdfjsLib === 'undefined') throw new Error('pdf.js 未加载');
    const task = window.pdfjsLib.getDocument({
      data: bytes,
      isEvalSupported: false,
      useWorkerFetch: false,
      disableFontFace: false
    });
    const pdf = await task.promise;
    const pages = [];
    const targetW = 2480; // ~A4 300dpi 的一半，兼顾清晰与体积
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const vp1 = page.getViewport({ scale: 1 });
      const scale = targetW / vp1.width;
      const vp = page.getViewport({ scale: scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(vp.width);
      canvas.height = Math.round(vp.height);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      pages.push({
        w: Math.round(vp1.width * 1.6),      // 文档坐标宽（保持比例）
        h: Math.round(vp1.height * 1.6),
        src: canvas.toDataURL('image/jpeg', 0.92),
        type: 'pdf'
      });
      if (onProgress) onProgress(i, pdf.numPages);
    }
    /* 顺手把 PDF 自带的书签目录读出来（挂在数组上，不动返回值形状）。
       扫描版 PDF 一般没有目录，这里就是空的，界面会提示。 */
    try { pages.outline = await readOutline(pdf); } catch (_) { pages.outline = []; }
    return pages;
  };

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

  /* 把 PDF 页插入文档：替换当前页 / 追加在后面 */
  P.applyToDoc = function (pages, mode) {
    const doc = IB.doc.doc;
    const pageIndex0 = IB.doc.pageIndex;
    const beforePages = doc.pages.slice();          // 页对象本身没被改，只记数组顺序
    const replaced = mode === 'replace' ? doc.pages[IB.doc.pageIndex] : null;
    const replacedSnap = replaced ? { w: replaced.w, h: replaced.h, bg: replaced.bg, template: replaced.template } : null;
    const firstIndex = doc.pages.length;   // 追加时的第一页
    if (mode === 'replace') {
      const p = doc.pages[IB.doc.pageIndex];
      p.w = pages[0].w; p.h = pages[0].h;
      p.bg = { src: pages[0].src, type: 'pdf' };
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

  function appendPage(pg) {
    const doc = IB.doc.doc;
    const page = { id: IB.util.uid('pg'), w: pg.w, h: pg.h, template: 'blank', bg: { src: pg.src, type: 'pdf' }, ink: {} };
    doc.layers.forEach(function (l) { page.ink[l.id] = []; });
    doc.pages.push(page);
    return page;
  }
})(window.IB);