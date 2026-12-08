/* InkBoard - render.js
 * 视图（无限缩放/平移）、纸张模板、PDF 底图、图层合成、双层画布渲染循环。
 *
 * 为什么两层画布：base 只在视图变化或笔迹提交时重绘，live 每帧只画「正在写的这一笔」。
 * 这样即便一页有几千条笔迹，落笔响应仍然只受一帧时间限制。
 */
window.IB = window.IB || {};
(function (IB) {
  'use strict';
  const U = IB.util;
  const ink = IB.ink;

  const R = (IB.render = {
    view: { scale: 1, x: 0, y: 0 },
    dpr: 1,
    cssW: 0,
    cssH: 0,
    pageRects: [],
    gap: 48,
    minScale: 0.08,
    maxScale: 12,
    fps: 60,
    frameMs: 0
  });

  let base, bctx, live, lctx;
  let dirtyBase = true, dirtyLive = true;
  const imgCache = new Map();
  let lastFrame = 0, frames = 0, fpsAcc = 0;

  R.init = function (baseCanvas, liveCanvas) {
    base = baseCanvas; bctx = base.getContext('2d');
    live = liveCanvas; lctx = live.getContext('2d');
    R.resize();
    window.addEventListener('resize', R.resize);
    requestAnimationFrame(loop);
  };

  R.resize = function () {
    const stage = base.parentElement;
    const w = stage.clientWidth, h = stage.clientHeight;
    R.dpr = Math.min(window.devicePixelRatio || 1, 2);
    R.cssW = w; R.cssH = h;
    [base, live].forEach(function (c) {
      c.width = Math.round(w * R.dpr);
      c.height = Math.round(h * R.dpr);
      c.style.width = w + 'px';
      c.style.height = h + 'px';
    });
    R.invalidate();
  };

  /* ---------------- 坐标换算 ---------------- */
  R.screenToDoc = function (px, py) {
    const v = R.view;
    return { x: (px - v.x) / v.scale, y: (py - v.y) / v.scale };
  };
  R.docToScreen = function (x, y) {
    const v = R.view;
    return { x: x * v.scale + v.x, y: y * v.scale + v.y };
  };
  R.visibleDocRect = function () {
    const a = R.screenToDoc(0, 0);
    const b = R.screenToDoc(R.cssW, R.cssH);
    return { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y };
  };

  /* ---------------- 页面排版：纵向排列 ---------------- */
  R.layout = function () {
    const doc = IB.doc.doc;
    const out = [];
    let y = 0;
    for (let i = 0; i < doc.pages.length; i++) {
      const p = doc.pages[i];
      out.push({ page: p, x: 0, y: y, w: p.w, h: p.h, index: i });
      y += p.h + R.gap;
    }
    R.pageRects = out;
    return out;
  };

  /* 某一页在文档里的 y 原点（页面局部坐标 ↔ 文档坐标的偏移） */
  R.pageOriginY = function (idx) {
    const rects = R.pageRects.length ? R.pageRects : R.layout();
    const r = rects[idx == null ? IB.doc.pageIndex : idx];
    return r ? r.y : 0;
  };

  R.pageRectAt = function (docY) {
    const rects = R.pageRects.length ? R.pageRects : R.layout();
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      if (docY >= r.y && docY <= r.y + r.h) return r;
    }
    return null;
  };

  /* ---------------- 视图操作 ---------------- */
  function applyView() {
    R.view.scale = U.clamp(R.view.scale, R.minScale, R.maxScale);
  }

  R.setView = function (scale, x, y) {
    R.view.scale = scale; R.view.x = x; R.view.y = y;
    applyView();
    R.invalidate();
    R.invalidateLive();
    IB.doc.emit('view');
  };

  /* 放大/缩小之后如果视口里连一页都看不到，就把当前页拉回视口中央。
     否则会「越放大越空」，只剩背景色，看起来像内容全没了。 */
  function ensurePageVisible() {
    const rects = R.layout();
    if (!rects.length) return false;
    const vr = R.visibleDocRect();
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      if (U.bboxIntersects(vr, { x: r.x, y: r.y, w: r.w, h: r.h })) return false;
    }
    const r = rects[IB.doc.pageIndex] || rects[0];
    const s = R.view.scale;
    R.view.x = (R.cssW - r.w * s) / 2;
    R.view.y = (R.cssH - r.h * s) / 2 - r.y * s;
    R.invalidate(); R.invalidateLive();
    return true;
  }
  R.ensurePageVisible = ensurePageVisible;

  R.zoomAt = function (px, py, factor) {
    const v = R.view;
    const before = R.screenToDoc(px, py);
    const next = U.clamp(v.scale * factor, R.minScale, R.maxScale);
    if (next === v.scale) return;
    v.scale = next;
    v.x = px - before.x * next;
    v.y = py - before.y * next;
    R.invalidate(); R.invalidateLive();
    ensurePageVisible();
    IB.doc.emit('view');
  };

  R.setZoom = function (scale, center) {
    const cx = center ? center.x : R.cssW / 2;
    const cy = center ? center.y : R.cssH / 2;
    const before = R.screenToDoc(cx, cy);
    R.view.scale = U.clamp(scale, R.minScale, R.maxScale);
    R.view.x = cx - before.x * R.view.scale;
    R.view.y = cy - before.y * R.view.scale;
    R.invalidate(); R.invalidateLive();
    ensurePageVisible();
    IB.doc.emit('view');
  };

  R.panBy = function (dx, dy) {
    R.view.x += dx; R.view.y += dy;
    R.invalidate(); R.invalidateLive();
    IB.doc.emit('view');
  };

  R.fitPage = function (idx, margin) {
    const rects = R.layout();
    const r = rects[idx == null ? IB.doc.pageIndex : idx];
    if (!r) return;
    const m = margin == null ? 0.9 : margin;
    const s = U.clamp(Math.min((R.cssW * m) / r.w, (R.cssH * m) / r.h), R.minScale, R.maxScale);
    R.view.scale = s;
    R.view.x = (R.cssW - r.w * s) / 2;
    R.view.y = (R.cssH - r.h * s) / 2 - r.y * s;
    R.invalidate(); R.invalidateLive();
    IB.doc.emit('view');
  };

  R.centerOnPage = function (idx) {
    const rects = R.layout();
    const r = rects[idx];
    if (!r) return;
    const s = R.view.scale;
    R.view.x = (R.cssW - r.w * s) / 2;
    R.view.y = (R.cssH - r.h * s) / 2 - r.y * s;
    R.invalidate(); R.invalidateLive();
    IB.doc.emit('view');
  };

  /* ---------------- 图片缓存（PDF 页 / 导入图片） ---------------- */
  function getImage(src, onReady) {
    if (imgCache.has(src)) return imgCache.get(src);
    const img = new Image();
    img.onload = function () { onReady && onReady(); };
    img.src = src;
    imgCache.set(src, img);
    return img;
  }
  R.getImage = getImage;

  /* ---------------- 纸张与模板 ---------------- */
  function drawTemplate(ctx, page, rect) {
    const p = IB.doc.doc.paper;
    const spacing = p.spacing || 46;
    const color = p.lineColor || '#D8D2C4';
    const tpl = page.template || 'blank';
    if (tpl === 'blank') return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(rect.x, rect.y, rect.w, rect.h);
    ctx.clip();
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 1.1;

    if (tpl === 'line' || tpl === 'grid') {
      const mx = p.showMargin ? Math.max(24, Math.min(p.margin || 96, rect.w * 0.4)) : 0;
      ctx.beginPath();
      for (let y = rect.y + spacing; y < rect.y + rect.h - 1; y += spacing) {
        ctx.moveTo(rect.x + (mx ? mx : 1), Math.round(y) + 0.5);
        ctx.lineTo(rect.x + rect.w - 1, Math.round(y) + 0.5);
      }
      if (tpl === 'grid') {
        for (let x = rect.x + spacing; x < rect.x + rect.w - 1; x += spacing) {
          ctx.moveTo(Math.round(x) + 0.5, rect.y + 1);
          ctx.lineTo(Math.round(x) + 0.5, rect.y + rect.h - 1);
        }
      }
      ctx.stroke();
      // 单行本那种左侧页边线：一条淡淡的竖线，把「写的地方」和边栏分开
      if (p.showMargin && (tpl === 'line' || tpl === 'grid')) {
        ctx.save();
        ctx.beginPath();
        ctx.strokeStyle = 'rgba(214,122,122,0.55)';
        ctx.lineWidth = 1.2;
        ctx.moveTo(Math.round(rect.x + mx) + 0.5, rect.y);
        ctx.lineTo(Math.round(rect.x + mx) + 0.5, rect.y + rect.h);
        ctx.stroke();
        ctx.restore();
      }
    } else if (tpl === 'dot') {
      const r = Math.max(0.9, spacing * 0.045);
      for (let y = rect.y + spacing; y < rect.y + rect.h; y += spacing) {
        for (let x = rect.x + spacing; x < rect.x + rect.w; x += spacing) {
          ctx.beginPath();
          ctx.arc(x, y, r, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    } else if (tpl === 'axis') {
      ctx.strokeStyle = 'rgba(120,130,150,0.28)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = rect.x + spacing; x < rect.x + rect.w; x += spacing) {
        ctx.moveTo(Math.round(x) + 0.5, rect.y);
        ctx.lineTo(Math.round(x) + 0.5, rect.y + rect.h);
      }
      for (let y = rect.y + spacing; y < rect.y + rect.h; y += spacing) {
        ctx.moveTo(rect.x, Math.round(y) + 0.5);
        ctx.lineTo(rect.x + rect.w, Math.round(y) + 0.5);
      }
      ctx.stroke();
      // 主轴
      const cx = rect.x + rect.w / 2, cy = rect.y + rect.h / 2;
      ctx.strokeStyle = 'rgba(70,90,130,0.65)';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(rect.x + 4, cy); ctx.lineTo(rect.x + rect.w - 4, cy);
      ctx.moveTo(cx, rect.y + 4); ctx.lineTo(cx, rect.y + rect.h - 4);
      ctx.stroke();
      // 箭头
      const arrow = Math.max(6, spacing * 0.32);
      ctx.fillStyle = 'rgba(70,90,130,0.75)';
      ctx.beginPath();
      ctx.moveTo(rect.x + rect.w - 4, cy);
      ctx.lineTo(rect.x + rect.w - 4 - arrow, cy - arrow * 0.45);
      ctx.lineTo(rect.x + rect.w - 4 - arrow, cy + arrow * 0.45);
      ctx.closePath(); ctx.fill();
      ctx.beginPath();
      ctx.moveTo(cx, rect.y + 4);
      ctx.lineTo(cx - arrow * 0.45, rect.y + 4 + arrow);
      ctx.lineTo(cx + arrow * 0.45, rect.y + 4 + arrow);
      ctx.closePath(); ctx.fill();
    }
    ctx.restore();
  }

  function drawPaper(ctx, rect) {
    const s = R.view.scale;
    ctx.save();
    // 放大到 2.2 倍以上时纸张边缘基本在屏幕外，投影纯属浪费：跳过，滚动缩放更跟手
    if (s <= 2.2) {
      ctx.shadowColor = 'rgba(15,20,30,0.22)';
      ctx.shadowBlur = 22 / s;
      ctx.shadowOffsetY = 7 / s;
    }
    ctx.fillStyle = IB.doc.doc.paper.color || '#FFFDF7';
    ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    ctx.restore();

    if (rect.page.bg && rect.page.bg.src) {
      const img = getImage(rect.page.bg.src, function () { R.invalidate(); });
      if (img.complete && img.naturalWidth) {
        ctx.save();
        ctx.beginPath(); ctx.rect(rect.x, rect.y, rect.w, rect.h); ctx.clip();
        ctx.drawImage(img, rect.x, rect.y, rect.w, rect.h);
        ctx.restore();
      }
    }
    drawTemplate(ctx, rect.page, rect);

    // 细边框
    ctx.save();
    ctx.strokeStyle = 'rgba(20,26,38,0.10)';
    ctx.lineWidth = 1 / s;
    ctx.strokeRect(rect.x + 0.5 / s, rect.y + 0.5 / s, rect.w - 1 / s, rect.h - 1 / s);
    ctx.restore();
  }

  function layerNeedsIsolation(page, layer) {
    if (layer.opacity != null && layer.opacity < 1) return true;
    const arr = page.ink[layer.id];
    if (!arr) return false;
    for (let i = 0; i < arr.length; i++) {
      if (arr[i].brush === 'eraser') return true;
      const a = arr[i].alpha != null ? arr[i].alpha : 1;
      if (a < 1) return true;
    }
    return false;
  }

  let scratch = null, sctx = null;
  function ensureScratch() {
    if (!scratch) {
      scratch = document.createElement('canvas');
      sctx = scratch.getContext('2d');
    }
    if (scratch.width !== base.width || scratch.height !== base.height) {
      scratch.width = base.width;
      scratch.height = base.height;
    }
    return sctx;
  }

  /* 文字：跟笔迹同属一个图层，一起参与合成 / 隔离 / 透明度 */
  function drawTextsOfPage(ctx, rect, layer, viewRect) {
    const arr = (rect.page.texts || {})[layer.id];
    if (!arr || !arr.length) return;
    const skipId = (IB.ui && IB.ui.editingTextId) || null;
    for (let i = 0; i < arr.length; i++) {
      const t = arr[i];
      if (!t || !t.text) continue;
      if (skipId && t.id === skipId) continue;   // 正在编辑：由 DOM 输入框显示，画布不再重复画
      const bb = IB.text.bbox(t);
      const moved = { x: bb.x, y: bb.y + rect.y, w: bb.w, h: bb.h };
      if (!U.bboxIntersects(viewRect, moved)) continue;
      ctx.save();
      ctx.translate(0, rect.y);
      IB.text.draw(ctx, t);
      ctx.restore();
    }
  }

  function drawStrokesOfPage(ctx, rect, layer, viewRect) {
    const arr = rect.page.ink[layer.id];
    if (!arr || !arr.length) return;
    const pad = 6;
    const cull = { x: viewRect.x - pad, y: viewRect.y - pad, w: viewRect.w + pad * 2, h: viewRect.h + pad * 2 };
    for (let i = 0; i < arr.length; i++) {
      const st = arr[i];
      const bb = st.bbox;
      if (bb) {
        const moved = { x: bb.x, y: bb.y + rect.y, w: bb.w, h: bb.h };
        if (!U.bboxIntersects(cull, moved)) continue;
      }
      ctx.save();
      ctx.translate(0, rect.y);
      ink.draw(ctx, st);
      ctx.restore();
    }
  }

  /* 颜色亮度（0~1），用来决定背景上叠不叠光晕 */
  function luminance(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
    if (!m) return 0.1;
    const n = parseInt(m[1], 16);
    const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  }
  R.luminance = luminance;

  /* ---------------- base 渲染 ---------------- */
  R.renderBaseNow = function () {
    if (!IB.doc.doc) return;
    const t0 = U.now();
    const s = R.view.scale;
    const doc = IB.doc.doc;
    const rects = R.layout();
    const viewRect = R.visibleDocRect();

    bctx.setTransform(1, 0, 0, 1, 0, 0);
    bctx.clearRect(0, 0, base.width, base.height);
    const bg = (doc.settings && doc.settings.bgColor) || '#12141A';
    bctx.fillStyle = bg;
    bctx.fillRect(0, 0, base.width, base.height);

    // 深色底才加一层冷色光晕；浅色底加了会发灰
    if (luminance(bg) < 0.45) {
      const grad = bctx.createRadialGradient(base.width / 2, base.height * 0.45, 0, base.width / 2, base.height * 0.45, Math.max(base.width, base.height) * 0.75);
      grad.addColorStop(0, 'rgba(80,110,180,0.10)');
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      bctx.fillStyle = grad;
      bctx.fillRect(0, 0, base.width, base.height);
    }
    R.bgNow = bg;

    bctx.setTransform(s * R.dpr, 0, 0, s * R.dpr, R.view.x * R.dpr, R.view.y * R.dpr);

    for (let i = 0; i < rects.length; i++) {
      const rect = rects[i];
      if (!U.bboxIntersects(viewRect, { x: rect.x, y: rect.y, w: rect.w, h: rect.h })) continue;
      drawPaper(bctx, rect);
    }

    // 图层合成
    for (let li = 0; li < doc.layers.length; li++) {
      const layer = doc.layers[li];
      if (!layer.visible) continue;
      const iso = false;
      let any = false;
      for (let i = 0; i < rects.length; i++) {
        const rect = rects[i];
        if (!U.bboxIntersects(viewRect, { x: rect.x, y: rect.y, w: rect.w, h: rect.h })) continue;
        const arr = rect.page.ink[layer.id];
        const tx = (rect.page.texts || {})[layer.id];
        if ((arr && arr.length) || (tx && tx.length)) { any = true; break; }
      }
      if (!any) continue;
      const needsIso = rects.some(function (r) { return layerNeedsIsolation(r.page, layer); });
      if (!needsIso) {
        bctx.save();
        if (layer.opacity != null && layer.opacity < 1) bctx.globalAlpha = layer.opacity;
        for (let i = 0; i < rects.length; i++) {
          const rect = rects[i];
          if (!U.bboxIntersects(viewRect, { x: rect.x, y: rect.y, w: rect.w, h: rect.h })) continue;
          drawStrokesOfPage(bctx, rect, layer, viewRect);
          drawTextsOfPage(bctx, rect, layer, viewRect);
        }
        bctx.restore();
      } else {
        const sc = ensureScratch();
        sc.setTransform(1, 0, 0, 1, 0, 0);
        sc.clearRect(0, 0, scratch.width, scratch.height);
        sc.setTransform(s * R.dpr, 0, 0, s * R.dpr, R.view.x * R.dpr, R.view.y * R.dpr);
        for (let i = 0; i < rects.length; i++) {
          const rect = rects[i];
          if (!U.bboxIntersects(viewRect, { x: rect.x, y: rect.y, w: rect.w, h: rect.h })) continue;
          drawStrokesOfPage(sc, rect, layer, viewRect);
          drawTextsOfPage(sc, rect, layer, viewRect);
        }
        bctx.save();
        bctx.setTransform(1, 0, 0, 1, 0, 0);
        bctx.globalAlpha = layer.opacity == null ? 1 : layer.opacity;
        bctx.drawImage(scratch, 0, 0);
        bctx.restore();
      }
    }

    R.frameMs = U.now() - t0;
    dirtyBase = false;
  };

  /* ---------------- live 渲染 ---------------- */
  /* 实时层：优先「增量追加」——只把新增的那几段画上去，不清屏、不重建整条笔划。
     只有换笔/换视图/荧光笔/套索/橡皮预览时才整层重绘。 */
  /* liveN = 已经画到 live.points 的哪个下标（含）。以前错记成点数，
     导致每帧增量循环 `i = liveN+1 .. n-1` 一次都不执行 —— 写的时候只剩落笔那一下，
     抬笔才整条出现，看起来就是「笔画闪一下没了」+「虚线/碎点」。 */
  let liveSeq = -1, liveN = -1, liveVk = '';
  let holdLive = false;   // 这一笔还没画进 base，先别清 live，避免中间出现空帧

  R.renderLiveNow = function () {
    if (!lctx) return;
    const t0 = U.now();
    R.liveCalls = (R.liveCalls || 0) + 1;
    const s = R.view.scale, dpr = R.dpr;
    const t = IB.tools || {};
    const snap = t.liveSnapshot ? t.liveSnapshot() : null;
    const vk = s + ':' + R.view.x + ':' + R.view.y;

    if (snap && snap.appendable && snap.seq === liveSeq && snap.n > liveN && vk === liveVk) {
      lctx.setTransform(s * dpr, 0, 0, s * dpr, R.view.x * dpr, R.view.y * dpr);
      for (let i = liveN + 1; i < snap.n; i++) t.drawLiveSegment(lctx, i);
      liveN = snap.n - 1;
      dirtyLive = false;
      R.liveMs = U.now() - t0;
      if (R.liveMs > (R.liveMaxMs || 0)) R.liveMaxMs = R.liveMs;
      if (t.onLiveFrame) t.onLiveFrame();
      return;
    }

    if (holdLive) {          // base 还没补上这一笔：先留着旧内容，等 base 画完再清
      dirtyLive = false;
      return;
    }
    lctx.setTransform(1, 0, 0, 1, 0, 0);
    lctx.clearRect(0, 0, live.width, live.height);
    lctx.setTransform(s * dpr, 0, 0, s * dpr, R.view.x * dpr, R.view.y * dpr);
    if (t.drawOverlay) t.drawOverlay(lctx, s);
    liveSeq = snap ? snap.seq : -1;
    liveN = snap ? snap.n - 1 : -1;
    liveVk = vk;
    dirtyLive = false;
    R.liveMs = U.now() - t0;
    if (R.liveMs > (R.liveMaxMs || 0)) R.liveMaxMs = R.liveMs;
    if (t.onLiveFrame) t.onLiveFrame();
  };

  R.invalidate = function () { dirtyBase = true; };
  R.invalidateLive = function () { dirtyLive = true; };

  /* 清空 live 层并把增量状态归零（下一帧会整层重画一次 overlay） */
  function clearLiveLayer() {
    if (!lctx) return;
    lctx.setTransform(1, 0, 0, 1, 0, 0);
    lctx.clearRect(0, 0, live.width, live.height);
    liveSeq = -1; liveN = -1; liveVk = '';
    dirtyLive = true;
  }
  R.clearLiveLayer = clearLiveLayer;

  /* 提交时若必须整页重绘（隔离合成），先别清 live：
     等下面这一帧真的把 base 画完了再清，中间不会出现「笔迹消失」的空帧。 */
  R.holdLiveForBase = function () { holdLive = true; dirtyLive = true; };

  function loop(ts) {
    if (lastFrame) {
      const dt = ts - lastFrame;
      fpsAcc += dt; frames++;
      if (fpsAcc >= 500) {
        R.fps = Math.round((frames * 1000) / fpsAcc);
        fpsAcc = 0; frames = 0;
        IB.doc.emit('fps', R.fps);
      }
    }
    lastFrame = ts;
    if (dirtyBase) {
      R.renderBaseNow();
      if (holdLive) { holdLive = false; clearLiveLayer(); }
    } else if (holdLive) {
      holdLive = false; clearLiveLayer();   // 兜底：别让旧笔迹粘在 live 上
    }
    if (dirtyLive) R.renderLiveNow();
    requestAnimationFrame(loop);
  }

  /* ---------------- 提交笔划后的增量绘制 ---------------- */
  /* 若该图层无需隔离合成，直接把新笔划画到 base 上，省掉整页重绘 */
  R.afterStrokeCommit = function (pageIdx, layerId, strokes) {
    const doc = IB.doc.doc;
    const page = doc.pages[pageIdx];
    const layer = IB.doc.layer(layerId);
    const rect = (R.pageRects.length ? R.pageRects : R.layout())[pageIdx];
    const s = R.view.scale;
    const viewRect = R.visibleDocRect();
    const iso = !layer || layerNeedsIsolation(page, layer) || (layer.opacity != null && layer.opacity < 1);
    if (iso || !rect || !strokes.length) { R.invalidate(); R.invalidateLive(); return false; }
    const cull = { x: viewRect.x, y: viewRect.y, w: viewRect.w, h: viewRect.h };
    bctx.save();
    bctx.setTransform(s * R.dpr, 0, 0, s * R.dpr, R.view.x * R.dpr, R.view.y * R.dpr);
    for (let i = 0; i < strokes.length; i++) {
      const st = strokes[i];
      const moved = { x: st.bbox.x, y: st.bbox.y + rect.y, w: st.bbox.w, h: st.bbox.h };
      if (!U.bboxIntersects(cull, moved)) continue;
      bctx.save();
      bctx.translate(0, rect.y);
      ink.draw(bctx, st);
      bctx.restore();
    }
    bctx.restore();
    R.invalidateLive();
    return true;
  };

  /* 把某一页画到离屏 canvas（导出 PNG / PDF / 缩略图都走这里） */
  R.renderPageCanvas = function (idx, scale) {
    const page = IB.doc.doc.pages[idx];
    const doc = IB.doc.doc;
    const s = scale || 2;
    const c = document.createElement('canvas');
    c.width = Math.round(page.w * s);
    c.height = Math.round(page.h * s);
    const ctx = c.getContext('2d');
    ctx.fillStyle = doc.paper.color || '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.setTransform(s, 0, 0, s, 0, 0);
    if (page.bg && page.bg.src) {
      const img = getImage(page.bg.src);
      if (img.complete) ctx.drawImage(img, 0, 0, page.w, page.h);
    }
    drawTemplate(ctx, page, { x: 0, y: 0, w: page.w, h: page.h, page: page });
    for (let li = 0; li < doc.layers.length; li++) {
      const layer = doc.layers[li];
      if (!layer.visible) continue;
      const sc = document.createElement('canvas');
      sc.width = c.width; sc.height = c.height;
      const sx = sc.getContext('2d');
      sx.setTransform(s, 0, 0, s, 0, 0);
      const arr = page.ink[layer.id] || [];
      for (let i = 0; i < arr.length; i++) ink.draw(sx, arr[i]);
      const txArr = (page.texts || {})[layer.id] || [];
      for (let i = 0; i < txArr.length; i++) if (txArr[i] && txArr[i].text) IB.text.draw(sx, txArr[i]);
      ctx.globalAlpha = layer.opacity == null ? 1 : layer.opacity;
      ctx.drawImage(sc, 0, 0, page.w, page.h);
      ctx.globalAlpha = 1;
    }
    return c;
  };

  /* 导出当前页为 PNG dataURL（给定缩放） */
  R.exportPagePNG = function (idx, scale) {
    return R.renderPageCanvas(idx, scale).toDataURL('image/png');
  };
})(window.IB);