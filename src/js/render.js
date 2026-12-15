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
    /* 并排：1 = 一页一行（默认）；2 = 双页一行，A4 对开的课本左页右页并着看。
       只影响排版几何，笔迹坐标永远是「页局部」，所以切来切去不会动到内容。 */
    cols: 1,
    gapX: 30,
    minScale: 0.08,
    maxScale: 12,
    fps: 60,
    frameMs: 0,
    /* 顶部要给悬浮工具条让出的高度（Xournal 布局时由 UI 设置）。
       fitPage / centerOnPage 都按「可用高度 = cssH - gutterTop」来居中，
       否则页面顶端会被那条工具挡掉一截。 */
    gutterTop: 0
  });

  let base, bctx, live, lctx;
  let dirtyBase = true, dirtyLive = true;

  /* ---- 视图变换预览 ----
     平移和缩放以前每次都 R.invalidate()，等于把整屏重新画一遍：
     桌面渐变、噪点、每页模板线条、所有笔迹全都重来一次。一页几千笔的时候
     滚一下滚轮就是一次几百毫秒的重绘，手感自然黏。
     现在的做法：视图一变，先把上一帧画面按新的缩放/位移「拉」过去，
     一帧只花一次 drawImage；手停下来 140ms 再老老实实重绘一遍换清晰。
     拖动过程中看到的是略微模糊的旧画面，停下立刻变锐。 */
  let snapCv = null;            // 上一帧真实画面（与 base 同尺寸的像素副本）
  let snapView = null;          // 拍下那张画面时的视图参数
  let previewDirty = false;
  let previewTimer = 0;
  const PREVIEW_MS = 110;
  /* 全量重绘的平滑耗时：平移时靠它判断「跟不跟得上」。
     跟得上就每帧真画（画面永远是清楚的），跟不上才退回快照位移。 */
  let lastFullMs = 0;
  const imgCache = new Map();
  let lastFrame = 0, frames = 0, fpsAcc = 0;

  R.init = function (baseCanvas, liveCanvas) {
    base = baseCanvas; bctx = base.getContext('2d');
    live = liveCanvas; lctx = live.getContext('2d');
    R.resize();
    /* 拖窗口边缘时 resize 事件是按帧连发的，每次都给 canvas 重新分配后备缓冲
       （1920×1080@2x 就是 200 万像素 ×2 张）会明显掉帧。合并到一帧里只做一次。 */
    let pend = 0;
    window.addEventListener('resize', function () {
      if (pend) return;
      pend = requestAnimationFrame(function () { pend = 0; R.resize(); });
    });
    requestAnimationFrame(loop);
  };

  R.resize = function () {
    const stage = base.parentElement;
    if (!stage) return;
    const w = stage.clientWidth, h = stage.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pw = Math.round(w * dpr), ph = Math.round(h * dpr);
    /* 尺寸没变就别碰 canvas.width——那一行赋值会把整块画布清空并重新分配内存，
       在侧栏开合、切布局这类「其实没变宽高」的场景里纯属白闪一下。 */
    if (w === R.cssW && h === R.cssH && dpr === R.dpr && base.width === pw && base.height === ph) {
      R.invalidate();
      return;
    }
    R.dpr = dpr;
    R.cssW = w; R.cssH = h;
    [base, live].forEach(function (c) {
      c.width = pw;
      c.height = ph;
      c.style.width = w + 'px';
      c.style.height = h + 'px';
    });
    snapView = null;            // 尺寸变了，旧快照不能再用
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
  /* 并排列数：唯一来源是文档设置，跟着笔记本一起存盘。
     R.cols 只是「没有文档时」的兜底。 */
  function colsNow() {
    const st = IB.doc && IB.doc.doc && IB.doc.doc.settings;
    const n = st ? (st.cols | 0) : 0;
    if (n === 2) return 2;
    if (n === 1) return 1;
    return Math.max(1, R.cols | 0);
  }
  R.colsNow = colsNow;

  R.setCols = function (n) {
    const d = IB.doc && IB.doc.doc;
    if (!d) return;
    d.settings.cols = (n | 0) === 2 ? 2 : 1;
    IB.doc.touch();
    R.layout();
    R.fitPage(IB.doc.pageIndex);
    R.invalidate();
    R.invalidateLive();
    IB.doc.emit('change', { reason: 'cols' });
  };

  R.layout = function () {
    const doc = IB.doc.doc;
    const out = [];
    /* 无限画布：只有一块「纸」，没有页间距、没有上下边界，
       坐标原点就是纸的左上角，内容可以往四个方向的任意处写。 */
    if (IB.doc.isCanvas && IB.doc.isCanvas()) {
      const p = doc.pages[Math.min(IB.doc.pageIndex, doc.pages.length - 1)];
      if (!p) { R.pageRects = []; return []; }
      out.push({ page: p, x: 0, y: 0, w: p.w, h: p.h, index: IB.doc.pageIndex, canvas: true });
      R.pageRects = out;
      return out;
    }
    const cols = colsNow();
    if (cols === 1) {
      let y = 0;
      for (let i = 0; i < doc.pages.length; i++) {
        const p = doc.pages[i];
        out.push({ page: p, x: 0, y: y, w: IB.doc.pageWidth(p), h: p.h, index: i, row: i });
        y += p.h + R.gap;
      }
      R.pageRects = out;
      return out;
    }
    /* 双页：一行放两页。页宽可能不一样（A4 与 B5 混在一起），
       所以每页的 x 是累加出来的，不是 2*页宽。行高取本行最高的那页。 */
    let x = 0, y = 0, rowH = 0, col = 0, row = 0;
    for (let i = 0; i < doc.pages.length; i++) {
      const p = doc.pages[i];
      const w = IB.doc.pageWidth(p);
      out.push({ page: p, x: x, y: y, w: w, h: p.h, index: i, row: row });
      rowH = Math.max(rowH, p.h);
      col++;
      if (col >= cols) {
        y += rowH + R.gap;
        x = 0; col = 0; rowH = 0; row++;
      } else {
        x += w + R.gapX;
      }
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

  R.pageOriginX = function (idx) {
    const rects = R.pageRects.length ? R.pageRects : R.layout();
    const r = rects[idx == null ? IB.doc.pageIndex : idx];
    return r ? r.x : 0;
  };

  /* 点落在哪一页：并排之后只看 y 会把左右两页认成同一页，
     所以命中一律走两轴。返回 rect（含 x/y），页内坐标 = 点 - rect.x/y。 */
  R.pageRectAtPoint = function (docX, docY) {
    const rects = R.pageRects.length ? R.pageRects : R.layout();
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      if (docX >= r.x && docX <= r.x + r.w && docY >= r.y && docY <= r.y + r.h) return r;
    }
    return null;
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

  /* 把当前画面拷贝一份，记下当时的视图参数 */
  function grabSnap() {
    if (!base || !base.width) return;
    if (!snapCv) snapCv = document.createElement('canvas');
    if (snapCv.width !== base.width || snapCv.height !== base.height) {
      snapCv.width = base.width; snapCv.height = base.height;
    }
    const g = snapCv.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, snapCv.width, snapCv.height);
    g.drawImage(base, 0, 0);
    snapView = { scale: R.view.scale, x: R.view.x, y: R.view.y };
  }

  /* 视图变了：先只挂预览，等手停下再重绘 */
  function markPreview() {
    if (!snapView || !snapCv) { R.invalidate(); R.invalidateLive(); return; }
    /* 缩放（f≠1）时不能拿旧快照拉伸：像素被插值放大，字和纸边全变成一块块的糊，
       手一停还要整层重建，画面就「糊一下、跳一下」。静态层重建现在快了，直接实时画。
       平移（f=1）仍然用快照位移——纯位移不插值，画面是清晰的，且零成本。 */
    const zoomed = Math.abs(R.view.scale / snapView.scale - 1) > 0.001;
    const moved = Math.abs(R.view.x - snapView.x) + Math.abs(R.view.y - snapView.y);
    /* 快照位移只够撑「原来那一屏」：滑进来的新区域是空的，看着就是一块一块没加载。
       只要上一帧全量重绘在 9ms 内，平移就直接真画——这才是笔记软件该有的手感。
       真跟不上（大 PDF、几百页同时可见）才退回快照。 */
    const canLivePan = lastFullMs > 0 && lastFullMs <= 9;
    if (zoomed || canLivePan || moved > R.cssW * 0.55) {
      previewDirty = false;
      clearTimeout(previewTimer); previewTimer = 0;
      if (lctx) {
        lctx.setTransform(1, 0, 0, 1, 0, 0);
        lctx.clearRect(0, 0, live.width, live.height);
        liveSeq = -1; liveN = -1; liveVk = ''; liveBox = null;
        dirtyLive = true;
      }
      dirtyBase = true;
      return;
    }
    previewDirty = true;
    /* live 层是「正在写的这一笔」，坐标跟着视图走，预览期间先清掉，下一帧会重画 */
    if (lctx) {
      lctx.setTransform(1, 0, 0, 1, 0, 0);
      lctx.clearRect(0, 0, live.width, live.height);
      liveSeq = -1; liveN = -1; liveVk = ''; liveBox = null;
      dirtyLive = true;
    }
    clearTimeout(previewTimer);
    previewTimer = setTimeout(function () {
      previewTimer = 0;
      previewDirty = false;
      dirtyBase = true;
    }, PREVIEW_MS);
  }

  /* 落笔、翻页、导出这类「不能拿模糊画面凑合」的时刻，把预览立刻换成真画面 */
  R.flushPreview = function () {
    if (!previewDirty && !previewTimer) return;
    clearTimeout(previewTimer); previewTimer = 0;
    previewDirty = false;
    dirtyBase = true;
  };

  function drawPreview() {
    previewDirty = false;
    if (!snapCv || !snapView || !base.width) { dirtyBase = true; return; }
    const f = R.view.scale / snapView.scale;
    const dx = (R.view.x - snapView.x * f) * R.dpr;
    const dy = (R.view.y - snapView.y * f) * R.dpr;
    const W = base.width, H = base.height;
    bctx.setTransform(1, 0, 0, 1, 0, 0);
    bctx.fillStyle = R.bgNow || '#1B1713';
    bctx.fillRect(0, 0, W, H);
    bctx.imageSmoothingEnabled = true;
    bctx.imageSmoothingQuality = 'low';
    bctx.drawImage(snapCv, dx, dy, W * f, H * f);
    R.frameMs = 0;
  }

  R.setView = function (scale, x, y) {
    R.view.scale = scale; R.view.x = x; R.view.y = y;
    applyView();
    markPreview();
    IB.doc.emit('view');
  };

  /* 以前放大之后如果视口里一页都看不到，会把当前页「拽」回屏幕中央。
     结果就是：想放大看边角、或者把视线挪到纸外面，画面自己跳回去。
     现在一刀砍掉——视图完全听手，想看哪儿就看哪儿。函数留着给外部调用，
     内部任何缩放/平移都不再自动触发。 */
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
    const g = R.gutterTop || 0;
    R.view.x = (R.cssW - r.w * s) / 2;
    R.view.y = g + (Math.max(120, R.cssH - g) - r.h * s) / 2 - r.y * s;
    R.invalidate(); R.invalidateLive();
    return true;
  }
  R.ensurePageVisible = ensurePageVisible;

  R.zoomAt = function (px, py, factor, hard) {
    const v = R.view;
    /* 缩放时手在滚轮/触控板/按钮上，光标是不动的。光标恰好停在左边带里的话，
       贴边唤出会在这时候把页面条顶出来 —— 一动手就按住它，不管是哪种缩放路径。 */
    if (IB.ui && IB.ui.edgeHold) IB.ui.edgeHold();
    const before = R.screenToDoc(px, py);
    const next = U.clamp(v.scale * factor, R.minScale, R.maxScale);
    if (next === v.scale) return;
    v.scale = next;
    v.x = px - before.x * next;
    v.y = py - before.y * next;
    markPreview();
    if (hard) R.flushPreview();   // 按钮/快捷键点一下，要立刻清楚，不留糊帧
    IB.doc.emit('view');
  };

  R.setZoom = function (scale, center, hard) {
    if (IB.ui && IB.ui.edgeHold) IB.ui.edgeHold();
    const cx = center ? center.x : R.cssW / 2;
    const cy = center ? center.y : R.cssH / 2;
    const before = R.screenToDoc(cx, cy);
    R.view.scale = U.clamp(scale, R.minScale, R.maxScale);
    R.view.x = cx - before.x * R.view.scale;
    R.view.y = cy - before.y * R.view.scale;
    markPreview();
    if (hard) R.flushPreview();
    IB.doc.emit('view');
  };

  R.panBy = function (dx, dy) {
    if (IB.ui && IB.ui.edgeHold) IB.ui.edgeHold();
    R.view.x += dx; R.view.y += dy;
    markPreview();
    IB.doc.emit('view');
  };

  /* 一页上「内容写到哪儿」的包围盒（页面局部坐标）。
     无限画布没有页边界，只能靠这个知道该往哪儿对焦、导出要切多宽。 */
  R.contentBBox = function (page) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const put = function (x, y, w, h) {
      if (x < x0) x0 = x;
      if (y < y0) y0 = y;
      if (x + w > x1) x1 = x + w;
      if (y + h > y1) y1 = y + h;
    };
    const inkMap = (page && page.ink) || {};
    Object.keys(inkMap).forEach(function (lid) {
      (inkMap[lid] || []).forEach(function (st) {
        let bb = st.bbox;
        if (!bb) {
          bb = { x: Infinity, y: Infinity, w: 0, h: 0 };
          const pts = st.points || [];
          let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
          for (let i = 0; i < pts.length; i++) {
            if (pts[i].x < a) a = pts[i].x;
            if (pts[i].y < b) b = pts[i].y;
            if (pts[i].x > c) c = pts[i].x;
            if (pts[i].y > d) d = pts[i].y;
          }
          if (a !== Infinity) bb = { x: a, y: b, w: c - a, h: d - b };
        }
        if (bb && bb.x !== Infinity) put(bb.x, bb.y, bb.w, bb.h);
      });
    });
    const txMap = (page && page.texts) || {};
    Object.keys(txMap).forEach(function (lid) {
      (txMap[lid] || []).forEach(function (t) {
        if (!t || !t.text) return;
        const lines = String(t.text).split('\n').length;
        const size = t.size || 34;
        put(t.x || 0, t.y || 0, t.w || 200, size * (t.lh || 1.5) * lines);
      });
    });
    ((page && page.shapes) || []).forEach(function (sh) {
      if (sh.x == null || sh.w == null) return;
      put(sh.x, sh.y, sh.w, sh.h || 0);
    });
    ((page && page.minds) || []).forEach(function (md) {
      (md.nodes || []).forEach(function (n) {
        put((md.x || 0) + (n.x || 0), (md.y || 0) + (n.y || 0), n.w || 0, n.h || 0);
      });
    });
    ((page && page.tapes) || []).forEach(function (t) { put(t.x || 0, t.y || 0, t.w || 0, t.h || 0); });
    if (x0 === Infinity) return null;
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  };

  R.fitPage = function (idx, margin) {
    const rects = R.layout();
    const r = rects[idx == null ? IB.doc.pageIndex : idx];
    if (!r) return;
    const m = margin == null ? 0.9 : margin;
    const g = R.gutterTop || 0;
    const availH = Math.max(120, R.cssH - g);
    /* 无限画布：对焦到「有内容的区域」，没内容就给一张纸的大小 */
    if (r.canvas) {
      const pg = r.page;
      const bb = R.contentBBox(pg) || { x: 0, y: 0, w: pg.w * 0.7, h: pg.h * 0.5 };
      const pad = 90;
      const bw = bb.w + pad * 2, bh = bb.h + pad * 2;
      const sc = U.clamp(Math.min((R.cssW * m) / bw, (availH * m) / bh), R.minScale, R.maxScale);
      R.view.scale = sc;
      R.view.x = (R.cssW - bw * sc) / 2 - (bb.x - pad) * sc;
      R.view.y = g + (availH - bh * sc) / 2 - (bb.y - pad) * sc;
      R.invalidate(); R.invalidateLive();
      IB.doc.emit('view');
      return;
    }
    /* 平铺模式下整条长卷可能有十几屏宽，"适应页面"只按一屏来算，
       否则一按就把字缩成一条线 */
    const tile = IB.doc.isTile && IB.doc.isTile();
    const cols = colsNow();
    /* 并排：一屏要装下整行两页，所以量的是行宽、行内最高页 */
    const i0 = (cols > 1 && !tile) ? Math.floor((idx == null ? IB.doc.pageIndex : idx) / cols) * cols : (idx == null ? IB.doc.pageIndex : idx);
    const a = (cols > 1 && !tile) ? (rects[i0] || r) : r;
    const b = (cols > 1 && !tile) ? (rects[Math.min(i0 + cols - 1, rects.length - 1)] || a) : a;
    const rowW = tile ? r.page.w : (b.x + b.w - a.x);
    const rowH = Math.max(a.h, b.h);
    const s = U.clamp(Math.min((R.cssW * m) / rowW, (availH * m) / rowH), R.minScale, R.maxScale);
    R.view.scale = s;
    /* 平铺时纸是横着无限长的：靠"居中"会把纸的左端推到屏幕中间、右边一大片空荡，
       看着像从外面飘进来一张纸。改成把纸的左端贴在视口左边，往右一直延伸出去。 */
    R.view.x = tile ? Math.round(R.cssW * 0.04) : ((R.cssW - rowW * s) / 2 - a.x * s);
    R.view.y = g + (availH - rowH * s) / 2 - a.y * s;
    R.invalidate(); R.invalidateLive();
    IB.doc.emit('view');
  };

  /* 恢复上次的视图。返回 false 表示这组参数用不了（比如换了窗口尺寸后纸跑到屏幕外），
     调用方应该退回 fitPage。 */
  R.restoreView = function (v) {
    if (!v) return false;
    const s = Number(v.scale);
    if (!Number.isFinite(s) || s <= 0) return false;
    R.layout();
    R.view.scale = U.clamp(s, R.minScale, R.maxScale);
    R.view.x = Number(v.x) || 0;
    R.view.y = Number(v.y) || 0;
    R.invalidate();
    R.invalidateLive();
    return true;
  };

  /* 当前页有没有落在画面里。窗口从大屏换到小屏时，上次的 x/y 会把纸整个推出视野，
     直接照搬就会「打开一片空白」。 */
  R.viewIsSane = function () {
    const rects = R.pageRects.length ? R.pageRects : R.layout();
    const r = rects[IB.doc.pageIndex] || rects[0];
    if (!r) return true;
    const s = R.view.scale;
    const sx = R.view.x + r.x * s;
    const sy = R.view.y + r.y * s;
    const sw = r.w * s;
    const sh = r.h * s;
    const overlapX = Math.min(sx + sw, R.cssW) - Math.max(sx, 0);
    const overlapY = Math.min(sy + sh, R.cssH) - Math.max(sy, 0);
    /* 至少露出四分之一块可见面积，否则用户看到的就是一片空背景 */
    return overlapX > Math.min(sw * 0.25, 120) && overlapY > Math.min(sh * 0.25, 120);
  };

  R.centerOnPage = function (idx) {
    const rects = R.layout();
    const r = rects[idx];
    if (!r) return;
    const s = R.view.scale;
    if (r.canvas) {
      const pg = r.page;
      const bb = R.contentBBox(pg) || { x: 0, y: 0, w: pg.w * 0.7, h: pg.h * 0.5 };
      const cx = bb.x + bb.w / 2, cy = bb.y + bb.h / 2;
      R.view.x = R.cssW / 2 - cx * s;
      R.view.y = (R.gutterTop || 0) + Math.max(120, R.cssH - (R.gutterTop || 0)) / 2 - cy * s;
      R.invalidate(); R.invalidateLive();
      IB.doc.emit('view');
      return;
    }
    /* 并排时居中的是「这一行」而不是单独一页 —— 否则翻页时画面会左右跳。 */
    const cols = colsNow();
    const i0 = cols > 1 ? Math.floor(idx / cols) * cols : idx;
    const a = rects[i0] || r;
    const b = cols > 1 ? (rects[Math.min(i0 + cols - 1, rects.length - 1)] || a) : a;
    const bx = a.x, bw = (b.x + b.w) - a.x;
    const bh = Math.max(a.h, b.h);
    R.view.x = (R.cssW - bw * s) / 2 - bx * s;
    R.view.y = (R.cssH - bh * s) / 2 - a.y * s;
    R.invalidate(); R.invalidateLive();
    IB.doc.emit('view');
  };

  /* ---------------- 图片缓存（PDF 页 / 导入图片） ----------------
     以前是只进不出的 Map：一次导入几十张图，解码后的位图就永久占着内存
     （大图一张 35MB），翻到后面越来越卡。现在按张数封顶，队头淘汰。 */
  const IMG_MAX = 48;
  /* 光按张数封顶不管用：48 张 4000×3000 的照片解码后是 2.3GB。
     再加一条像素预算，按解码后的真实体积淘汰。 */
  const IMG_MAX_PX = 12e6;
  const imgPx = new Map();
  let imgPxTotal = 0;
  function dropImage(key) {
    const img = imgCache.get(key);
    imgCache.delete(key);
    const px = imgPx.get(key) || 0;
    imgPx.delete(key);
    imgPxTotal -= px;
    if (imgPxTotal < 0) imgPxTotal = 0;
    try { if (img) img.src = ''; } catch (_) { }
  }
  function trimImages() {
    while (imgCache.size > 1 && (imgCache.size > IMG_MAX || imgPxTotal > IMG_MAX_PX)) {
      const k = imgCache.keys().next();
      if (k.done) break;
      dropImage(k.value);
    }
  }
  function getImage(src, onReady) {
    if (imgCache.has(src)) {
      const hit = imgCache.get(src);
      /* 移到队尾：常用图不会被淘汰 */
      imgCache.delete(src); imgCache.set(src, hit);
      return hit;
    }
    const img = new Image();
    img.onload = function () {
      const px = (img.naturalWidth || 0) * (img.naturalHeight || 0);
      if (px) {
        imgPxTotal += px - (imgPx.get(src) || 0);
        imgPx.set(src, px);
        trimImages();
      }
      onReady && onReady();
    };
    img.src = src;
    imgCache.set(src, img);
    trimImages();
    return img;
  }
  R.clearImageCache = function () {
    const keys = Array.from(imgCache.keys());
    for (let i = 0; i < keys.length; i++) dropImage(keys[i]);
    imgPxTotal = 0;
    imgPx.clear();
    R.invalidate();
    return keys.length;
  };
  R.imageCacheStats = function () {
    return { entries: imgCache.size, px: imgPxTotal, mb: +(imgPxTotal * 4 / 1048576).toFixed(1) };
  };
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
    } else if (tpl === 'cornell') {
      /* 康奈尔笔记：顶部标题行 + 左侧线索栏 + 底部总结栏，学习场景的经典版式 */
      const mx = p.showMargin ? Math.max(24, Math.min(p.margin || 96, rect.w * 0.4)) : rect.w * 0.26;
      const topH = Math.max(56, rect.h * 0.09);
      const botY = rect.y + rect.h - Math.max(90, rect.h * 0.16);
      ctx.beginPath();
      for (let y = rect.y + topH + spacing; y < botY - 4; y += spacing) {
        ctx.moveTo(rect.x + mx + 10, Math.round(y) + 0.5);
        ctx.lineTo(rect.x + rect.w - 10, Math.round(y) + 0.5);
      }
      ctx.stroke();
      ctx.save();
      ctx.strokeStyle = 'rgba(200,146,90,0.55)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(rect.x + 10, Math.round(rect.y + topH) + 0.5);
      ctx.lineTo(rect.x + rect.w - 10, Math.round(rect.y + topH) + 0.5);
      ctx.moveTo(Math.round(rect.x + mx) + 0.5, rect.y + 10);
      ctx.lineTo(Math.round(rect.x + mx) + 0.5, rect.y + rect.h - 10);
      ctx.moveTo(rect.x + 10, Math.round(botY) + 0.5);
      ctx.lineTo(rect.x + rect.w - 10, Math.round(botY) + 0.5);
      ctx.stroke();
      ctx.restore();
    } else if (tpl === 'exam') {
      /* 错题本：左侧题号窄栏 + 中间作答区 + 右侧订正栏 */
      const c1 = rect.x + rect.w * 0.12;
      const c2 = rect.x + rect.w * 0.62;
      ctx.beginPath();
      for (let y = rect.y + spacing; y < rect.y + rect.h - 1; y += spacing) {
        ctx.moveTo(rect.x + 8, Math.round(y) + 0.5);
        ctx.lineTo(rect.x + rect.w - 8, Math.round(y) + 0.5);
      }
      ctx.stroke();
      ctx.save();
      ctx.strokeStyle = 'rgba(200,146,90,0.5)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(Math.round(c1) + 0.5, rect.y + 8);
      ctx.lineTo(Math.round(c1) + 0.5, rect.y + rect.h - 8);
      ctx.moveTo(Math.round(c2) + 0.5, rect.y + 8);
      ctx.lineTo(Math.round(c2) + 0.5, rect.y + rect.h - 8);
      ctx.stroke();
      ctx.restore();
    } else if (tpl === 'music') {
      /* 五线谱：每组五条线，组间留出写歌词/和弦的空间 */
      const groupH = Math.max(26, spacing * 0.9);
      const gap = groupH * 2.4;
      ctx.strokeStyle = 'rgba(150,158,172,0.62)';
      ctx.lineWidth = 1;
      for (let gy = rect.y + gap; gy + groupH * 4 < rect.y + rect.h; gy += gap + groupH * 4.6) {
        ctx.beginPath();
        for (let i = 0; i < 5; i++) {
          const y = Math.round(gy + i * groupH) + 0.5;
          ctx.moveTo(rect.x + 28, y);
          ctx.lineTo(rect.x + rect.w - 28, y);
        }
        ctx.stroke();
      }
    } else if (tpl === 'schedule') {
      /* 周课表：7 列表格 + 横向行线，开学第一页就能用 */
      const cols = 7;
      const top = rect.y + Math.max(52, spacing * 1.3);
      const left = rect.x + 34;
      const cw = (rect.w - 68) / cols;
      ctx.beginPath();
      for (let i = 0; i <= cols; i++) {
        const x = Math.round(left + i * cw) + 0.5;
        ctx.moveTo(x, top);
        ctx.lineTo(x, rect.y + rect.h - 20);
      }
      for (let y = top; y < rect.y + rect.h - 18; y += spacing * 1.7) {
        ctx.moveTo(left, Math.round(y) + 0.5);
        ctx.lineTo(left + cw * cols, Math.round(y) + 0.5);
      }
      ctx.stroke();
      ctx.save();
      ctx.strokeStyle = 'rgba(200,146,90,0.5)';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(left, Math.round(top) + 0.5);
      ctx.lineTo(left + cw * cols, Math.round(top) + 0.5);
      ctx.stroke();
      ctx.restore();
    } else if (tpl === 'vocab') {
      /* 单词本：中间一条竖向分隔，左写词右写义，行距固定适合背诵打卡 */
      const mid = rect.x + rect.w * 0.42;
      ctx.beginPath();
      for (let y = rect.y + spacing * 1.6; y < rect.y + rect.h - 1; y += spacing * 1.1) {
        ctx.moveTo(rect.x + 24, Math.round(y) + 0.5);
        ctx.lineTo(rect.x + rect.w - 24, Math.round(y) + 0.5);
      }
      ctx.stroke();
      ctx.save();
      ctx.strokeStyle = 'rgba(200,146,90,0.5)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(Math.round(mid) + 0.5, rect.y + 16);
      ctx.lineTo(Math.round(mid) + 0.5, rect.y + rect.h - 16);
      ctx.stroke();
      ctx.restore();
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

  /* 纸的"浮起感"分成两趟画：先给所有看得见的页铺光与影，再铺纸面。
     以前一页画完就画下一页的影，下一页的暗影会顺着模糊糊到上一页的纸上，
     页数一多，纸的下半截就发灰。 */
  /* 光晕/投影的位图素材：只在第一次用时烘一次。
     以前这里是每次重建都跑两趟 ctx.filter 全屏模糊——一页两趟、两页四趟，
     在软件光栅下就是一百多毫秒，滑动和缩放时那一卡一卡的方块感全来自它。
     现在改成「做一次模糊图 → 九宫格拉伸」，每页只剩十几次 drawImage。 */
  let _shadowSprites = null;
  function shadowSprites() {
    if (_shadowSprites) return _shadowSprites;
    const S = 192, pad = 34, blur = 19;
    function bake(color, radius, dy) {
      const cv = document.createElement('canvas');
      cv.width = S; cv.height = S;
      const g = cv.getContext('2d');
      g.filter = 'blur(' + blur + 'px)';
      g.fillStyle = color;
      g.beginPath();
      g.roundRect(pad, pad + (dy || 0), S - pad * 2, S - pad * 2, radius);
      g.fill();
      return cv;
    }
    /* 深色底上「投影」几乎看不见（黑叠在暖炭上只差几个色阶），
       真正让纸浮起来的是光：纸外围一圈被模糊过的暖光，像台灯打在纸上溢到桌面。 */
    _shadowSprites = {
      warm: bake('rgba(255, 226, 180, 0.26)', 30, 0),
      dark: bake('rgba(0, 0, 0, 0.46)', 16, 6)
    };
    return _shadowSprites;
  }

  /* 九宫格贴图：四角不缩放、四边单轴拉伸、中心双轴拉伸 */
  function nineSlice(ctx, img, x, y, w, h, c) {
    const S = img.width;
    const inner = S - 2 * c;
    if (inner <= 0 || w < 2 * c || h < 2 * c) { ctx.drawImage(img, x, y, w, h); return; }
    const dwi = w - 2 * c, dhi = h - 2 * c;
    ctx.drawImage(img, 0, 0, c, c, x, y, c, c);
    ctx.drawImage(img, S - c, 0, c, c, x + w - c, y, c, c);
    ctx.drawImage(img, 0, S - c, c, c, x, y + h - c, c, c);
    ctx.drawImage(img, S - c, S - c, c, c, x + w - c, y + h - c, c, c);
    ctx.drawImage(img, c, 0, inner, c, x + c, y, dwi, c);
    ctx.drawImage(img, c, S - c, inner, c, x + c, y + h - c, dwi, c);
    ctx.drawImage(img, 0, c, c, inner, x, y + c, c, dhi);
    ctx.drawImage(img, S - c, c, c, inner, x + w - c, y + c, c, dhi);
    ctx.drawImage(img, c, c, inner, inner, x + c, y + c, dwi, dhi);
  }

  /* 慢机器的自适应：连续几帧重建都超过一帧预算，就把「暗影」那层省掉（暖光留着）。
     纸的浮起感主要靠暖光，少一层暗影几乎看不出来，但每页省 9 次贴图。
     只降不升，避免画面在「有影/没影」之间来回闪。 */
  let slowRebuild = 0;
  let leanShadow = false;
  function drawPaperShadow(ctx, rect) {
    const s = R.view.scale;
    if (s > 2.2) return;   // 放大到这个程度纸边已经在屏幕外，投影纯属浪费
    const sp = shadowSprites();
    /* 尺寸用固定文档单位：光晕跟着纸一起缩放，放大时光自然变大、缩小收窄，
       比「屏幕上永远 26px」更接近真实打光。九宫格的角块因此永远是 58，
       不会出现缩小视图时角块大于素材、整张退化成拉伸（光晕被摊薄到看不见）。 */
    const pad = 34;
    nineSlice(ctx, sp.warm, rect.x - pad, rect.y - pad, rect.w + pad * 2, rect.h + pad * 2, 58);
    if (!leanShadow) {
      nineSlice(ctx, sp.dark, rect.x + 8, rect.y + 16, rect.w - 16, rect.h - 8, 58);
    }
  }

  /* 底图取图：两种来源统一成一个入口。
     - 老文档：bg.src 是 dataURL，走图片缓存（行为不变）
     - 新文档：bg.type === 'pdfpage'，只记「哪份 PDF 的第几页」，翻到才渲染
     wantW 是这一页在屏幕上大概需要多少像素宽，决定渲染档位。 */
  function bgSource(bg, docW, wantW, onReady) {
    if (!bg) return null;
    if (bg.type === 'pdfpage' && bg.pdf && IB.pdf) {
      return IB.pdf.get(bg.pdf, bg.n, wantW || (docW || 900) * R.view.scale * R.dpr);
    }
    if (bg.src) {
      const img = getImage(bg.src, onReady);
      return (img && img.complete && img.naturalWidth) ? img : null;
    }
    return null;
  }
  R.bgSource = bgSource;

  /* PDF 页还没渲染好时先铺的底：极淡的纸灰，一眼知道「这页在准备」，
     但绝不夺目——它不是错误提示，只是一个几百毫秒的过渡。 */
  function drawPending(ctx, rect) {
    ctx.save();
    ctx.fillStyle = 'rgba(126,110,92,0.055)';
    ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    ctx.restore();
  }

  function drawPaperBody(ctx, rect) {
    const s = R.view.scale;
    ctx.save();
    ctx.fillStyle = IB.doc.doc.paper.color || '#FFFDF7';
    ctx.fillRect(rect.x, rect.y, rect.w, rect.h);

    if (rect.page.bg) {
      /* 图是异步解码的：第一次画的时候它还是空的，画出来是一张白纸。
         加载完只 invalidate 不够——staticKey 没变，静态层不会重建，画面就一直白着。
         这里顺手把 stKey 清掉，逼它下一帧按「图已经在了」重铺一遍。 */
      const src = bgSource(rect.page.bg, rect.w, rect.w * s * R.dpr, function () { stKey = ''; R.invalidate(); });
      if (src) {
        try { ctx.drawImage(src, rect.x, rect.y, rect.w, rect.h); } catch (_) { }
      } else if (rect.page.bg.type === 'pdfpage') {
        drawPending(ctx, rect);
      }
    }
    drawTemplate(ctx, rect.page, rect);

    /* 纸边：一圈极细的暖灰线就够了，别再叠白色高光（那会让纸边发亮、发脆） */
    ctx.strokeStyle = 'rgba(70, 58, 45, 0.20)';
    ctx.lineWidth = 1 / s;
    ctx.strokeRect(rect.x + 0.5 / s, rect.y + 0.5 / s,
      Math.max(1, rect.w - 1 / s), Math.max(1, rect.h - 1 / s));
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
      const moved = { x: bb.x + rect.x, y: bb.y + rect.y, w: bb.w, h: bb.h };
      if (!U.bboxIntersects(viewRect, moved)) continue;
      ctx.save();
      ctx.translate(rect.x, rect.y);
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
        const moved = { x: bb.x + rect.x, y: bb.y + rect.y, w: bb.w, h: bb.h };
        if (!U.bboxIntersects(cull, moved)) continue;
      }
      ctx.save();
      ctx.translate(rect.x, rect.y);
      /* 「点哪听哪」点中的那一笔亮一下：一整页密密麻麻的字，
         光有声音没有落点，用户根本不知道刚才点的是哪一行 */
      if (IB.audio && IB.audio.flashStrokeOf && IB.audio.flashStrokeOf(st)) {
        ctx.shadowColor = 'rgba(224,179,124,.95)';
        ctx.shadowBlur = 16;
      }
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

  /* ---------------- 静态层：底色 + 光晕 + 纸张 + 模板 ----------------
     写字时视图一帧都没变，可这一层以前每次重绘都要重铺一遍：清屏、建径向渐变、
     给每张纸算 shadowBlur、再逐行画横线/格点。Retina 屏上这些加起来就是几十毫秒，
     抬笔那一下的顿感主要来自这里。现在把它烘成一张离屏位图，重绘只剩一次 drawImage。 */
  let stCanvas = null, stCtx = null, stKey = '';
  const dirtyInk = new Set();

  function staticKey() {
    const d = IB.doc.doc;
    if (!d) return '';
    const p = d.paper || {};
    let pages = '';
    for (let i = 0; i < d.pages.length; i++) {
      const pg = d.pages[i];
      /* 底图要连同「哪一张图」一起进 key：
         以前只记有没有 bg，换成另一张图（PDF 重排、Office 重新排版）key 不变，
         静态层就继续用上一张的白纸缓存，画面看着像没加载出来。 */
      /* PDF 页（新格式）没有 src，key 必须带上「哪份 PDF 的第几页」，
         否则翻页时底图不变、静态层不重建，看到的就是上一页的画面。 */
      const bg = pg.bg
        ? (pg.bg.type === 'pdfpage'
          ? ('p' + pg.bg.pdf + ':' + pg.bg.n)
          : (pg.bg.src ? ('1' + pg.bg.src.length + ':' + pg.bg.src.slice(30, 66)) : '0'))
        : '0';
      pages += (pg.template || '') + bg + (pg.tileW || 0) + '|';
    }
    return [base.width, base.height, R.view.scale, R.view.x, R.view.y,
      (d.settings && d.settings.bgColor) || '', p.color, p.template,
      p.spacing, p.lineColor, p.margin, p.showMargin, pages,
      (d.settings && d.settings.flow) || 'paged', colsNow(),
      (IB.ui && IB.ui.mode) || 'dark'].join('~');
  }

  /* 噪点贴图：只生成一次，之后作为 pattern 平铺。
     暗色大面积最容易出现「像塑料」的渐变断带，一点颗粒就能把它救回来。 */
  let _noisePat = null;
  function noisePattern() {
    if (_noisePat !== null) return _noisePat;
    const size = 256;
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const g = c.getContext('2d');
    const img = g.createImageData(size, size);
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const v = 128 + (Math.random() - 0.5) * 260;
      d[i] = d[i + 1] = d[i + 2] = v;
      d[i + 3] = 13;
    }
    g.putImageData(img, 0, 0);
    _noisePat = g.createPattern(c, 'repeat');
    return _noisePat;
  }

  /* 无限画布的「纸」：没有边界，模板按文档坐标一格一格铺到视口外，
     平移时线条跟着一起走，看上去就是一整张铺不到头的纸。 */
  function drawCanvasSheet(ctx, page, vr) {
    const p = IB.doc.doc.paper || {};
    const spacing = Math.max(18, p.spacing || 46);
    const color = p.lineColor || '#D8D2C4';
    const tpl = page.template || 'blank';
    if (tpl === 'blank') return;
    const dot = tpl === 'dot';
    const lines = tpl === 'line';
    ctx.save();
    ctx.beginPath();
    ctx.rect(vr.x - 2, vr.y - 2, vr.w + 4, vr.h + 4);
    ctx.clip();
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 1.1;
    const x0 = Math.floor(vr.x / spacing) * spacing;
    const y0 = Math.floor(vr.y / spacing) * spacing;
    if (dot) {
      const r = Math.max(0.9, spacing * 0.045);
      for (let y = y0; y < vr.y + vr.h + spacing; y += spacing) {
        for (let x = x0; x < vr.x + vr.w + spacing; x += spacing) {
          ctx.beginPath();
          ctx.arc(x, y, r, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
      return;
    }
    ctx.beginPath();
    for (let y = y0; y < vr.y + vr.h + spacing; y += spacing) {
      ctx.moveTo(Math.round(vr.x), Math.round(y) + 0.5);
      ctx.lineTo(Math.round(vr.x + vr.w), Math.round(y) + 0.5);
    }
    /* 单行本只画横线；方格以及其它「整页版式」的模板在无限画布上统一铺方格——
       康奈尔、错题本那些是靠页边界定位的，铺不到头，方格是唯一可能的等价物。 */
    if (!lines) {
      for (let x = x0; x < vr.x + vr.w + spacing; x += spacing) {
        ctx.moveTo(Math.round(x) + 0.5, Math.round(vr.y));
        ctx.lineTo(Math.round(x) + 0.5, Math.round(vr.y + vr.h));
      }
    }
    ctx.stroke();
    ctx.restore();
  }

  function noteRebuildCost(t0) {
    const now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const dt = now - t0;
    if (dt > 18) {
      if (++slowRebuild >= 3) leanShadow = true;
    } else if (dt < 10 && slowRebuild > 0) {
      slowRebuild--;
    }
  }

  /* 底色 + 噪点 + 暗角这三层跟视图无关（都铺满整块屏幕），
     却以前每次重建都要重新渐变、重新叠一遍噪点。烘成一张位图，重建时只剩一次 drawImage。 */
  let bgCv = null, bgKey = '';
  function backdrop(w, h, bg, withVignette) {
    const key = w + 'x' + h + '|' + bg + '|' + (withVignette ? 1 : 0);
    if (bgCv && bgKey === key) return bgCv;
    if (!bgCv) bgCv = document.createElement('canvas');
    bgCv.width = w; bgCv.height = h;
    const g = bgCv.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, w, h);
    g.fillStyle = bg;
    g.fillRect(0, 0, w, h);
    if (luminance(bg) < 0.45) {
      const grad = g.createRadialGradient(w / 2, h * 0.45, 0, w / 2, h * 0.45, Math.max(w, h) * 0.75);
      grad.addColorStop(0, 'rgba(126, 100, 68, 0.20)');
      grad.addColorStop(0.55, 'rgba(70, 56, 40, 0.07)');
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = grad;
      g.fillRect(0, 0, w, h);
      /* 一层极淡的噪点：暗色大面积最容易出现「像塑料」的渐变断带，
         铺一点颗粒之后整块底色立刻有了纸面/桌面般的颗粒感。 */
      const pat = noisePattern();
      if (pat) {
        g.save();
        g.globalAlpha = 0.5;
        g.fillStyle = pat;
        g.fillRect(0, 0, w, h);
        g.restore();
      }
    }
    if (withVignette) {
      const vg = g.createRadialGradient(w / 2, h * 0.5, Math.min(w, h) * 0.38,
        w / 2, h * 0.5, Math.max(w, h) * 0.78);
      vg.addColorStop(0, 'rgba(0, 0, 0, 0)');
      vg.addColorStop(1, 'rgba(0, 0, 0, 0.38)');
      g.fillStyle = vg;
      g.fillRect(0, 0, w, h);
    }
    bgKey = key;
    return bgCv;
  }

  function buildStatic() {
    const _t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    if (!stCanvas) { stCanvas = document.createElement('canvas'); stCtx = stCanvas.getContext('2d'); }
    if (stCanvas.width !== base.width || stCanvas.height !== base.height) {
      stCanvas.width = base.width; stCanvas.height = base.height;
    }
    const s = R.view.scale, dpr = R.dpr;
    const doc = IB.doc.doc;
    const rects = R.layout();
    const viewRect = R.visibleDocRect();
    stCtx.setTransform(1, 0, 0, 1, 0, 0);
    stCtx.clearRect(0, 0, stCanvas.width, stCanvas.height);
    const canvasMode = IB.doc.isCanvas && IB.doc.isCanvas();
    const bg = canvasMode
      ? (doc.paper.color || '#FFFDF7')
      : ((IB.ui && IB.ui.canvasBg) ? IB.ui.canvasBg() : ((doc.settings && doc.settings.bgColor) || '#1B1713'));
    /* 无限画布是整片纸，不需要暗角；分页模式给它一圈暗角，视线才收得回纸上 */
    stCtx.drawImage(backdrop(stCanvas.width, stCanvas.height, bg, !canvasMode), 0, 0);
    /* 四周一圈极淡暗角：视线自然收回纸上，画面不至于「白纸浮在一片均匀的黑」。
       无限画布是整片纸，不需要这层暗角，给了反而像一块被框住的纸。 */
    if (canvasMode) {
      stCtx.setTransform(s * dpr, 0, 0, s * dpr, R.view.x * dpr, R.view.y * dpr);
      const cpage = doc.pages[Math.min(IB.doc.pageIndex, doc.pages.length - 1)];
      /* 底图（PDF / 图片纸）：无限画布以前只铺网格，把 page.bg 整个漏掉了，
         从分页模式切过来、或者给画布设过底图的笔记，纸一直是空的。 */
      if (cpage && cpage.bg && (cpage.bg.src || cpage.bg.type === 'pdfpage')) {
        const src = bgSource(cpage.bg, cpage.w, cpage.w * s * R.dpr, function () { stKey = ''; R.invalidate(); });
        if (src) {
          try { stCtx.drawImage(src, 0, 0, cpage.w, cpage.h); } catch (_) { }
        } else if (cpage.bg.type === 'pdfpage') {
          drawPending(stCtx, { x: 0, y: 0, w: cpage.w, h: cpage.h });
        }
      }
      drawCanvasSheet(stCtx, cpage, viewRect);
      R.bgNow = bg;
      stKey = staticKey();
      return;
    }
    stCtx.setTransform(s * dpr, 0, 0, s * dpr, R.view.x * dpr, R.view.y * dpr);
    const shown = [];
    for (let i = 0; i < rects.length; i++) {
      const rect = rects[i];
      if (!U.bboxIntersects(viewRect, { x: rect.x, y: rect.y, w: rect.w, h: rect.h })) continue;
      shown.push(rect);
    }
    for (let i = 0; i < shown.length; i++) drawPaperShadow(stCtx, shown[i]);
    for (let i = 0; i < shown.length; i++) drawPaperBody(stCtx, shown[i]);
    R.bgNow = bg;
    stKey = staticKey();
    noteRebuildCost(_t0);
  }

  /* 一页在屏幕上的像素矩形（bctx 是 identity 时用） */
  function pageScreen(rect) {
    const s = R.view.scale, d = R.dpr;
    return {
      x: Math.floor((rect.x * s + R.view.x) * d) - 1,
      y: Math.floor((rect.y * s + R.view.y) * d) - 1,
      w: Math.ceil(rect.w * s * d) + 2,
      h: Math.ceil(rect.h * s * d) + 2
    };
  }

  /* 胶带：盖在笔迹之上的一块「可掀开的条」。手写自测的标准玩法——
     把答案盖住，自己默完之后点一下掀开对答案。 */
  function drawTapes(ctx, rects) {
    const s = R.view.scale;
    if (s <= 0) return;
    for (let i = 0; i < rects.length; i++) {
      const rect = rects[i];
      const tapes = rect.page.tapes;
      if (!tapes || !tapes.length) continue;
      ctx.save();
      if (!rect.canvas) {
        ctx.beginPath();
        ctx.rect(rect.x, rect.y, rect.w, rect.h);
        ctx.clip();
      }
      for (let j = 0; j < tapes.length; j++) {
        const t = tapes[j];
        if (t.hidden) continue;
        const x = rect.x + t.x, y = rect.y + t.y;
        // 底：暖一点的纸胶带色，边缘留一点毛边感（两条淡边线）
        ctx.fillStyle = 'rgba(226,199,154,0.96)';
        ctx.fillRect(x, y, t.w, t.h);
        ctx.fillStyle = 'rgba(255,250,235,0.55)';
        ctx.fillRect(x, y, t.w, Math.max(1, t.h * 0.16));
        ctx.fillStyle = 'rgba(150,116,74,0.18)';
        ctx.fillRect(x, y + t.h - Math.max(1, t.h * 0.14), t.w, Math.max(1, t.h * 0.14));
        ctx.strokeStyle = 'rgba(160,126,84,0.45)';
        ctx.lineWidth = 1 / s;
        ctx.strokeRect(x + 0.5 / s, y + 0.5 / s, t.w - 1 / s, t.h - 1 / s);
      }
      ctx.restore();
    }
  }
  R.drawTapes = drawTapes;

  /* 只画笔迹与文字（纸张已经躺在静态层里） */
  function paintInk(ctx, rects, viewRect) {
    const s = R.view.scale, dpr = R.dpr;
    if (!rects.length) return;
    const doc = IB.doc.doc;
    /* 图形与思维导图铺在笔迹下面：它们是「底稿」（框、卡片、导图节点），
       手写应该压在上面。胶带仍然在最顶上。 */
    if (IB.shapes) {
      for (let i = 0; i < rects.length; i++) IB.shapes.drawPage(ctx, rects[i], viewRect);
    }
    for (let li = 0; li < doc.layers.length; li++) {
      const layer = doc.layers[li];
      if (!layer.visible) continue;
      let any = false, needsIso = false;
      for (let i = 0; i < rects.length; i++) {
        const rect = rects[i];
        const arr = rect.page.ink[layer.id];
        const tx = (rect.page.texts || {})[layer.id];
        if ((arr && arr.length) || (tx && tx.length)) {
          any = true;
          if (layerNeedsIsolation(rect.page, layer)) needsIso = true;
        }
      }
      if (!any) continue;
      if (!needsIso) {
        ctx.save();
        if (layer.opacity != null && layer.opacity < 1) ctx.globalAlpha = layer.opacity;
        for (let i = 0; i < rects.length; i++) {
          drawStrokesOfPage(ctx, rects[i], layer, viewRect);
          drawTextsOfPage(ctx, rects[i], layer, viewRect);
        }
        ctx.restore();
        continue;
      }
      /* 隔离合成（荧光笔叠色 / 图层半透明 / 橡皮）：只在页矩形内做，
         不再整屏清一遍 scratch——那是原来最贵的一笔开销。 */
      const sc = ensureScratch();
      for (let i = 0; i < rects.length; i++) {
        const rect = rects[i];
        const arr = rect.page.ink[layer.id];
        const tx = (rect.page.texts || {})[layer.id];
        if (!((arr && arr.length) || (tx && tx.length))) continue;
        /* 无限画布没有页边界，隔离层直接用整块画布 */
        const ps = rect.canvas
          ? { x: 0, y: 0, w: base.width, h: base.height }
          : pageScreen(rect);
        if (ps.w <= 0 || ps.h <= 0) continue;
        sc.setTransform(1, 0, 0, 1, 0, 0);
        sc.clearRect(ps.x, ps.y, ps.w, ps.h);
        sc.setTransform(s * dpr, 0, 0, s * dpr, R.view.x * dpr, R.view.y * dpr);
        sc.save();
        sc.beginPath();
        if (rect.canvas) sc.rect(viewRect.x - 2, viewRect.y - 2, viewRect.w + 4, viewRect.h + 4);
        else sc.rect(rect.x, rect.y, rect.w, rect.h);
        sc.clip();
        drawStrokesOfPage(sc, rect, layer, viewRect);
        drawTextsOfPage(sc, rect, layer, viewRect);
        sc.restore();
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalAlpha = layer.opacity == null ? 1 : layer.opacity;
        ctx.drawImage(scratch, ps.x, ps.y, ps.w, ps.h, ps.x, ps.y, ps.w, ps.h);
        ctx.restore();
      }
    }
    drawTapes(ctx, rects);
  }

  function paintAll(rects, viewRect) {
    bctx.setTransform(R.view.scale * R.dpr, 0, 0, R.view.scale * R.dpr, R.view.x * R.dpr, R.view.y * R.dpr);
    paintInk(bctx, rects, viewRect);
  }

  /* 全量重绘：贴一次静态层 + 画所有可见页的笔迹 */
  /* 翻页之后，把不再需要的那几页 PDF 位图放掉。
     位图是原生内存，不进 JS 堆，V8 的 GC 看不见也不会替我们收；
     一本几百页的 PDF 翻一会儿，缓存里能同时躺着好几份的页。 */
  let _trimTimer = 0, _trimPage = -1;

  /* 眼下就在屏幕上的 PDF 页。这些位图一个字都不能丢：
     双页模式一次有两页在屏，只保 pageIndex 那一页会把另一页放掉，
     那页立刻变占位、重排、再回来，两页来回交替重建，就是「一页闪到另一页」。 */
  function pdfPinKeys() {
    const out = [];
    if (!IB.pdf || !IB.doc.doc) return out;
    const rects = R.pageRects.length ? R.pageRects : R.layout();
    if (!rects.length) return out;
    const vr = R.visibleDocRect();
    const pad = 80 / Math.max(0.05, R.view.scale);   // 视口外一点也算，滚动时不用等重建
    function addPage(pg) {
      if (!pg) return;
      const bg = pg.bg;
      if (bg && bg.type === 'pdfpage' && bg.pdf) out.push(bg.pdf + '|' + bg.n + '|');
      const sh = pg.shapes || [];
      for (let k = 0; k < sh.length; k++) {
        const s = sh[k];
        if (s && s.pdf) out.push(s.pdf + '|' + s.n + '|');
      }
    }
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      if (!r || !r.page) continue;
      if (r.canvas) { addPage(r.page); continue; }
      const hitX = r.x < vr.x + vr.w + pad && r.x + r.w > vr.x - pad;
      const hitY = r.y < vr.y + vr.h + pad && r.y + r.h > vr.y - pad;
      if (hitX && hitY) addPage(r.page);
    }
    /* 同页可能被 bg 和 shapes 各加一次，去重省点比较 */
    return out.filter(function (k, i) { return out.indexOf(k) === i; });
  }
  R.pdfPinKeys = pdfPinKeys;

  function schedulePdfTrim() {
    const pi = IB.doc.pageIndex;
    if (pi === _trimPage) return;
    _trimPage = pi;
    if (_trimTimer) clearTimeout(_trimTimer);
    _trimTimer = setTimeout(function () {
      _trimTimer = 0;
      try {
        if (!IB.pdf || !IB.pdf.cacheStats || !IB.pdf.trim) return;
        const st = IB.pdf.cacheStats();
        if (!st.entries || st.mb < 20) return;    // 本来就不大，别白折腾
        const keep = pdfPinKeys();
        if (!keep.length) return;
        /* silent：放掉的都是屏外的页，没必要为它把整层静态层拆了重铺，
           那一下重铺就是肉眼看到的「闪」。 */
        IB.pdf.trim(keep, { silent: true });
      } catch (_) { }
    }, 2500);
  }

  R.renderBaseNow = function () {
    if (!IB.doc.doc) return;
    try { IB.pdf && IB.pdf.pin && IB.pdf.pin(pdfPinKeys()); } catch (_) { }
    try { schedulePdfTrim(); } catch (_) { }
    const t0 = U.now();
    if (!stCanvas || staticKey() !== stKey) buildStatic();
    const rects = R.layout();
    const viewRect = R.visibleDocRect();
    bctx.setTransform(1, 0, 0, 1, 0, 0);
    bctx.drawImage(stCanvas, 0, 0);
    paintAll(rects, viewRect);
    dirtyInk.clear();
    R.frameMs = U.now() - t0;
    lastFullMs = lastFullMs ? lastFullMs * 0.6 + R.frameMs * 0.4 : R.frameMs;
    dirtyBase = false;
    previewDirty = false;
    grabSnap();                 // 这一帧是清楚的，留作下次拖动的底板
  };

  /* PDF 页渲染好了：静态层里的底图变了，必须整层重铺一次（stKey 一起清掉） */
  R.pdfArrived = function () {
    stKey = '';
    R.invalidate();
  };

  R.invalidateInk = function (idx) {
    if (idx == null) { dirtyBase = true; return; }
    /* 无限画布的笔迹没有页边界，页级局部重绘切不出干净的矩形，直接全量 */
    if (IB.doc.isCanvas && IB.doc.isCanvas()) { dirtyBase = true; return; }
    dirtyInk.add(idx);
  };

  /* 页级局部重绘：把这页的「纸」从静态层贴回来，再画这页的笔迹。
     荧光笔 / 橡皮 / 半透明图层提交时走这里，代替整屏重绘。 */
  R.paintDirtyInk = function () {
    if (!IB.doc.doc || !dirtyInk.size) return;
    if (IB.doc.isCanvas && IB.doc.isCanvas()) { dirtyInk.clear(); dirtyBase = true; return; }
    const t0 = U.now();
    if (!stCanvas || staticKey() !== stKey) buildStatic();
    const rects = R.layout();
    const viewRect = R.visibleDocRect();
    const list = [];
    dirtyInk.forEach(function (idx) { if (rects[idx]) list.push(rects[idx]); });
    dirtyInk.clear();
    if (!list.length) return;
    let hit = false;
    for (let i = 0; i < list.length; i++) {
      const ps = pageScreen(list[i]);
      if (ps.w <= 0 || ps.h <= 0) continue;
      hit = true;
      bctx.setTransform(1, 0, 0, 1, 0, 0);
      bctx.drawImage(stCanvas, ps.x, ps.y, ps.w, ps.h, ps.x, ps.y, ps.w, ps.h);
    }
    if (!hit) return;
    bctx.setTransform(R.view.scale * R.dpr, 0, 0, R.view.scale * R.dpr, R.view.x * R.dpr, R.view.y * R.dpr);
    bctx.save();
    bctx.beginPath();
    for (let i = 0; i < list.length; i++) bctx.rect(list[i].x, list[i].y, list[i].w, list[i].h);
    bctx.clip();
    paintInk(bctx, list, viewRect);
    bctx.restore();
    R.inkMs = U.now() - t0;
  };

  /* 局部重绘一块文档区域（拖动图形/图片、缩放图片时用）：
     只把这块的纸贴回来、重画这一页的内容，不再整屏重铺。 */
  R.repaintRect = function (idx, box) {
    if (!IB.doc.doc || !box) return false;
    if (IB.doc.isCanvas && IB.doc.isCanvas()) { R.invalidate(); return false; }
    const rects = R.pageRects.length ? R.pageRects : R.layout();
    const rect = rects[idx];
    if (!rect) { R.invalidate(); return false; }
    if (!stCanvas || staticKey() !== stKey) buildStatic();
    const s = R.view.scale, d = R.dpr;
    const x = Math.floor((box.x * s + R.view.x) * d) - 1;
    const y = Math.floor((box.y * s + R.view.y) * d) - 1;
    const w = Math.ceil(box.w * s * d) + 2;
    const h = Math.ceil(box.h * s * d) + 2;
    if (w <= 1 || h <= 1) return false;
    bctx.setTransform(1, 0, 0, 1, 0, 0);
    bctx.save();
    bctx.beginPath();
    bctx.rect(x, y, w, h);
    bctx.clip();
    bctx.drawImage(stCanvas, x, y, w, h, x, y, w, h);
    bctx.restore();
    bctx.setTransform(s * d, 0, 0, s * d, R.view.x * d, R.view.y * d);
    bctx.save();
    bctx.beginPath();
    bctx.rect(box.x, box.y, box.w, box.h);
    bctx.clip();
    paintInk(bctx, [rect], R.visibleDocRect());
    bctx.restore();
    return true;
  };

  /* ---------------- live 渲染 ---------------- */
  /* 实时层：优先「增量追加」——只把新增的那几段画上去，不清屏、不重建整条笔划。
     只有换笔/换视图/荧光笔/套索/橡皮预览时才整层重绘。 */
  /* liveN = 已经画到 live.points 的哪个下标（含）。以前错记成点数，
     导致每帧增量循环 `i = liveN+1 .. n-1` 一次都不执行 —— 写的时候只剩落笔那一下，
     抬笔才整条出现，看起来就是「笔画闪一下没了」+「虚线/碎点」。 */
  let liveSeq = -1, liveN = -1, liveVk = '';
  let holdLive = false;   // 这一笔还没画进 base，先别清 live，避免中间出现空帧
  let liveBox = null;     // 上一帧 live 层实际占用的屏幕像素区域（脏区清除用）

  function clipBox(b, W, H) {
    if (!b) return null;
    const x0 = Math.max(0, Math.floor(b.x)), y0 = Math.max(0, Math.floor(b.y));
    const x1 = Math.min(W, Math.ceil(b.x + b.w)), y1 = Math.min(H, Math.ceil(b.y + b.h));
    if (x1 <= x0 || y1 <= y0) return null;
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  /* tools 报上来的是文档坐标，换成屏幕像素矩形 */
  function liveScreenBox(t) {
    const box = t.overlayBox ? t.overlayBox() : null;
    if (!box) return null;
    const s = R.view.scale, d = R.dpr, pad = 2;
    return clipBox({
      x: (box.x * s + R.view.x) * d - pad,
      y: (box.y * s + R.view.y) * d - pad,
      w: box.w * s * d + pad * 2,
      h: box.h * s * d + pad * 2
    }, live.width, live.height);
  }

  function unionBox(a, b) {
    if (!a) return b; if (!b) return a;
    const x0 = Math.min(a.x, b.x), y0 = Math.min(a.y, b.y);
    const x1 = Math.max(a.x + a.w, b.x + b.w), y1 = Math.max(a.y + a.h, b.y + b.h);
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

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
      liveBox = liveScreenBox(t);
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
    const cur = liveScreenBox(t);
    lctx.setTransform(1, 0, 0, 1, 0, 0);
    if (vk === liveVk && liveBox) {
      /* 视图没变：只清「上一帧画过」∪「这一帧要画」的并集。
         悬停移动光标、荧光笔整条重画都走这里，不再整屏 clearRect。 */
      const u = unionBox(liveBox, cur);
      if (u) lctx.clearRect(u.x, u.y, u.w, u.h);
    } else {
      lctx.clearRect(0, 0, live.width, live.height);
    }
    lctx.setTransform(s * dpr, 0, 0, s * dpr, R.view.x * dpr, R.view.y * dpr);
    if (t.drawOverlay) t.drawOverlay(lctx, s);
    liveBox = cur;
    liveSeq = snap ? snap.seq : -1;
    liveN = snap ? snap.n - 1 : -1;
    liveVk = vk;
    dirtyLive = false;
    R.liveMs = U.now() - t0;
    if (R.liveMs > (R.liveMaxMs || 0)) R.liveMaxMs = R.liveMs;
    if (t.onLiveFrame) t.onLiveFrame();
  };

  R.invalidate = function () { dirtyBase = true; dirtyInk.clear(); };
  R.invalidateLive = function () { dirtyLive = true; };

  /* 清空 live 层并把增量状态归零（下一帧会整层重画一次 overlay） */
  function clearLiveLayer() {
    if (!lctx) return;
    lctx.setTransform(1, 0, 0, 1, 0, 0);
    lctx.clearRect(0, 0, live.width, live.height);
    liveSeq = -1; liveN = -1; liveVk = '';
    liveBox = null;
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
    } else if (previewDirty) {
      /* 平移/缩放中的轻量帧：把上一帧整块拉过去，不做任何内容重绘 */
      drawPreview();
    } else if (dirtyInk.size) {
      /* 只有某几页的笔迹变了（荧光笔 / 橡皮这类的隔离合成）：局部贴回 + 局部重画。
         以前这里走的是整屏重绘，一页笔记写一行荧光笔就要重铺整个窗口。 */
      R.paintDirtyInk();
      if (holdLive) { holdLive = false; clearLiveLayer(); }
    } else if (holdLive) {
      holdLive = false; clearLiveLayer();   // 兜底：别让旧笔迹粘在 live 上
    }
    if (dirtyLive) R.renderLiveNow();
    /* PDF 文字层：位置随时在变，但只在换页/换 PDF 时才重建 DOM。
       放在这里是因为它是屏幕坐标，跟缩放平移同一拍，晚一帧就会看到文字高亮错位。 */
    if (IB.pdftext && IB.pdftext.isActive()) IB.pdftext.sync();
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
    if (iso || !rect || !strokes.length) {
      /* 隔离合成走「只重画这一页」，不再整屏重绘；没有页信息时才退回全量。 */
      if (rect && strokes.length) R.invalidateInk(pageIdx); else R.invalidate();
      R.invalidateLive();
      return false;
    }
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
    if (page.bg) {
      /* wantW 用「输出像素宽」：导出 2x 就要 2 倍宽的位图，拿屏幕上那份画会糊 */
      const src = bgSource(page.bg, page.w, page.w * s, null);
      if (src) { try { ctx.drawImage(src, 0, 0, page.w, page.h); } catch (_) { } }
    }
    drawTemplate(ctx, page, { x: 0, y: 0, w: page.w, h: page.h, page: page });
    if (IB.shapes) IB.shapes.drawPageFlat(ctx, page);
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

  /* 只渲染纸上的一段（平铺模式导出时按纸宽切片用）。
     模板线始终按"整条长卷"的尺度铺，所以相邻两页切出来的行线能接得上。 */
  R.renderRegionCanvas = function (idx, x0, w, scale, y0, hgt) {
    const doc = IB.doc.doc;
    const page = doc.pages[idx];
    const s = scale || 2;
    y0 = y0 || 0;
    const full = IB.doc.pageWidth(page);
    const hh = hgt || page.h;
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * s));
    c.height = Math.max(1, Math.round(hh * s));
    const ctx = c.getContext('2d');
    ctx.fillStyle = doc.paper.color || '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.setTransform(s, 0, 0, s, -x0 * s, -y0 * s);
    if (page.bg && x0 < page.w) {
      const src = bgSource(page.bg, page.w, page.w * s, null);
      if (src) { try { ctx.drawImage(src, 0, 0, page.w, page.h); } catch (_) { } }
    }
    /* 无限画布：纸没有边界，模板按整片铺 */
    if (IB.doc.isCanvas && IB.doc.isCanvas()) {
      drawCanvasSheet(ctx, page, { x: x0, y: y0, w: w, h: hh });
    } else {
      drawTemplate(ctx, page, { x: 0, y: 0, w: full, h: page.h, page: page });
    }
    if (IB.shapes) IB.shapes.drawPageFlat(ctx, page);
    for (let li = 0; li < doc.layers.length; li++) {
      const layer = doc.layers[li];
      if (!layer.visible) continue;
      const sc = document.createElement('canvas');
      sc.width = c.width; sc.height = c.height;
      const sx = sc.getContext('2d');
      sx.setTransform(s, 0, 0, s, -x0 * s, -y0 * s);
      const arr = page.ink[layer.id] || [];
      for (let i = 0; i < arr.length; i++) ink.draw(sx, arr[i]);
      const txArr = (page.texts || {})[layer.id] || [];
      for (let i = 0; i < txArr.length; i++) if (txArr[i] && txArr[i].text) IB.text.draw(sx, txArr[i]);
      /* 这里以前是 ctx.drawImage(sc, 0, 0, w, hh)：ctx 已经平移过 -x0*s，
         再按文档坐标贴一次，等于把偏移量算了两次，整层内容被推到画布外面。
         局部导出（切长图、卡片截图）里文字/笔迹因此「凭空消失」。
         按像素 1:1 贴回去才不会重复变换。 */
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = layer.opacity == null ? 1 : layer.opacity;
      ctx.drawImage(sc, 0, 0);
      ctx.restore();
    }
    return c;
  };

  /* 一条长卷上"内容写到哪儿了"——导出时按这个决定要切几张，不导出整片空白 */
  R.contentRight = function (page) {
    let r = page.w * 0.6;
    const inkMap = page.ink || {};
    Object.keys(inkMap).forEach(function (lid) {
      (inkMap[lid] || []).forEach(function (st) {
        if (st.bbox) { r = Math.max(r, st.bbox.x + st.bbox.w); return; }
        // 还没算包围盒的笔迹（刚导入/刚写完的）就按点逐个看，别漏掉最右边那一笔
        const pts = st.points || [];
        for (let i = 0; i < pts.length; i++) if (pts[i].x > r) r = pts[i].x;
      });
    });
    const txMap = page.texts || {};
    Object.keys(txMap).forEach(function (lid) {
      (txMap[lid] || []).forEach(function (t) {
        if (t && t.text) r = Math.max(r, (t.x || 0) + (t.w || 0));
      });
    });
    (page.shapes || []).forEach(function (sh) {
      if (sh.w != null && sh.x != null) r = Math.max(r, sh.x + sh.w);
      if (sh.cx != null && sh.w != null) r = Math.max(r, sh.cx + sh.w / 2);
    });
    (page.minds || []).forEach(function (md) {
      (md.nodes || []).forEach(function (n) {
        const bx = (md.x || 0) + (n.x || 0) + (n.w || 0);
        if (bx > r) r = bx;
      });
    });
    (page.tapes || []).forEach(function (t) { r = Math.max(r, (t.x || 0) + (t.w || 0)); });
    return r;
  };

  /* 缩略图专用：复用两块离屏 canvas，不再每页每层都新建一个
     （原来 renderPageCanvas 里每个图层都 document.createElement('canvas')，
       60 页 × 2~3 层就是一百多个画布，GC 压力全堆在滚动列表的时候）。
     返回的 canvas 是复用的，调用方必须立刻用完（toDataURL 是同步的，够用）。 */
  let _thumbMain = null;
  let _thumbScratch = null;
  function reuseCanvas(ref, w, h) {
    let c = ref.c;
    if (!c) c = ref.c = document.createElement('canvas');
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    return c;
  }
  function paintLayerOnto(ctx, page, layer, s) {
    const arr = page.ink[layer.id] || [];
    for (let i = 0; i < arr.length; i++) ink.draw(ctx, arr[i]);
    const txArr = (page.texts || {})[layer.id] || [];
    for (let i = 0; i < txArr.length; i++) if (txArr[i] && txArr[i].text) IB.text.draw(ctx, txArr[i]);
  }
  R.renderThumbCanvas = function (idx, scale) {
    const doc = IB.doc.doc;
    const page = doc && doc.pages[idx];
    if (!page) return null;
    const s = scale || 0.2;
    const W = Math.max(2, Math.round(page.w * s));
    const H = Math.max(2, Math.round(page.h * s));
    _thumbMain = _thumbMain || {};
    _thumbScratch = _thumbScratch || {};
    const c = reuseCanvas(_thumbMain, W, H);
    const ctx = c.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = doc.paper.color || '#fff';
    ctx.fillRect(0, 0, W, H);
    ctx.setTransform(s, 0, 0, s, 0, 0);
    if (page.bg) {
      /* 缩略图只「读」缓存，绝不触发渲染：页面条一次列几十页，
         真去排队渲染的话，打开面板就等于把整本 PDF 烤一遍。 */
      let src = null;
      if (page.bg.type === 'pdfpage' && IB.pdf && IB.pdf.peek) {
        src = IB.pdf.peek(page.bg.pdf, page.bg.n);
      } else if (page.bg.src) {
        const img = getImage(page.bg.src);
        src = (img && img.complete) ? img : null;
      }
      if (src) { try { ctx.drawImage(src, 0, 0, page.w, page.h); } catch (_) { } }
      else if (page.bg.type === 'pdfpage') {
        ctx.fillStyle = 'rgba(126,110,92,0.07)';
        ctx.fillRect(0, 0, page.w, page.h);
      }
    }
    drawTemplate(ctx, page, { x: 0, y: 0, w: page.w, h: page.h, page: page });
    if (IB.shapes) IB.shapes.drawPageFlat(ctx, page);

    const layers = [];
    for (let li = 0; li < doc.layers.length; li++) if (doc.layers[li].visible) layers.push(doc.layers[li]);
    if (!layers.length) return c;
    const solo = layers.length === 1 && (layers[0].opacity == null || layers[0].opacity === 1);
    if (solo) {
      /* 只有一层且不透明：直接画，连中间画布都省了 */
      paintLayerOnto(ctx, page, layers[0], s);
      return c;
    }
    const sc = reuseCanvas(_thumbScratch, W, H);
    const sx = sc.getContext('2d');
    for (let i = 0; i < layers.length; i++) {
      const layer = layers[i];
      sx.setTransform(1, 0, 0, 1, 0, 0);
      sx.clearRect(0, 0, W, H);
      sx.setTransform(s, 0, 0, s, 0, 0);
      paintLayerOnto(sx, page, layer, s);
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = layer.opacity == null ? 1 : layer.opacity;
      ctx.drawImage(sc, 0, 0, W, H);
      ctx.restore();
    }
    return c;
  };

  /* 导出当前页为 PNG dataURL（给定缩放） */
  R.exportPagePNG = function (idx, scale) {
    const page = IB.doc.doc.pages[idx];
    const s = scale || 2;
    /* 平铺模式下"当前页"就是一条长卷：PNG 直接导整条（不是只导首段），
       但设备像素数得压一下，几万像素宽的画布会把内存吃光 */
    if (page && IB.doc.isCanvas && IB.doc.isCanvas()) {
      const bb = R.contentBBox(page) || { x: 0, y: 0, w: page.w, h: page.h };
      const pad = 60;
      const x0 = bb.x - pad, y0 = bb.y - pad;
      const w = bb.w + pad * 2, hgt = bb.h + pad * 2;
      let sc = s;
      const MAXPX = 9000;
      const k = Math.min(MAXPX / w, MAXPX / hgt);
      if (k < sc) sc = k;
      return R.renderRegionCanvas(idx, x0, w, sc, y0, hgt).toDataURL('image/png');
    }
    return R.renderPageCanvas(idx, s).toDataURL('image/png');
  };
})(window.IB);