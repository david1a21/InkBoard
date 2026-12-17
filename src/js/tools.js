/* InkBoard - tools.js
 * 数位板输入层 + 工具状态机。
 *
 * 设计要点
 * 1) 笔事件优先走 pointerrawupdate（Chrome 下与硬件事件几乎同步），再降级到 pointermove。
 * 2) 每次采样立刻同步重绘 live 画布，不等 rAF，把「笔到像」压到一帧以内。
 * 3) 压感统一量化成 2048 级后再交给宽度函数，保证 2048 级压感不丢精度。
 * 4) 慢写保笔锋（滤波系数大），快写去抖（滤波系数小）。
 */
window.IB = window.IB || {};
(function (IB) {
  'use strict';
  const U = IB.util;
  const ink = IB.ink;

  const T = (IB.tools = {
    tool: 'pen',
    stage: null,
    hover: null,
    latency: 0,
    latencyAvg: 0,
    penSeen: false,
    lastPressure: 0
  });

  let stage, stageRect = null;
  let pointerId = null;
  let mode = null;               // 'draw' | 'erase' | 'lasso' | 'pan' | 'move' | 'scale'
  let live = null;               // 正在写的笔划
  let smoother = null;
  let lastDoc = null, lastT = 0, strokeStart = 0;
  let lastRawPt = null;      // 最后一个原始采样点：收笔时把笔迹补到真实落点
  // 笔迹统一存「页面局部坐标」（与 render 的 translate(0, rect.y) 一致）。
  // gesturePageY = 这一笔落在哪一页（该页在文档里的 y 原点）；overlayPageY = 光标所在页。
  let gesturePageX = 0, gesturePageY = 0, overlayPageX = 0, overlayPageY = 0;
  let spaceDown = false, tempTool = null;
  /* sideTemp：这次按下是「笔侧键临时切成某个工具」，抬笔就要还原。
     以前侧键把 tempTool 设成橡皮之后就再也没还回去，按一次就永久变成橡皮了。 */
  let sideTemp = false;
  const SIDE_TEMP = { eraser: 1, lasso: 1, highlighter: 1 };
  let panState = null;
  let eraseState = null;
  let lasso = null;
  let selection = null;
  let dragState = null;
  let touches = new Map();
  let pinch = null;
  let latSamples = [];
  let lastRawAt = 0;
  let mindTap = null;   // 思维导图「双击」的第一下

  /* 指针捕获在合成事件 / 部分环境下会抛异常，这里统一兜底 */
  function capture(e) {
    try { stage.setPointerCapture && stage.setPointerCapture(e.pointerId); } catch (_) { }
  }

  /* ---------------- 初始化 ---------------- */
  T.init = function (el) {
    stage = el;
    T.stage = el;
    stage.addEventListener('pointerdown', onDown, { passive: false });
    stage.addEventListener('pointermove', onMove, { passive: false });
    stage.addEventListener('pointerup', onUp, { passive: false });
    stage.addEventListener('pointercancel', onUp, { passive: false });
    stage.addEventListener('pointerleave', onLeave);
    /* 右键：点到图形 / 导图节点就弹菜单，点空白什么都不做 */
    /* 画布之外的空白（顶部空白、资料栏边角）右键也要有菜单，
       不然用户以为右键整个失效了 */
    document.addEventListener('contextmenu', function (e) {
      if (!IB.shapes || !IB.ui || !IB.ui.openCtxMenu) return;
      const t = e.target;
      if (t && t.closest && t.closest('#board, #stage, #pageStrip, #toolbar, #panel, .modal, .popover, .ctx-menu, input, textarea, select')) return;
      e.preventDefault();
      const pt = docPos(e);
      IB.ui.openCtxMenu(e.clientX, e.clientY, 'blank', { pageIdx: IB.doc.pageIndex, x: pt.x, y: pt.y });
    }, { capture: false });

    stage.addEventListener('contextmenu', function (e) {
      e.preventDefault();
      if (!IB.shapes || !IB.ui || !IB.ui.openCtxMenu) return;
      const hp = pageYAt(e);
      const pt = docPos(e, hp);
      const idx = hp ? hp.index : IB.doc.pageIndex;
      const page = IB.doc.page(idx);
      const hit = page ? IB.shapes.hitAt(page, pt) : null;
      if (hit && hit.type === 'node') IB.ui.openCtxMenu(e.clientX, e.clientY, 'mind', hit);
      else if (hit && (hit.type === 'collapse') && hit.node) IB.ui.openCtxMenu(e.clientX, e.clientY, 'mind', hit);
      else if (hit && hit.type === 'shape') {
        const sk = hit.shape && hit.shape.kind;
        IB.ui.openCtxMenu(e.clientX, e.clientY, sk === 'image' ? 'image' : (sk === 'video' ? 'video' : 'shape'), hit);
      } else {
        /* 点空白也给一个菜单：贴图、撤销、新建页这些不用再去翻顶栏 */
        IB.ui.openCtxMenu(e.clientX, e.clientY, 'blank', { pageIdx: idx, x: pt.x, y: pt.y });
      }
    });
    if ('onpointerrawupdate' in window) {
      stage.addEventListener('pointerrawupdate', onRaw, { passive: true });
      T.rawSupported = true;
    }
    stage.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('resize', function () { stageRect = null; });
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
  };

  function rect() {
    if (!stageRect) stageRect = stage.getBoundingClientRect();
    return stageRect;
  }
  T.refreshRect = function () { stageRect = null; };
  /* 翻页 / 切页后让 overlay 立刻对齐到当前页 */
  T.syncPage = function () {
    const r = activeRect();
    gesturePageX = r.x; gesturePageY = r.y;
    overlayPageX = gesturePageX; overlayPageY = gesturePageY;
    T.hover = null;
    IB.render.invalidateLive();
  };

  /* 指针位置 → 画布内 css 坐标 */
  function cssPos(e) {
    const r = rect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  /* 光标所在页（页面原点的 doc y）；不在任何页上返回 null。
     无限画布只有一块纸，而且这块纸没有边——整块屏幕（连滚出屏幕外的地方）
     都算在画布里，所以永远返回当前这张。 */
  function pageYAt(e) {
    if (IB.doc.isCanvas && IB.doc.isCanvas()) {
      const rects = IB.render.pageRects.length ? IB.render.pageRects : IB.render.layout();
      const r = rects[IB.doc.pageIndex] || rects[0];
      if (r) return r;
    }
    const c = cssPos(e);
    const d = IB.render.screenToDoc(c.x, c.y);
    return IB.render.pageRectAtPoint ? IB.render.pageRectAtPoint(d.x, d.y) : IB.render.pageRectAt(d.y);
  }

  function activeRect() {
    const rects = IB.render.pageRects.length ? IB.render.pageRects : IB.render.layout();
    const r = rects[IB.doc.pageIndex];
    return r || { x: 0, y: 0, w: 0, h: 0, index: IB.doc.pageIndex };
  }

  /* 页面局部坐标（笔迹、文字、命中测试全用这一套） */
  /* pageRect：这一笔落在哪一页（含 x/y 原点）。并排时两页的 x 不同，
     所以不能只减 y —— 否则写在右页的字会跑到左页去。 */
  function docPos(e, pageRect) {
    const c = cssPos(e);
    const d = IB.render.screenToDoc(c.x, c.y);
    const ox = pageRect ? pageRect.x : gesturePageX;
    const oy = pageRect ? pageRect.y : gesturePageY;
    return { x: d.x - ox, y: d.y - oy };
  }

  /* 这一笔的压感可信吗。
     以前只认 pointerType === 'pen'：有些数位板（部分 Wacom / 国产板在特定驱动下）
     在 Chromium 里被报成 'mouse'，pressure 仍然是真实的 0~1。
     结果就是「试笔板上压感范围明明在变，写出来的线却一根粗细」——
     因为这里直接返回了 0.5，整条笔迹的 p 全被抹平成中点。
     现在多认一种情况：pressure 不在 0.5 上、也不在两端，就当成真压感。 */
  /* Tauri 壳（目前只有 macOS）会把数位板压力从原生 NSEvent 推过来，挂在
     window.__inkboardNativePressure 上；Electron 里这个对象不存在，完全走原逻辑。 */
  function nativePressureState() {
    const s = window.__inkboardNativePressure;
    if (!s || !s.available) return null;
    return s;
  }
  function nativePressureFresh(s) {
    return !!(s && s.t && (Date.now() - s.t) <= 150);
  }
  function realPressure(e) {
    const native = nativePressureState();
    if (native && e.pointerType !== 'touch' && (nativePressureFresh(native) || native.pen)) {
      const nv = nativePressureFresh(native) ? native.value : 0.5;
      if (typeof nv === 'number' && isFinite(nv)) {
        const clamped = Math.max(0, Math.min(1, nv));
        return clamped === 0 ? 0.25 : Math.round(clamped * 2048) / 2048;
      }
    }
    const p = e.pressure;
    if (p == null) return 0.5;
    if (e.pointerType === 'pen' || e.pointerType === undefined) {
      return p === 0 ? 0.25 : Math.round(p * 2048) / 2048;
    }
    /* 触摸屏的手指压力恒在 0.55 上下、而且不随力度变，不能当成压感；
       真正的主动笔会报 'pen'，走上面的分支。 */
    if (e.pointerType === 'touch') return 0.5;
    if (p > 0 && p < 1 && Math.abs(p - 0.5) > 0.08) return Math.round(p * 2048) / 2048;
    return 0.5;
  }
  function hasRealPressure(e) {
    if (e.pointerType === 'touch') return false;
    const native = nativePressureState();
    if (native && (nativePressureFresh(native) || native.pen)) return true;
    const p = e.pressure;
    if (p == null) return false;
    if (e.pointerType === 'pen' || e.pointerType === undefined) return true;
    if (e.pointerType === 'touch') return false;
    return p > 0 && p < 1 && Math.abs(p - 0.5) > 0.08;
  }

  /* 「这台机器上的笔是笔」这件事要记住。
     有的驱动把笔报成 mouse，落笔第一个事件的压力又常常正好是 0.5，
     于是每一笔都要写到一半才认出「这是支笔」——中途换宽度模型，
     看起来就是字一抽一抽的。认出一次就记住，之后每一笔从第一个点就按笔来画。 */
  const PEN_KEY = 'inkboard.devicePen';
  let devicePen = null;
  function penDevice() {
    if (devicePen !== null) return devicePen;
    try { devicePen = localStorage.getItem(PEN_KEY) === '1'; } catch (_) { devicePen = false; }
    return devicePen;
  }
  function markPenDevice() {
    if (devicePen === true) return;
    devicePen = true;
    try { localStorage.setItem(PEN_KEY, '1'); } catch (_) { }
  }
  T.isPenDevice = penDevice;
  T.resetPenDevice = function () {
    devicePen = false;
    try { localStorage.removeItem(PEN_KEY); } catch (_) { }
  };

  function pressureOf(e) { return realPressure(e); }
  T.hasRealPressure = hasRealPressure;
  T.realPressure = realPressure;

  /* ---------------- 工具选择 ---------------- */
  /* 只要工具的 brush 字段能落到 BRUSH 表里，就是「落笔写字」类工具 */
  const INK_TOOLS = { pen: 1, fineliner: 1, pencil: 1, brushpen: 1, marker: 1, highlighter: 1 };
  T.isInkTool = function (name) { return !!INK_TOOLS[name]; };
  T.INK_TOOLS = ['pen', 'fineliner', 'pencil', 'brushpen', 'marker', 'highlighter'];

  T.setTool = function (name) {
    if (name && IB.ui && IB.ui.commitTextEditor) IB.ui.commitTextEditor();
    if (T.tool === name) return;
    T.tool = name;
    if (INK_TOOLS[name] && IB.doc.doc) IB.doc.doc.settings.brush = name;
    if (name !== 'lasso') clearSelection();
    stage && (stage.style.cursor = baseCursor());
    if (IB.pdftext) IB.pdftext.setActive(T.effectiveTool() === 'hand');
    IB.ui && IB.ui.syncToolUI && IB.ui.syncToolUI();
    IB.render.invalidateLive();
  };

  T.toggleTempTool = function (name) {
    tempTool = tempTool === name ? null : name;
    IB.ui && IB.ui.syncToolUI && IB.ui.syncToolUI();
  };

  T.effectiveTool = function () { return tempTool || T.tool; };

  /* ---------------- 指针事件 ---------------- */
  /* 落点是否在「界面控件」上（工具条、面板、页面条、抽屉、弹层…）。
     这些元素在 #board 里面，事件会冒泡到画布；以前笔尖点按钮会被当成落笔：
     既画了一个点，又把指针捕获抢走，按钮收不到 pointerup → 点不动。
     用笔的人尤其吃亏（鼠标偶尔还能蒙对），所以这里必须挡掉。 */
  const UI_SEL = '.toolbar, .hud, .titlebar, #panel, #pageStrip, .popover, .bookdrawer,' +
    ' .modal-mask, .shape-flash, .textbar, .zen-exit, .pages, .booklist,' +
    ' .ab, .ab-menu, .ab-rec,' +
    ' button, input, textarea, select, label, a, .switch, .range, .chip';
  function onUI(e) {
    const t = e.target;
    if (!t || t.nodeType !== 1 || !t.closest) return false;
    if (t.closest(UI_SEL)) return true;
    // canvas 之外的任何东西都不该在这里起笔（保险）
    return t !== stage && t !== baseEl() && t !== liveEl();
  }
  function baseEl() { return document.getElementById('base'); }
  function liveEl() { return document.getElementById('live'); }

  function onDown(e) {
    if (e.pointerType === 'pen') T.penSeen = true;
    stageRect = null;
    /* 落笔这一刻画面必须是清楚的（拖动后的预览是糊的），顺手把手停后的重绘提前做掉 */
    if (IB.render.flushPreview) IB.render.flushPreview();

    if (onUI(e)) return;          // 点在界面上：交给按钮/滑块自己处理
    /* 鼠标右键：既不撤销也不落笔，整个交给 contextmenu。
       笔（pointerType === 'pen'）的 button 2 是侧键，走下面的 sideAction。 */
    if (e.button === 2 && e.pointerType !== 'pen') return;

    if (e.pointerType === 'touch') { handleTouchDown(e); return; }

    // 笔落在哪一页，就把当前页跟到那一页：否则笔迹会被存到「原来那页」，
    // 抬笔后又要按新页的原点重画，看起来就是"写在上面、跑到下面去了"。
    const hp = pageYAt(e);
    if (hp && hp.index !== IB.doc.pageIndex) {
      IB.doc.pageIndex = hp.index;
      IB.ui && IB.ui.updatePageInfo && IB.ui.updatePageInfo();
      IB.doc.emit('change', { reason: 'page' });
    }
    const gr = hp || activeRect();
    gesturePageX = gr.x; gesturePageY = gr.y;
    overlayPageX = gesturePageX; overlayPageY = gesturePageY;

    const side = sideAction(e);
    if (side === 'pan' || e.button === 1 || spaceDown) {
      startPan(e); return;
    }

    /* 手型：读 PDF 用的。纸面那一层由 pdftext 接了指针（选文字、点链接），
       这里绝不能落笔，否则一笔就把选中的字盖掉了。 */
    if (T.effectiveTool() === 'hand') return;

    /* 点哪听哪：笔尖（手指）点到哪一行，就从那句话开始播。
       这是 Xournal++ 里 TOOL_PLAY_OBJECT 的位置：命中半径 15 屏幕像素，
       找不到带录音的笔迹就接着往下播，不会突然没声。 */
    if (T.effectiveTool() === 'play') {
      const pp = docPos(e);
      if (IB.audio) IB.audio.playAt(pp.x, pp.y);
      return;
    }

    /* 套索优先，不被图形抢：以前套索从一张图片/方框内部起笔，
       这一笔会先被 IB.shapes.onDown 当成「点中对象」吃掉，
       结果套索画不出来，用户看到的就是「圈了半天什么都选不中」。
       现在套索工具下永远先画圈；要拖已经选中的东西，仍然照旧拖选区。 */
    if (T.effectiveTool() === 'lasso') {
      if (selection) {
        const h = hitSelectionHandle(e);
        if (h) { startSelectionDrag(e, h); return; }
        const b = selection.bbox;
        const p = docPos(e);
        if (p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h) {
          startSelectionDrag(e, 'move');
          return;
        }
        clearSelection();
      }
      startLasso(e);
      return;
    }

    /* 图形 / 思维导图是「对象」：点中就先交给它们（选中、拖控制点、拖节点），
       没点中才轮到当前工具。这样任何工具下都能顺手编辑已有的框和节点。 */
    if (IB.shapes) {
      const pt = docPos(e);
      /* 笔还握着的时候（没换到选择/图形工具），框只认边框，内部留给手写 */
      const penHeld = !!(INK_TOOLS[T.effectiveTool()] || T.effectiveTool() === 'eraser');
      if (IB.shapes.onDown(e, pt, IB.doc.pageIndex, { penMode: penHeld })) {
        pointerId = e.pointerId;
        capture(e);
        if (e.pointerType === 'mouse') stage.style.cursor = 'grabbing';
        return;
      }
      const effNow = T.effectiveTool();
      if (effNow === 'mind') {
        /* 双击才建：单击只记一笔位置，顺手提示一句。
           以前点一下就凭空长出一整个导图，太容易被误触。 */
        const now = U.now();
        const near = mindTap &&
          Math.hypot(pt.x - mindTap.x, pt.y - mindTap.y) < 18 / Math.max(0.05, IB.render.view.scale) &&
          now - mindTap.t < 380;
        if (near) {
          mindTap = null;
          IB.shapes.addMind(IB.doc.pageIndex, pt.x, pt.y);
          IB.render.invalidateLive();
        } else {
          mindTap = { x: pt.x, y: pt.y, t: now };
          if (IB.ui && IB.ui.toast) IB.ui.toast('再点一下这里，就在这个位置建思维导图', 1600);
        }
        return;
      }
      if (effNow === 'shape') {
        if (IB.ui && IB.ui.openShapeRing) {
          pointerId = e.pointerId;
          capture(e);
          mode = 'hold';
          IB.ui.openShapeRing(e.clientX, e.clientY);
        }
        return;
      }
    }
    if (side === 'undo') { IB.doc.history.undo(); return; }
    if (side === 'redo') { IB.doc.history.redo(); return; }
    if (side === 'prevPage' || side === 'nextPage') {
      if (IB.ui && IB.ui.goPage) IB.ui.goPage(IB.doc.pageIndex + (side === 'nextPage' ? 1 : -1));
      return;
    }
    if (side === 'fit') { IB.render.fitPage(IB.doc.pageIndex); return; }
    /* 临时工具：按住侧键期间换成它，抬笔自动换回来 */
    if (SIDE_TEMP[side] && T.effectiveTool() !== side) {
      tempTool = side;
      sideTemp = true;
      IB.ui && IB.ui.syncToolUI && IB.ui.syncToolUI();
    }
    if (e.button === 2 && T.effectiveTool() !== 'eraser') return; // 右键留给菜单

    /* 按住 Option/Alt 时，不管当前是什么工具，落在文字上就是「挪这段文字」 */
    if ((e.altKey || e.metaKey) && !(e.buttons & 32)) {
      const dt = docPos(e);
      const tt = hitTextAt(dt);
      if (tt && canWrite()) {
        pointerId = e.pointerId;
        capture(e);
        mode = 'textmove';
        dragState = { kind: 'text', text: tt, start: dt, ox: tt.x, oy: tt.y, moved: 0 };
        document.body.style.cursor = 'grabbing';
        return;
      }
    }
    if (T.effectiveTool() === 'text') { startTextTouch(e); return; }
    if (T.effectiveTool() === 'eraser') {
      if (!canWrite()) return;
      if (IB.doc.doc.settings.eraserMode === 'pixel') startStroke(e, 'eraser');
      else startErase(e);
      return;
    }
    if (T.effectiveTool() === 'tape') { startTape(e); return; }

    // 已有选择时，先判断是否在拖选择
    if (selection) {
      const hit = hitSelectionHandle(e);
      if (hit) { startSelectionDrag(e, hit); return; }
      if (U.pointInPolygon(docPos(e), [{ x: selection.bbox.x, y: selection.bbox.y },
        { x: selection.bbox.x + selection.bbox.w, y: selection.bbox.y },
        { x: selection.bbox.x + selection.bbox.w, y: selection.bbox.y + selection.bbox.h },
        { x: selection.bbox.x, y: selection.bbox.y + selection.bbox.h }])) {
        startSelectionDrag(e, 'move');
        return;
      }
      clearSelection();
    }
    startStroke(e, T.effectiveTool());
  }

  function onRaw(e) {
    lastRawAt = U.now();
    /* 正在拖图形/导图/控制点：笔的原始事件也得喂给它。
       以前这里直接 return，而 pointermove 又因为「刚收到过 raw」被跳过，
       结果就是笔和触摸板怎么拖都拖不动——鼠标反而没事，因为它的 pointermove 来得更准时。 */
    if (IB.shapes && IB.shapes.busy()) {
      IB.shapes.onMove(e, docPos(e));
      return;
    }
    if (mode === 'hold') {
      if (IB.ui && IB.ui.shapeRingMove) IB.ui.shapeRingMove(e.clientX, e.clientY);
      return;
    }
    if (mode !== 'draw' && mode !== 'erase' && mode !== 'lasso') {
      if (mode === null && e.pointerType === 'pen') updateHover(e);
      return;
    }
    if (e.pointerId !== pointerId) return;
    if (mode === 'draw') handleMovePoints(e);
    else if (mode === 'erase') eraseAt(docPos(e));
    else if (mode === 'lasso') addLassoPoint(e);
  }

  function onMove(e) {
    const t = U.now();
    if (e.pointerType === 'touch') { handleTouchMove(e); return; }
    if (mode === 'hold') {
      if (IB.ui && IB.ui.shapeRingMove) IB.ui.shapeRingMove(e.clientX, e.clientY);
      return;
    }
    if (IB.shapes && IB.shapes.busy()) {
      if (T.rawSupported && U.now() - lastRawAt < 80) return;
      IB.shapes.onMove(e, docPos(e));
      return;
    }
    if (mode === 'pan') {
      IB.render.panBy(e.clientX - panState.x, e.clientY - panState.y);
      panState.x = e.clientX; panState.y = e.clientY;
      return;
    }
    if (mode === 'draw' || mode === 'erase' || mode === 'lasso') {
      // rawupdate 已在最近处理过就跳过，避免同一次移动被采两次；
      // 但若 rawupdate 在此环境不生效（<80ms 无事件），自动回退到 pointermove。
      if (T.rawSupported && U.now() - lastRawAt < 80) return;
      if (mode === 'draw') handleMovePoints(e, false);
      else if (mode === 'erase') eraseAt(docPos(e));
      else addLassoPoint(e);
      return;
    }
    if (mode === 'tape') { dragTape(e); return; }
    if (mode === 'holdshape') {
      if (IB.shapes && IB.shapes.onMove) IB.shapes.onMove(e, docPos(e));
      return;
    }
    if (mode === 'move' || mode === 'scale') { handleSelectionDrag(e); return; }
    if (mode === 'textmove') { handleTextDrag(e); return; }
    if (mode === null) updateHover(e);
  }

  function endSideTemp() {
    if (!sideTemp) return;
    sideTemp = false;
    tempTool = null;
    IB.ui && IB.ui.syncToolUI && IB.ui.syncToolUI();
  }

  function onUp(e) {
    if (e.pointerType === 'touch') { handleTouchUp(e); return; }
    if (sideTemp && mode === null) endSideTemp();
    if (mode === 'hold') {
      mode = null;
      pointerId = null;
      if (IB.ui && IB.ui.shapeRingRelease) IB.ui.shapeRingRelease();
      endSideTemp();
      return;
    }
    if (mode === 'holdshape') mode = null;
    if (IB.shapes && IB.shapes.busy()) {
      IB.shapes.onUp(e, docPos(e));
      pointerId = null;
      if (e.pointerType === 'mouse' && stage) { hoverCursor = ''; stage.style.cursor = baseCursor(); }
      endSideTemp();
      return;
    }
    if (mode === 'pan') { mode = null; panState = null; stage.style.cursor = ''; endSideTemp(); return; }
    if (mode === 'draw') finishStroke();
    else if (mode === 'erase') finishErase();
    else if (mode === 'lasso') finishLasso();
    else if (mode === 'tape') finishTape(e);
    else if (mode === 'move' || mode === 'scale') finishSelectionDrag();
    else if (mode === 'textmove') finishTextDrag();
    mode = null;
    pointerId = null;
    document.body.classList.remove('writing');
    endSideTemp();
  }

  function onLeave() {
    if (mode === null) { T.hover = null; IB.render.invalidateLive(); }
  }

  /* ---------------- 悬停光标 ---------------- */
  let hoverCursor = '';
  /* 铅笔的光标就是一支铅笔，笔尖落在热点上。
     以前选铅笔还是那个箭头，落笔前根本不知道自己拿的是哪支笔。 */
  const PENCIL_CURSOR = 'url("data:image/svg+xml,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">' +
    '<g stroke="#FFFDF7" stroke-width="1.1" stroke-linejoin="round">' +
    '<path d="M7.5 20.9 L15.3 13.1 L10.9 8.7 L3.1 16.5 Z" fill="#3A3A3C"/>' +
    '<path d="M2.2 21.8 L7.5 20.9 L3.1 16.5 Z" fill="#E0B37C"/>' +
    '<path d="M2.2 21.8 L4.3 21.4 L3.5 20.6 Z" fill="#1C1C1E"/>' +
    '<path d="M15.3 13.1 L10.9 8.7 L12.6 7 L17 11.4 Z" fill="#C8925A"/>' +
    '</g></svg>'
  ) + '") 2 22, crosshair';

  function baseCursor() {
    const t = T.effectiveTool();
    if (t === 'text') return 'text';
    if (t === 'shape' || t === 'mind') return 'crosshair';
    if (t === 'play') return 'pointer';
    if (t === 'hand') return 'text';
    if (t === 'pencil') return PENCIL_CURSOR;
    return '';
  }
  function updateHover(e) {
    const pr = pageYAt(e);
    if (pr) { overlayPageX = pr.x; overlayPageY = pr.y; }
    else { const ar = activeRect(); overlayPageX = ar.x; overlayPageY = ar.y; }
    T.hover = pr ? docPos(e, pr) : null;
    IB.render.invalidateLive();
    /* 鼠标悬停在「能拖的东西」上时换个抓手，省得靠猜：
       以前拖不动的时候光标一直是箭头，根本不知道是没生效还是没点到。 */
    if (e.pointerType === 'mouse' && stage && T.hover) {
      let want = '';
      const page = IB.doc.page();
      if (page && ((page.shapes && page.shapes.length) || (page.minds && page.minds.length))) {
        if (IB.shapes && IB.shapes.hitAt && IB.shapes.hitAt(page, T.hover)) want = 'grab';
      }
      if (!want && hitTextAt(T.hover)) want = 'grab';
      if (want !== hoverCursor) { hoverCursor = want; stage.style.cursor = want || baseCursor(); }
    }
  }

  /* ---------------- 侧键 ---------------- */
  /* 侧键 → 动作。
     笔：笔杆上的主键（有的板子报 button 5 / buttons 位 32）、副键（很多板子直接当右键报 button 2）。
     鼠标：拇指那两个侧键是 button 3（后退）和 button 4（前进），一并接进来。 */
  function sideAction(e) {
    const s = IB.doc.doc.settings;
    let key = null;
    if (e.pointerType === 'pen') {
      if ((e.buttons & 32) || e.button === 5) key = 'sideKeyPrimary';
      else if (e.button === 2) key = 'sideKeySecondary';
    } else {
      if (e.button === 3) key = 'sideKeyPrimary';
      else if (e.button === 4) key = 'sideKeySecondary';
      /* 鼠标右键（button 2）不算「副键」。
         以前这里把右键当副键，副键默认动作是撤销——于是「写完一笔点右键」
         会先把这一笔撤掉，再弹出菜单，看起来就是「右键把字吃了」。
         右键在桌面软件里的含义只有一个：叫出右键菜单。
         笔的侧键仍然有效：pen 的 button 2 / buttons&32，以及鼠标的 3/4。 */
    }
    if (!key) return null;
    const v = s[key];
    return v === undefined ? (key === 'sideKeyPrimary' ? 'eraser' : 'undo') : (v || 'none');
  }

  /* 测试用：直接问「这个事件会被判成什么侧键动作」 */
  T._sideAction = sideAction;

  function canWrite() {
    const layer = IB.doc.activeLayer();
    if (!layer) return false;
    if (layer.locked) { IB.ui && IB.ui.toast('当前图层已锁定，先解锁再写'); return false; }
    if (!layer.visible) { IB.ui && IB.ui.toast('当前图层已隐藏'); return false; }
    return true;
  }

  /* ---------------- 书写 ---------------- */
  function brushDefaults(tool) {
    const s = IB.doc.doc.settings;
    const size = s.sizes[tool] || 3;
    if (tool === 'marker') return { brush: 'marker', color: s.markerColor, size: size };
    if (tool === 'highlighter') return { brush: 'highlighter', color: s.highlighterColor, size: size };
    if (tool === 'eraser') return { brush: 'eraser', color: '#000', size: s.sizes.eraser };
    if (INK_TOOLS[tool]) return { brush: tool, color: s.color, size: size };
    return { brush: 'pen', color: s.color, size: size };
  }

  let strokeSeq = 0;      // 每条新笔划自增，用于实时层的增量判断
  let lastPtAt = 0;       // 最近一个输入点的时间戳（用于真实输入→上屏延迟）

  function startStroke(e, tool) {
    if (!canWrite()) return;
    const d = docPos(e);
    strokeSeq++;
    // 落笔期间给 body 挂 writing：CSS 会在这段时间关掉所有毛玻璃与过渡，
    // 免得每次画布刷新都连带着重算一遍高斯模糊（集显 Mac 上这一项很贵）。
    document.body.classList.add('writing');
    const t = U.now();
    pointerId = e.pointerId;
    mode = 'draw';
    capture(e);
    smoother = new U.Smoother({ strength: IB.doc.doc.settings.smoothing });
    const b = brushDefaults(tool);
    live = ink.create({
      brush: b.brush, color: b.color, size: b.size,
      /* 只有压感可信的笔才把压力当宽度依据（普通鼠标的 pressure 恒 0.5） */
      pen: penDevice() || hasRealPressure(e),
      points: [{ x: d.x, y: d.y, p: pressureOf(e), t: 0 }]
    });
    /* 落笔这一刻就给这一笔打上「录音的第几毫秒」。放在这里而不是 commit 里，
       因为抬笔才记的话，一整节课的笔记会全部挤到最后那一秒去。 */
    if (IB.audio) IB.audio.bind(live);
    lastDoc = { x: d.x, y: d.y };
    lastRawPt = { x: d.x, y: d.y, p: pressureOf(e) };
    strokeStart = t; lastT = t;
    lastPtAt = t;
    drawLiveSync();
    if (IB.ui && IB.ui.updateBrushCursor) IB.ui.updateBrushCursor();
    if (INK_TOOLS[tool]) armHold(e, d);
  }

  function handleMovePoints(e, fromRaw) {
    if (!live) return;
    const t = U.now();
    let events = [];
    try { events = (e.getCoalescedEvents && e.getCoalescedEvents()) || []; } catch (_) { events = []; }
    if (!events.length) events = [e];
    for (let i = 0; i < events.length; i++) addPoint(events[i], t);
    if (mode === 'draw') drawLiveSync();
  }

  function addPoint(e, now) {
    // 与 startStroke 用同一套页面局部坐标，否则抬笔后整条笔迹会被按页原点再平移一次
    const raw = docPos(e);
    const p = pressureOf(e);
    /* 落笔那一下常常还报不出真压感（有的板子第一个事件是 0.5），
       后面一旦出现可信压力就把这一笔升级成「带压感」，否则整笔都按等宽画。 */
    if (live && live.pen !== true && hasRealPressure(e)) {
      live.pen = true;
      live.penFrom = live.points.length;
      markPenDevice();
      ink.invalidate(live);
    }
    if (live && live.pen === true && e.pointerType === 'pen') markPenDevice();
    // 速度（doc px / ms）
    const dt = Math.max(1, now - lastT);
    const v = Math.hypot(raw.x - lastDoc.x, raw.y - lastDoc.y) / dt;

    const sm = smoother.push({ x: raw.x, y: raw.y, p: p }, dt);
    const pts = live.points;
    const prev = pts[pts.length - 1];

    // 动态抽点：慢写密集采样保笔锋，快写稀疏采样去抖动
    const minStep = v > 1.2 ? 1.5 : v > 0.5 ? 0.6 : 0.28;
    if (Math.hypot(sm.x - prev.x, sm.y - prev.y) < minStep) {
      // 压力变化明显时仍然补点，避免粗细断层
      if (Math.abs(p - prev.p) < 0.06) { lastDoc = raw; lastT = now; return; }
    }
    pts.push({ x: sm.x, y: sm.y, p: p, t: Math.round(now - strokeStart) });
    // 半透明 / 叠加混合的笔刷不能走增量上屏，每帧要整条重画 ——
    // 那就必须让 Path2D 缓存失效，否则荧光笔会「卡住不增长」。
    if (!ink.canAppend(live)) ink.invalidate(live);
    lastPtAt = now;
    // 极端快速移动时补插值点，避免折线感
    if (v > 2.4) {
      const lx = (prev.x + sm.x) / 2, ly = (prev.y + sm.y) / 2;
      pts.splice(pts.length - 1, 0, { x: lx, y: ly, p: (prev.p + p) / 2, t: Math.round(now - strokeStart - dt / 2) });
    }
    lastDoc = raw; lastT = now;
    lastRawPt = { x: raw.x, y: raw.y, p: p };
    T.lastPressure = p;
  }

  /* 事件时间戳与 performance.now() 同源，用它算「硬件事件 → 像素上屏」的真实延迟 */


  function drawLiveSync() {
    if (!live) return;
    // 关键：这里**不画**，只标脏。真正的绘制交给 requestAnimationFrame，
    // 一帧最多画一次；输入频率再高也不会把主线程钉死。
    IB.render.invalidateLive();
  }

  /* ---------------- 长按笔 → 图形环 ----------------
     写字的人不想为了插一个框放下笔去点工具栏，所以按住笔不动半秒，
     笔尖周围浮出一圈形状；继续朝某个方向甩一下、松手就插进去。 */
  let holdTimer = null, holdStart = null;

  function clearHold() {
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
    holdStart = null;
  }

  function armHold(e, d) {
    clearHold();
    holdStart = { x: d.x, y: d.y, cx: e.clientX, cy: e.clientY };
    holdTimer = setTimeout(function () {
      holdTimer = null;
      if (mode !== 'draw' || !live || !holdStart) return;
      const pts = live.points;
      let moved = 0;
      for (let i = 0; i < pts.length; i++) {
        const m = Math.hypot(pts[i].x - holdStart.x, pts[i].y - holdStart.y);
        if (m > moved) moved = m;
      }
      if (moved > 7) return;                    // 已经在画了，不是长按
      /* 长按落在已经有的东西上：抓起它拖，而不是叫形状环。
         以前笔尖按在笔迹/图形/图片上不动半秒，只会冒出一圈形状，
         想挪一下刚写的字反而没辙——"按住抓着走"才是手的直觉。 */
      if (grabAt(e, { x: holdStart.x, y: holdStart.y })) return;
      live = null;                              // 把这一笔丢掉：不能留一个墨点
      mode = 'hold';
      IB.render.invalidateLive();
      if (IB.ui && IB.ui.openShapeRing) IB.ui.openShapeRing(holdStart.cx, holdStart.cy);
    }, 520);
  }
  /* ---- 长按抓起：笔尖压住某个对象不动半秒，就当手指把它捏住了 ---- */
  function segDist(p, a, b) {
    const vx = b.x - a.x, vy = b.y - a.y;
    const len2 = vx * vx + vy * vy;
    if (!len2) return Math.hypot(p.x - a.x, p.y - a.y);
    let t = ((p.x - a.x) * vx + (p.y - a.y) * vy) / len2;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(p.x - (a.x + t * vx), p.y - (a.y + t * vy));
  }

  /* 笔尖下最近的一条笔迹（当前页当前图层），容差按屏幕像素折算 */
  function strokeAt(d) {
    const page = IB.doc.page();
    const arr = IB.doc.ink(page, IB.doc.activeLayerId) || [];
    const tol = 12 / Math.max(0.2, IB.render.view.scale);
    let best = null, bestD = Infinity;
    for (let i = 0; i < arr.length; i++) {
      const st = arr[i];
      if (!st || st.brush === 'eraser') continue;
      const b = st.bbox;
      if (!b) continue;
      if (d.x < b.x - tol || d.x > b.x + b.w + tol || d.y < b.y - tol || d.y > b.y + b.h + tol) continue;
      const pts = st.points || [];
      if (pts.length === 1) {
        const dd = Math.hypot(d.x - pts[0].x, d.y - pts[0].y);
        if (dd < bestD) { bestD = dd; best = st; }
        continue;
      }
      for (let k = 1; k < pts.length; k++) {
        const dd = segDist(d, pts[k - 1], pts[k]);
        if (dd < bestD) { bestD = dd; best = st; }
      }
    }
    return bestD <= tol ? best : null;
  }

  function grabAt(e, d) {
    if (!canWrite()) return false;

    /* 1) 图形 / 思维导图 / 图片：直接交给 shapes 接管，它会自己选中并进入拖动 */
    if (IB.shapes && IB.shapes.onDown && IB.shapes.hitAt) {
      /* 这里**不**走 penMode：笔握着时"只有边框才算命中"是为了不挡手写，
         可长按半秒是明确的抓取意图，框内部也该抓得住。 */
      const hit = IB.shapes.hitAt(IB.doc.page(), d, { penMode: false, scale: IB.render.view.scale });
      if (hit) {
        live = null;
        IB.render.invalidateLive();
        mode = 'holdshape';
        pointerId = e.pointerId;
        if (IB.shapes.onDown(e, d, IB.doc.pageIndex, { penMode: false })) {
          document.body.style.cursor = 'grabbing';
          IB.ui && IB.ui.toast && IB.ui.toast('抓住了，拖到想放的位置');
          return true;
        }
        mode = 'draw';
        return false;
      }
    }

    /* 2) 文字：跟 Option 拖文字走同一套 */
    const tt = hitTextAt(d);
    if (tt) {
      live = null;
      IB.render.invalidateLive();
      pointerId = e.pointerId;
      mode = 'textmove';
      dragState = { kind: 'text', text: tt, start: d, ox: tt.x, oy: tt.y, moved: 0 };
      document.body.style.cursor = 'grabbing';
      return true;
    }

    /* 3) 笔迹：把它选起来再拖，顺手把小工具条也叫出来 */
    const st = strokeAt(d);
    if (st) {
      live = null;
      IB.render.invalidateLive();
      selection = {
        pageIdx: IB.doc.pageIndex,
        layerId: IB.doc.activeLayerId,
        strokes: [st],
        bbox: U.bboxOfStrokes([st])
      };
      notifySelection();
      startSelectionDrag(e, 'move');
      IB.ui && IB.ui.toast && IB.ui.toast('抓住这一笔了 · 拖动移动 / 上方小条改色');
      return true;
    }
    return false;
  }

  T.clearHold = clearHold;
  T.holdStart = function () { return holdStart; };

  /* ---- 实时层接口：给 render 做增量追加 ---- */
  T.liveSnapshot = function () {
    if (!live) return null;
    return { seq: strokeSeq, n: live.points.length, appendable: ink.canAppend(live) };
  };
  T.drawLiveSegment = function (ctx, i) {
    if (!live) return;
    ctx.save();
    ctx.translate(gesturePageX, gesturePageY);
    ink.drawTail(ctx, live, i);
    ctx.restore();
  };
  T.onLiveFrame = function () {
    if (!lastPtAt) return;
    const dt = U.now() - lastPtAt;
    if (dt < 0 || dt > 500) return;
    T.latency = Math.round(dt * 10) / 10;
    latSamples.push(T.latency);
    if (latSamples.length > 30) latSamples.shift();
    let sum = 0;
    for (let i = 0; i < latSamples.length; i++) sum += latSamples[i];
    T.latencyAvg = Math.round((sum / latSamples.length) * 10) / 10;
  };

  function finishStroke() {
    clearHold();
    if (!live) { mode = null; return; }
    const stroke = live;
    live = null;

    // 平滑滤波会让笔迹落后于真实笔尖几像素，收笔时补到真实落点，
    // 否则每笔都会「差一小截」，连笔、点画尤其明显。
    if (lastRawPt) {
      const tail = stroke.points[stroke.points.length - 1];
      if (tail && Math.hypot(lastRawPt.x - tail.x, lastRawPt.y - tail.y) > 0.5) {
        stroke.points.push({
          x: lastRawPt.x, y: lastRawPt.y, p: lastRawPt.p,
          t: Math.round(U.now() - strokeStart)
        });
      }
      lastRawPt = null;
    }

    if (stroke.points.length === 1) {
      // 点一下 = 一个圆点
      stroke.points.push({ x: stroke.points[0].x + 0.01, y: stroke.points[0].y + 0.01, p: stroke.points[0].p, t: 1 });
    }

    // 抽稀（保留压力与时间）
    const tol = Math.max(0.3, stroke.size * 0.055);
    if (stroke.points.length > 3) stroke.points = U.simplify(stroke.points, tol);

    // 形状规整（仅钢笔/马克笔，且足够长）
    const s = IB.doc.doc.settings;
    if (s.shapeRecognize && (stroke.brush === 'pen' || stroke.brush === 'marker') && stroke.points.length >= 8) {
      const shape = U.detectShape(stroke.points);
      if (shape) {
        const sb = ink.create({
          brush: stroke.brush, color: stroke.color, size: stroke.size,
          points: shape.points, shape: shape.type, mode: 'stroke'
        });
        sb.t0 = stroke.t0;
        commitStrokes([sb]);
        IB.ui && IB.ui.flashShape && IB.ui.flashShape(shape.type);
        IB.render.invalidateLive();
        return;
      }
    }

    /* 兜底：记住「这台机器有笔」之后，鼠标画的线压力会是恒 0.5，
       那种笔迹不该套强压感模型（否则整条会细掉三分之一）。
       真实的手写笔极少整笔都压在正中间。 */
    if (stroke.pen === true && stroke.points.length > 4) {
      let flat = true;
      for (let i = 0; i < stroke.points.length; i++) {
        const pv = stroke.points[i].p;
        if (pv == null || Math.abs(pv - 0.5) > 0.005) { flat = false; break; }
      }
      if (flat) delete stroke.pen;
    }

    ink.recalcBBox(stroke);
    ink.invalidate(stroke);
    commitStrokes([stroke]);
    IB.render.invalidateLive();
  }

  function commitStrokes(strokes) {
    const pageIdx = IB.doc.pageIndex;
    const layerId = IB.doc.activeLayerId;
    IB.doc.addStrokes(pageIdx, layerId, strokes, { incremental: true });
    /* 无限画布不再需要「写到边上再接一张」：纸本来就没有边 */

    const drawn = IB.render.afterStrokeCommit(pageIdx, layerId, strokes);
    if (drawn === false && IB.render.holdLiveForBase) IB.render.holdLiveForBase();
    IB.render.invalidateLive();
    IB.doc.scheduleSave();
  }

  /* ---------------- 整笔划擦除 ---------------- */
  function startErase(e) {
    pointerId = e.pointerId;
    mode = 'erase';
    capture(e);
    eraseState = { removed: [], pageIdx: IB.doc.pageIndex, layerId: IB.doc.activeLayerId };
    eraseAt(docPos(e));
  }

  function eraseAt(d) {
    const layer = IB.doc.activeLayer();
    if (!layer || layer.locked) return;
    const page = IB.doc.page();
    const arr = IB.doc.ink(page, layer.id);
    const radius = (IB.doc.doc.settings.sizes.eraser || 20) / 2;
    let changed = false;
    for (let i = arr.length - 1; i >= 0; i--) {
      const st = arr[i];
      if (st.brush === 'eraser') continue;
      if (ink.hitEraser(st, d.x, d.y, radius)) {
        arr.splice(i, 1);
        eraseState.removed.push({ stroke: st, index: i });
        changed = true;
      }
    }
    if (changed) IB.render.invalidate();
  }

  function finishErase() {
    if (eraseState && eraseState.removed.length) {
      const removed = eraseState.removed;
      const pageIdx = eraseState.pageIdx, layerId = eraseState.layerId;
      const apply = function () {
        const page = IB.doc.page(pageIdx);
        const arr = IB.doc.ink(page, layerId);
        removed.forEach(function (r) {
          const i = arr.indexOf(r.stroke);
          if (i >= 0) arr.splice(i, 1);
        });
        IB.render.invalidate();
      };
      const revert = function () {
        const page = IB.doc.page(pageIdx);
        const arr = IB.doc.ink(page, layerId);
        removed.slice().sort(function (a, b) { return a.index - b.index; }).forEach(function (r) {
          arr.splice(Math.min(r.index, arr.length), 0, r.stroke);
        });
        IB.render.invalidate();
      };
      IB.doc.history.push({ label: '擦除笔划', undo: revert, redo: apply });
      IB.doc.touch();
      IB.doc.emit('change', { reason: 'erase' });
      IB.doc.scheduleSave();
    }
    eraseState = null;
  }

  /* ---------------- 文字 ---------------- */
  /* 当前图层上的文字（新建文字默认进这一层） */
  function pageTexts() {
    const page = IB.doc.page();
    const layer = IB.doc.activeLayer();
    if (!page || !layer) return [];
    return (page.texts || {})[layer.id] || [];
  }

  /* 页面上所有可见图层的文字：以前只认当前图层，写在别的层上的文字就怎么都点不中，
     看着像「选中的文字拖不动」。现在从最上面一层往下找，先命中的先算。 */
  function allPageTexts() {
    const page = IB.doc.page();
    if (!page) return [];
    const layers = (IB.doc.doc && IB.doc.doc.layers) || [];
    const out = [];
    for (let i = layers.length - 1; i >= 0; i--) {
      const L = layers[i];
      if (L.visible === false) continue;
      const arr = (page.texts || {})[L.id];
      if (arr && arr.length) out.push.apply(out, arr);
    }
    if (!out.length) out.push.apply(out, pageTexts());
    return out;
  }

  function hitTextAt(d) {
    const arr = allPageTexts();
    const tol = 9 / Math.max(0.05, IB.render.view.scale);
    for (let i = arr.length - 1; i >= 0; i--) {
      if (arr[i] && arr[i].text && IB.text.hit(arr[i], d.x, d.y, tol)) return arr[i];
    }
    return null;
  }
  T.hitTextAt = hitTextAt;

  /* 屏幕坐标（事件里的 clientX/Y）→ 这段文字；给界面上的双击进编辑用 */
  T.textAtClient = function (cx, cy) {
    const r = rect();
    const p = IB.render.screenToDoc(cx - r.left, cy - r.top);
    const pr = IB.render.pageRectAtPoint(p.x, p.y);
    const pi = pr ? pr.index : IB.doc.pageIndex;
    const ox = IB.render.pageOriginX(pi), oy = IB.render.pageOriginY(pi);
    return hitTextAt({ x: p.x - ox, y: p.y - oy });
  };

  function startTextTouch(e) {
    if (!canWrite()) return;
    const d = docPos(e);
    const t = hitTextAt(d);
    pointerId = e.pointerId;
    capture(e);
    if (t) {
      mode = 'textmove';
      dragState = { kind: 'text', text: t, start: d, ox: t.x, oy: t.y, moved: 0 };
      stage.style.cursor = 'grabbing';
      return;
    }
    mode = null;
    if (IB.ui && IB.ui.createTextAt) IB.ui.createTextAt(d);
  }

  function handleTextDrag(e) {
    if (!dragState || dragState.kind !== 'text') return;
    const d = docPos(e);
    const dx = d.x - dragState.start.x, dy = d.y - dragState.start.y;
    dragState.moved = Math.max(dragState.moved, Math.hypot(dx, dy));
    dragState.text.x = dragState.ox + dx;
    dragState.text.y = dragState.oy + dy;
    IB.render.invalidate();
  }

  function finishTextDrag() {
    if (!dragState || dragState.kind !== 'text') { dragState = null; return; }
    const st = dragState;
    dragState = null;
    stage.style.cursor = 'text';
    if (st.moved < 4) {
      // 没拖动 = 想编辑
      st.text.x = st.ox; st.text.y = st.oy;
      if (IB.ui && IB.ui.openTextEditor) IB.ui.openTextEditor(st.text);
      return;
    }
    const t = st.text;
    const after = { x: t.x, y: t.y };
    const before = { x: st.ox, y: st.oy };
    IB.doc.history.push({
      label: '移动文字',
      undo: function () { t.x = before.x; t.y = before.y; IB.render.invalidate(); },
      redo: function () { t.x = after.x; t.y = after.y; IB.render.invalidate(); }
    });
    IB.doc.touch();
    IB.doc.scheduleSave();
    IB.doc.emit('change', { reason: 'text-move' });
  }

  /* ---------------- 套索 ---------------- */
  /* ---------------- 胶带（盖住答案自测） ---------------- */
  let tapeState = null;

  function curPage() {
    const d = IB.doc.doc;
    return d && d.pages ? d.pages[IB.doc.pageIndex] : null;
  }

  function tapeAt(page, p) {
    const list = page.tapes || [];
    for (let i = list.length - 1; i >= 0; i--) {
      const t = list[i];
      if (p.x >= t.x - 3 && p.x <= t.x + t.w + 3 && p.y >= t.y - 3 && p.y <= t.y + t.h + 3) return t;
    }
    return null;
  }

  function startTape(e) {
    if (!canWrite()) return;
    const page = curPage();
    if (!page) return;
    const p = docPos(e);
    if (!page.tapes) page.tapes = [];
    const hit = tapeAt(page, p);
    pointerId = e.pointerId;
    try { stage.setPointerCapture && stage.setPointerCapture(pointerId); } catch (_) { }
    if (hit) {
      // 按住已有胶带：轻点=掀开/盖回，拖动=把它挪走
      tapeState = { mode: 'move', tape: hit, start: p, ox: hit.x, oy: hit.y, moved: 0 };
    } else {
      const t = { id: IB.util.uid('tp'), x: p.x, y: p.y, w: 0, h: 0, hidden: false };
      page.tapes.push(t);
      tapeState = { mode: 'new', tape: t, start: p, moved: 0 };
    }
    mode = 'tape';
  }

  function dragTape(e) {
    if (!tapeState) return;
    const page = curPage();
    if (!page) return;
    const p = docPos(e);
    const dx = p.x - tapeState.start.x, dy = p.y - tapeState.start.y;
    tapeState.moved = Math.max(tapeState.moved, Math.abs(dx) + Math.abs(dy));
    if (tapeState.mode === 'new') {
      const t = tapeState.tape;
      t.x = Math.min(p.x, tapeState.start.x);
      t.y = Math.min(p.y, tapeState.start.y);
      t.w = Math.abs(dx);
      t.h = Math.abs(dy);
    } else if (tapeState.moved > 6) {
      const t = tapeState.tape;
      t.x = tapeState.ox + dx;
      t.y = tapeState.oy + dy;
    }
    IB.render.invalidate();
  }

  function finishTape(e) {
    const page = curPage();
    const st = tapeState;
    tapeState = null;
    if (!page || !st) return;
    let dirty = false;
    if (st.mode === 'new') {
      const t = st.tape;
      if (t.w < 8 || t.h < 6) {
        page.tapes = page.tapes.filter(function (x) { return x !== t; });
        IB.ui && IB.ui.toast && IB.ui.toast('胶带太小了，拖出来一块区域', 2200);
      } else {
        dirty = true;
        IB.ui && IB.ui.toast && IB.ui.toast('贴好了，点一下可以掀开/盖回', 2600);
      }
    } else if (st.moved <= 6) {
      st.tape.hidden = !st.tape.hidden;
      dirty = true;
    } else {
      dirty = true;
    }
    if (dirty) {
      IB.doc.touch();
      IB.doc.emit('change', { reason: 'tape' });
      IB.render.invalidate();
    }
  }

  /* 删除当前页所有胶带（面板里那个「清掉胶带」用） */
  T.clearTapes = function () {
    const page = curPage();
    if (!page || !page.tapes || !page.tapes.length) return 0;
    const n = page.tapes.length;
    page.tapes = [];
    IB.doc.touch();
    IB.doc.emit('change', { reason: 'tape' });
    IB.render.invalidate();
    return n;
  };

  function startLasso(e) {
    pointerId = e.pointerId;
    mode = 'lasso';
    capture(e);
    lasso = { points: [docPos(e)] };
  }

  function addLassoPoint(e) {
    if (!lasso) return;
    const d = docPos(e);
    const last = lasso.points[lasso.points.length - 1];
    if (Math.hypot(d.x - last.x, d.y - last.y) < 0.4) return;
    lasso.points.push(d);
    IB.render.invalidateLive();
  }

  /* 一个矩形有多大比例落在套索圈里（4×4 采样，够准也够快）。
     只看中心点太苛刻：圈住一张图的三分之二、中心刚好在圈外，就会被判成「没选中」。 */
  function polyOverlapRatio(b, poly) {
    if (!b || b.w <= 0 || b.h <= 0) return 0;
    const N = 4;
    let inside = 0;
    for (let iy = 0; iy < N; iy++) {
      for (let ix = 0; ix < N; ix++) {
        const x = b.x + b.w * (ix + 0.5) / N;
        const y = b.y + b.h * (iy + 0.5) / N;
        if (U.pointInPolygon({ x: x, y: y }, poly)) inside++;
      }
    }
    return inside / (N * N);
  }

  function finishLasso() {
    if (!lasso || lasso.points.length < 4) { lasso = null; return; }
    const poly = lasso.points;
    lasso = null;
    const page = IB.doc.page();
    const layers = (IB.doc.doc && IB.doc.doc.layers) || [];
    const activeId = IB.doc.activeLayerId;
    /* 套索扫「所有能看见、没上锁」的图层。
       以前只扫当前激活层：圈住别的层上的字，提示「套索内没有内容」，
       用户以为是自己没圈准，其实是根本没去那儿找。 */
    const picked = [];
    const byLayer = [];
    const pickedTexts = [];
    let lockedHit = 0;
    for (let li = 0; li < layers.length; li++) {
      const layer = layers[li];
      if (!layer) continue;
      if (layer.hidden) continue;                 // 眼不见的不选，免得删掉看不见的东西
      if (layer.locked) {
        const arrL = (page.ink && page.ink[layer.id]) || [];
        for (let i = 0; i < arrL.length; i++) {
          if (arrL[i].brush === 'eraser') continue;
          if (U.strokeInPolygon(arrL[i], poly)) { lockedHit++; break; }
        }
        continue;                                 // 锁着的层只统计，不参与选择
      }
      const got = [];
      const arr = (page.ink && page.ink[layer.id]) || [];
      for (let i = 0; i < arr.length; i++) {
        if (arr[i].brush === 'eraser') continue;
        if (U.strokeInPolygon(arr[i], poly)) { got.push(arr[i]); picked.push(arr[i]); }
      }
      if (got.length) byLayer.push({ layerId: layer.id, strokes: got });
      /* 文字也是内容：以前套索完全不认它，圈住一段字只会提示「没有内容」 */
      const tarr = (page.texts && page.texts[layer.id]) || [];
      for (let i = 0; i < tarr.length; i++) {
        const t = tarr[i];
        if (!t || !String(t.text || '').trim()) continue;
        const tb = (IB.text && IB.text.bbox) ? IB.text.bbox(t) : { x: t.x, y: t.y, w: t.w || 200, h: (t.size || 34) * 1.5 };
        const inCenter = U.pointInPolygon({ x: tb.x + tb.w / 2, y: tb.y + tb.h / 2 }, poly);
        if (inCenter || polyOverlapRatio(tb, poly) >= 0.35) pickedTexts.push({ layerId: layer.id, text: t });
      }
    }
    /* 图片 / 图形 / 便签也是「东西」：圈住中心、或者圈住三分之一以上就算选中。 */
    const pickedSh = [];
    const shs = (page && page.shapes) || [];
    for (let i = 0; i < shs.length; i++) {
      const b = IB.shapes.box(shs[i]);
      const inCenter = U.pointInPolygon({ x: b.x + b.w / 2, y: b.y + b.h / 2 }, poly);
      if (inCenter || polyOverlapRatio(b, poly) >= 0.35) pickedSh.push(shs[i]);
    }
    if (!picked.length && !pickedSh.length && !pickedTexts.length) {
      selection = null;
      if (lockedHit) IB.ui && IB.ui.toast('圈到的东西在锁定的图层里，先解锁那一层');
      else IB.ui && IB.ui.toast('套索内没有内容');
      IB.render.invalidateLive();
      return;
    }
    let bx = Infinity, by = Infinity, bx2 = -Infinity, by2 = -Infinity;
    if (picked.length) {
      const bb = U.bboxOfStrokes(picked);
      bx = Math.min(bx, bb.x); by = Math.min(by, bb.y);
      bx2 = Math.max(bx2, bb.x + bb.w); by2 = Math.max(by2, bb.y + bb.h);
    }
    pickedSh.forEach(function (sh) {
      const b = IB.shapes.box(sh);
      bx = Math.min(bx, b.x); by = Math.min(by, b.y);
      bx2 = Math.max(bx2, b.x + b.w); by2 = Math.max(by2, b.y + b.h);
    });
    pickedTexts.forEach(function (o) {
      const t = o.text;
      const tb = (IB.text && IB.text.bbox) ? IB.text.bbox(t) : { x: t.x, y: t.y, w: t.w || 200, h: (t.size || 34) * 1.5 };
      bx = Math.min(bx, tb.x); by = Math.min(by, tb.y);
      bx2 = Math.max(bx2, tb.x + tb.w); by2 = Math.max(by2, tb.y + tb.h);
    });
    if (pickedSh.length) IB.shapes.clear();   // 两套选框别叠在一起
    selection = {
      pageIdx: IB.doc.pageIndex,
      layerId: activeId,
      strokes: picked,
      byLayer: byLayer,          // 每笔属于哪一层：跨层圈选也能正确删除/复制
      shapes: pickedSh,
      texts: pickedTexts,        // { layerId, text }
      bbox: { x: bx, y: by, w: bx2 - bx, h: by2 - by }
    };
    const bits = [];
    if (picked.length) bits.push(picked.length + ' 条笔迹');
    if (pickedTexts.length) bits.push(pickedTexts.length + ' 段文字');
    if (pickedSh.length) bits.push(pickedSh.length + ' 个对象');
    IB.ui && IB.ui.toast('已选中 ' + bits.join(' + ') + ' · 拖动移动 / 拖角缩放');
    notifySelection();
    IB.render.invalidateLive();
  }

  /* 选择状态一变就告诉界面（选中工具条要跟着出现/消失/换位） */
  function notifySelection() {
    if (typeof T.onSelection === 'function') T.onSelection(selection);
  }

  function clearSelection() {
    /* 图形/图片/导图节点的选中框也要一起收掉：以前换页只清了笔迹套索，
       上一页那张图的选框就赖在屏幕上不走了。 */
    if (IB.shapes && IB.shapes.clear) IB.shapes.clear();
    if (!selection) return;
    selection = null;
    notifySelection();
    IB.render.invalidateLive();
  }
  T.clearSelection = clearSelection;
  T.getSelection = function () { return selection; };

  function handleToScreen(st, s) {
    return { x: st.x * s + IB.render.view.x, y: st.y * s + IB.render.view.y };
  }

  function hitSelectionHandle(e) {
    if (!selection) return null;
    const r = rect();
    const sx = e.clientX - r.left, sy = e.clientY - r.top;
    const v = IB.render.view, b = selection.bbox;
    const corners = [
      { id: 'nw', x: b.x, y: b.y },
      { id: 'ne', x: b.x + b.w, y: b.y },
      { id: 'se', x: b.x + b.w, y: b.y + b.h },
      { id: 'sw', x: b.x, y: b.y + b.h }
    ];
    for (let i = 0; i < corners.length; i++) {
      const p = handleToScreen(corners[i], v.scale);
      if (Math.hypot(p.x - sx, p.y - sy) < 12) return corners[i].id;
    }
    return null;
  }

  function snapshotStrokes(strokes) {
    return strokes.map(function (st) {
      return { stroke: st, points: st.points.map(function (p) { return { x: p.x, y: p.y, p: p.p, t: p.t }; }), size: st.size, bbox: Object.assign({}, st.bbox) };
    });
  }

  function startSelectionDrag(e, handle) {
    pointerId = e.pointerId;
    capture(e);
    const d = docPos(e);
    const shs = selection.shapes || [];
    shs.forEach(function (sh) { if (sh.kind === 'image') { IB.shapes.primeLow && IB.shapes.primeLow(sh); sh._low = true; } });
    const txs = selection.texts || [];
    dragState = {
      handle: handle,
      start: d,
      bbox: Object.assign({}, selection.bbox),
      snapshot: snapshotStrokes(selection.strokes),
      shapeSnap: shs.map(function (sh) { return { sh: sh, x: sh.x, y: sh.y, w: sh.w, h: sh.h }; }),
      textSnap: txs.map(function (o) {
        const t = o.text;
        return { o: o, x: t.x, y: t.y, w: t.w, size: t.size };
      })
    };
    mode = handle === 'move' ? 'move' : 'scale';
  }

  function handleSelectionDrag(e) {
    if (!dragState || !selection) return;
    const d = docPos(e);
    const b = dragState.bbox;
    let sx = 1, sy = 1, dx = 0, dy = 0;
    if (dragState.handle === 'move') {
      dx = d.x - dragState.start.x;
      dy = d.y - dragState.start.y;
    } else {
      const anchorX = dragState.handle === 'ne' || dragState.handle === 'se' ? b.x : b.x + b.w;
      const anchorY = dragState.handle === 'sw' || dragState.handle === 'se' ? b.y : b.y + b.h;
      let w = dragState.handle === 'ne' || dragState.handle === 'se' ? d.x - b.x : (b.x + b.w) - d.x;
      let h = dragState.handle === 'sw' || dragState.handle === 'se' ? d.y - b.y : (b.y + b.h) - d.y;
      w = Math.max(6, Math.abs(w)); h = Math.max(6, Math.abs(h));
      sx = w / Math.max(1, b.w); sy = h / Math.max(1, b.h);
      if (e.shiftKey) { const s2 = Math.max(sx, sy); sx = s2; sy = s2; }
      dx = anchorX - b.x * sx; dy = anchorY - b.y * sy;
    }
    // 从快照重算，避免累积误差
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    dragState.snapshot.forEach(function (snap) {
      const st = snap.stroke;
      for (let i = 0; i < snap.points.length; i++) {
        const p = snap.points[i];
        const np = st.points[i] || (st.points[i] = {});
        np.x = p.x * sx + dx; np.y = p.y * sy + dy; np.p = p.p; np.t = p.t;
        if (np.x < minX) minX = np.x; if (np.x > maxX) maxX = np.x;
        if (np.y < minY) minY = np.y; if (np.y > maxY) maxY = np.y;
      }
      st.size = snap.size * ((sx + sy) / 2);
      ink.recalcBBox(st);
      ink.invalidate(st);
    });
    /* 图形/图片跟着同一套变换走：位移直接加，缩放按 bbox 比例换算 */
    const ss = dragState.shapeSnap || [];
    for (let i = 0; i < ss.length; i++) {
      const o = ss[i], sh = o.sh;
      if (dragState.handle === 'move') {
        sh.x = Math.round(o.x + dx);
        sh.y = Math.round(o.y + dy);
      } else {
        sh.x = Math.round(o.x * sx + dx);
        sh.y = Math.round(o.y * sy + dy);
        sh.w = Math.max(26, Math.round(o.w * sx));
        sh.h = Math.max(20, Math.round(o.h * sy));
      }
      if (sh.kind === 'image') { sh._low = true; IB.shapes.primeLow && IB.shapes.primeLow(sh); }
      minX = Math.min(minX, sh.x); minY = Math.min(minY, sh.y);
      maxX = Math.max(maxX, sh.x + sh.w); maxY = Math.max(maxY, sh.y + sh.h);
    }
    /* 文字跟着同一套变换走：位置按比例换算，字号跟着缩放倍率走 */
    const tt = dragState.textSnap || [];
    for (let i = 0; i < tt.length; i++) {
      const o = tt[i], t = o.o.text;
      t.x = o.x * sx + dx;
      t.y = o.y * sy + dy;
      if (o.w) t.w = Math.max(40, o.w * sx);
      t.size = Math.max(8, Math.min(200, Math.round(o.size * ((sx + sy) / 2))));
      const tb = (IB.text && IB.text.bbox) ? IB.text.bbox(t) : { x: t.x, y: t.y, w: t.w || 200, h: t.size * 1.5 };
      minX = Math.min(minX, tb.x); minY = Math.min(minY, tb.y);
      maxX = Math.max(maxX, tb.x + tb.w); maxY = Math.max(maxY, tb.y + tb.h);
    }
    if (!isFinite(minX)) { minX = 0; minY = 0; maxX = 1; maxY = 1; }
    selection.bbox = { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
    IB.render.invalidate();
    IB.render.invalidateLive();
  }

  function finishSelectionDrag() {
    if (!dragState) return;
    const snap = dragState.snapshot;
    const shapeSnap = dragState.shapeSnap || [];
    /* 长按抓起来但没挪：别塞一条"移动了 0 像素"的撤销记录 */
    let changed = false;
    for (let i = 0; i < snap.length && !changed; i++) {
      const s0 = snap[i], st = s0.stroke;
      const p0 = s0.points[0], p1 = st.points && st.points[0];
      if (!p1) continue;
      if (Math.abs(p1.x - p0.x) > 0.01 || Math.abs(p1.y - p0.y) > 0.01 ||
        Math.abs(st.size - s0.size) > 0.001) changed = true;
    }
    for (let i = 0; i < shapeSnap.length && !changed; i++) {
      const o = shapeSnap[i];
      if (Math.abs(o.sh.x - o.x) > 0.01 || Math.abs(o.sh.y - o.y) > 0.01 ||
        Math.abs(o.sh.w - o.w) > 0.01 || Math.abs(o.sh.h - o.h) > 0.01) changed = true;
    }
    const textSnap = dragState.textSnap || [];
    for (let i = 0; i < textSnap.length && !changed; i++) {
      const o = textSnap[i], t = o.o.text;
      if (Math.abs(t.x - o.x) > 0.01 || Math.abs(t.y - o.y) > 0.01 ||
        Math.abs((t.w || 0) - (o.w || 0)) > 0.01 || Math.abs((t.size || 0) - (o.size || 0)) > 0.01) changed = true;
    }
    if (!changed) {
      shapeSnap.forEach(function (o) { o.sh._low = false; });
      dragState = null;
      return;
    }
    const after = snap.map(function (s) {
      return { stroke: s.stroke, points: s.stroke.points.map(function (p) { return { x: p.x, y: p.y, p: p.p, t: p.t }; }), size: s.stroke.size, bbox: Object.assign({}, s.stroke.bbox) };
    });
    const shapeAfter = shapeSnap.map(function (o) {
      return { sh: o.sh, x: o.sh.x, y: o.sh.y, w: o.sh.w, h: o.sh.h };
    });
    const restore = function (list, shList) {
      list.forEach(function (s) {
        s.stroke.points = s.points.map(function (p) { return { x: p.x, y: p.y, p: p.p, t: p.t }; });
        s.stroke.size = s.size;
        s.stroke.bbox = Object.assign({}, s.bbox);
        ink.invalidate(s.stroke);
      });
      (shList || []).forEach(function (o) {
        o.sh.x = o.x; o.sh.y = o.y; o.sh.w = o.w; o.sh.h = o.h;
      });
      IB.render.invalidate();
      IB.render.invalidateLive();
    };
    const textAfter = textSnap.map(function (o) { const t = o.o.text; return { o: o, x: t.x, y: t.y, w: t.w, size: t.size }; });
    const putText = function (list) {
      list.forEach(function (o2) {
        const t = o2.o.text;
        t.x = o2.x; t.y = o2.y;
        if (o2.w != null) t.w = o2.w;
        if (o2.size != null) t.size = o2.size;
      });
      IB.render.invalidate();
    };
    const hasShapes = shapeSnap.length > 0 || textSnap.length > 0;
    IB.doc.history.push({
      label: dragState.handle === 'move' ? (hasShapes ? '移动内容' : '移动笔迹') : (hasShapes ? '缩放内容' : '缩放笔迹'),
      undo: function () { restore(snap, shapeSnap); putText(textSnap); },
      redo: function () { restore(after, shapeAfter); putText(textAfter); }
    });
    shapeSnap.forEach(function (o) { o.sh._low = false; });
    IB.doc.touch();
    IB.doc.scheduleSave();
    dragState = null;
  }

  /* 选中后改颜色：套索圈出的那几笔整体换色，标错题标答案最常用的一步 */
  T.recolorSelection = function (color) {
    const texts = (selection && selection.texts) || [];
    if (!selection || (!selection.strokes.length && !texts.length) || !color) return false;
    const strokes = selection.strokes;
    const before = strokes.map(function (st) { return st.color; });
    const tBefore = texts.map(function (o) { return o.text.color; });
    const apply = function (list, tlist) {
      strokes.forEach(function (st, i) { st.color = list[i]; ink.invalidate(st); });
      texts.forEach(function (o, i) { if (tlist && tlist[i] != null) o.text.color = tlist[i]; });
      IB.render.invalidate();
      IB.render.invalidateLive();
    };
    apply(strokes.map(function () { return color; }), texts.map(function () { return color; }));
    IB.doc.history.push({
      label: '更换笔迹颜色',
      undo: function () { apply(before, tBefore); },
      redo: function () { apply(strokes.map(function () { return color; }), texts.map(function () { return color; })); }
    });
    IB.doc.touch();
    IB.doc.scheduleSave();
    return true;
  };

  /* 选中后改粗细：乘上一个系数（1.25 / 0.8），比"重设成 N"更不容易把细笔写飞 */
  T.resizeSelection = function (factor) {
    const texts = (selection && selection.texts) || [];
    if (!selection || (!selection.strokes.length && !texts.length)) return false;
    const f = Number(factor) || 1;
    if (Math.abs(f - 1) < 0.001) return false;
    const strokes = selection.strokes;
    const before = strokes.map(function (st) { return st.size; });
    const tBefore = texts.map(function (o) { return o.text.size; });
    const apply = function (list, tlist) {
      strokes.forEach(function (st, i) { st.size = list[i]; ink.invalidate(st); });
      texts.forEach(function (o, i) { if (tlist && tlist[i] != null) o.text.size = tlist[i]; });
      IB.render.invalidate();
      IB.render.invalidateLive();
    };
    apply(strokes.map(function (v) { return U.clamp(v * f, 0.5, 60); }),
      tBefore.map(function (v) { return U.clamp(Math.round((v || 34) * f), 10, 160); }));
    const after = strokes.map(function (st) { return st.size; });
    const tAfter = texts.map(function (o) { return o.text.size; });
    IB.doc.history.push({
      label: '调整笔迹粗细',
      undo: function () { apply(before, tBefore); },
      redo: function () { apply(after, tAfter); }
    });
    IB.doc.touch();
    IB.doc.scheduleSave();
    return true;
  };

  T.deleteSelection = function () {
    if (!selection) return false;
    const sel = selection;
    const shs = (sel.shapes || []).slice();
    if (shs.length) {
      const page = IB.doc.page(sel.pageIdx);
      const before = IB.shapes.beginChange(sel.pageIdx);
      shs.forEach(function (sh) {
        const i = (page.shapes || []).indexOf(sh);
        if (i >= 0) page.shapes.splice(i, 1);
      });
      IB.shapes.commitChange(sel.pageIdx, before, '删除所选对象');
      IB.render.invalidate();
    }
    if (sel.strokes && sel.strokes.length) {
      const groups = (sel.byLayer && sel.byLayer.length) ? sel.byLayer : [{ layerId: sel.layerId, strokes: sel.strokes }];
      IB.doc.history.group('删除所选笔迹', function () {
        groups.forEach(function (g) {
          IB.doc.replaceStrokes(sel.pageIdx, g.layerId, g.strokes, [], '删除所选笔迹');
        });
      });
    }
    const txs = sel.texts || [];
    if (txs.length) {
      IB.doc.history.group('删除所选文字', function () {
        txs.forEach(function (o) { IB.doc.removeText(sel.pageIdx, o.layerId, o.text, '删除所选文字'); });
      });
    }
    clearSelection();
    IB.doc.scheduleSave();
    return true;
  };

  T.nudgeSelection = function (dx, dy) {
    if (!selection) return;
    (selection.shapes || []).forEach(function (sh) {
      sh.x = Math.round(sh.x + dx);
      sh.y = Math.round(sh.y + dy);
    });
    (selection.texts || []).forEach(function (o) {
      o.text.x = Math.round(o.text.x + dx);
      o.text.y = Math.round(o.text.y + dy);
    });
    if (!selection.strokes.length) {
      selection.bbox.x += dx; selection.bbox.y += dy;
      IB.render.invalidate(); IB.render.invalidateLive();
      return;
    }
    const snap = snapshotStrokes(selection.strokes);
    selection.strokes.forEach(function (st, si) {
      for (let i = 0; i < st.points.length; i++) { st.points[i].x += dx; st.points[i].y += dy; }
      ink.recalcBBox(st); ink.invalidate(st);
    });
    selection.bbox = U.bboxOfStrokes(selection.strokes);
    IB.render.invalidate(); IB.render.invalidateLive();
    const after = selection.strokes.map(function (st) { return { stroke: st, points: st.points.map(function (p) { return { x: p.x, y: p.y, p: p.p, t: p.t }; }), size: st.size, bbox: Object.assign({}, st.bbox) }; });
    const restore = function (list) {
      list.forEach(function (s) {
        s.stroke.points = s.points.map(function (p) { return { x: p.x, y: p.y, p: p.p, t: p.t }; });
        s.stroke.size = s.size; s.stroke.bbox = Object.assign({}, s.bbox); ink.invalidate(s.stroke);
      });
      IB.render.invalidate(); IB.render.invalidateLive();
    };
    IB.doc.history.push({ label: '移动笔迹', undo: function () { restore(snap); }, redo: function () { restore(after); } });
  };

  /* ---------------- 平移 / 缩放 ---------------- */
  function startPan(e) {
    mode = 'pan';
    panState = { x: e.clientX, y: e.clientY };
    stage.style.cursor = 'grabbing';
    capture(e);
  }

  /* UI 层自己会滚的东西（设置面板、弹层、页面条、资料抽屉……）不该把滚轮让给画布。
     以前这里无脑 preventDefault + panBy，结果鼠标在设置面板上滚，面板纹丝不动，
     背后的笔记页却在上下跑——这正是"触摸板滑不动设置"的根子。 */
  const WHEEL_UI = '.panel, .popover, .hud, .titlebar, .toolbar, .pagestrip, .bookdrawer, .modal-mask, .page-menu, .textbar, .textedit, .selbar, select, input, textarea';

  let wheelFlush = 0;
  function onWheel(e) {
    /* 第一件事：只要滚轮动过，就先把贴边唤出锁住。
       以前这行写在 WHEEL_UI 判断后面，光标贴在左边带里滚轮缩放时事件
       target 是页面条/工具栏，直接 return，锁根本没上 —— 面板就在缩放时滑出来了。 */
    if (IB.ui && IB.ui.edgeHold) IB.ui.edgeHold();
    if (e.target && e.target.closest && e.target.closest(WHEEL_UI)) return;
    e.preventDefault();
    const r = rect();
    const px = e.clientX - r.left, py = e.clientY - r.top;
    /* 缩放和平移时手在滚轮/触控板上，光标是不动的；光标要是正好停在左边带里，
       贴边唤出会在这时候把页面条顶出来。视图一动手，就先把它按住。 */
    if (IB.ui && IB.ui.edgeHold) IB.ui.edgeHold();
    if (e.ctrlKey || e.metaKey) {
      // 触控板捏合和鼠标滚轮的量级差着一个数量级：捏合一次只推几像素，
      // 滚轮一格就是 100~120。以前共用 0.012 的系数，滚轮刚好、触控板几乎不动。
      // 现在按这一下的幅度分开取系数，两种设备每一下的手感才差不多。
      let dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 16;
      else if (e.deltaMode === 2) dy *= 100;
      const k = Math.abs(dy) < 30 ? 0.022 : 0.0115;
      // 限幅：触控板惯性 / 鼠标一格 120 都可能让指数爆掉（一次 ×4），
      // 视图会被甩到空白处，看起来就是「放大到一定程度画面全没了」。
      const factor = U.clamp(Math.exp(-dy * k), 0.62, 1.7);
      IB.render.zoomAt(px, py, factor);
    } else if (e.shiftKey) {
      IB.render.panBy(-e.deltaY, 0);
    } else {
      IB.render.panBy(-e.deltaX, -e.deltaY);
    }
    /* 滚轮停下 90ms 就把画面换成真帧：不再等一个 110ms 的兜底计时，
       松手那一刻看到的就是清楚的内容，而不是一张被拉过去的旧图。 */
    clearTimeout(wheelFlush);
    wheelFlush = setTimeout(function () {
      wheelFlush = 0;
      if (IB.render.flushPreview) IB.render.flushPreview();
    }, 90);
  }

  /* ---------------- 触控（掌托防误触开关） ---------------- */
  function touchEnabled() {
    return !!IB.doc.doc.settings.touchGestures;
  }

  function handleTouchDown(e) {
    if (!touchEnabled()) return;          // 关闭时彻底忽略手指
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touches.size === 2) {
      const pts = Array.from(touches.values());
      pinch = {
        dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y),
        cx: (pts[0].x + pts[1].x) / 2,
        cy: (pts[0].y + pts[1].y) / 2,
        scale: IB.render.view.scale
      };
      mode = 'pinch';
    } else if (touches.size === 1) {
      panState = { x: e.clientX, y: e.clientY };
      mode = 'touchpan';
    }
  }

  function handleTouchMove(e) {
    if (!touchEnabled() || !touches.has(e.pointerId)) return;
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const pts = Array.from(touches.values());
    if (touches.size === 2 && pinch) {
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      const cx = (pts[0].x + pts[1].x) / 2, cy = (pts[0].y + pts[1].y) / 2;
      const r = rect();
      if (pinch.dist > 5) {
        const target = pinch.scale * (dist / pinch.dist);
        IB.render.setZoom(target, { x: cx - r.left, y: cy - r.top });
      }
      IB.render.panBy(cx - pinch.cx, cy - pinch.cy);
      pinch.cx = cx; pinch.cy = cy;
    } else if (touches.size === 1 && panState) {
      IB.render.panBy(e.clientX - panState.x, e.clientY - panState.y);
      panState.x = e.clientX; panState.y = e.clientY;
    }
  }

  function handleTouchUp(e) {
    touches.delete(e.pointerId);
    if (touches.size < 2) pinch = null;
    if (touches.size === 0) { mode = null; panState = null; }
  }

  /* ---------------- 键盘：临时平移 / 临时橡皮 ---------------- */
  function onKeyDown(e) {
    if (e.code === 'Space' && !isTyping(e)) {
      if (!spaceDown) { spaceDown = true; stage.style.cursor = 'grab'; }
      e.preventDefault();
    }
  }
  function onKeyUp(e) {
    if (e.code === 'Space') { spaceDown = false; if (mode !== 'pan') stage.style.cursor = ''; }
  }
  function isTyping(e) {
    const t = e.target;
    return t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
  }

  /* ---------------- 复制 / 粘贴 ---------------- */
  /* 只做"内部剪贴板"：图形、图片、套索选中的笔迹。
     跨页粘贴也行，坐标原样搬过去再往右下挪一点，看得见挪了。 */
  let clip = null;

  function deepCopy(o) { return JSON.parse(JSON.stringify(o)); }

  T.copySelection = function () {
    /* 一次复制里可能同时有：多层笔迹、几段文字、图片/图形。
       以前只认「当前层笔迹 + 图形」，文字复制不了，跨层圈选还会丢层信息。 */
    const sSel = IB.shapes && IB.shapes.selection && IB.shapes.selection();
    if (!selection || (!selection.strokes.length && !(selection.shapes || []).length && !(selection.texts || []).length)) {
      if (sSel && sSel.type === 'shape' && sSel.shape) {
        clip = { kind: 'mixed', off: 0, data: { byLayer: [], shapes: [deepCopy(sSel.shape)] } };
        return { kind: 'shape', n: 1 };
      }
      return null;
    }
    const groups = (selection.byLayer && selection.byLayer.length)
      ? selection.byLayer
      : [{ layerId: selection.layerId, strokes: selection.strokes }];
    const byLayer = [];
    const groupOf = function (lid) {
      for (let i = 0; i < byLayer.length; i++) if (byLayer[i].layerId === lid) return byLayer[i];
      const g = { layerId: lid, strokes: [], texts: [] };
      byLayer.push(g);
      return g;
    };
    groups.forEach(function (g) {
      if (!g.strokes || !g.strokes.length) return;
      const dst = groupOf(g.layerId);
      g.strokes.forEach(function (st) { dst.strokes.push(deepCopy(st)); });
    });
    (selection.texts || []).forEach(function (o) {
      groupOf(o.layerId).texts.push(deepCopy(o.text));
    });
    const shapes = (selection.shapes || []).map(deepCopy);
    const nSt = byLayer.reduce(function (a, g) { return a + g.strokes.length; }, 0);
    const nTx = byLayer.reduce(function (a, g) { return a + g.texts.length; }, 0);
    if (!nSt && !nTx && !shapes.length) return null;
    clip = { kind: 'mixed', off: 0, data: { byLayer: byLayer, shapes: shapes } };
    return { kind: 'mixed', n: nSt + nTx + shapes.length };
  };

  T.hasClip = function () { return !!clip; };

  /* 粘一份到当前页。每按一次往右下挪一格，连按就是一路排开。
     粘完把「副本」设成选中：以前粘完还选着原件，接着拖/再点复制全作用在原件上，
     看起来就像「复制出来的东西选不中」。 */
  T.paste = function () {
    if (!clip || !clip.data) return false;
    const idx = IB.doc.pageIndex;
    const page = IB.doc.page(idx);
    if (!page) return false;
    const doc = IB.doc.doc;
    const step = (clip.off = (clip.off || 0) + 26);
    const layerById = function (lid) {
      const ls = (doc && doc.layers) || [];
      for (let i = 0; i < ls.length; i++) if (ls[i].id === lid) return ls[i];
      return null;
    };
    const active = IB.doc.activeLayer();
    let blocked = false;
    const plan = [];                 // { layer, strokes:[], texts:[] }
    (clip.data.byLayer || []).forEach(function (g) {
      let layer = layerById(g.layerId) || active;
      if (!layer) return;
      if (layer.locked) { layer = active; }
      if (!layer || layer.locked) { blocked = true; return; }
      plan.push({ layer: layer, strokes: g.strokes || [], texts: g.texts || [] });
    });
    const shpSrc = clip.data.shapes || [];
    if (!plan.length && !shpSrc.length) {
      if (blocked) IB.ui && IB.ui.toast('当前图层已锁定，先解锁再粘贴');
      return false;
    }
    const addedSt = [];   // {arr, st}
    const addedTx = [];   // {arr, t}
    const addedSh = [];
    plan.forEach(function (g) {
      page.ink = page.ink || {};
      const arr = (page.ink[g.layer.id] = page.ink[g.layer.id] || []);
      g.strokes.forEach(function (src) {
        const st = deepCopy(src);
        st.id = U.uid('st');
        st.points = (st.points || []).map(function (pt) { return { x: pt.x + step, y: pt.y + step, p: pt.p, t: pt.t }; });
        ink.recalcBBox(st); ink.invalidate(st);
        arr.push(st);
        addedSt.push({ arr: arr, st: st });
      });
      g.texts.forEach(function (src) {
        const t = deepCopy(src);
        t.id = U.uid('tx');
        t.x = (t.x || 0) + step; t.y = (t.y || 0) + step;
        const tarr = IB.doc.texts(page, g.layer.id);
        tarr.push(t);
        addedTx.push({ arr: tarr, t: t });
      });
    });
    if (shpSrc.length) {
      const lyr = active && !active.locked ? active : null;
      if (!lyr) blocked = true;
      else shpSrc.forEach(function (src) {
        const cc = deepCopy(src);
        cc.id = U.uid('sh');
        cc.x += step; cc.y += step;
        if (!page.shapes) page.shapes = [];
        page.shapes.push(cc);
        addedSh.push(cc);
      });
    }
    const put = function (on) {
      addedSt.forEach(function (o) {
        const i = o.arr.indexOf(o.st);
        if (on && i >= 0) o.arr.splice(i, 1);
        else if (!on && i < 0) o.arr.push(o.st);
      });
      addedTx.forEach(function (o) {
        const i = o.arr.indexOf(o.t);
        if (on && i >= 0) o.arr.splice(i, 1);
        else if (!on && i < 0) o.arr.push(o.t);
      });
      addedSh.forEach(function (cc) {
        const i = (page.shapes || []).indexOf(cc);
        if (on && i >= 0) page.shapes.splice(i, 1);
        else if (!on && i < 0) { page.shapes = page.shapes || []; page.shapes.push(cc); }
      });
      IB.render.invalidate();
      IB.render.invalidateLive();
    };
    IB.doc.history.push({ label: '粘贴内容', undo: function () { put(true); }, redo: function () { put(false); } });

    /* 粘完直接选中刚贴出来的这份 */
    const byLayer = [];
    plan.forEach(function (g) {
      const arrNow = page.ink[g.layer.id] || [];
      const sts = addedSt.filter(function (o) { return o.arr === arrNow; }).map(function (o) { return o.st; });
      if (sts.length) byLayer.push({ layerId: g.layer.id, strokes: sts });
    });
    const allSt = addedSt.map(function (o) { return o.st; });
    const allTx = addedTx.map(function (o) {
      let lid = null;
      ((doc && doc.layers) || []).forEach(function (l) { if (page.texts && page.texts[l.id] === o.arr) lid = l.id; });
      return { layerId: lid || IB.doc.activeLayerId, text: o.t };
    });
    if (allSt.length || allTx.length || addedSh.length) {
      let bx = Infinity, by = Infinity, bx2 = -Infinity, by2 = -Infinity;
      if (allSt.length) {
        const bb = U.bboxOfStrokes(allSt);
        bx = Math.min(bx, bb.x); by = Math.min(by, bb.y);
        bx2 = Math.max(bx2, bb.x + bb.w); by2 = Math.max(by2, bb.y + bb.h);
      }
      allTx.forEach(function (o) {
        const tb = (IB.text && IB.text.bbox) ? IB.text.bbox(o.text) : { x: o.text.x, y: o.text.y, w: 200, h: 40 };
        bx = Math.min(bx, tb.x); by = Math.min(by, tb.y);
        bx2 = Math.max(bx2, tb.x + tb.w); by2 = Math.max(by2, tb.y + tb.h);
      });
      addedSh.forEach(function (sh) {
        const b = IB.shapes.box(sh);
        bx = Math.min(bx, b.x); by = Math.min(by, b.y);
        bx2 = Math.max(bx2, b.x + b.w); by2 = Math.max(by2, b.y + b.h);
      });
      if (!isFinite(bx)) { bx = 0; by = 0; bx2 = 1; by2 = 1; }
      selection = {
        pageIdx: idx,
        layerId: IB.doc.activeLayerId,
        strokes: allSt,
        byLayer: allSt.length ? byLayer.filter(function (g) { return g.strokes && g.strokes.length; }) : [],
        shapes: addedSh,
        texts: allTx,
        bbox: { x: bx, y: by, w: bx2 - bx, h: by2 - by }
      };
      notifySelection();
    }
    IB.doc.touch(); IB.doc.scheduleSave(); IB.render.invalidate();
    if (blocked) IB.ui && IB.ui.toast('有些内容进了锁定图层，先解锁再粘那部分');
    return true;
  };

  /* ---------------- overlay 绘制 ---------------- */
  /* 告诉渲染层本帧 overlay 的占用范围：能局部重绘就局部重绘 */
  T.overlayInfo = function () {
    if (lasso || selection || (T.hover && !live)) return { full: true, box: null };
    if (!live || !live.points.length) return { full: true, box: null };
    const bb = U.bboxOfPoints(live.points);
    const pad = live.size * 1.6 + 6;
    return { full: false, box: { x: bb.x - pad, y: bb.y - pad, w: bb.w + pad * 2, h: bb.h + pad * 2 } };
  };

  /* 实时层这一帧到底占了多大区域（文档坐标）。
     render 拿它做「只清脏区」，避免每帧把整张 live 画布 clearRect 一遍——
     Retina 全屏 clearRect 一次就是几百万像素，悬停移动光标的开销全在这里。 */
  T.overlayBox = function () {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const add = function (x, y, w, h) {
      if (x < x0) x0 = x; if (y < y0) y0 = y;
      if (x + w > x1) x1 = x + w; if (y + h > y1) y1 = y + h;
    };
    const pageX = live ? gesturePageX : overlayPageX;
    const pageY = live ? gesturePageY : overlayPageY;
    const PAD = 64;
    if (live) {
      const pts = live.points;
      if (!pts.length) return null;
      let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        if (p.x < a) a = p.x; if (p.x > c) c = p.x;
        if (p.y < b) b = p.y; if (p.y > d) d = p.y;
      }
      const r = (live.size || 3) * 0.9 + PAD;
      add(a - r + pageX, b - r + pageY, (c - a) + r * 2, (d - b) + r * 2);
    }
    if (lasso && lasso.points.length > 1) {
      const pts = lasso.points;
      let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        if (p.x < a) a = p.x; if (p.x > c) c = p.x;
        if (p.y < b) b = p.y; if (p.y > d) d = p.y;
      }
      add(a - PAD + pageX, b - PAD + pageY, (c - a) + PAD * 2, (d - b) + PAD * 2);
    }
    if (selection && selection.bbox) {
      const b = selection.bbox;
      add(b.x - PAD + pageX, b.y - PAD + pageY, b.w + PAD * 2, b.h + PAD * 2);
    }
    if (IB.shapes && IB.shapes.overlayBoxDoc) {
      const sb = IB.shapes.overlayBoxDoc();
      if (sb) add(sb.x, sb.y, sb.w, sb.h);   /* 已经是文档坐标 */
    }
    const tool = T.effectiveTool();
    if (T.hover && T.isInkTool(tool) && !live) {
      const s = IB.doc.doc.settings;
      const size = tool === 'eraser' ? (s.sizes.eraser || 20) : (s.sizes[tool] || 3);
      const r = size / 2 + PAD;
      add(T.hover.x - r + pageX, T.hover.y - r + pageY, r * 2, r * 2);
    }
    if (x0 === Infinity) return { x: 0, y: 0, w: 0, h: 0 };
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  };

  T.drawOverlay = function (ctx, scale) {
    // 笔迹/套索/选择框/光标全部是页面局部坐标，这里统一补上页面原点
    ctx.save();
    ctx.translate(live ? gesturePageX : overlayPageX, live ? gesturePageY : overlayPageY);
    // 正在写的笔划
    if (live) {
      if (live.brush === 'eraser') ink.drawEraserPreview(ctx, live);
      else ink.draw(ctx, live);
    }
    // 套索路径
    if (lasso && lasso.points.length > 1) {
      const pts = lasso.points;
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      ctx.closePath();
      ctx.fillStyle = 'rgba(86,132,255,0.12)';
      ctx.fill();
      ctx.setLineDash([5 / scale, 4 / scale]);
      ctx.lineWidth = 1.4 / scale;
      ctx.strokeStyle = 'rgba(120,160,255,0.95)';
      ctx.stroke();
      ctx.restore();
    }
    // 选择框
    if (selection) {
      const b = selection.bbox;
      ctx.save();
      ctx.setLineDash([5 / scale, 4 / scale]);
      ctx.lineWidth = 1.3 / scale;
      ctx.strokeStyle = 'rgba(120,160,255,0.95)';
      ctx.strokeRect(b.x, b.y, b.w, b.h);
      ctx.setLineDash([]);
      const hs = 8 / scale;
      const corners = [[b.x, b.y], [b.x + b.w, b.y], [b.x + b.w, b.y + b.h], [b.x, b.y + b.h]];
      ctx.fillStyle = '#EAF0FF';
      ctx.strokeStyle = 'rgba(90,130,255,1)';
      ctx.lineWidth = 1.2 / scale;
      corners.forEach(function (c) {
        ctx.beginPath();
        ctx.rect(c[0] - hs / 2, c[1] - hs / 2, hs, hs);
        ctx.fill(); ctx.stroke();
      });
      ctx.restore();
    }
    // 图形 / 导图的选中框与控制点（可能挂在同屏的另一页上，自己补偿原点差）
    if (IB.shapes) IB.shapes.drawOverlay(ctx, scale, { x: live ? gesturePageX : overlayPageX, y: live ? gesturePageY : overlayPageY });
    // 笔尖光标
    const tool = T.effectiveTool();
    if (T.hover && T.isInkTool(tool) && !live) {
      const s = IB.doc.doc.settings;
      const size = tool === 'eraser' ? (s.sizes.eraser || 20) : (s.sizes[tool] || 3);
      const r = Math.max(2, size / 2);
      ctx.save();
      ctx.beginPath();
      ctx.arc(T.hover.x, T.hover.y, r, 0, Math.PI * 2);
      ctx.strokeStyle = tool === 'eraser' ? 'rgba(255,255,255,0.75)' : 'rgba(120,160,255,0.75)';
      ctx.lineWidth = 1 / scale;
      ctx.stroke();
      if (tool === 'eraser') {
        ctx.fillStyle = 'rgba(255,255,255,0.10)';
        ctx.fill();
      }
      ctx.restore();
    }
    ctx.restore();
  };
})(window.IB);