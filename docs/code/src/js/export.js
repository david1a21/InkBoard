/* InkBoard - export.js
 * 导出：单页/整本 → PNG、PDF。
 * PDF 不依赖任何第三方库：每页先离屏渲染成 JPEG，再按 PDF 规范手写对象表
 * （Catalog / Pages / Page / Contents / Image(DCTDecode)），最后补 xref。
 * 好处是矢量笔迹以高分辨率位图进 PDF，任何阅读器都能打开，不会缺字体、不会变形。
 */
window.IB = window.IB || {};
(function (IB) {
  'use strict';
  const U = IB.util;
  const X = (IB.exporter = {});

  /* 文档像素 → PDF 点（pt）。
     普通页按 150dpi 设计（1240px ≈ A4 595pt），PDF 底图页是 pt × 1.6。 */
  X.pagePoints = function (page, w, paperScale) {
    const isPdf = page.bg && (page.bg.type === 'pdf' || page.bg.type === 'pdfpage');
    const k = (isPdf ? 1 / 1.6 : 72 / 150) * (paperScale || 1);
    const pw = w == null ? page.w : w;
    return { w: Math.round(pw * k * 100) / 100, h: Math.round(page.h * k * 100) / 100 };
  };

  /* 一页要切成几段才能导出。
     分页模式下永远只有一段；平铺模式（一条长卷）按纸宽切，最后一段只切到
     "内容写到的地方"，免得导出五张只写了一行的白纸。 */
  /* 这一页上所有笔迹点的坐标（采样过，避免几万个点拖慢分页计算） */
  function inkPointsOf(page) {
    const layers = page.ink || {};
    let total = 0;
    const keys = Object.keys(layers);
    keys.forEach(function (k) { (layers[k] || []).forEach(function (st) { total += (st.points || []).length; }); });
    if (!total) return [];
    const stride = total > 24000 ? Math.ceil(total / 24000) : 1;
    const out = [];
    let seen = 0;
    keys.forEach(function (k) {
      (layers[k] || []).forEach(function (st) {
        (st.points || []).forEach(function (p) {
          if (seen++ % stride === 0) out.push(p);
        });
      });
    });
    return out;
  }

  /* 在理想切线的 ±90 像素里挑一条「最不切字」的线：
     统计落在切线附近 ±8 像素内的墨点数，取最少的那个位置。
     这样自动分页不会从字中间横着一刀切过去。 */
  function pickCut(pts, ideal, axis, span, step) {
    let best = ideal, bestN = Infinity;
    const lim = span == null ? 90 : span;
    for (let d = -lim; d <= lim; d += (step || 6)) {
      const v = ideal + d;
      let n = 0;
      for (let i = 0; i < pts.length; i++) {
        const q = axis === 'x' ? pts[i].x : pts[i].y;
        if (Math.abs(q - v) < 8) { n++; if (n > bestN) break; }
      }
      if (n < bestN) { bestN = n; best = v; }
    }
    return Math.round(best);
  }

  X.segmentsOf = function (idx, opts) {
    opts = opts || {};
    const doc = IB.doc.doc;
    const page = doc && doc.pages[idx];
    if (!page) return [];
    /* 无限画布：按「实际写到哪儿」切成一页一页，左上角从内容处开始。
       opts.smart 打开时，切线会躲开笔迹（自动分页），否则按固定网格切。 */
    if (IB.doc.isCanvas && IB.doc.isCanvas()) {
      const bb = IB.render.contentBBox(page);
      if (!bb) return [{ idx: idx, x0: 0, y0: 0, w: page.w, h: page.h }];
      const pad = 60;
      let left = bb.x - pad, top = bb.y - pad;
      const right = bb.x + bb.w + pad, bottom = bb.y + bb.h + pad;
      if (!opts.smart) {
        const cols = Math.max(1, Math.ceil((right - left) / page.w));
        const rows = Math.max(1, Math.ceil((bottom - top) / page.h));
        const out = [];
        for (let r = 0; r < rows; r++) {
          for (let cc = 0; cc < cols; cc++) {
            out.push({ idx: idx, x0: left + cc * page.w, y0: top + r * page.h, w: page.w, h: page.h });
          }
        }
        return out;
      }
      const pts = inkPointsOf(page);
      const xs = [left], ys = [top];
      let guard = 0;
      while (xs[xs.length - 1] + page.w < right - 30 && guard++ < 60) {
        const cut = pickCut(pts, xs[xs.length - 1] + page.w, 'x');
        xs.push(Math.max(xs[xs.length - 1] + page.w * 0.72, cut));
      }
      guard = 0;
      while (ys[ys.length - 1] + page.h < bottom - 30 && guard++ < 80) {
        const cut = pickCut(pts, ys[ys.length - 1] + page.h, 'y');
        ys.push(Math.max(ys[ys.length - 1] + page.h * 0.72, cut));
      }
      const out = [];
      for (let r = 0; r < ys.length; r++) {
        for (let cc = 0; cc < xs.length; cc++) {
          out.push({ idx: idx, x0: xs[cc], y0: ys[r], w: page.w, h: page.h });
        }
      }
      return out;
    }
    const full = IB.doc.pageWidth(page);
    if (full <= page.w + 1) return [{ idx: idx, x0: 0, w: page.w, h: page.h }];
    const right = Math.min(full, IB.render.contentRight(page) + 60);
    const cols = Math.max(1, Math.ceil(right / page.w));
    const out = [];
    for (let c = 0; c < cols; c++) {
      /* 每一段都给足一整张纸宽：内容只写到第 3 张的一小截时，最后那页也还是一整张纸，
         导出/打印出来尺寸统一，不会出现一条几十像素宽的窄条。 */
      out.push({ idx: idx, x0: c * page.w, w: page.w, h: page.h });
    }
    return out;
  };

  X.planSegments = function (indices, opts) {
    const out = [];
    for (let i = 0; i < indices.length; i++) {
      const segs = X.segmentsOf(indices[i], opts);
      for (let j = 0; j < segs.length; j++) out.push(segs[j]);
    }
    return out;
  };

  function segJpeg(seg, scale, quality) {
    const cv = IB.render.renderRegionCanvas(seg.idx, seg.x0, seg.w, scale || 2, seg.y0 || 0, seg.h);
    const dataUrl = cv.toDataURL('image/jpeg', quality == null ? 0.92 : quality);
    return { b64: dataUrl.split(',')[1] || '', w: cv.width, h: cv.height };
  }

  X.renderSegJpegs = async function (segs, opts, onStep) {
    opts = opts || {};
    const out = [];
    for (let i = 0; i < segs.length; i++) {
      /* PDF 页的位图是按需渲染的，同步画之前必须先把它渲染出来，
         否则导出的那一页只有一片淡淡的灰（等于白页）。 */
      await IB.pdf.ensurePage(IB.doc.doc.pages[segs[i].idx], opts.scale || 2);
      out.push(segJpeg(segs[i], opts.scale || 2, opts.quality));
      if (onStep) onStep(i + 1, segs.length);
      await new Promise(function (r) { setTimeout(r, 0); });
    }
    return out;
  };

  /* 一页 → JPEG 字节 */
  function pageJpeg(idx, scale, quality) {
    const cv = IB.render.renderPageCanvas(idx, scale || 2);
    const dataUrl = cv.toDataURL('image/jpeg', quality == null ? 0.92 : quality);
    return { b64: dataUrl.split(',')[1] || '', w: cv.width, h: cv.height };
  }

  /* 先把每页栅格化出来，再拼 PDF。
     这样做有两个好处：栅格化这一步可以分片让出主线程（进度条才动得起来），
     而且 Word / PPTX / PDF 三种导出可以共用同一批图。 */
  X.renderPageJpegs = async function (indices, opts, onStep) {
    opts = opts || {};
    const out = [];
    for (let i = 0; i < indices.length; i++) {
      await IB.pdf.ensurePage(IB.doc.doc.pages[indices[i]], opts.scale || 2);
      out.push(pageJpeg(indices[i], opts.scale || 2, opts.quality));
      if (onStep) onStep(i + 1, indices.length);
      await new Promise(function (r) { setTimeout(r, 0); });
    }
    return out;
  };

  /* 把若干页打包成 PDF，返回 Uint8Array。
     jpegs 可选，传了就不再自己渲染（避免重复栅格化）。 */
  X.buildPdf = function (indices, opts, jpegs) {
    opts = opts || {};
    return X.buildPdfFromSegs(X.planSegments(indices, opts), opts, jpegs);
  };

  X.buildPdfFromSegs = function (segs, opts, jpegs) {
    opts = opts || {};
    const doc = IB.doc.doc;
    const enc = function (str) {                    // 结构部分按 latin1 写字节
      const out = new Uint8Array(str.length);
      for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
      return out;
    };
    const chunks = [];
    let offset = 0;
    const push = function (part) {
      const bytes = typeof part === 'string' ? enc(part) : part;
      chunks.push(bytes);
      offset += bytes.length;
    };

    const n = segs.length;
    const objCount = 2 + n * 3;                     // 1 catalog + 1 pages + 每页 3 个对象
    const objOffset = new Array(objCount + 1).fill(0);
    const beginObj = function (num) { objOffset[num] = offset; push(num + ' 0 obj\n'); };

    push('%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n');

    // 1: Catalog
    beginObj(1);
    push('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

    // 2: Pages
    const kids = [];
    for (let i = 0; i < n; i++) kids.push((3 + i * 3) + ' 0 R');
    beginObj(2);
    push('<< /Type /Pages /Count ' + n + ' /Kids [' + kids.join(' ') + '] >>\nendobj\n');

    for (let i = 0; i < n; i++) {
      const seg = segs[i];
      const page = doc.pages[seg.idx];
      const pt = X.pagePoints(page, seg.w, opts.paperScale || 1);
      const jpg = (jpegs && jpegs.length === n && jpegs[i]) || segJpeg(seg, opts.scale || 2, opts.quality);
      /* jpg.bytes 是原始 JPEG 字节（走 canvas.toBlob 拿到的）。
         以前每条都要一条等长的 base64 字符串躺在数组里，600 页课本光字符串
         就多占三四百 MB；能直接拿字节就别再绕一趟 base64。 */
      const imgNum = 3 + i * 3 + 2;
      const contNum = 3 + i * 3 + 1;
      const pageNum = 3 + i * 3;

      // Page
      beginObj(pageNum);
      push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + pt.w + ' ' + pt.h + ']' +
        ' /Resources << /XObject << /Im0 ' + imgNum + ' 0 R >> /ProcSet [/PDF /ImageC] >>' +
        ' /Contents ' + contNum + ' 0 R >>\nendobj\n');

      // Contents：把图片铺满整页
      const content = 'q\n' + pt.w + ' 0 0 ' + pt.h + ' 0 0 cm\n/Im0 Do\nQ\n';
      beginObj(contNum);
      push('<< /Length ' + content.length + ' >>\nstream\n' + content + 'endstream\nendobj\n');

      // Image（DCTDecode = 直接塞 JPEG）
      const bytes = jpg.bytes || IB.storage.b64ToBytes(jpg.b64);
      beginObj(imgNum);
      push('<< /Type /XObject /Subtype /Image /Width ' + jpg.w + ' /Height ' + jpg.h +
        ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + bytes.length + ' >>\nstream\n');
      push(bytes);
      push('\nendstream\nendobj\n');
    }

    // xref
    const xrefAt = offset;
    push('xref\n0 ' + (objCount + 1) + '\n0000000000 65535 f \n');
    for (let i = 1; i <= objCount; i++) {
      push(String(objOffset[i]).padStart(10, '0') + ' 00000 n \n');
    }
    push('trailer\n<< /Size ' + (objCount + 1) + ' /Root 1 0 R >>\nstartxref\n' + xrefAt + '\n%%EOF\n');

    // 合并
    let total = 0;
    for (let i = 0; i < chunks.length; i++) total += chunks[i].length;
    const out = new Uint8Array(total);
    let at = 0;
    for (let i = 0; i < chunks.length; i++) { out.set(chunks[i], at); at += chunks[i].length; }
    return out;
  };

  X.bytesToB64 = function (bytes) {
    let bin = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(bin);
  };

  /* 页缩略图 dataURL（笔记本页面列表用） */
  X.thumb = function (idx, width) {
    const page = IB.doc.doc.pages[idx];
    if (!page) return '';
    /* 无限画布：缩略图要跟着「内容范围」走，不能只截纸的左上角那一块 */
    if (IB.doc.isCanvas && IB.doc.isCanvas()) {
      const bb = IB.render.contentBBox(page) || { x: 0, y: 0, w: page.w, h: page.h };
      const pad = 50;
      const w = bb.w + pad * 2, hh = bb.h + pad * 2;
      const sc = Math.max(0.02, Math.min(0.4, (width || 150) / w));
      try {
        const c = IB.render.renderRegionCanvas(idx, bb.x - pad, w, sc, bb.y - pad, hh);
        return c.toDataURL('image/jpeg', 0.62);
      } catch (e) {
        return '';
      }
    }
    const scale = Math.max(0.06, Math.min(0.3, (width || 150) / page.w));
    try {
      const c = IB.render.renderThumbCanvas
        ? IB.render.renderThumbCanvas(idx, scale)
        : IB.render.renderPageCanvas(idx, scale);
      if (!c) return '';
      return c.toDataURL('image/jpeg', 0.62);
    } catch (e) {
      return '';
    }
  };
})(window.IB);