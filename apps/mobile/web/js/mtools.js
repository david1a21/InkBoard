/* InkBoard Mobile - mtools.js
 * 触摸输入层。和桌面端 tools.js 的差别：
 *   · 没有 hover / 光标 / 键盘 / 套索，只保留「写、擦、打字」三件事
 *   · 单指写字，双指缩放平移；笔尖优先，笔一出现就压掉手掌触摸
 * 但和 render.js 的实时层契约完全一样（liveSnapshot / drawLiveSegment / drawOverlay），
 * 所以增量上屏、抬笔不空帧这些已经踩平的坑，手机上直接继承。
 */
(function (IB) {
  'use strict';
  const U = IB.util;
  const ink = IB.ink;
  const T = (IB.tools = {});
  const doc = IB.doc;

  T.tool = 'pen';
  T.emit = function () { };   // 界面层会覆盖
  T.latency = 0;
  T.latencyAvg = 0;
  T.lastPressure = 0;
  T.penSeen = false;

  const INK_TOOLS = { pen: 1, fineliner: 1, pencil: 1, brushpen: 1, marker: 1, highlighter: 1 };

  let stage = null;
  let live = null;
  let strokeSeq = 0;
  let smoother = null;
  let strokeStart = 0, lastT = 0, lastDoc = null, lastRawPt = null;
  let pageX = 0, pageY = 0; // 当前页在文档坐标里的原点（并排时 x 不为 0）
  let lastPtAt = 0, lastPenAt = 0;
  const latSamples = [];

  /* 手指/笔：pointerId → 起点，用来判断双指手势 */
  const downs = new Map();
  let gesture = null;       // { d0, scale0, cx, cy, vx, vy }
  let suppressUntil = 0;    // 双指结束后短暂忽略，避免手掌落下画出一条线
  let swipe = null;         // 单指快速滑动翻页

  function activeRect() {
    const r = IB.render.pageRects[IB.doc.pageIndex];
    return r || { x: 0, y: 0 };
  }
  T.refreshPageY = function () {
    const r = activeRect();
    pageX = r.x; pageY = r.y;
  };

  /* 压感是否可信：有些笔/板子被报成 mouse，但 pressure 仍是真实 0~1。
     只认 'pen' 的话，那种设备写出来的线会一根粗细。 */
  function hasRealPressure(e) {
    const p = e.pressure;
    if (p == null) return false;
    if (e.pointerType === 'pen' || e.pointerType === undefined) return true;
    if (e.pointerType === 'touch') return false;
    return p > 0 && p < 1 && Math.abs(p - 0.5) > 0.08;
  }
  function pressureOf(e) {
    if (hasRealPressure(e)) {
      const p = e.pressure;
      if (p == null || p === 0) return 0.35;
      return Math.round(p * 2048) / 2048;
    }
    return 0.55;   // 手指没有压感，给一个稳定的中等值
  }

  function cssPos(e) {
    const r = stage.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  function docPos(e) {
    const c = cssPos(e);
    const d = IB.render.screenToDoc(c.x, c.y);
    return { x: d.x - pageX, y: d.y - pageY };
  }

  /* ---------------- 画笔参数 ---------------- */
  function brushDefaults(tool) {
    const s = IB.doc.doc.settings;
    const size = (s.sizes && s.sizes[tool]) || 4;
    if (tool === 'eraser') return { brush: 'eraser', color: '#000', size: (s.sizes && s.sizes.eraser) || 22 };
    if (tool === 'highlighter') return { brush: 'highlighter', color: s.highlighterColor || '#F2C14E', size: size };
    if (tool === 'marker') return { brush: 'marker', color: s.markerColor || s.color, size: size };
    if (INK_TOOLS[tool]) return { brush: tool, color: s.color || '#22252C', size: size };
    return { brush: 'pen', color: s.color || '#22252C', size: size };
  }
  T.brushDefaults = brushDefaults;

  T.setTool = function (name) {
    T.tool = name;
    if (IB.pdftext) IB.pdftext.setActive(name === 'hand');
    T.emit && T.emit('tool', name);
    return name;
  };

  /* ---------------- 书写 ---------------- */
  function canWrite() {
    const layer = IB.doc.activeLayer();
    if (!layer) return false;
    if (layer.locked) { IB.mui && IB.mui.toast('这一层锁着，先解锁'); return false; }
    if (!layer.visible) { IB.mui && IB.mui.toast('这一层藏着'); return false; }
    return true;
  }

  function startStroke(e) {
    if (!canWrite()) return false;
    T.refreshPageY();
    const d = docPos(e);
    strokeSeq++;
    smoother = new U.Smoother({ strength: (IB.doc.doc.settings.smoothing != null ? IB.doc.doc.settings.smoothing : 0.55) });
    const b = brushDefaults(T.tool);
    live = ink.create({
      brush: b.brush, color: b.color, size: b.size,
      pen: hasRealPressure(e),
      points: [{ x: d.x, y: d.y, p: pressureOf(e), t: 0 }]
    });
    if (IB.audio) IB.audio.bind(live);
    lastDoc = { x: d.x, y: d.y };
    lastRawPt = { x: d.x, y: d.y, p: pressureOf(e) };
    strokeStart = U.now(); lastT = strokeStart; lastPtAt = strokeStart;
    IB.render.invalidateLive();
    return true;
  }

  function addPoint(e, now) {
    if (!live) return;
    const raw = docPos(e);
    const p = pressureOf(e);
    if (live && live.pen !== true && hasRealPressure(e)) { live.pen = true; ink.invalidate(live); }
    const dt = Math.max(1, now - lastT);
    const v = Math.hypot(raw.x - lastDoc.x, raw.y - lastDoc.y) / dt;

    const sm = smoother.push({ x: raw.x, y: raw.y, p: p }, dt);
    const pts = live.points;
    const prev = pts[pts.length - 1];

    const minStep = v > 1.2 ? 1.6 : v > 0.5 ? 0.65 : 0.3;
    if (Math.hypot(sm.x - prev.x, sm.y - prev.y) < minStep && Math.abs(p - prev.p) < 0.06) {
      lastDoc = raw; lastT = now;
      return;
    }
    pts.push({ x: sm.x, y: sm.y, p: p, t: Math.round(now - strokeStart) });
    if (!ink.canAppend(live)) ink.invalidate(live);
    if (v > 2.4) {
      const lx = (prev.x + sm.x) / 2, ly = (prev.y + sm.y) / 2;
      pts.splice(pts.length - 1, 0, { x: lx, y: ly, p: (prev.p + p) / 2, t: Math.round(now - strokeStart - dt / 2) });
    }
    lastDoc = raw; lastT = now;
    lastRawPt = { x: raw.x, y: raw.y, p: p };
    T.lastPressure = p;
    lastPtAt = now;
  }

  function finishStroke() {
    if (!live) return;
    const stroke = live;
    live = null;

    if (lastRawPt) {
      const tail = stroke.points[stroke.points.length - 1];
      if (tail && Math.hypot(lastRawPt.x - tail.x, lastRawPt.y - tail.y) > 0.5) {
        stroke.points.push({ x: lastRawPt.x, y: lastRawPt.y, p: lastRawPt.p, t: Math.round(U.now() - strokeStart) });
      }
      lastRawPt = null;
    }
    if (stroke.points.length === 1) {
      stroke.points.push({ x: stroke.points[0].x + 0.01, y: stroke.points[0].y + 0.01, p: stroke.points[0].p, t: 1 });
    }
    const tol = Math.max(0.3, stroke.size * 0.055);
    if (stroke.points.length > 3) stroke.points = U.simplify(stroke.points, tol);
    ink.recalcBBox(stroke);
    ink.invalidate(stroke);
    commit([stroke]);
    IB.render.invalidateLive();
  }

  function commit(strokes) {
    const pageIdx = IB.doc.pageIndex;
    const layerId = IB.doc.activeLayerId;
    IB.doc.addStrokes(pageIdx, layerId, strokes, { incremental: true });
    const drawn = IB.render.afterStrokeCommit(pageIdx, layerId, strokes);
    if (drawn === false && IB.render.holdLiveForBase) IB.render.holdLiveForBase();
    IB.render.invalidateLive();
    IB.doc.scheduleSave();
    T.emit && T.emit('commit');
  }

  /* ---------------- 橡皮（整笔擦） ---------------- */
  /* 拖动过程中直接把笔划从数组里摘掉（立刻看到效果），
     抬手时再原样放回去、交给 doc.removeStrokes 走正规撤销记录。
     这样视觉是实时的，撤销栈也是干净的一步。 */
  let erased = null;   // [{ s, i }]

  function eraseAt(e) {
    const layer = IB.doc.activeLayer();
    if (!layer || layer.locked) return;
    const d = docPos(e);
    const arr = IB.doc.ink(IB.doc.page(), layer.id);
    if (!arr.length) return;
    const radius = ((IB.doc.doc.settings.sizes && IB.doc.doc.settings.sizes.eraser) || 22) / 2;
    let changed = false;
    for (let i = arr.length - 1; i >= 0; i--) {
      if (ink.hitEraser(arr[i], d.x, d.y, radius)) {
        erased.push({ s: arr[i], i: i });
        arr.splice(i, 1);
        changed = true;
      }
    }
    if (changed) {
      IB.render.invalidate();
      T.emit && T.emit('erase');
    }
  }

  function endErase() {
    const list = erased || [];
    erased = null;
    if (!list.length) return;
    const pageIdx = IB.doc.pageIndex;
    const layerId = IB.doc.activeLayerId;
    const arr = IB.doc.ink(IB.doc.page(pageIdx), layerId);
    // 先原样放回（按原下标），再让 doc 负责摘除 + 记撤销
    list.slice().sort(function (a, b) { return a.i - b.i; }).forEach(function (r) {
      arr.splice(Math.min(r.i, arr.length), 0, r.s);
    });
    IB.doc.removeStrokes(pageIdx, layerId, list.map(function (r) { return r.s; }), '擦除笔迹');
    IB.render.invalidate();
    IB.doc.scheduleSave();
  }

  /* ---------------- 实时层契约（render.js 调用） ---------------- */
  T.liveSnapshot = function () {
    if (!live) return null;
    return { seq: strokeSeq, n: live.points.length, appendable: ink.canAppend(live) };
  };
  T.drawLiveSegment = function (ctx, i) {
    if (!live) return;
    ctx.save();
    ctx.translate(pageX, pageY);
    ink.drawTail(ctx, live, i);
    ctx.restore();
  };
  T.drawOverlay = function (ctx) {
    ctx.save();
    ctx.translate(pageX, pageY);
    if (live) {
      if (live.brush === 'eraser') ink.drawEraserPreview(ctx, live);
      else ink.draw(ctx, live);
    }
    ctx.restore();
  };
  T.onLiveFrame = function () {
    if (!lastPtAt) return;
    const dt = U.now() - lastPtAt;
    if (dt < 0 || dt > 500) return;
    T.latency = Math.round(dt * 10) / 10;
    latSamples.push(T.latency);
    if (latSamples.length > 24) latSamples.shift();
    let sum = 0;
    for (let i = 0; i < latSamples.length; i++) sum += latSamples[i];
    T.latencyAvg = Math.round((sum / latSamples.length) * 10) / 10;
  };

  /* ---------------- 手势 ---------------- */
  function twoFinger() {
    if (downs.size < 2) return null;
    const it = Array.from(downs.values());
    const a = it[0], b = it[1];
    return { d: Math.hypot(a.x - b.x, a.y - b.y), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
  }

  function cancelLive() {
    live = null;
    IB.render.invalidateLive();
  }

  function onDown(e) {
    if (e.pointerType === 'pen') { lastPenAt = U.now(); T.penSeen = true; }
    // 掌拒：笔刚用过，这一小段时间内的触摸当手掌
    if (e.pointerType === 'touch' && U.now() - lastPenAt < 1200) return;
    if (U.now() < suppressUntil) return;

    const c = cssPos(e);
    downs.set(e.pointerId, { x: c.x, y: c.y, at: U.now() });

    if (downs.size === 1) {
      try { stage.setPointerCapture(e.pointerId); } catch (_) { }
      if (T.tool === 'text') { T.emit && T.emit('textTap', { x: c.x, y: c.y }); return; }
      /* 手（选字 / 链接）：这一层由 pdftext 接指针，不能落笔 */
      if (T.tool === 'hand') return;
      /* 点哪听哪：点了就开始放，不落笔 */
      if (T.tool === 'play') {
        if (IB.audio) { const d = docPos(e); IB.audio.playAt(d.x, d.y); }
        return;
      }
      if (T.tool === 'eraser') { erased = []; eraseAt(e); return; }
      swipe = { x0: c.x, y0: c.y, t0: U.now(), moved: 0 };
      startStroke(e);
      e.preventDefault();
      return;
    }

    // 第二根手指落下 → 立刻转手势，撤销刚才那一小截
    if (downs.size === 2) {
      cancelLive();
      swipe = null;
      const g = twoFinger();
      gesture = { d0: Math.max(20, g.d), s0: IB.render.view.scale, cx: g.cx, cy: g.cy, vx: IB.render.view.x, vy: IB.render.view.y };
      e.preventDefault();
    }
  }

  function onMove(e) {
    if (!downs.has(e.pointerId)) return;
    const c = cssPos(e);
    const rec = downs.get(e.pointerId);
    rec.x = c.x; rec.y = c.y;

    if (gesture && downs.size >= 2) {
      const g = twoFinger();
      const k = Math.min(4, Math.max(0.25, g.d / gesture.d0));
      const next = Math.min(IB.render.maxScale, Math.max(IB.render.minScale, gesture.s0 * k));
      // 以捏合中心为锚点缩放，同时跟着两指中点平移
      const v = IB.render.view;
      const anchorDoc = {
        x: (gesture.cx - gesture.vx) / gesture.s0,
        y: (gesture.cy - gesture.vy) / gesture.s0
      };
      v.scale = next;
      v.x = g.cx - anchorDoc.x * next;
      v.y = g.cy - anchorDoc.y * next;
      IB.render.invalidate();
      IB.render.invalidateLive();
      T.refreshPageY();
      e.preventDefault();
      return;
    }

    if (!live && T.tool !== 'eraser') {
      if (swipe) swipe.moved = Math.max(swipe.moved, Math.hypot(c.x - swipe.x0, c.y - swipe.y0));
      return;
    }

    const events = (e.getCoalescedEvents && e.getCoalescedEvents()) || [];
    const list = events.length ? events : [e];
    const now = U.now();
    if (T.tool === 'eraser') { eraseAt(e); e.preventDefault(); return; }
    for (let i = 0; i < list.length; i++) addPoint(list[i], now);
    if (swipe) swipe.moved = Math.max(swipe.moved, Math.hypot(c.x - swipe.x0, c.y - swipe.y0));
    IB.render.invalidateLive();
    e.preventDefault();
  }

  function onUp(e) {
    downs.delete(e.pointerId);
    try { stage.releasePointerCapture(e.pointerId); } catch (_) { }

    if (gesture) {
      if (downs.size < 2) gesture = null;
      if (downs.size === 0) suppressUntil = U.now() + 160;
      return;
    }
    if (downs.size > 0) return;

    if (T.tool === 'eraser') { endErase(); return; }
    if (live) {
      finishStroke();
      swipe = null;
    }
  }

  function onCancel(e) {
    downs.delete(e.pointerId);
    if (gesture && downs.size < 2) gesture = null;
    cancelLive();
    if (erased) endErase();
  }

  T.init = function (el) {
    stage = el || document.getElementById('stage');
    T.refreshPageY();
    stage.addEventListener('pointerdown', onDown, { passive: false });
    stage.addEventListener('pointermove', onMove, { passive: false });
    stage.addEventListener('pointerup', onUp);
    stage.addEventListener('pointercancel', onCancel);
    stage.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    // 双指缩放不能触发浏览器整页缩放
    stage.addEventListener('gesturestart', function (e) { e.preventDefault(); });
    IB.doc.on('change', function () { T.refreshPageY(); });
  };

  T.isDrawing = function () { return !!live; };

  /* 供界面查状态 */
  T.state = function () {
    return {
      tool: T.tool,
      latency: T.latencyAvg,
      pen: T.penSeen,
      color: (IB.doc.doc && IB.doc.doc.settings.color) || '#22252C'
    };
  };
})(window.IB);