/* InkBoard - ink.js
 * 笔迹核心：压力→宽度、带状轮廓 Path2D 构建、绘制、命中测试、几何变换。
 *
 * 关键设计：一条笔划 = 四条平行轮廓围成的多边形（ribbon），用 fill 绘制。
 * 因此缩放时是矢量重采样，不会出现位图放大发虚；也便于整体平移/缩放。
 */
window.IB = window.IB || {};
(function (IB) {
  'use strict';
  const U = IB.util;
  const ink = (IB.ink = {});

  /* 笔刷表。
     minRatio：抬到最轻时还剩多少宽度（0 = 完全收尖）
     gamma   ：压感曲线陡峭程度，越大越「一压就粗」
     grain   ：沿笔迹的确定性宽度抖动（铅笔的颗粒感），0 = 光滑
     speed   ：速度调制强度 —— 慢写墨聚而粗、快写拖出细锋，这是「笔锋」的主要来源
     taper   ：起笔/收笔的收尖长度（1 = 默认两三笔尖），0 = 不收
     鼠标写字没有压感（pressure 恒为 0.5），所以 speed + taper 是那批用户的全部笔锋来源。 */
  const BRUSH = {
    pen: { minRatio: 0.16, alpha: 1, composite: 'source-over', gamma: 1.0, speed: 0.34, taper: 1 },
    fineliner: { minRatio: 1, alpha: 1, composite: 'source-over', gamma: 1 },
    pencil: { minRatio: 0.34, alpha: 1, composite: 'source-over', gamma: 1.0, grain: 0.02, speed: 0.30, taper: 1, graphite: true },
    brushpen: { minRatio: 0.06, alpha: 1, composite: 'source-over', gamma: 1.30, speed: 0.58, taper: 1 },
    marker: { minRatio: 1, alpha: 0.96, composite: 'source-over', gamma: 1 },
    highlighter: { minRatio: 1, alpha: 0.34, composite: 'multiply', gamma: 1 },
    eraser: { minRatio: 1, alpha: 1, composite: 'destination-out', gamma: 1 }
  };
  ink.BRUSH = BRUSH;

  /* 笔锋强度：0 = 不做任何自动笔锋（宽度只由压感和粗细决定），1 = 原来的标准手感。
     为什么要这个开关：speed 那一项是拿「位移 / 时间」估出来的，鼠标根本没有压感，
     于是全靠它撑粗细 —— 手一慢笔画就鼓、一快就细，写起来会觉得笔在自作主张。
     数位板用户更明显：压感本来就在管粗细，再叠一层速度调制，粗细就完全不受控了。
     默认 0，宽度只跟压感走；想要传统「起笔收锋、快写拖尖」的毛笔味，自己在设置里开。 */
  ink.flavor = 0;
  ink.setFlavor = function (v) {
    const n = Number(v);
    ink.flavor = isNaN(n) ? 0 : Math.max(0, Math.min(1, n));
  };

  /* 等粗笔刷：宽度与压感无关 */
  const CONST_WIDTH = { fineliner: 1, marker: 1, highlighter: 1, eraser: 1 };

  /* 听录音时把「没挂录音」的笔迹压淡。默认关，由 audio.js 开关 */
  ink.fadeOthers = false;

  /* 某个点上的线宽（未除 2）。
     宽度 = 基准 × 压力响应 × 速度调制 × 首尾收锋，三项叠起来才有「笔锋」：
       · 压力：轻按细、重按粗（数位板 / Apple Pencil 才有真实值）
       · 速度：慢写墨聚而粗，快写拖出细锋（鼠标也有，这是压感缺位时的主力）
       · 收锋：起笔与收笔各两三笔内自然收尖
     noTaper 用于实时层的增量绘制：那时还不知道整笔会有多长，
     末端一律收尖会让笔迹边写边抖。 */
  ink.widthAt = function (stroke, p, i, pts, noTaper) {
    const cfg = BRUSH[stroke.brush] || BRUSH.pen;
    const base = stroke.size;
    if (CONST_WIDTH[stroke.brush]) return base;
    /* 抬笔/落笔那一下，很多数位板和触控笔会报一次 0 压感（有的报 0.01）。
       按 0 算的话，最后一小段就被压到最细，看着就是「突然收了个尖」。
       这里拿相邻点的压感兜一下：只有真正连续的 0 才当 0（比如真的没压）。 */
    let pv = p == null ? 0.5 : p;
    if (pv < 0.05 && pts && i != null) {
      const pvPrev = pts[i - 1] && pts[i - 1].p;
      const pvNext = pts[i + 1] && pts[i + 1].p;
      if (pvPrev != null && pvPrev > 0.05) pv = pvPrev;
      else if (pvNext != null && pvNext > 0.05) pv = pvNext;
    }
    const q = U.pressureCurve(pv, cfg.gamma);
    const fl0 = ink.flavor || 0;
    /* 笔锋关掉的时候，压感只剩很窄的一条带（0.86~1）。
       以前这里仍然用笔刷自己的 minRatio（钢笔低到 0.16）：手轻一点、抬笔收尾时
       线宽掉到六分之一，看上去就是一根带尖的笔锋——开关明明关了，看着却没关。
       现在关就是真的关：整条线粗细基本一致，只留一点点按压力度。 */
    /* 压感永远管粗细，flavor 只管速度调制与首尾收锋。
       以前 flavor=0 时压感被塞进 0.86~1 这 14% 的窄带里——数位板上
       「HUD 里压感数字在跳、笔迹粗细纹丝不动」就是这么来的，
       而设置里那句提示明明写着「线宽只听压感」。现在是真的只听压感：
       轻按到四分之一，重按到满宽（笔刷自己的 minRatio 更极端时退回 0.25，
       免得一抬笔就收成针尖）。 */
    const pr = Math.max(0.25, cfg.minRatio);
    let w;
    if (stroke.pen === true) {
      w = base * (pr + (1 - pr) * q);
      /* 这一笔是写到一半才认出「原来是支笔」的：起笔那几个点原本按等宽画过，
   直接换成压感模型会看到一截突然变细。这里用 4 个点的长度从旧宽度过渡到新宽度，
      抬笔整笔重绘时也平滑，不会「写完才变样」。 */
      if (stroke.penFrom != null && i != null && i < stroke.penFrom) {
        const w0 = base * (0.86 + 0.14 * q);
        const t = Math.max(0, Math.min(1, (i - (stroke.penFrom - 4)) / 4));
        w = w0 * (1 - t) + w * t;
      }
    } else if (fl0 > 0) {
      w = base * (cfg.minRatio + (1 - cfg.minRatio) * q);
    } else {
      /* 没有 pen 标记的老笔迹、以及鼠标/手指写的：维持原样，
         不然打开旧笔记会整页变细。 */
      w = base * (0.86 + 0.14 * q);
    }
    if (cfg.grain && i != null) {
      // 确定性伪随机：同一个点索引永远得到同一个宽度，
      // 这样实时增量绘制和整笔重绘的颗粒完全对得上，不会闪。
      const v = Math.sin(i * 12.9898 + 4.1414) * 43758.5453;
      w *= 1 - cfg.grain + cfg.grain * 2 * (v - Math.floor(v));
    }
    if (pts && pts.length > 2 && i != null) {
      /* 速度调制：用「邻两点的位移 / 时间差」，不额外存字段，
         老文档里的笔迹也能立刻享受到新的笔锋。 */
      const fl = ink.flavor || 0;
      if (cfg.speed && fl > 0) {
        const a = pts[Math.max(0, i - 1)];
        const b = pts[Math.min(pts.length - 1, i + 1)];
        const dt = Math.max(1, (b.t || 0) - (a.t || 0));
        const sp = Math.hypot(b.x - a.x, b.y - a.y) / dt;   // doc px / ms
        const s = Math.min(1, sp / 1.8);
        /* 按 fl 在原值与 1 之间插值：fl=0 时这个系数恒等于 1，一点笔锋都不加 */
        const m = (1 + cfg.speed) / (1 + cfg.speed * s * 3);
        w *= 1 + (m - 1) * fl;
      }
      /* 首尾收锋：太短的笔划（点、小勾）不做，否则会缩成一根刺 */
      if (!noTaper && cfg.taper && fl > 0 && pts.length > 5) {
        const n = pts.length;
        // 收锋长度按笔划长度取比例，短笔划（一个点、一个小勾）不会被整条削细
        const head = Math.max(1, Math.min(2, n * 0.15));
        const tail = Math.max(1.5, Math.min(4, n * 0.22));
        const k = Math.min(1, Math.min(i / head, (n - 1 - i) / tail));
        const t = 0.42 + 0.58 * k;
        w *= 1 - (1 - t) * fl;
      }
    }
    return Math.max(0.4, w);
  };

  /* Catmull-Rom 细分中心线：把采样点之间的折线变成平滑曲线。
     只在「整笔绘制」时做（提交后 / 缩放重绘），不影响实时层增量上屏。 */
  function densify(pts, steps) {
    const n = pts.length;
    if (n < 3 || steps < 1) return pts;
    const out = [pts[0]];
    for (let i = 0; i < n - 1; i++) {
      const p0 = pts[i - 1] || pts[i];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = pts[i + 2] || pts[i + 1];
      /* 折角很急的时候（写”7”的横折、”√”的尖），Catmull-Rom 会在角外侧冲出去，
         冲出去的那一小段中心线再被加宽，就成了肉眼看得见的一个小尖刺。
         所以转角超过 ~57° 的那一段直接退回直线插值 —— 急转本来也不需要圆滑。 */
      const ax = p1.x - p0.x, ay = p1.y - p0.y;
      const bx = p2.x - p1.x, by = p2.y - p1.y;
      const la = Math.hypot(ax, ay) || 1, lb = Math.hypot(bx, by) || 1;
      const sharp = (ax * bx + ay * by) / (la * lb) < 0.55;
      for (let k = 1; k <= steps; k++) {
        const t = k / steps, t2 = t * t, t3 = t2 * t;
        out.push({
          x: sharp ? p1.x + bx * t : 0.5 * (2 * p1.x + (-p0.x + p2.x) * t + (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 + (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3),
          y: sharp ? p1.y + by * t : 0.5 * (2 * p1.y + (-p0.y + p2.y) * t + (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 + (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3),
          p: p1.p + (p2.p - p1.p) * t,
          // 时间也要插值：宽度模型用「位移 / 时间差」估速度，
          // 缺了 t 会让细分点被当成「停笔不动」，整笔重绘时凭空变粗
          t: Math.round((p1.t || 0) + ((p2.t || 0) - (p1.t || 0)) * t)
        });
      }
    }
    return out;
  }
  ink.densify = densify;

  /* ================= 铅笔：石墨颗粒 =================
     以前铅笔只是「一条会抖的深色带」——抬笔看就是支钢笔，因为
     纸张的凹凸根本没参与。真实的铅笔是这样：石墨只压在纸的凸点上，
     凹处留着纸色，所以一笔里有实、有虚、有毛边，来回涂两遍才会变深。

     做法是把一层确定性的石墨纹理当填充图案铺进笔迹轮廓：
       · 纹理里约两成像素完全透明 —— 纸自己透出来，这是「像」的关键；
       · 半透明的石墨点深浅不一，像压在纸纤维上的颗粒；
       · 再垫一层更宽、更淡的图案，做成石墨蹭到纸上的羽化边。
     整条线只压低不透明度是做不到的：那只会得到一条淡灰的钢笔线。

     纹理按颜色缓存，锚在设备像素上（见 pencilPattern 里的 setTransform），
     所以 40% 的整页视图和 400% 的放大视图都是细颗粒，不会糊成一片灰。 */
  const PENCIL_TILE = 128;
  const PENCIl_SOFT = { halo: 1.20, haloA: 0.14, bodyA: 1.0, core: 0.62, coreA: 0.62 };
  const patCache = new Map();

  /* 确定性哈希：同一个像素永远同一个值。重绘、缩放、换页、导出都对得上，
     不会出现「每帧颗粒都在重新摇」的沙沙乱跳。 */
  function h2(x, y, seed) {
    let n = (x * 374761393 + y * 668265263 + (seed || 0) * 1442695041) | 0;
    n = Math.imul(n ^ (n >>> 13), 1274126177) | 0;
    n = n ^ (n >>> 16);
    return (n >>> 0) / 4294967296;
  }

  /* 可平铺的平滑噪声（值噪声 + 双三次插值），用来做「纸的疏密」。
     period 必须是 cell 的整数倍，纹理才能无缝重复。 */
  function vnoise(x, y, cell, period, seed) {
    const per = Math.max(1, Math.round(period / cell));
    const gx = x / cell, gy = y / cell;
    const x0 = Math.floor(gx), y0 = Math.floor(gy);
    const fx = gx - x0, fy = gy - y0;
    const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
    const wr = function (v) { return ((v % per) + per) % per; };
    const a = h2(wr(x0), wr(y0), seed), b = h2(wr(x0 + 1), wr(y0), seed);
    const c = h2(wr(x0), wr(y0 + 1), seed), d = h2(wr(x0 + 1), wr(y0 + 1), seed);
    return (a * (1 - sx) + b * sx) * (1 - sy) + (c * (1 - sx) + d * sx) * sy;
  }

  function pencilPattern(ctx, color) {
    const key = String(color || '#20242C');
    let pat = patCache.get(key);
    if (pat) return pat;
    const cv = document.createElement('canvas');
    cv.width = cv.height = PENCIL_TILE;
    const g = cv.getContext('2d');
    const img = g.createImageData(PENCIL_TILE, PENCIL_TILE);
    const d = img.data;
    for (let y = 0; y < PENCIL_TILE; y++) {
      for (let x = 0; x < PENCIL_TILE; x++) {
        /* 石墨不是白噪声：它被笔尖蹭开、被纸纤维推开，是一小片一小片的。
           所以这里用三层平滑噪声：2px 的蹭痕、8px 的结块、32px 的「这一片压得实不实」。
           逐像素随机只用来撒针孔，不参与主体浓度，否则会变成电视雪花。 */
        const smear = vnoise(x, y, 2, PENCIL_TILE, 5);
        const clump = vnoise(x, y, 8, PENCIL_TILE, 11);
        const patch = vnoise(x, y, 32, PENCIL_TILE, 29);
        let a = (0.62 + 0.38 * smear) * (0.74 + 0.42 * patch);   // 0.46~1.00
        a = Math.min(1, a * (0.86 + 0.20 * clump));
        /* 针孔：约一成面积完全不着墨，纸从这里透出来 */
        if (smear < 0.22 && clump < 0.30) a *= 0.40;      // 纸的凹处：石墨压不上去
        else if (h2(x, y, 7) < 0.02) a *= 0.45;
        const i = (y * PENCIL_TILE + x) * 4;
        d[i] = 255; d[i + 1] = 255; d[i + 2] = 255;
        d[i + 3] = Math.max(0, Math.min(255, Math.round(a * 255)));
      }
    }
    g.putImageData(img, 0, 0);
    /* 白点染成用户颜色：source-in 保留 alpha、换掉颜色，省得解析色值 */
    g.globalCompositeOperation = 'source-in';
    g.fillStyle = key;
    g.fillRect(0, 0, PENCIL_TILE, PENCIL_TILE);
    pat = ctx.createPattern(cv, 'repeat');
    if (pat) patCache.set(key, pat);
    return pat;
  }

  /* 把图案锚回设备像素，并按笔尖粗细放颗粒：
       2px 的细线用亚像素颗粒（否则针孔会把线咬成虚线），
       20px 的宽笔芯才该出现几像素大的石墨团。
     每笔再按 id 抖一个偏移，几笔叠在一起时颗粒不会整齐对齐成一张网。 */
  function anchorPattern(pat, stroke) {
    if (!pat || !pat.setTransform || typeof DOMMatrix === 'undefined') return;
    const R = IB.render || {};
    const s = (R.view && R.view.scale) || 1;
    const size = (stroke && stroke.size) || 4;
    /* 颗粒按 CSS 像素算，不跟设备像素走：手机屏 3 倍密度下，
       1 设备像素的颗粒会细到看不见，整条线糊成一片平灰。 */
    const grain = Math.max(0.85, Math.min(1.35, 0.8 + size / 26));
    const k = grain / Math.max(0.08, s);
    let tx = 0, ty = 0;
    const id = String((stroke && stroke.id) || '');
    if (id) {
      let h = 0;
      for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
      tx = (Math.abs(h) % 97);
      ty = (Math.abs(h >> 7) % 89);
    }
    pat.setTransform(new DOMMatrix([k, 0, 0, k, tx * k, ty * k]));
  }

  /* 铅笔的轮廓：宽一点的那圈当羽化，细一点的是笔芯本体。
     和 ink.getPath 分开缓存，因为同一笔要画两个宽度。 */
  function pencilRibbon(stroke, mult) {
    const key = mult === 1 ? '_p1' : (mult > 1 ? '_ph' : '_pc');
    if (stroke[key]) return stroke[key];
    const n = stroke.points.length;
    const steps = (stroke.smooth === false || n > 700) ? 1 : (n > 260 ? 2 : 3);
    const pts = densify(stroke.points, steps);
    const path = ribbonPath(pts, function (i) {
      return ink.widthAt(stroke, pts[i].p, i, pts) * mult;
    });
    stroke[key] = path;
    return path;
  }

  /* 铅笔的整体浓度：轻擦是浅灰，压重才是黑。
     铅笔的手感一半在宽度、一半在浓淡，只做宽度会像一支会变粗的钢笔。 */
  function pencilWeight(stroke) {
    const pts = stroke.points;
    const step = Math.max(1, Math.floor(pts.length / 24));
    let sum = 0, cnt = 0;
    for (let i = 0; i < pts.length; i += step) {
      sum += (pts[i].p == null ? 0.5 : pts[i].p);
      cnt++;
    }
    const avg = Math.max(0, Math.min(1, cnt ? sum / cnt : 0.5));
    /* 轻擦 0.35、压重 1.0：铅笔的手感一半在宽度、一半在浓淡，
       只做宽度会变成一支会变粗的钢笔。 */
    const w = 0.50 + 0.50 * avg;
    return stroke.alpha != null ? w * Math.max(0.15, Math.min(1, stroke.alpha)) : w;
  }

  function drawPencil(ctx, stroke) {
    if (!stroke.points || !stroke.points.length) return;
    const pat = pencilPattern(ctx, stroke.color);
    if (!pat) return;
    const w = pencilWeight(stroke);
    anchorPattern(pat, stroke);
    const fade = ink.fadeOthers && !stroke.a ? 0.17 : 1;
    ctx.save();
    ctx.fillStyle = pat;
    /* 三层：蹭到纸上的灰晕 / 笔迹本体 / 压得最实的笔芯。
       笔芯层让一笔中间深、两边淡，这是铅笔横截面本来就有的样子。 */
    ctx.globalAlpha = Math.min(1, w * PENCIl_SOFT.haloA) * fade;
    ctx.fill(pencilRibbon(stroke, PENCIl_SOFT.halo));
    ctx.globalAlpha = Math.min(1, w * PENCIl_SOFT.bodyA) * fade;
    ctx.fill(pencilRibbon(stroke, 1));
    ctx.globalAlpha = Math.min(1, w * PENCIl_SOFT.coreA) * fade;
    ctx.fill(pencilRibbon(stroke, PENCIl_SOFT.core));
    ctx.restore();
  }

  ink.pencilPattern = pencilPattern;
  ink.drawPencil = drawPencil;
  ink.pencilWeight = pencilWeight;

  /* 圆心点（单点笔划） */
  function dotPath(x, y, r) {
    const p = new Path2D();
    p.moveTo(x + r, y);
    p.arc(x, y, r, 0, Math.PI * 2);
    return p;
  }

  /* 由中心线 + 宽度函数生成带状轮廓。
     做法：逐段生成左右侧偏移点，在顶点用「尖角接头（miter）」把两侧接起来，
     再在每个顶点补一个圆接头兜底。这样快速转折（写"√""7""十"）不会出现缺口，
     而且整条笔划始终是**一条 Path2D、一次 fill**，半透明笔刷不会自叠加变深。 */
  function buildOutline(pts, wf) {
    const n = pts.length;
    if (n === 1) return null;

    const DX = [], DY = [], NX = [], NY = [], H = [];
    for (let i = 0; i < n; i++) H.push(Math.max(0.16, wf(i) / 2));
    for (let i = 0; i < n - 1; i++) {
      const dx = pts[i + 1].x - pts[i].x, dy = pts[i + 1].y - pts[i].y;
      const len = Math.hypot(dx, dy) || 1;
      DX.push(dx / len); DY.push(dy / len);
      NX.push(-dy / len); NY.push(dx / len);
    }

    const L0 = [], L1 = [], R0 = [], R1 = [];
    for (let i = 0; i < n - 1; i++) {
      const a = pts[i], b = pts[i + 1];
      L0.push({ x: a.x + NX[i] * H[i], y: a.y + NY[i] * H[i] });
      L1.push({ x: b.x + NX[i] * H[i + 1], y: b.y + NY[i] * H[i + 1] });
      R0.push({ x: a.x - NX[i] * H[i], y: a.y - NY[i] * H[i] });
      R1.push({ x: b.x - NX[i] * H[i + 1], y: b.y - NY[i] * H[i + 1] });
    }

    /* 两条偏移线的交点；近共线时返回 null 走斜面接头 */
    function miter(P, di, Q, dj, ref, hw) {
      const den = DX[di] * DY[dj] - DY[di] * DX[dj];
      if (Math.abs(den) < 1e-6) return null;
      const t = ((Q.x - P.x) * DY[dj] - (Q.y - P.y) * DX[dj]) / den;
      const m = { x: P.x + DX[di] * t, y: P.y + DY[di] * t };
      /* 限幅是这里的关键：miter 最长能伸到 hw / sin(θ/2)，
         原来给到 5 倍，写急转角时那根接头就直愣愣戳出去，看着像凭空多了一个尖。
         收到 1.25 倍，转角一急就直接改走斜面（等于圆角过渡），轮廓始终贴着笔画。 */
      if (Math.hypot(m.x - ref.x, m.y - ref.y) > hw * 1.25) return null; // 尖角过长，退化为斜面
      return m;
    }

    const poly = [L0[0]];
    for (let i = 0; i < n - 1; i++) {
      poly.push(L1[i]);
      if (i < n - 2) {
        const ref = pts[i + 1];
        const hw = Math.max(H[i + 1], H[i + 2]);
        const m = miter(L1[i], i, L0[i + 1], i + 1, ref, hw);
        poly.push(m || L0[i + 1]);
      }
    }
    poly.push(R1[n - 2]);
    for (let i = n - 2; i >= 0; i--) {
      poly.push(R0[i]);
      if (i > 0) {
        const ref = pts[i];
        const hw = Math.max(H[i], H[i + 1]);
        const m = miter(R0[i], i, R1[i - 1], i - 1, ref, hw);
        if (m) poly.push(m);
      }
    }

    /* 统一环绕方向：多边形与圆接头必须同向，否则 nonzero 填充会在重叠处互相抵消出小洞 */
    let area = 0;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      area += poly[j].x * poly[i].y - poly[i].x * poly[j].y;
    }
    if (area < 0) poly.reverse();
    return { poly: poly, H: H };
  }

  /* 供测试/排查用：直接拿到轮廓顶点（含接头），不需要真的建 Path2D */
  ink.outlineOf = function (stroke) {
    const n = stroke.points.length;
    const steps = (stroke.smooth === false || stroke.brush === 'pencil') ? 1 : (n > 700 ? 1 : (n > 260 ? 2 : 3));
    const pts = densify(stroke.points, steps);
    const o = buildOutline(pts, function (i) { return ink.widthAt(stroke, pts[i].p, i, pts); });
    return o ? { poly: o.poly, H: o.H, pts: pts } : { poly: [], H: [], pts: pts };
  };

  function ribbonPath(pts, wf) {
    const n = pts.length;
    const p = new Path2D();
    if (n === 1) return dotPath(pts[0].x, pts[0].y, Math.max(0.4, wf(0) / 2));
    const o = buildOutline(pts, wf);
    const poly = o.poly, H = o.H;

    p.moveTo(poly[0].x, poly[0].y);
    for (let i = 1; i < poly.length; i++) p.lineTo(poly[i].x, poly[i].y);
    p.closePath();

    // 圆接头兜底（也顺便让起笔/收笔是圆头）
    for (let i = 0; i < n; i++) {
      p.moveTo(pts[i].x + H[i], pts[i].y);
      p.arc(pts[i].x, pts[i].y, H[i], 0, Math.PI * 2);
    }
    return p;
  }

  /* 标准图形路径（描边模式，用 lineWidth 控制粗细） */
  function shapePath(stroke) {
    const p = new Path2D();
    const pts = stroke.points;
    const type = stroke.shape;
    if (type === 'line') {
      p.moveTo(pts[0].x, pts[0].y);
      p.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].y);
    } else if (type === 'rect') {
      const bb = U.bboxOfPoints(pts);
      p.rect(bb.x, bb.y, bb.w, bb.h);
    } else if (type === 'ellipse') {
      const bb = U.bboxOfPoints(pts);
      p.ellipse(bb.x + bb.w / 2, bb.y + bb.h / 2, Math.max(0.5, bb.w / 2), Math.max(0.5, bb.h / 2), 0, 0, Math.PI * 2);
    }
    return p;
  }

  /* 取（并缓存）笔划的 Path2D —— 文档坐标系 */
  ink.getPath = function (stroke) {
    if (stroke._path && !stroke._pathDirty) return stroke._path;
    let path;
    if (stroke.shape && stroke.mode !== 'fill') {
      path = shapePath(stroke);
    } else {
      const n = stroke.points.length;
      // 铅笔不做细分：颗粒宽度按点索引取值，实时层与提交后必须索引一致
      const steps = (stroke.smooth === false || stroke.brush === 'pencil') ? 1 : (n > 700 ? 1 : (n > 260 ? 2 : 3));
      const pts = densify(stroke.points, steps);
      path = ribbonPath(pts, function (i) { return ink.widthAt(stroke, pts[i].p, i, pts); });
    }
    stroke._path = path;
    stroke._pathDirty = false;
    return path;
  };

  ink.invalidate = function (stroke) {
    stroke._pathDirty = true; stroke._path = null;
    stroke._p1 = null; stroke._ph = null; stroke._pc = null;   // 铅笔的三条轮廓
  };

  /* 绘制一条笔划。ctx 需已设置好文档坐标系变换。 */
  /* 增量绘制：只画「第 from 个点」新引入的那一小段（梯形 + 圆接头）。
     书写时的实时层用这个，避免每帧重建整条笔划轮廓 —— 这是书写跟手的命脉。 */
  ink.drawTail = function (ctx, stroke, from) {
    const pts = stroke.points;
    if (from < 1 || from >= pts.length) return;
    if (stroke.shape) return;
    const cfg = BRUSH[stroke.brush] || BRUSH.pen;
    if (cfg.composite !== 'source-over') return;
    const a = pts[from - 1], b = pts[from];
    const wa = ink.widthAt(stroke, a.p, from - 1, pts, true) / 2, wb = ink.widthAt(stroke, b.p, from, pts, true) / 2;
    const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy);
    if (len < 1e-4) return;
    const nx = -dy / len, ny = dx / len;
    ctx.save();
    const alpha = stroke.alpha != null ? stroke.alpha : cfg.alpha;
    if (alpha !== 1) ctx.globalAlpha = alpha;
    ctx.fillStyle = stroke.color;
    ctx.beginPath();
    ctx.moveTo(a.x + nx * wa, a.y + ny * wa);
    ctx.lineTo(b.x + nx * wb, b.y + ny * wb);
    ctx.lineTo(b.x - nx * wb, b.y - ny * wb);
    ctx.lineTo(a.x - nx * wa, a.y - ny * wa);
    ctx.closePath();
    ctx.fill();
    ctx.beginPath();               // 圆接头：保证与上一段严丝合缝
    ctx.arc(b.x, b.y, wb, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  };

  /* 这条笔划能否用增量方式上屏（不透明、非橡皮、非形状） */
  ink.canAppend = function (stroke) {
    if (!stroke || stroke.shape) return false;
    const cfg = BRUSH[stroke.brush] || BRUSH.pen;
    /* 铅笔走整笔重绘：颗粒是多层填出来的，
       逐段追加会让每个采样点的接缝叠出一颗更深的「珠子」。 */
    if (cfg.graphite) return false;
    if (cfg.composite !== 'source-over') return false;
    const alpha = stroke.alpha != null ? stroke.alpha : cfg.alpha;
    return alpha >= 0.9;
  };

  /* 笔刷字段默认（供 UI / 测试查询） */
  ink.BRUSHES = ['pen', 'fineliner', 'pencil', 'brushpen', 'marker', 'highlighter'];
  ink.BRUSH_NAME = {
    pen: '钢笔', fineliner: '针管笔', pencil: '铅笔',
    brushpen: '毛笔', marker: '马克笔', highlighter: '荧光笔', eraser: '橡皮'
  };

  ink.draw = function (ctx, stroke) {
    if (!stroke.points || !stroke.points.length) return;
    const cfg = BRUSH[stroke.brush] || BRUSH.pen;
    if (cfg.graphite) { drawPencil(ctx, stroke); return; }
    ctx.save();
    if (cfg.composite !== 'source-over') ctx.globalCompositeOperation = cfg.composite;
    /* 录音播放时：没挂录音的笔迹变淡（Xournal++ 的 fadeOutNonAudio）。
       乘上去而不是覆盖，荧光笔那种本来半透明的笔迹才不会突然变实。 */
    const fade = ink.fadeOthers && !stroke.a ? 0.17 : 1;
    const alpha = (stroke.alpha != null ? stroke.alpha : cfg.alpha) * fade;
    if (alpha !== 1) ctx.globalAlpha = alpha;
    const path = ink.getPath(stroke);
    if (stroke.shape && stroke.mode !== 'fill') {
      ctx.strokeStyle = stroke.color;
      ctx.lineWidth = stroke.size;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.stroke(path);
    } else {
      ctx.fillStyle = stroke.color;
      ctx.fill(path);
    }
    ctx.restore();
  };

  /* 半透明橡皮预览（像素擦除时的实时提示） */
  ink.drawEraserPreview = function (ctx, stroke) {
    const cfg = BRUSH[stroke.brush] || BRUSH.eraser;
    ctx.save();
    ctx.globalAlpha = 0.28;
    ctx.strokeStyle = '#8A8F99';
    ctx.lineWidth = Math.max(1, stroke.size * 0.9);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const pts = stroke.points;
    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(pts[0].x, pts[0].y, Math.max(0.7, stroke.size / 2), 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(140,145,155,.35)';
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) {
        const mid = { x: (pts[i - 1].x + pts[i].x) / 2, y: (pts[i - 1].y + pts[i].y) / 2 };
        ctx.quadraticCurveTo(pts[i - 1].x, pts[i - 1].y, mid.x, mid.y);
      }
      ctx.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].y);
      ctx.stroke();
    }
    ctx.restore();
  };

  /* 新建笔划对象 */
  ink.create = function (o) {
    const stroke = {
      id: U.uid('s'),
      brush: o.brush || 'pen',
      color: o.color || '#20242C',
      size: o.size || 3,
      alpha: o.alpha,
      shape: o.shape || null,
      mode: o.mode || (o.shape ? 'stroke' : 'fill'),
      points: o.points || [],
      /* 这一笔是不是数位笔写的。宽度模型要据此决定压感算不算数：
         鼠标/手指的 pressure 恒为 0.5，套强压感公式会把整条线压细。 */
      pen: o.pen === true ? true : undefined,
      t0: o.t0 != null ? o.t0 : Date.now()
    };
    if (stroke.pen === undefined) delete stroke.pen;
    ink.recalcBBox(stroke);
    return stroke;
  };

  ink.recalcBBox = function (stroke) {
    const bb = U.bboxOfPoints(stroke.points);
    const pad = (stroke.size || 2) / 2 + 1;
    stroke.bbox = { x: bb.x - pad, y: bb.y - pad, w: bb.w + pad * 2, h: bb.h + pad * 2 };
    return stroke.bbox;
  };

  /* 命中测试：点到中心线距离 < 半宽 + 容差 */
  ink.hit = function (stroke, x, y, tol) {
    const pts = stroke.points;
    if (!pts || !pts.length) return false;
    const r = Math.max(1.5, ink.widthAt(stroke, 0.6) / 2) + (tol || 0);
    const bb = stroke.bbox;
    if (bb && (x < bb.x - r || x > bb.x + bb.w + r || y < bb.y - r || y > bb.y + bb.h + r)) return false;
    if (pts.length === 1) return Math.hypot(x - pts[0].x, y - pts[0].y) <= r;
    for (let i = 1; i < pts.length; i++) {
      if (U.distToSegment({ x: x, y: y }, pts[i - 1], pts[i]) <= r) return true;
    }
    return false;
  };

  /* 落笔点是否与笔划相交（整笔划擦除用，容差更宽松） */
  ink.hitEraser = function (stroke, x, y, radius) {
    const pts = stroke.points;
    if (!pts || !pts.length) return false;
    const bb = stroke.bbox;
    if (bb && (x < bb.x - radius || x > bb.x + bb.w + radius || y < bb.y - radius || y > bb.y + bb.h + radius)) return false;
    if (pts.length === 1) return Math.hypot(x - pts[0].x, y - pts[0].y) <= radius + 2;
    for (let i = 1; i < pts.length; i++) {
      if (U.distToSegment({ x: x, y: y }, pts[i - 1], pts[i]) <= radius) return true;
    }
    return false;
  };

  /* 仿射变换（移动/缩放）：dx,dy 平移；sx,sy 以原点缩放 */
  ink.transform = function (stroke, m) {
    const pts = stroke.points;
    for (let i = 0; i < pts.length; i++) {
      const x = pts[i].x, y = pts[i].y;
      pts[i].x = x * m.sx + m.dx;
      pts[i].y = y * m.sy + m.dy;
    }
    stroke.size = stroke.size * ((Math.abs(m.sx) + Math.abs(m.sy)) / 2);
    ink.recalcBBox(stroke);
    ink.invalidate(stroke);
    return stroke;
  };

  ink.clone = function (stroke) {
    const s = JSON.parse(JSON.stringify(stroke, function (k, v) { return k.charAt(0) === '_' ? undefined : v; }));
    s.id = stroke.id;
    return s;
  };

  /* 序列化用：去掉运行时缓存字段 */
  ink.clean = function (stroke) {
    const o = {
      id: stroke.id, brush: stroke.brush, color: stroke.color, size: U.round(stroke.size, 2),
      points: stroke.points.map(function (p) {
        return [U.round(p.x, 2), U.round(p.y, 2), U.round(p.p == null ? 0.5 : p.p, 3), p.t == null ? 0 : Math.round(p.t)];
      }),
      t0: stroke.t0
    };
    if (stroke.alpha != null) o.alpha = stroke.alpha;
    /* 录音锚点：这一笔是在录音的第几毫秒写下的。没录就不写这个字段，
       免得给每一条没录音的笔迹都加两个字节 */
    if (stroke.a && stroke.a.length === 2) o.a = [stroke.a[0], Math.round(stroke.a[1])];
    if (stroke.shape) {
      o.shape = stroke.shape;
      o.mode = stroke.mode || 'stroke';
    }
    return o;
  };

  ink.fromClean = function (o) {
    const s = {
      id: o.id, brush: o.brush, color: o.color, size: o.size,
      alpha: o.alpha, shape: o.shape || null, mode: o.mode || (o.shape ? 'stroke' : 'fill'),
      t0: o.t0,
      points: o.points.map(function (a) { return { x: a[0], y: a[1], p: a[2], t: a[3] }; })
    };
    if (o.a && o.a.length === 2) s.a = [o.a[0], o.a[1]];
    ink.recalcBBox(s);
    return s;
  };
})(window.IB);