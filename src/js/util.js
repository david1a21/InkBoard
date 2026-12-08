/* InkBoard - util.js
 * 纯工具层：几何、包围盒、抽稀、形状识别、平滑滤波。
 * 不依赖 DOM，方便单独测试。
 */
window.IB = window.IB || {};
(function (IB) {
  'use strict';
  const U = (IB.util = {});

  U.uid = function (p) {
    return (p || 'id') + '_' + Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-3);
  };
  U.clamp = function (v, a, b) { return v < a ? a : v > b ? b : v; };
  U.lerp = function (a, b, t) { return a + (b - a) * t; };
  U.dist = function (a, b) { return Math.hypot(a.x - b.x, a.y - b.y); };
  U.round = function (v, n) { const m = Math.pow(10, n || 2); return Math.round(v * m) / m; };
  U.now = function () { return (window.performance && performance.now()) || Date.now(); };

  /* ---------------- 包围盒 ---------------- */
  U.bboxOfPoints = function (pts) {
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (p.x < x1) x1 = p.x;
      if (p.y < y1) y1 = p.y;
      if (p.x > x2) x2 = p.x;
      if (p.y > y2) y2 = p.y;
    }
    if (x1 === Infinity) return { x: 0, y: 0, w: 0, h: 0 };
    return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
  };
  U.bboxUnion = function (a, b) {
    if (!a) return b; if (!b) return a;
    const x1 = Math.min(a.x, b.x), y1 = Math.min(a.y, b.y);
    const x2 = Math.max(a.x + a.w, b.x + b.w), y2 = Math.max(a.y + a.h, b.y + b.h);
    return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
  };
  U.bboxOfStrokes = function (strokes) {
    let b = null;
    for (let i = 0; i < strokes.length; i++) b = U.bboxUnion(b, strokes[i].bbox || U.bboxOfPoints(strokes[i].points));
    return b;
  };
  U.bboxExpand = function (b, m) { return { x: b.x - m, y: b.y - m, w: b.w + m * 2, h: b.h + m * 2 }; };
  U.bboxIntersects = function (a, b) {
    return !(a.x + a.w < b.x || b.x + b.w < a.x || a.y + a.h < b.y || b.y + b.h < a.y);
  };
  U.bboxContains = function (outer, inner) {
    return inner.x >= outer.x && inner.y >= outer.y &&
      inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;
  };

  /* ---------------- 多边形 ---------------- */
  U.pointInPolygon = function (pt, poly) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i].x, yi = poly[i].y, xj = poly[j].x, yj = poly[j].y;
      if (((yi > pt.y) !== (yj > pt.y)) && (pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi + 1e-12) + xi)) inside = !inside;
    }
    return inside;
  };
  U.distToSegment = function (p, a, b) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const l2 = dx * dx + dy * dy;
    if (l2 < 1e-9) return Math.hypot(p.x - a.x, p.y - a.y);
    let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2;
    t = U.clamp(t, 0, 1);
    return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
  };

  /* 判断笔划是否被套索命中（采样点+线段中心） */
  U.strokeInPolygon = function (stroke, poly) {
    const pts = stroke.points;
    if (!pts || !pts.length) return false;
    const bb = stroke.bbox || U.bboxOfPoints(pts);
    const pbb = U.bboxOfPoints(poly);
    if (!U.bboxIntersects(bb, pbb)) return false;
    const step = Math.max(1, Math.floor(pts.length / 24));
    for (let i = 0; i < pts.length; i += step) if (U.pointInPolygon(pts[i], poly)) return true;
    // 端点都不在内部时，检查笔划包围盒中心
    if (U.pointInPolygon({ x: bb.x + bb.w / 2, y: bb.y + bb.h / 2 }, poly)) return true;
    return false;
  };

  /* ---------------- 抽稀 (Ramer–Douglas–Peucker) ---------------- */
  U.simplify = function (points, tol) {
    if (points.length <= 2) return points.slice();
    const keep = new Uint8Array(points.length);
    keep[0] = keep[points.length - 1] = 1;
    const stack = [[0, points.length - 1]];
    const t2 = tol * tol;
    while (stack.length) {
      const seg = stack.pop();
      const a = points[seg[0]], b = points[seg[1]];
      let maxD = -1, idx = -1;
      for (let i = seg[0] + 1; i < seg[1]; i++) {
        const p = points[i];
        const dx = b.x - a.x, dy = b.y - a.y;
        const l2 = dx * dx + dy * dy;
        let d2;
        if (l2 < 1e-9) d2 = (p.x - a.x) ** 2 + (p.y - a.y) ** 2;
        else {
          let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2;
          t = U.clamp(t, 0, 1);
          d2 = (p.x - (a.x + t * dx)) ** 2 + (p.y - (a.y + t * dy)) ** 2;
        }
        if (d2 > maxD) { maxD = d2; idx = i; }
      }
      if (maxD > t2 && idx > 0) {
        keep[idx] = 1;
        stack.push([seg[0], idx], [idx, seg[1]]);
      }
    }
    const out = [];
    for (let i = 0; i < points.length; i++) if (keep[i]) out.push(points[i]);
    return out;
  };

  /* 等距重采样（形状识别用） */
  U.resample = function (points, n) {
    if (points.length < 2) return points.slice();
    let total = 0;
    for (let i = 1; i < points.length; i++) total += U.dist(points[i - 1], points[i]);
    const step = total / (n - 1);
    if (step <= 0) return points.slice();
    const out = [points[0]];
    let acc = 0, i = 1, prev = points[0];
    while (i < points.length && out.length < n - 1) {
      const cur = points[i];
      const d = U.dist(prev, cur);
      if (acc + d >= step) {
        const t = (step - acc) / d;
        const np = { x: prev.x + (cur.x - prev.x) * t, y: prev.y + (cur.y - prev.y) * t, p: U.lerp(prev.p || 0.5, cur.p || 0.5, t) };
        out.push(np);
        prev = np;
        acc = 0;
      } else { acc += d; prev = cur; i++; }
    }
    out.push(points[points.length - 1]);
    return out;
  };

  /* ---------------- 形状识别 ---------------- */
  function maxPerp(pts, a, b) {
    let m = 0;
    for (let i = 1; i < pts.length - 1; i++) {
      const d = U.distToSegment(pts[i], a, b);
      if (d > m) m = d;
    }
    return m;
  }

  /**
   * 手绘 → 标准图形。返回 null 表示不像任何图形。
   * 结果作为一条“干净”的笔划点集交给渲染层，仍然完全可撤销。
   */
  U.detectShape = function (points) {
    if (!points || points.length < 8) return null;
    const pts = U.resample(points, 56);
    const bb = U.bboxOfPoints(pts);
    const diag = Math.hypot(bb.w, bb.h);
    if (diag < 12) return null;
    const first = pts[0], last = pts[pts.length - 1];
    const closeGap = U.dist(first, last);
    let len = 0;
    for (let i = 1; i < pts.length; i++) len += U.dist(pts[i - 1], pts[i]);
    const closed = closeGap < diag * 0.28 && len > diag * 1.4;
    const avgP = pts.reduce(function (s, p) { return s + (p.p || 0.5); }, 0) / pts.length;

    // 直线
    if (!closed) {
      const dev = maxPerp(pts, first, last);
      if (dev < Math.max(diag * 0.05, 2.2) && len < U.dist(first, last) * 1.35) {
        return { type: 'line', points: [{ ...first }, { ...last }], avgP };
      }
      return null;
    }

    // 圆 / 椭圆
    let cx = 0, cy = 0;
    for (let i = 0; i < pts.length; i++) { cx += pts[i].x; cy += pts[i].y; }
    cx /= pts.length; cy /= pts.length;
    const radii = pts.map(function (p) { return Math.hypot(p.x - cx, p.y - cy); });
    const mean = radii.reduce(function (a, b) { return a + b; }, 0) / radii.length;
    let variance = 0;
    for (let i = 0; i < radii.length; i++) variance += (radii[i] - mean) ** 2;
    const sd = Math.sqrt(variance / radii.length);
    if (mean > 8 && sd / mean < 0.13 && bb.w > 10 && bb.h > 10) {
      const rx = bb.w / 2, ry = bb.h / 2;
      const ex = bb.x + rx, ey = bb.y + ry;
      const out = [];
      const N = 64;
      for (let i = 0; i <= N; i++) {
        const a = (i / N) * Math.PI * 2;
        out.push({ x: ex + Math.cos(a) * rx, y: ey + Math.sin(a) * ry, p: avgP });
      }
      return { type: 'ellipse', points: out, avgP };
    }

    // 矩形：绝大多数点贴近包围盒四条边
    const tol = Math.max(diag * 0.075, 3);
    let near = 0;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const d = Math.min(
        Math.abs(p.y - bb.y), Math.abs(p.y - (bb.y + bb.h)),
        Math.abs(p.x - bb.x), Math.abs(p.x - (bb.x + bb.w))
      );
      if (d < tol) near++;
    }
    if (near / pts.length > 0.9 && bb.w > 12 && bb.h > 12) {
      const x1 = bb.x, y1 = bb.y, x2 = bb.x + bb.w, y2 = bb.y + bb.h;
      return {
        type: 'rect', avgP,
        points: [
          { x: x1, y: y1, p: avgP }, { x: x2, y: y1, p: avgP },
          { x: x2, y: y2, p: avgP }, { x: x1, y: y2, p: avgP }, { x: x1, y: y1, p: avgP }
        ]
      };
    }
    return null;
  };

  /* ---------------- 平滑滤波器 ---------------- */
  /* 速度自适应：慢写 alpha 大（跟手，保留笔锋）；快写 alpha 小（强平滑，去抖） */
  U.Smoother = function (opts) {
    this.x = 0; this.y = 0; this.p = 0.5; this.init = false;
    this.strength = (opts && opts.strength) || 0.5; // 0..1
  };
  U.Smoother.prototype.push = function (raw, dtMs) {
    const strength = this.strength;
    if (!this.init) {
      this.init = true; this.x = raw.x; this.y = raw.y; this.p = raw.p;
      return { x: raw.x, y: raw.y, p: raw.p };
    }
    const d = Math.hypot(raw.x - this.x, raw.y - this.y);
    const v = dtMs > 0 ? d / dtMs : 0;           // doc px / ms
    const speed = U.clamp(v / 1.6, 0, 1);
    // 慢速：alpha≈0.95 几乎直通；快速：alpha≈0.18 强平滑
    const aSlow = 0.55 + 0.4 * (1 - strength);
    const aFast = 0.42 - 0.28 * strength;
    const alpha = U.lerp(aSlow, aFast, speed);
    this.x += (raw.x - this.x) * alpha;
    this.y += (raw.y - this.y) * alpha;
    this.p += (raw.p - this.p) * 0.45;
    return { x: this.x, y: this.y, p: this.p };
  };

  /* 压力曲线 */
  U.pressureCurve = function (p, gamma) {
    p = U.clamp(p, 0, 1);
    if (!gamma || Math.abs(gamma - 1) < 0.001) return p;
    return Math.pow(p, gamma);
  };

  /* 格式化 */
  U.fmtTime = function (ts) {
    const d = new Date(ts);
    const p2 = function (n) { return n < 10 ? '0' + n : '' + n; };
    return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
  };
  U.fmtBytes = function (n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(2) + ' MB';
  };
  U.debounce = function (fn, ms) {
    let t = null;
    return function () {
      const args = arguments, self = this;
      clearTimeout(t);
      t = setTimeout(function () { fn.apply(self, args); }, ms);
    };
  };
})(window.IB);