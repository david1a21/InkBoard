/* InkBoard - shapes.js
 * 两个东西放在一起：矢量图形（矩形/圆/箭头…）和思维导图。
 *
 * 为什么合成一个模块：它们共享同一套东西——页面局部坐标、命中测试、
 * 选中框与控制点、文字测量、叠加层绘制。拆成两个文件只会互相 import。
 *
 * 交互分工：
 *   tools.js  负责「笔怎么触发」（落笔、长按、拖动中、抬笔）
 *   shapes.js 负责「对象怎么反应」（选中、移动、缩放、编辑、键盘）
 */
window.IB = window.IB || {};
(function (IB) {
  'use strict';
  const U = IB.util;

  const S = (IB.shapes = {});

  /* ================= 通用：文字测量 ================= */

  let mctx = null;
  function meas() {
    if (!mctx) {
      const c = document.createElement('canvas');
      mctx = c.getContext('2d');
    }
    return mctx;
  }
  function fontOf(size, bold, font) {
    return (bold ? '700 ' : '400 ') + size + 'px ' + IB.text.familyCss(font || 'system');
  }

  /* 按宽度断行：中文逐字断，英文尽量不拆单词 */
  function wrapLines(text, size, bold, maxW, font) {
    const ctx = meas();
    ctx.font = fontOf(size, bold, font);
    const out = [];
    String(text == null ? '' : text).split('\n').forEach(function (para) {
      if (!para) { out.push(''); return; }
      let line = '';
      for (let i = 0; i < para.length; i++) {
        const ch = para[i];
        const next = line + ch;
        if (line && ctx.measureText(next).width > maxW) {
          if (/[A-Za-z0-9]/.test(ch)) {
            const sp = line.lastIndexOf(' ');
            if (sp > 0 && line.length - sp < 18) {
              out.push(line.slice(0, sp));
              line = line.slice(sp + 1) + ch;
              continue;
            }
          }
          out.push(line);
          line = ch;
        } else {
          line = next;
        }
      }
      out.push(line);
    });
    return out;
  }
  function textWidth(lines, size, bold, font) {
    const ctx = meas();
    ctx.font = fontOf(size, bold, font);
    let w = 0;
    for (let i = 0; i < lines.length; i++) {
      const v = ctx.measureText(lines[i] || ' ').width;
      if (v > w) w = v;
    }
    return w;
  }

  /* ================= 形状 ================= */

  const KINDS = ['rect', 'round', 'ellipse', 'triangle', 'diamond', 'arrow', 'line', 'note'];

  S.KINDS = KINDS.map(function (k) {
    return {
      id: k,
      name: { rect: '矩形', round: '圆角框', ellipse: '椭圆', triangle: '三角', diamond: '菱形', arrow: '箭头', line: '直线', note: '便签' }[k]
    };
  });

  S.createShape = function (kind, cx, cy, opts) {
    opts = opts || {};
    if (kind === 'video') {
      /* 视频跟图片一样是「对象」：拖动、缩放、置顶、删除、撤销全复用图形那一套。
         和图片唯一的区别是内容不在 src 里——文件躺在 IndexedDB（vid 是钥匙），
         画布上画的是首帧海报，真正播放交给 IB.media 那层 <video>。 */
      const vw = opts.w || 480, vh = opts.h || 270;
      return {
        id: U.uid('sh'),
        kind: 'video',
        x: Math.round(cx - vw / 2), y: Math.round(cy - vh / 2),
        w: Math.round(vw), h: Math.round(vh),
        vid: opts.vid || '',
        poster: opts.poster || '',
        dur: opts.dur || 0,
        vw: opts.vw || 0, vh: opts.vh || 0,
        speed: 1, loop: false, mute: false, t: 0,
        stroke: 'none', fill: 'none', width: 0, dash: 0,
        text: '', size: 28, color: '#2B2A26'
      };
    }
    if (kind === 'image') {
      /* 图片也当「对象」存：拖动、缩放、置顶、删除、撤销全都复用图形那一套 */
      const iw = opts.w || 400, ih = opts.h || 300;
      return {
        id: U.uid('sh'),
        kind: 'image',
        x: Math.round(cx - iw / 2), y: Math.round(cy - ih / 2),
        w: Math.round(iw), h: Math.round(ih),
        src: opts.src || '',
        stroke: 'none', fill: 'none', width: 0, dash: 0,
        text: '', size: 28, color: '#2B2A26'
      };
    }
    const isLine = kind === 'line' || kind === 'arrow';
    const w = isLine ? 280 : 260;
    const h = isLine ? 0 : (kind === 'note' ? 170 : 170);
    const s = IB.doc.doc ? IB.doc.doc.settings : {};
    return {
      id: U.uid('sh'),
      kind: kind,
      x: cx - w / 2,
      y: cy - h / 2,
      w: w,
      h: h,
      stroke: opts.color || s.color || '#B4794A',
      fill: isLine ? 'none' : (kind === 'note' ? 'soft' : 'paper'),
      width: 2.4,
      dash: 0,
      text: '',
      size: kind === 'note' ? 26 : 28,
      color: '#2B2A26'
    };
  };

  function rgba(hex, a) {
    const h = String(hex || '').replace('#', '');
    if (h.length !== 6) return 'rgba(196,150,104,' + a + ')';
    const n = parseInt(h, 16);
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
  }

  function roundRectPath(ctx, x, y, w, h, r) {
    const k = Math.max(0, Math.min(r, Math.min(w, h) / 2));
    ctx.moveTo(x + k, y);
    ctx.lineTo(x + w - k, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + k);
    ctx.lineTo(x + w, y + h - k);
    ctx.quadraticCurveTo(x + w, y + h, x + w - k, y + h);
    ctx.lineTo(x + k, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - k);
    ctx.lineTo(x, y + k);
    ctx.quadraticCurveTo(x, y, x + k, y);
    ctx.closePath();
  }

  /* 归一化后的框（拖成负宽高也能画） */
  S.box = function (sh) {
    return {
      x: Math.min(sh.x, sh.x + sh.w),
      y: Math.min(sh.y, sh.y + sh.h),
      w: Math.abs(sh.w) || 1,
      h: Math.abs(sh.h) || 1
    };
  };

  function pathOf(ctx, sh) {
    const b = S.box(sh);
    ctx.beginPath();
    switch (sh.kind) {
      case 'ellipse':
        ctx.ellipse(b.x + b.w / 2, b.y + b.h / 2, b.w / 2, b.h / 2, 0, 0, Math.PI * 2);
        break;
      case 'triangle':
        ctx.moveTo(b.x + b.w / 2, b.y);
        ctx.lineTo(b.x + b.w, b.y + b.h);
        ctx.lineTo(b.x, b.y + b.h);
        ctx.closePath();
        break;
      case 'diamond':
        ctx.moveTo(b.x + b.w / 2, b.y);
        ctx.lineTo(b.x + b.w, b.y + b.h / 2);
        ctx.lineTo(b.x + b.w / 2, b.y + b.h);
        ctx.lineTo(b.x, b.y + b.h / 2);
        ctx.closePath();
        break;
      case 'line':
      case 'arrow':
        ctx.moveTo(sh.x, sh.y);
        ctx.lineTo(sh.x + sh.w, sh.y + sh.h);
        break;
      case 'round':
        roundRectPath(ctx, b.x, b.y, b.w, b.h, Math.min(18, Math.min(b.w, b.h) * 0.2));
        break;
      case 'note':
        roundRectPath(ctx, b.x, b.y, b.w, b.h, 6);
        break;
      default:
        ctx.rect(b.x, b.y, b.w, b.h);
    }
  }

  function drawTextIn(ctx, sh) {
    if (sh.kind === 'line' || sh.kind === 'arrow') return;
    const text = String(sh.text || '');
    if (!text) return;
    const b = S.box(sh);
    const pad = 14;
    const size = sh.size || 28;
    const lines = wrapLines(text, size, false, Math.max(20, b.w - pad * 2));
    const lh = Math.round(size * 1.4);
    const total = lines.length * lh;
    let y = b.y + (b.h - total) / 2 + (sh.kind === 'note' ? -2 : 0);
    const ctxFont = fontOf(size, false);
    ctx.save();
    ctx.font = ctxFont;
    ctx.fillStyle = sh.color || '#2B2A26';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let i = 0; i < lines.length; i++) {
      ctx.fillText(lines[i], b.x + b.w / 2, y + i * lh + size * 0.06);
    }
    ctx.restore();
  }

  /* 图片：走 render 的图片缓存，加载完再补一帧，免得第一次是空白 */
  /* 拖动/缩放图片期间用一张「低清副本」来画：
     原图动辄 3~20MB，每帧重采样一次会把主线程按在地上，手感就是「拖半天才跟上来」。
     低清副本长边 1200，缩放到屏幕上根本看不出差别，松手后画回原图。 */
  const lowCache = new Map();
  function primeLow(sh) {
    if (sh && sh.pdf) {
      /* PDF 页拖动时用 480 档顶一帧，比等高清渲染快得多 */
      if (IB.pdf && IB.pdf.prefetch) IB.pdf.prefetch(sh.pdf, sh.n, 480);
      return;
    }
    const src = sh && sh.src;
    if (!src || lowCache.has(src)) return;
    const img = IB.render.getImage(src, function () { primeLow(sh); });
    if (!img || !img.complete || !img.naturalWidth) return;
    const k = Math.min(1, 1200 / Math.max(img.naturalWidth, img.naturalHeight));
    if (k > 0.94) { lowCache.set(src, img); return; }
    const cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.round(img.naturalWidth * k));
    cv.height = Math.max(1, Math.round(img.naturalHeight * k));
    const c2 = cv.getContext('2d');
    c2.imageSmoothingQuality = 'high';
    c2.drawImage(img, 0, 0, cv.width, cv.height);
    lowCache.set(src, cv);
  }
  S.primeLow = primeLow;

  /* 按 crop 把源图画到框里（PDF 页、长截图裁白边都靠这一条路径） */
  function paintImg(ctx, img, b, cr) {
    const iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
    if (!iw || !ih) return;
    if (cr && cr.w > 0.001 && cr.h > 0.001 && (cr.x > 0.001 || cr.y > 0.001 || cr.w < 0.999 || cr.h < 0.999)) {
      const sx = Math.max(0, Math.min(1, cr.x)) * iw;
      const sy = Math.max(0, Math.min(1, cr.y)) * ih;
      const sw = Math.max(1, Math.min(iw - sx, cr.w * iw));
      const sh2 = Math.max(1, Math.min(ih - sy, cr.h * ih));
      ctx.drawImage(img, sx, sy, sw, sh2, b.x, b.y, b.w, b.h);
      return;
    }
    ctx.drawImage(img, b.x, b.y, b.w, b.h);
  }

  /* PDF 页对象：位图不在文档里，只记「哪份 PDF 第几页」，翻到才渲染。
     渲染没完成时先铺一层极淡的灰块，等 IB.pdf 通知后整屏补画。 */
  function drawPdfPageShape(ctx, sh, b) {
    const s = (IB.render.view && IB.render.view.scale) || 1;
    const dpr = (IB.render.dpr) || 1;
    let src = null;
    if (sh._low && IB.pdf.peek) src = IB.pdf.peek(sh.pdf, sh.n);
    if (!src) src = IB.pdf.get(sh.pdf, sh.n, Math.max(1, b.w) * s * dpr);
    if (src) {
      try { paintImg(ctx, src, b, sh.crop); } catch (_) { }
      return;
    }
    ctx.save();
    ctx.fillStyle = 'rgba(126,110,92,0.07)';
    ctx.fillRect(b.x, b.y, b.w, b.h);
    ctx.restore();
  }

  function drawImageShape(ctx, sh) {
    const b = S.box(sh);
    if (sh.pdf) { drawPdfPageShape(ctx, sh, b); return; }
    if (!sh.src) {
      ctx.save();
      ctx.fillStyle = 'rgba(120,100,80,0.08)';
      ctx.fillRect(b.x, b.y, b.w, b.h);
      ctx.restore();
      return;
    }
    const low = sh._low ? lowCache.get(sh.src) : null;
    const img = low || IB.render.getImage(sh.src, function () { IB.render.invalidate(); });
    if (img && (img.complete || img.getContext) && (img.naturalWidth || img.width)) {
      /* crop = 只显示源图的一块（0~1 归一化）：PDF 页、长截图裁掉白边都靠它 */
      const cr = sh.crop;
      if (cr && cr.w > 0.001 && cr.h > 0.001 && (cr.x > 0.001 || cr.y > 0.001 || cr.w < 0.999 || cr.h < 0.999)) {
        const iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
        const sx = Math.max(0, Math.min(1, cr.x)) * iw;
        const sy = Math.max(0, Math.min(1, cr.y)) * ih;
        const sw = Math.max(1, Math.min(iw - sx, cr.w * iw));
        const sh2 = Math.max(1, Math.min(ih - sy, cr.h * ih));
        ctx.drawImage(img, sx, sy, sw, sh2, b.x, b.y, b.w, b.h);
        return;
      }
      ctx.drawImage(img, b.x, b.y, b.w, b.h);
      return;
    }
    ctx.save();
    ctx.fillStyle = 'rgba(120,100,80,0.06)';
    ctx.fillRect(b.x, b.y, b.w, b.h);
    ctx.restore();
  }

  /* 视频：画的是「首帧海报 + 播放徽标」。
     为什么不在画布上画真正在播的那一帧：画布每帧重绘的成本跟整屏内容成正比，
     把解码帧塞进去，缩放和滚动就会变成持续解码，手感直接崩。
     真正播放的那一层由 IB.media 浮在上面，只在播放时存在。 */
  function drawVideoShape(ctx, sh) {
    const b = S.box(sh);
    const s = (IB.render.view && IB.render.view.scale) || 1;
    const r = Math.min(10, Math.min(b.w, b.h) * 0.07);
    ctx.save();
    /* 圆角裁切：视频是有自己的画面的，直角边看着像贴了张表格 */
    ctx.beginPath();
    roundRectPath(ctx, b.x, b.y, b.w, b.h, r);
    ctx.clip();
    const img = sh.poster ? IB.render.getImage(sh.poster, function () { IB.render.invalidate(); }) : null;
    if (img && (img.complete || img.getContext) && (img.naturalWidth || img.width)) {
      ctx.drawImage(img, b.x, b.y, b.w, b.h);
    } else {
      /* 没海报（极少：某些编码抽不出帧）：一块深色底 + 中间一个胶片记号 */
      ctx.fillStyle = '#171310';
      ctx.fillRect(b.x, b.y, b.w, b.h);
      const R = Math.max(10, Math.min(b.w, b.h) * 0.12);
      ctx.strokeStyle = 'rgba(255,253,247,0.34)';
      ctx.lineWidth = 2 / s;
      ctx.strokeRect(b.x + b.w / 2 - R, b.y + b.h / 2 - R * 0.72, R * 2, R * 1.44);
    }
    ctx.restore();

    /* 一圈极淡的内描边，压在照片边上才不像「贴图」 */
    ctx.save();
    ctx.beginPath();
    roundRectPath(ctx, b.x + 0.5 / s, b.y + 0.5 / s, Math.max(1, b.w - 1 / s), Math.max(1, b.h - 1 / s), r);
    ctx.strokeStyle = 'rgba(255,255,255,0.10)';
    ctx.lineWidth = 1 / s;
    ctx.stroke();
    ctx.restore();

    if (IB.media && IB.media.drawBadge) IB.media.drawBadge(ctx, sh);
  }

  S.drawShape = function (ctx, sh) {
    const b = S.box(sh);
    if (sh.kind === 'video') { drawVideoShape(ctx, sh); return; }
    if (sh.kind === 'image') { drawImageShape(ctx, sh); return; }
    const isLine = sh.kind === 'line' || sh.kind === 'arrow';
    ctx.save();
    ctx.lineWidth = sh.width || 2.4;
    ctx.strokeStyle = sh.stroke || '#B4794A';
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    if (sh.dash) ctx.setLineDash([sh.dash * 3, sh.dash * 2.4]);

    if (!isLine) {
      pathOf(ctx, sh);
      if (sh.fill === 'paper') {
        ctx.save();
        ctx.shadowColor = 'rgba(60,42,26,0.12)';
        ctx.shadowBlur = 7;
        ctx.shadowOffsetY = 2;
        ctx.fillStyle = 'rgba(255,253,247,0.94)';
        ctx.fill();
        ctx.restore();
      } else if (sh.fill === 'soft') {
        ctx.save();
        ctx.shadowColor = 'rgba(60,42,26,0.14)';
        ctx.shadowBlur = 8;
        ctx.shadowOffsetY = 3;
        ctx.fillStyle = rgba(sh.stroke, 0.13);
        ctx.fill();
        ctx.restore();
      } else if (sh.fill === 'tint') {
        ctx.fillStyle = rgba(sh.stroke, 0.14);
        ctx.fill();
      }
      pathOf(ctx, sh);
      ctx.stroke();
    } else {
      pathOf(ctx, sh);
      ctx.stroke();
      if (sh.kind === 'arrow') {
        const x2 = sh.x + sh.w, y2 = sh.y + sh.h;
        const ang = Math.atan2(sh.h, sh.w);
        const len = Math.max(13, Math.min(34, Math.hypot(sh.w, sh.h) * 0.3));
        ctx.beginPath();
        ctx.moveTo(x2, y2);
        ctx.lineTo(x2 - Math.cos(ang - 0.42) * len, y2 - Math.sin(ang - 0.42) * len);
        ctx.moveTo(x2, y2);
        ctx.lineTo(x2 - Math.cos(ang + 0.42) * len, y2 - Math.sin(ang + 0.42) * len);
        ctx.stroke();
      }
    }
    drawTextIn(ctx, sh);
    ctx.restore();
    void b;
  };

  /* ================= 思维导图 ================= */

  S.THEMES = {
    copper: { name: '暖铜', main: '#B4794A', soft: '#F5E7D6', line: '#CEA37A', text: '#2B2A26', rootText: '#FFFCF4' },
    ink: { name: '墨黑', main: '#4A5261', soft: '#E9EBEF', line: '#A2AAB8', text: '#22262E', rootText: '#FCFCFD' },
    forest: { name: '松绿', main: '#4E7A60', soft: '#E4EFE7', line: '#9CBCA6', text: '#22302A', rootText: '#FAFDFB' },
    ocean: { name: '海蓝', main: '#3E6E8C', soft: '#E1ECF3', line: '#95B7C9', text: '#1F2B33', rootText: '#FAFCFE' },
    rose: { name: '豆沙', main: '#A85C63', soft: '#F7E4E5', line: '#D8A6A9', text: '#31232A', rootText: '#FFF9F9' }
  };

  const PAD_X = 17, PAD_Y = 11, GAP_Y = 24, GAP_X = 58;

  S.createMind = function (cx, cy, opts) {
    opts = opts || {};
    const root = { id: U.uid('nd'), text: opts.text || '中心主题', parent: null, side: 'r', collapsed: false };
    return {
      id: U.uid('md'),
      x: Math.round(cx) - 60,
      y: Math.round(cy) - 26,
      theme: opts.theme || 'copper',
      nodes: [root]
    };
  };

  S.rootOf = function (mind) {
    for (let i = 0; i < mind.nodes.length; i++) if (!mind.nodes[i].parent) return mind.nodes[i];
    return mind.nodes[0] || null;
  };
  /* 这张图属于哪一页（拖拽/编辑时不能依赖当前页，翻页后还要能找到它） */
  function pageIndexOf(mind) {
    const pages = (IB.doc.doc && IB.doc.doc.pages) || [];
    for (let i = 0; i < pages.length; i++) {
      if ((pages[i].minds || []).indexOf(mind) >= 0) return i;
    }
    return IB.doc.pageIndex;
  }
  S.pageIndexOf = pageIndexOf;

  S.nodeById = function (mind, id) {
    for (let i = 0; i < mind.nodes.length; i++) if (mind.nodes[i].id === id) return mind.nodes[i];
    return null;
  };
  S.childrenOf = function (mind, id) {
    const out = [];
    for (let i = 0; i < mind.nodes.length; i++) if (mind.nodes[i].parent === id) out.push(mind.nodes[i]);
    return out;
  };
  S.depthOf = function (mind, node) {
    let d = 0, cur = node, guard = 0;
    while (cur && cur.parent && guard++ < 64) {
      cur = S.nodeById(mind, cur.parent);
      if (!cur) break;
      d++;
    }
    return d;
  };
  S.descendantsOf = function (mind, id) {
    const out = [];
    (function walk(pid) {
      const kids = S.childrenOf(mind, pid);
      for (let i = 0; i < kids.length; i++) { out.push(kids[i]); walk(kids[i].id); }
    })(id);
    return out;
  };

  function nodeBox(node, depth) {
    const size = depth === 0 ? 31 : depth === 1 ? 26 : 24;
    const bold = depth === 0;
    const maxW = depth === 0 ? 300 : 232;
    const txt = String(node.text == null ? '' : node.text).trim();
    const empty = !txt;                       // 新节点先不写字，只给一个淡淡的占位
    const lines = wrapLines(empty ? '输入文字' : txt, size, bold, maxW);
    const w = textWidth(lines, size, bold);
    const lh = Math.round(size * 1.38);
    return {
      w: Math.max(empty ? 96 : 0, Math.min(maxW, Math.ceil(w))) + PAD_X * 2,
      h: lines.length * lh + PAD_Y * 2,
      lines: lines, lh: lh, size: size, bold: bold, empty: empty
    };
  }

  /* 布局：左右两棵树，父节点垂直居中于子树跨度。
     返回 { list:[{node,x,y,w,h,depth,side,box}], map, w, h }，坐标相对 root 左上。 */
  S.layout = function (mind) {
    const root = S.rootOf(mind);
    if (!root) return null;
    const key = mindKey(mind);
    if (mind._lk === key && mind._L) return mind._L;

    const kids = new Map();
    mind.nodes.forEach(function (n) {
      if (!n.parent) return;
      if (!kids.has(n.parent)) kids.set(n.parent, []);
      kids.get(n.parent).push(n);
    });

    function build(node, depth) {
      const box = nodeBox(node, depth);
      const list = node.collapsed ? [] : (kids.get(node.id) || []);
      const children = list.map(function (k) { return build(k, depth + 1); });
      let h = box.h;
      if (children.length) {
        h = 0;
        children.forEach(function (c) { h += c.h; });
        h += GAP_Y * (children.length - 1);
      }
      return { node: node, depth: depth, box: box, children: children, h: h };
    }

    const rb = nodeBox(root, 0);
    const allKids = root.collapsed ? [] : (kids.get(root.id) || []);
    const rKids = allKids.filter(function (k) { return k.side !== 'l'; });
    const lKids = allKids.filter(function (k) { return k.side === 'l'; });
    const rT = rKids.map(function (k) { return build(k, 1); });
    const lT = lKids.map(function (k) { return build(k, 1); });
    const spanOf = function (arr) {
      if (!arr.length) return 0;
      let h = 0;
      arr.forEach(function (c) { h += c.h; });
      return h + GAP_Y * (arr.length - 1);
    };
    const HR = spanOf(rT), HL = spanOf(lT);

    /* 每一列的最大宽度：左右共用以保证对称 */
    const colW = [rb.w];
    (function scan(arr) {
      arr.forEach(function (it) {
        colW[it.depth] = Math.max(colW[it.depth] || 0, it.box.w);
        scan(it.children);
      });
    })(rT);
    (function scan(arr) {
      arr.forEach(function (it) {
        colW[it.depth] = Math.max(colW[it.depth] || 0, it.box.w);
        scan(it.children);
      });
    })(lT);
    const colX = [0];
    for (let d = 1; d < colW.length; d++) colX[d] = colX[d - 1] + colW[d - 1] + GAP_X;

    const list = [];
    const rootC = rb.h / 2;
    list.push({ node: root, depth: 0, x: 0, y: 0, w: rb.w, h: rb.h, box: rb, side: 'c' });

    function emit(item, yTop, sign) {
      const x = sign > 0 ? colX[item.depth] : -colX[item.depth] - item.box.w;
      list.push({
        node: item.node, depth: item.depth, x: x, y: yTop,
        w: item.box.w, h: item.box.h, box: item.box, side: sign > 0 ? 'r' : 'l'
      });
    }

    function place(item, top, sign) {
      if (!item.children.length) { emit(item, top, sign); return; }
      let cur = top, first = null, last = null;
      item.children.forEach(function (ch) {
        const y0 = cur;
        place(ch, y0, sign);
        if (first === null) first = y0;
        last = y0 + ch.h;
        cur += ch.h + GAP_Y;
      });
      const mid = (first + last) / 2;
      emit(item, mid - item.box.h / 2, sign);
    }

    let cur = rootC - HR / 2;
    rT.forEach(function (it) { place(it, cur, 1); cur += it.h + GAP_Y; });
    cur = rootC - HL / 2;
    lT.forEach(function (it) { place(it, cur, -1); cur += it.h + GAP_Y; });

    const map = new Map();
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    list.forEach(function (e) {
      map.set(e.node.id, e);
      if (e.x < x0) x0 = e.x;
      if (e.y < y0) y0 = e.y;
      if (e.x + e.w > x1) x1 = e.x + e.w;
      if (e.y + e.h > y1) y1 = e.y + e.h;
    });

    const L = { list: list, map: map, bounds: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, colX: colX };
    mind._lk = key;
    mind._L = L;
    return L;
  };

  function mindKey(mind) {
    let k = mind.theme + '|';
    for (let i = 0; i < mind.nodes.length; i++) {
      const n = mind.nodes[i];
      k += n.id + ':' + n.parent + ':' + n.side + ':' + (n.collapsed ? 1 : 0) + ':' + (n.text || '').length + ':' + n.text + '|';
    }
    return k;
  }

  function drawMind(ctx, mind) {
    const L = S.layout(mind);
    if (!L) return;
    const th = S.THEMES[mind.theme] || S.THEMES.copper;
    ctx.save();
    ctx.translate(Math.round(mind.x), Math.round(mind.y));

    /* 连线先画，节点压在上面 */
    for (let i = 0; i < L.list.length; i++) {
      const e = L.list[i];
      if (!e.node.parent) continue;
      const p = L.map.get(e.node.parent);
      if (!p) continue;
      const right = e.side === 'r';
      const sx = right ? p.x + p.w : p.x;
      const sy = p.y + p.h / 2;
      const ex = right ? e.x : e.x + e.w;
      const ey = e.y + e.h / 2;
      const mx = (sx + ex) / 2;
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.bezierCurveTo(mx, sy, mx, ey, ex, ey);
      ctx.lineWidth = e.depth === 1 ? 2.7 : Math.max(1.6, 2.7 - (e.depth - 1) * 0.5);
      ctx.strokeStyle = th.line;
      ctx.lineCap = 'round';
      ctx.stroke();
    }

    /* 节点 */
    for (let i = 0; i < L.list.length; i++) {
      const e = L.list[i];
      const b = e.box;
      const r = e.depth === 0 ? 11 : 9;
      ctx.beginPath();
      roundRectPath(ctx, e.x, e.y, e.w, e.h, r);
      if (e.depth === 0) {
        ctx.save();
        ctx.shadowColor = 'rgba(70,48,26,0.26)';
        ctx.shadowBlur = 12;
        ctx.shadowOffsetY = 3;
        ctx.fillStyle = th.main;
        ctx.fill();
        ctx.restore();
      } else if (e.depth === 1) {
        ctx.fillStyle = th.soft;
        ctx.fill();
        ctx.lineWidth = 1.7;
        ctx.strokeStyle = rgba(th.main, 0.85);
        ctx.stroke();
      } else {
        ctx.fillStyle = 'rgba(255,253,247,0.92)';
        ctx.fill();
        ctx.lineWidth = 1.3;
        ctx.strokeStyle = rgba(th.line, 0.9);
        ctx.stroke();
      }

      /* 文字 */
      const size = b.size, lh = b.lh;
      const total = b.lines.length * lh;
      const tx = e.x + e.w / 2;
      let ty = e.y + (e.h - total) / 2;
      ctx.font = fontOf(size, b.bold);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillStyle = b.empty ? rgba(e.depth === 0 ? th.rootText : th.text, 0.42)
        : (e.depth === 0 ? th.rootText : th.text);
      for (let j = 0; j < b.lines.length; j++) {
        ctx.fillText(b.lines[j], tx, ty + j * lh + size * 0.06);
      }

      /* 折叠把手：只要有子节点就常驻，展开态是「−」，折叠态是「+数量」 */
      const hidden = S.childrenOf(mind, e.node.id).length;
      if (hidden) {
        const cx = e.side === 'l' ? e.x - 9 : e.x + e.w + 9;
        const cy = e.y + e.h / 2;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        if (e.node.collapsed) {
          ctx.beginPath();
          ctx.arc(cx, cy, 9.5, 0, Math.PI * 2);
          ctx.fillStyle = th.main;
          ctx.fill();
          ctx.font = "600 11.5px " + IB.text.familyCss("system");
          ctx.fillStyle = th.rootText;
          ctx.fillText(String(hidden), cx, cy + 0.5);
        } else {
          ctx.beginPath();
          ctx.arc(cx, cy, 6.2, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(255,253,247,0.97)';
          ctx.fill();
          ctx.lineWidth = 1.3;
          ctx.strokeStyle = rgba(th.main, 0.55);
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(cx - 3, cy);
          ctx.lineTo(cx + 3, cy);
          ctx.lineWidth = 1.6;
          ctx.strokeStyle = rgba(th.main, 0.85);
          ctx.stroke();
        }
      }
    }
    ctx.restore();
  }

  /* ================= 页面绘制（供 render 调用） ================= */

  S.hasContent = function (page) {
    return !!((page.shapes && page.shapes.length) || (page.minds && page.minds.length));
  };

  /* rect: 该页在文档里的屏幕矩形（含 x/y 原点）
     viewRect: 屏幕对应的文档可见矩形（可选）。有它就只画看得见的东西：
       一页里铺了 600 个 PDF 页对象时，每帧真去 drawImage 600 次就废了。 */
  S.drawPage = function (ctx, rect, viewRect) {
    const page = rect.page;
    if (!S.hasContent(page)) return;
    /* 整页都在视野外，一个像素都不用画。
       无限画布例外：它的 rect 只是「当前这张纸」的尺寸，内容可以往四个方向铺出去，
       按纸框裁剪会把纸外的 PDF 页、贴纸、参考图全裁掉（一屏白）。 */
    if (viewRect && !rect.canvas &&
      !IB.util.bboxIntersects(viewRect, { x: rect.x, y: rect.y, w: rect.w, h: rect.h })) {
      return;
    }
    const vr = viewRect ? { x: viewRect.x - rect.x, y: viewRect.y - rect.y, w: viewRect.w, h: viewRect.h } : null;
    ctx.save();
    /* 无限画布没有页边界：画布之外不许画的东西，在这儿全都放行 */
    if (!rect.canvas) {
      ctx.beginPath();
      ctx.rect(rect.x, rect.y, rect.w, rect.h);
      ctx.clip();
    }
    ctx.translate(rect.x, rect.y);
    const minds = page.minds || [];
    for (let i = 0; i < minds.length; i++) {
      if (vr && !S.filterHit(vr, minds[i])) continue;
      drawMind(ctx, minds[i]);
    }
    const shapes = page.shapes || [];
    for (let i = 0; i < shapes.length; i++) {
      if (vr && !S.filterHit(vr, shapes[i])) continue;
      S.drawShape(ctx, shapes[i]);
    }
    ctx.restore();
    if (!rect.canvas) drawOverflow(ctx, rect, vr);
  };

  /* 视口裁剪的判定：图形包围盒（留一点余量给粗描边和阴影）是否碰到可见矩形 */
  S.filterHit = function (vr, sh) {
    const b = S.box(sh);
    if (!b || !b.w && !b.h) return true;
    const pad = Math.max(24, (sh.width || 2) * 3);
    return IB.util.bboxIntersects(vr, { x: b.x - pad, y: b.y - pad, w: b.w + pad * 2, h: b.h + pad * 2 });
  };

  /* 纸外的部分：贴在纸上时会被页矩形裁掉，这里用「反向裁剪」把落在页外的
     那一半补画一遍。图片可以随手拖到纸外当参考、当便签，不再一刀切掉。 */
  function drawOverflow(ctx, rect, vr) {
    const shapes = rect.page.shapes || [];
    if (!shapes.length) return;
    const out = [];
    let x0 = 0, y0 = 0, x1 = rect.w, y1 = rect.h;
    for (let i = 0; i < shapes.length; i++) {
      const b = S.box(shapes[i]);
      if (b.x >= 0 && b.y >= 0 && b.x + b.w <= rect.w && b.y + b.h <= rect.h) continue;
      if (vr && !S.filterHit(vr, shapes[i])) continue;
      out.push(shapes[i]);
      x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y);
      x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
    }
    if (!out.length) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(rect.x + x0 - 2, rect.y + y0 - 2, (x1 - x0) + 4, (y1 - y0) + 4);
    ctx.rect(rect.x, rect.y, rect.w, rect.h);
    ctx.clip('evenodd');
    ctx.translate(rect.x, rect.y);
    for (let i = 0; i < out.length; i++) S.drawShape(ctx, out[i]);
    ctx.restore();
  }

  /* 单页导出用（无屏幕矩形，页内坐标直接是文档坐标） */
  S.drawPageFlat = function (ctx, page) {
    if (!S.hasContent(page)) return;
    const minds = page.minds || [];
    for (let i = 0; i < minds.length; i++) drawMind(ctx, minds[i]);
    const shapes = page.shapes || [];
    for (let i = 0; i < shapes.length; i++) S.drawShape(ctx, shapes[i]);
  };

  /* ================= 选中与交互 ================= */

  const sel = {
    type: null,        // 'shape' | 'node'
    shape: null,
    mind: null,
    node: null,
    pageIdx: -1
  };
  let drag = null;     // { kind:'move'|'scale'|'node', ... }
  let hover = null;    // 拖动节点时的落点高亮
  let editWrap = null, editNode = null, editMind = null, editBefore = null, editPageIdx = 0;

  S.selection = function () { return sel.type ? sel : null; };
  S.clear = function () {
    if (!sel.type) return;
    sel.type = null; sel.shape = null; sel.mind = null; sel.node = null; sel.pageIdx = -1;
    IB.render.invalidateLive();
  };
  S.busy = function () { return !!drag; };

  function pageOf(idx) { return IB.doc.doc.pages[idx]; }
  function pageLocalY(idx) { return IB.render.pageOriginY(idx); }

  /* 点是否落在某页里 */
  function pageUnder(docY) {
    const r = IB.render.pageRectAt(docY);
    return r ? r.index : IB.doc.pageIndex;
  }

  /* 框的「边」在哪：笔还握在手里的时候，只有贴着边才接管，
     否则用户想在框里手写整段推导，笔一落就被当成拖动，谁也受不了。 */
  function nearEdge(sh, pt, tol) {
    const b = S.box(sh);
    if (pt.x < b.x - tol || pt.x > b.x + b.w + tol) return false;
    if (pt.y < b.y - tol || pt.y > b.y + b.h + tol) return false;
    const dx = Math.min(Math.abs(pt.x - b.x), Math.abs(pt.x - (b.x + b.w)));
    const dy = Math.min(Math.abs(pt.y - b.y), Math.abs(pt.y - (b.y + b.h)));
    return dx <= tol || dy <= tol;
  }

  /* 命中：从最上层（数组末尾）往前找
     opt.penMode：笔还握着 → 实心框只认边框，内部留给墨迹 */
  S.hitAt = function (page, pt, opt) {
    const penMode = !!(opt && opt.penMode);
    const edgeTol = Math.max(7, 8 / Math.max(0.2, Number(opt && opt.scale) || 1));
    const shapes = page.shapes || [];
    for (let i = shapes.length - 1; i >= 0; i--) {
      const sh = shapes[i];
      if (sh.kind === 'line' || sh.kind === 'arrow') {
        const d = distToSeg(pt, { x: sh.x, y: sh.y }, { x: sh.x + sh.w, y: sh.y + sh.h });
        if (d < 9) return { type: 'shape', shape: sh };
        continue;
      }
      const b = S.box(sh);
      const pad = 4;
      if (pt.x >= b.x - pad && pt.x <= b.x + b.w + pad && pt.y >= b.y - pad && pt.y <= b.y + b.h + pad) {
        /* 图片也遵守 penMode：笔握着时只有边框能抓。
           以前 image 是例外，图片内部整块吃笔——铺一张 PDF 或大照片上去，
           笔落在纸上就变成拖图，字一个也写不了。要挪图片请抓边框，或换套索/选择工具。 */
        if (penMode && sh.kind !== 'note' && !nearEdge(sh, pt, edgeTol)) continue;
        return { type: 'shape', shape: sh };
      }
    }
    const minds = page.minds || [];
    for (let i = minds.length - 1; i >= 0; i--) {
      const mind = minds[i];
      const L = S.layout(mind);
      if (!L) continue;
      /* 折叠点优先（它压在节点外侧，要能被点中） */
      for (let j = 0; j < L.list.length; j++) {
        const e = L.list[j];
        if (!S.childrenOf(mind, e.node.id).length) continue;
        const cx = mind.x + (e.side === 'l' ? e.x - 9 : e.x + e.w + 9);
        const cy = mind.y + e.y + e.h / 2;
        const tol = e.node.collapsed ? 11 : 9;
        if (Math.hypot(pt.x - cx, pt.y - cy) < tol) return { type: 'collapse', mind: mind, node: e.node };
      }
      for (let j = L.list.length - 1; j >= 0; j--) {
        const e = L.list[j];
        const x = mind.x + e.x, y = mind.y + e.y;
        if (pt.x >= x && pt.x <= x + e.w && pt.y >= y && pt.y <= y + e.h) {
          return { type: 'node', mind: mind, node: e.node };
        }
      }
    }
    return null;
  };

  function distToSeg(p, a, b) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    let t = len2 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
  }

  /* 控制点（8 个）：返回 [{id,x,y}] 文档坐标（页内） */
  S.handles = function (sh) {
    const b = S.box(sh);
    const mx = b.x + b.w / 2, my = b.y + b.h / 2;
    return [
      { id: 'nw', x: b.x, y: b.y }, { id: 'n', x: mx, y: b.y },
      { id: 'ne', x: b.x + b.w, y: b.y }, { id: 'e', x: b.x + b.w, y: my },
      { id: 'se', x: b.x + b.w, y: b.y + b.h }, { id: 's', x: mx, y: b.y + b.h },
      { id: 'sw', x: b.x, y: b.y + b.h }, { id: 'w', x: b.x, y: my }
    ];
  };

  /* 命中控制点（屏幕容差换算成文档距离） */
  S.hitHandle = function (pt, scale) {
    if (sel.type !== 'shape' || !sel.shape) return null;
    const tol = 15 / Math.max(0.2, scale);
    const hs = S.handles(sel.shape);
    for (let i = 0; i < hs.length; i++) {
      if (Math.hypot(pt.x - hs[i].x, pt.y - hs[i].y) < tol) return hs[i].id;
    }
    return null;
  };

  /* 选中：写进 sel，并让渲染层重画叠加层 */
  S.select = function (pageIdx, hit) {
    sel.type = hit.type;
    sel.pageIdx = pageIdx;
    if (hit.type === 'shape') { sel.shape = hit.shape; sel.mind = null; sel.node = null; }
    else { sel.mind = hit.mind; sel.node = hit.node; sel.shape = null; }
    IB.render.invalidateLive();
  };

  /* 在给定页面坐标插入一个图形，并选中它 */
  S.addShape = function (pageIdx, kind, cx, cy, opts) {
    const page = pageOf(pageIdx);
    if (!page.shapes) page.shapes = [];
    const before = snapOf(page);
    const sh = S.createShape(kind, cx, cy, opts);
    page.shapes.push(sh);
    S.commitChange(pageIdx, before, '插入图形');
    S.select(pageIdx, { type: 'shape', shape: sh });
    IB.doc.touch();
    IB.doc.scheduleSave();
    IB.render.invalidate();
    return sh;
  };

  /* 往页里放一张图（src 是 dataURL 或 http 地址），返回新对象 */
  S.addImage = function (pageIdx, cx, cy, src, w, h) {
    const page = pageOf(pageIdx);
    if (!page) return null;
    if (!page.shapes) page.shapes = [];
    const before = snapOf(page);
    const sh = S.createShape('image', cx, cy, { src: src, w: w, h: h });
    page.shapes.push(sh);
    S.commitChange(pageIdx, before, '插入图片');
    S.select(pageIdx, { type: 'shape', shape: sh });
    IB.doc.touch();
    IB.doc.scheduleSave();
    IB.render.invalidate();
    return sh;
  };

  /* 往页里放「PDF 的一页」：不复制位图，只记 PDF id + 页号 */
  S.addPdfPage = function (pageIdx, cx, cy, pdfId, n, w, h) {
    const page = pageOf(pageIdx);
    if (!page) return null;
    if (!page.shapes) page.shapes = [];
    const before = snapOf(page);
    const sh = S.createShape('image', cx, cy, { src: '', w: w, h: h });
    sh.pdf = pdfId;
    sh.n = n;
    page.shapes.push(sh);
    S.commitChange(pageIdx, before, '插入 PDF 页');
    IB.doc.touch();
    IB.doc.scheduleSave();
    IB.render.invalidate();
    return sh;
  };

  /* 往页里放一段视频（文件已经在 IB.media 里存好了，这里只拿它的钥匙和海报） */
  S.addVideo = function (pageIdx, cx, cy, opts) {
    const page = pageOf(pageIdx);
    if (!page) return null;
    if (!page.shapes) page.shapes = [];
    const before = snapOf(page);
    const sh = S.createShape('video', cx, cy, opts);
    page.shapes.push(sh);
    S.commitChange(pageIdx, before, '插入视频');
    S.select(pageIdx, { type: 'shape', shape: sh });
    IB.doc.touch();
    IB.doc.scheduleSave();
    IB.render.invalidate();
    return sh;
  };

  S.addMind = function (pageIdx, cx, cy) {
    const page = pageOf(pageIdx);
    if (!page.minds) page.minds = [];
    const before = snapOf(page);
    const mind = S.createMind(cx, cy);
    page.minds.push(mind);
    S.fitInPage(mind);
    S.commitChange(pageIdx, before, '新建思维导图');
    S.select(pageIdx, { type: 'node', mind: mind, node: S.rootOf(mind) });
    IB.doc.touch();
    IB.doc.scheduleSave();
    IB.render.invalidate();
    return mind;
  };

  /* ---------------- 图片：右键菜单用到的那几手 ---------------- */
  S.pageOfShape = function (pageIdx, sh) {
    const pages = (IB.doc.doc && IB.doc.doc.pages) || [];
    const first = pages[pageIdx];
    if (first && (first.shapes || []).indexOf(sh) >= 0) return { page: first, idx: pageIdx };
    for (let i = 0; i < pages.length; i++) {
      if ((pages[i].shapes || []).indexOf(sh) >= 0) return { page: pages[i], idx: i };
    }
    return null;
  };

  function editShapeAt(pageIdx, sh, label, fn) {
    const p = S.pageOfShape(pageIdx, sh);
    if (!p) return false;
    const before = snapOf(p.page);
    fn(p.page, sh);
    imgStore.set(sh.id, sh.src || '');
    const changed = S.commitChange(p.idx, before, label);
    IB.doc.touch(); IB.doc.scheduleSave();
    IB.render.invalidate(); IB.render.invalidateLive();
    return changed;
  }
  S.editShapeAt = editShapeAt;

  S.setImageSrc = function (pageIdx, sh, src) {
    return editShapeAt(pageIdx, sh, '换图', function () {
      /* 被换成一张普通图片了：把「PDF 页」的引用摘掉，否则下一次序列化
         还是会按 pdf 页存，换成的那张图就丢了 */
      sh.pdf = null; sh.n = null;
      sh.src = src;
    });
  };
  /* 铺满纸宽：截图贴上来最常用的一件事。
     视频同样适用——一段竖拍的手机视频默认只占半屏，铺开看要方便得多。 */
  S.imageFitWidth = function (pageIdx, sh) {
    const isVid = sh.kind === 'video';
    return editShapeAt(pageIdx, sh, isVid ? '视频铺满纸宽' : '图片铺满纸宽', function (page, o) {
      const w = Math.round(page.w * 0.92);
      /* 有原始比例就按原始比例，没有就按当前框（图片走这条） */
      let r;
      if (isVid && o.vw && o.vh) r = o.vh / o.vw; else r = o.h / (o.w || 1);
      o.w = w; o.h = Math.max(40, Math.round(w * r));
      o.x = Math.round((page.w - o.w) / 2);
    });
  };
  /* 原始像素大小（长边不超过纸宽，免得一张大图直接铺满三屏） */
  S.imageActualSize = function (pageIdx, sh) {
    const isVid = sh.kind === 'video';
    return editShapeAt(pageIdx, sh, isVid ? '视频原始大小' : '图片原始大小', function (page, o) {
      let nw, nh;
      if (isVid && o.vw && o.vh) { nw = o.vw; nh = o.vh; }
      else if (o.pdf) {
        const rec = (IB.doc.doc.pdfs || {})[o.pdf];
        const pi = rec && rec.pages && rec.pages[o.n];
        nw = (pi && pi.w) || o.w; nh = (pi && pi.h) || o.h;
      } else {
        const img = IB.render.getImage(o.src);
        nw = (img && img.naturalWidth) || o.w; nh = (img && img.naturalHeight) || o.h;
      }
      const k = Math.min(1, (page.w * 0.92) / Math.max(1, nw));
      o.w = Math.max(40, Math.round(nw * k));
      o.h = Math.max(24, Math.round(nh * k));
    });
  };
  /* 图片甩到纸外了、又不想手动拽回来：一键平移进纸内（只挪不缩） */
  S.moveIntoPage = function (pageIdx, sh) {
    const p = S.pageOfShape(pageIdx, sh);
    if (!p) return false;
    const page = p.page;
    const b = S.box(sh);
    let dx = 0, dy = 0;
    const pad = 24;
    if (b.w >= page.w - pad * 2) dx = pad - b.x;
    else if (b.x < pad) dx = pad - b.x;
    else if (b.x + b.w > page.w - pad) dx = (page.w - pad) - (b.x + b.w);
    if (b.h >= page.h - pad * 2) dy = pad - b.y;
    else if (b.y < pad) dy = pad - b.y;
    else if (b.y + b.h > page.h - pad) dy = (page.h - pad) - (b.y + b.h);
    if (!dx && !dy) return false;
    const before = snapOf(page);
    sh.x = Math.round(sh.x + dx);
    sh.y = Math.round(sh.y + dy);
    const changed = S.commitChange(p.idx, before, '移回纸内');
    IB.doc.touch(); IB.doc.scheduleSave();
    IB.render.invalidate(); IB.render.invalidateLive();
    return changed;
  };

  /* ---------------- 图片裁剪 ----------------
     裁剪态下拖四边就是「切掉一块」，剩下的内容不缩放（裁，不是拉伸）。
     以前图片只有一个框，想裁掉 PDF 页的白边只能重做一张图。 */
  let cropMode = false;
  S.startCrop = function () {
    if (sel.type === 'shape' && sel.shape && sel.shape.kind === 'image') {
      cropMode = true;
      IB.render.invalidateLive();
      return true;
    }
    return false;
  };
  S.endCrop = function () {
    if (!cropMode) return false;
    cropMode = false;
    IB.render.invalidateLive();
    IB.doc.scheduleSave(400);
    return true;
  };
  S.isCropping = function () { return cropMode; };

  function applyCrop(dx, dy) {
    const sh = sel.shape;
    if (!sh) return;
    const b = drag.box;
    const c0 = drag.crop0;
    const h = drag.handle;
    let x0 = b.x, y0 = b.y, x1 = b.x + b.w, y1 = b.y + b.h;
    if (h.indexOf('w') >= 0) x0 = b.x + dx;
    if (h.indexOf('e') >= 0) x1 = b.x + b.w + dx;
    if (h.indexOf('n') >= 0) y0 = b.y + dy;
    if (h.indexOf('s') >= 0) y1 = b.y + b.h + dy;
    const MIN = 28;
    if (x1 - x0 < MIN) { if (h.indexOf('w') >= 0) x0 = x1 - MIN; else x1 = x0 + MIN; }
    if (y1 - y0 < MIN) { if (h.indexOf('n') >= 0) y0 = y1 - MIN; else y1 = y0 + MIN; }
    /* 一单位显示宽对应多少源图比例：拖动时保持这个密度不变，所以是裁剪不是拉伸 */
    const pw = c0.w / Math.max(1, b.w);
    const ph = c0.h / Math.max(1, b.h);
    let W = x1 - x0, H = y1 - y0;
    if (W * pw > 1) { W = 1 / pw; if (h.indexOf('w') >= 0) x0 = x1 - W; else x1 = x0 + W; }   // 源图不够宽了，别往外拉
    if (H * ph > 1) { H = 1 / ph; if (h.indexOf('n') >= 0) y0 = y1 - H; else y1 = y0 + H; }
    const cx = c0.x + (x0 - b.x) * pw;
    const cy = c0.y + (y0 - b.y) * ph;
    const cl = function (v, a, z) { return Math.max(a, Math.min(z, v)); };
    sh.crop = {
      x: cl(cx, 0, 1 - 0.01),
      y: cl(cy, 0, 1 - 0.01),
      w: cl((x1 - x0) * pw, 0.01, 1),
      h: cl((y1 - y0) * ph, 0.01, 1)
    };
    if (sh.crop.x + sh.crop.w > 1) sh.crop.w = 1 - sh.crop.x;
    if (sh.crop.y + sh.crop.h > 1) sh.crop.h = 1 - sh.crop.y;
    sh.x = Math.round(x0); sh.y = Math.round(y0);
    sh.w = Math.round(x1 - x0); sh.h = Math.round(y1 - y0);
  }

  /* 复制一份，往右下错开一点，方便并排比 */
  S.duplicateShape = function (pageIdx, sh) {
    const p = S.pageOfShape(pageIdx, sh);
    if (!p) return null;
    const before = snapOf(p.page);
    const copy = S.fromCleanShape(S.cleanShapeForSave(sh));
    copy.id = U.uid('sh');
    copy.x = Math.round(sh.x + 26); copy.y = Math.round(sh.y + 26);
    imgStore.set(copy.id, copy.src || '');
    p.page.shapes.push(copy);
    S.commitChange(p.idx, before, '复制图形');
    S.select(p.idx, { type: 'shape', shape: copy });
    IB.doc.touch(); IB.doc.scheduleSave();
    IB.render.invalidate();
    return copy;
  };
  S.bringToBack = function (pageIdx, sh) {
    return editShapeAt(pageIdx, sh, '置底', function (page, o) {
      const arr = page.shapes || [];
      const i = arr.indexOf(o);
      if (i > 0) { arr.splice(i, 1); arr.unshift(o); }
    });
  };

  /* 换配色：导图配色是"一眼就换"的东西，必须能撤销 */
  S.setTheme = function (mind, key) {
    if (!S.THEMES[key] || mind.theme === key) return;
    const pi = pageIndexOf(mind);
    const before = S.beginChange(pi);
    mind.theme = key;
    mind._lk = '';
    S.commitChange(pi, before, '切换导图配色');
    IB.doc.touch(); IB.doc.scheduleSave(); IB.render.invalidate(); IB.render.invalidateLive();
  };

  /* 图形置顶：框叠框时用得上 */
  S.bringToFront = function (pageIdx, sh) {
    const page = pageOf(pageIdx);
    const arr = page.shapes || [];
    const i = arr.indexOf(sh);
    if (i < 0 || i === arr.length - 1) return;
    const before = snapOf(page);
    arr.splice(i, 1);
    arr.push(sh);
    S.commitChange(pageIdx, before, '图形置顶');
    IB.doc.touch(); IB.doc.scheduleSave(); IB.render.invalidate();
  };

  S.removeSelected = function () {
    if (sel.type === 'shape' && sel.shape) {
      const page = pageOf(sel.pageIdx);
      const before = snapOf(page);
      const sh = sel.shape;
      /* 正在播的那块被删掉，浮在上面的播放层也得撤——否则屏幕上会剩一块
         没有主人的视频，点哪儿都不对劲 */
      if (IB.media && IB.media.current && IB.media.current() === sh) IB.media.stop(false);
      page.shapes = (page.shapes || []).filter(function (x) { return x !== sh; });
      S.commitChange(sel.pageIdx, before, '删除图形');
      S.clear();
      IB.doc.touch(); IB.doc.scheduleSave(); IB.render.invalidate();
      return true;
    }
    if (sel.type === 'node' && sel.node && sel.mind) {
      const mind = sel.mind, node = sel.node;
      if (!node.parent) {           // 删根节点 = 删整张图
        const before0 = snapOf(pageOf(sel.pageIdx));
        pageOf(sel.pageIdx).minds = (pageOf(sel.pageIdx).minds || []).filter(function (m) { return m !== mind; });
        S.commitChange(sel.pageIdx, before0, '删除思维导图');
        S.clear();
        IB.doc.touch(); IB.doc.scheduleSave(); IB.render.invalidate();
        return true;
      }
      const before1 = snapOf(pageOf(sel.pageIdx));
      const kill = [node].concat(S.descendantsOf(mind, node.id)).map(function (n) { return n.id; });
      mind.nodes = mind.nodes.filter(function (n) { return kill.indexOf(n.id) < 0; });
      S.commitChange(sel.pageIdx, before1, '删除节点');
      S.select(sel.pageIdx, { type: 'node', mind: mind, node: S.nodeById(mind, node.parent) || S.rootOf(mind) });
      IB.doc.touch(); IB.doc.scheduleSave(); IB.render.invalidate();
      return true;
    }
    return false;
  };

  /* 微调（方向键） */
  S.nudge = function (dx, dy) {
    if (sel.type === 'shape' && sel.shape) {
      sel.shape.x += dx; sel.shape.y += dy;
    } else if (sel.type === 'node' && sel.mind) {
      sel.mind.x += dx; sel.mind.y += dy;
    } else return false;
    IB.doc.touch(); IB.doc.scheduleSave(); IB.render.invalidate(); IB.render.invalidateLive();
    return true;
  };

  /* ---------- 撤销：整页的图形/导图快照 ---------- */
  function snapOf(page) {
    return JSON.stringify({
      s: (page.shapes || []).map(S.cleanShape),
      m: (page.minds || []).map(S.cleanMind)
    });
  }
  function applySnap(page, js) {
    const o = JSON.parse(js);
    page.shapes = (o.s || []).map(S.fromCleanShape);
    page.minds = (o.m || []).map(S.fromCleanMind);
    S.clear();
    IB.render.invalidate();
  }
  S.beginChange = function (pageIdx) { return snapOf(IB.doc.doc.pages[pageIdx]); };
  S.commitChange = function (pageIdx, before, label) {
    const page = IB.doc.doc.pages[pageIdx];
    if (!page || before == null) return false;
    const after = snapOf(page);
    if (after === before) return false;
    IB.doc.history.push({
      label: label || '图形',
      undo: function () { applySnap(page, before); },
      redo: function () { applySnap(page, after); }
    });
    return true;
  };

  /* ---------- 指针交互（由 tools 转发） ---------- */

  S.onDown = function (e, pt, pageIdx, opt) {
    const s = IB.render.view.scale;
    const idx = pageIdx == null ? IB.doc.pageIndex : pageIdx;
    const penMode = !!(opt && opt.penMode);
    /* 视频中间那个播放圆点：不管手里拿的是什么工具，点上去就是「播」。
       少了这一条，单点徽标只会把对象选中，用户会以为按钮是坏的。 */
    if (!cropMode && IB.media && IB.media.hitBadge) {
      const vb = IB.media.hitBadge(pageOf(idx), pt);
      if (vb) { IB.media.play(vb, idx); return true; }
    }
    /* 1) 已选中形状的控制点 */
    if (cropMode && sel.type === 'shape' && sel.shape) {
      const hh = S.hitHandle(pt, s);
      if (hh) {
        const c0 = sel.shape.crop || { x: 0, y: 0, w: 1, h: 1 };
        drag = {
          kind: 'crop', handle: hh, start: { x: pt.x, y: pt.y },
          before: snapOf(pageOf(sel.pageIdx)), box: S.box(sel.shape),
          crop0: { x: c0.x, y: c0.y, w: c0.w, h: c0.h }
        };
        return true;
      }
      /* 裁剪态点空白 = 结束裁剪 */
      cropMode = false;
      IB.render.invalidateLive();
      return false;
    }
    if (sel.type === 'shape' && sel.shape) {
      const h = S.hitHandle(pt, s);
      if (h) {
        if (sel.shape.kind === 'image') { primeLow(sel.shape); sel.shape._low = true; }
        drag = {
          kind: 'scale', handle: h, start: { x: pt.x, y: pt.y }, before: snapOf(pageOf(sel.pageIdx)),
          last: padBox(S.box(sel.shape)), box: S.box(sel.shape), kindBackup: {
            x: sel.shape.x, y: sel.shape.y, w: sel.shape.w, h: sel.shape.h
          },
          ratio: (function () { const b = S.box(sel.shape); return b.h ? b.w / b.h : 1; })()
        };
        return true;
      }
    }
    /* 2) 点中对象 */
    const page = pageOf(idx);
    const local = { x: pt.x, y: pt.y };
    const hit = S.hitAt(page, local, { penMode: penMode, scale: s });

    if (!hit) {
      /* 笔握着时点在框里面不算“点空白”，别把选中状态也一起清了 */
      if (sel.type && !penMode) { S.clear(); return false; }
      return false;
    }
    if (hit.type === 'collapse') {
      hit.node.collapsed = !hit.node.collapsed;
      IB.doc.touch(); IB.doc.scheduleSave(); IB.render.invalidate(); IB.render.invalidateLive();
      return true;
    }
    S.select(idx, hit);
    const before = snapOf(page);
    if (hit.type === 'shape') {
      if (hit.shape.kind === 'image') { primeLow(hit.shape); hit.shape._low = true; }
      drag = {
        kind: 'move', start: { x: pt.x, y: pt.y },
        origin: { x: hit.shape.x, y: hit.shape.y }, moved: 0, before: before,
        last: padBox(S.box(hit.shape))
      };
    } else if (hit.node === S.rootOf(hit.mind)) {
      /* 拖中心节点 = 整张导图搬家（中心节点没有父级，换父级本来也没意义） */
      drag = {
        kind: 'movemind', start: { x: pt.x, y: pt.y }, moved: 0,
        origin: { x: hit.mind.x, y: hit.mind.y }, mind: hit.mind, before: before
      };
      hover = null;
    } else {
      drag = { kind: 'node', start: { x: pt.x, y: pt.y }, moved: 0, node: hit.node, mind: hit.mind, before: before };
      hover = null;
    }
    return true;
  };

  S.onMove = function (e, pt) {
    if (!drag) return;
    const dx = pt.x - drag.start.x, dy = pt.y - drag.start.y;
    if (drag.kind === 'move') {
      drag.moved = Math.max(drag.moved || 0, Math.hypot(dx, dy));
      sel.shape.x = Math.round(drag.origin.x + dx);
      sel.shape.y = Math.round(drag.origin.y + dy);
      liveRepaintShape();
      return;
    }
    if (drag.kind === 'movemind') {
      drag.moved = Math.max(drag.moved || 0, Math.hypot(dx, dy));
      drag.mind.x = Math.round(drag.origin.x + dx);
      drag.mind.y = Math.round(drag.origin.y + dy);
      drag.mind._lk = '';       // 位置变了，布局缓存作废
      IB.render.invalidateLive();
      return;
    }
    if (drag.kind === 'node') {
      drag.moved = Math.max(drag.moved || 0, Math.hypot(dx, dy));
      const t = S.hitAt(pageOf(sel.pageIdx), pt);
      hover = (t && t.type === 'node' && t.node !== drag.node && S.descendantsOf(drag.mind, drag.node.id).indexOf(t.node) < 0)
        ? t : null;
      IB.render.invalidateLive();
      return;
    }
    if (drag.kind === 'crop') {
      applyCrop(dx, dy);
      /* 裁剪会让图变小：局部重绘只会盖住「新旧框的并集」，边角容易留一条旧像素。
         这是低频操作，整页重建最稳。 */
      IB.render.invalidate();
      IB.render.invalidateLive();
      return;
    }
    if (drag.kind === 'scale') {
      /* 视频拖四角锁比例：画面被拉扁是最刺眼的一件事。
         拖四条边仍然可以单独改宽或改高（想让人物瘦一点，那是创作者的自由）。 */
      const corner = drag.handle.length === 2;
      applyScale(dx, dy, e.shiftKey || (sel.shape.kind === 'video' && corner));
      liveRepaintShape();
    }
  };

  /* ---------------- 拖动时让对象本身跟着走 ----------------
     以前拖动只重画「选框」，那圈虚线在动、图还钉在原地，抬笔才跳过去。
     现在按帧把这一页的纸从静态层贴回来、重画这页的内容，再叠选框。 */
  function padBox(b) { return { x: b.x - 10, y: b.y - 10, w: b.w + 20, h: b.h + 20 }; }
  function unionRect(a, b) {
    const x0 = Math.min(a.x, b.x), y0 = Math.min(a.y, b.y);
    const x1 = Math.max(a.x + a.w, b.x + b.w), y1 = Math.max(a.y + a.h, b.y + b.h);
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }
  let repaintBox = null, repaintIdx = -1, repaintRaf = 0;
  function liveRepaintShape() {
    if (!sel.shape) return;
    const cur = padBox(S.box(sel.shape));
    const ub = drag.last ? unionRect(drag.last, cur) : cur;
    drag.last = cur;
    const idx = sel.pageIdx;
    if (repaintIdx !== idx) { repaintBox = null; repaintIdx = idx; }
    repaintBox = repaintBox ? unionRect(repaintBox, ub) : ub;
    if (repaintRaf) return;
    repaintRaf = requestAnimationFrame(function () {
      repaintRaf = 0;
      const b = repaintBox, i = repaintIdx;
      repaintBox = null;
      if (b && IB.render.repaintRect) IB.render.repaintRect(i, b);
      else IB.render.invalidate();
    });
    IB.render.invalidateLive();
  }

  function applyScale(dx, dy, lockRatio) {
    const sh = sel.shape;
    const b = drag.box;
    const h = drag.handle;
    let x0 = b.x, y0 = b.y, x1 = b.x + b.w, y1 = b.y + b.h;
    if (h.indexOf('w') >= 0) x0 = b.x + dx;
    if (h.indexOf('e') >= 0) x1 = b.x + b.w + dx;
    if (h.indexOf('n') >= 0) y0 = b.y + dy;
    if (h.indexOf('s') >= 0) y1 = b.y + b.h + dy;
    const MIN = sh.kind === 'line' || sh.kind === 'arrow' ? 12 : 26;
    if (x1 - x0 < MIN) { if (h.indexOf('w') >= 0) x0 = x1 - MIN; else x1 = x0 + MIN; }
    if (sh.kind !== 'line' && sh.kind !== 'arrow' && y1 - y0 < MIN) {
      if (h.indexOf('n') >= 0) y0 = y1 - MIN; else y1 = y0 + MIN;
    }
    if (lockRatio && sh.kind !== 'line' && sh.kind !== 'arrow') {
      const r = drag.ratio || 1;
      const w = x1 - x0, hh = y1 - y0;
      if (w / r > hh) { const nh = w / r; if (h.indexOf('n') >= 0) y0 = y1 - nh; else y1 = y0 + nh; }
      else { const nw = hh * r; if (h.indexOf('w') >= 0) x0 = x1 - nw; else x1 = x0 + nw; }
    }
    sh.x = Math.round(x0);
    sh.y = Math.round(y0);
    sh.w = Math.round(x1 - x0);
    sh.h = Math.round(y1 - y0);
  }

  S.onUp = function (e, pt) {
    if (!drag) return false;
    if (drag.kind === 'crop') {
      const before = drag.before;
      const idx = sel.pageIdx;
      drag = null;
      S.commitChange(idx, before, '裁剪图片');
      IB.doc.touch(); IB.doc.scheduleSave();
      if (IB.render && IB.render.flushPreview) IB.render.flushPreview();
      IB.render.invalidate(); IB.render.invalidateLive();
      return true;
    }
    const moved = drag.moved || 0;
    if (drag.kind === 'node' && hover) {
      /* 拖到目标节点上：挂成它的子节点 */
      const node = drag.node, target = hover.node;
      if (node.parent) {
        node.parent = target.id;
        if (!target.parent) {
          /* 挂到根节点：按落点在根节点左边还是右边决定分支方向 */
          const L0 = S.layout(drag.mind);
          const re = L0 && L0.map.get(target.id);
          const rootCx = drag.mind.x + (re ? re.x + re.w / 2 : 0);
          node.side = (pt && pt.x < rootCx) ? 'l' : 'r';
        } else {
          node.side = target.side;
        }
        drag.mind._lk = '';
      }
    } else if (drag.kind === 'node' && moved > 6) {
      /* 没落到节点上：按落点 y 在兄弟间重排 */
      reorderSiblings(drag.mind, drag.node);
    }
    if (drag.before) {
      const label = drag.kind === 'scale' ? '缩放图形'
        : (drag.kind === 'node' ? '调整导图' : (drag.kind === 'movemind' ? '移动思维导图' : '移动图形'));
      if (S.commitChange(sel.pageIdx, drag.before, label)) {
        IB.doc.touch(); IB.doc.scheduleSave();
      }
    }
    if (sel.shape) sel.shape._low = false;
    if (moved > 0) IB.render.invalidate();
    drag = null;
    repaintBox = null; repaintIdx = -1;
    hover = null;
    IB.render.invalidateLive();
    return true;
  };

  function reorderSiblings(mind, node) {
    if (!node.parent) return;
    const L = S.layout(mind);
    const me = L.map.get(node.id);
    if (!me) return;
    const myMid = me.y + me.h / 2;
    const sibs = S.childrenOf(mind, node.parent).filter(function (n) { return n !== node; });
    /* 目标插入位置：兄弟中心点里第一个比我靠下的 */
    let target = null;
    for (let i = 0; i < sibs.length; i++) {
      const e = L.map.get(sibs[i].id);
      if (!e) continue;
      if (e.y + e.h / 2 > myMid) { target = sibs[i]; break; }
    }
    const arr = mind.nodes;
    const from = arr.indexOf(node);
    if (from >= 0) arr.splice(from, 1);
    if (target) arr.splice(arr.indexOf(target), 0, node);
    else arr.push(node);
    mind._lk = '';
  }

  /* 自动把整张图拉回页面内：分支一多就往左右长，长到页边就被裁掉了，
     所以结构一变就把整张图平移回来（只挪不缩，字号保持）。 */
  S.fitInPage = function (mind) {
    const pi = pageIndexOf(mind);
    const page = pageOf(pi);
    if (!page) return false;
    /* 无限画布：整片区域都能放，导图爱放哪儿放哪儿，别往纸里拽 */
    if (IB.doc.isCanvas && IB.doc.isCanvas()) return false;
    const L = S.layout(mind);
    if (!L || !L.list.length) return false;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    L.list.forEach(function (e) {
      if (e.x < minX) minX = e.x;
      if (e.x + e.w > maxX) maxX = e.x + e.w;
      if (e.y < minY) minY = e.y;
      if (e.y + e.h > maxY) maxY = e.y + e.h;
    });
    const pad = 24;
    let dx = 0, dy = 0;
    if (minX + mind.x < pad) dx = pad - (minX + mind.x);
    else if (maxX + mind.x > page.w - pad) dx = Math.max(0, page.w - pad - (maxX + mind.x));
    if (minY + mind.y < pad) dy = pad - (minY + mind.y);
    else if (maxY + mind.y > page.h - pad) dy = Math.max(0, page.h - pad - (maxY + mind.y));
    if (!dx && !dy) return false;
    mind.x += dx;
    mind.y += dy;
    return true;
  };

  /* 节点增删（Tab / Enter 用）：每加一个节点都是一步可撤销的操作 */
  S.addChild = function (mind, node) {
    const pi = pageIndexOf(mind);
    const before = S.beginChange(pi);
    const kid = { id: U.uid('nd'), text: '', parent: node.id, side: node.parent ? node.side : 'r', collapsed: false };
    const at = mind.nodes.indexOf(node);
    mind.nodes.splice(at + 1, 0, kid);
    if (node.collapsed) node.collapsed = false;
    mind._lk = '';
    S.fitInPage(mind);
    S.commitChange(pi, before, '添加节点');
    S.select(pi, { type: 'node', mind: mind, node: kid });
    IB.doc.touch(); IB.doc.scheduleSave(); IB.render.invalidate();
    beginEdit(mind, kid);
    return kid;
  };

  S.addSibling = function (mind, node) {
    if (!node.parent) return S.addChild(mind, node);
    const pi = pageIndexOf(mind);
    const before = S.beginChange(pi);
    const sib = { id: U.uid('nd'), text: '', parent: node.parent, side: node.side, collapsed: false };
    const at = mind.nodes.indexOf(node);
    mind.nodes.splice(at + 1, 0, sib);
    mind._lk = '';
    S.fitInPage(mind);
    S.commitChange(pi, before, '添加节点');
    S.select(pi, { type: 'node', mind: mind, node: sib });
    IB.doc.touch(); IB.doc.scheduleSave(); IB.render.invalidate();
    beginEdit(mind, sib);
    return sib;
  };

  /* ---------- 内联文字编辑 ---------- */

  function beginEdit(mind, node) {
    endEdit(true);
    const L = S.layout(mind);
    const e = L && L.map.get(node.id);
    if (!e) return;
    editPageIdx = pageIndexOf(mind);
    editBefore = snapOf(pageOf(editPageIdx));
    const pi = editPageIdx;
    const v = IB.render.view;
    const wrap = document.createElement('div');
    wrap.className = 'mind-edit';
    const ta = document.createElement('textarea');
    ta.value = node.text || '';
    ta.spellcheck = false;
    const cssFont = fontOf(e.box.size, e.box.bold);
    wrap.style.left = ((mind.x + e.x + IB.render.pageOriginX(pi)) * v.scale + v.x) + 'px';
    wrap.style.top = ((mind.y + e.y + IB.render.pageOriginY(pi)) * v.scale + v.y) + 'px';
    wrap.style.width = (e.w + 24) + 'px';
    ta.style.font = cssFont;
    ta.style.lineHeight = e.box.lh + 'px';
    ta.style.height = Math.max(e.h, e.box.lh + 14) + 'px';
    ta.style.color = (e.depth === 0 ? '#FFFCF4' : '#2B2A26');
    wrap.style.transform = 'scale(' + v.scale + ')';
    wrap.style.transformOrigin = '0 0';
    ta.style.background = e.depth === 0 ? (S.THEMES[mind.theme] || S.THEMES.copper).main : 'rgba(255,253,247,0.97)';
    wrap.appendChild(ta);
    document.getElementById('board').appendChild(wrap);
    editWrap = wrap; editNode = node; editMind = mind;

    const commit = function (moveNext) {
      const val = ta.value.replace(/\s+$/, '');
      endEdit(true, val);
      if (moveNext) {
        const n = S.addSibling(mind, node);
        void n;
      }
    };
    ta.addEventListener('input', function () {
      node.text = ta.value;
      mind._lk = '';
      IB.render.invalidate();
      const L2 = S.layout(mind);
      const e2 = L2 && L2.map.get(node.id);
      if (e2) {
        wrap.style.left = ((mind.x + e2.x + IB.render.pageOriginX(editPageIdx)) * v.scale + v.x) + 'px';
        wrap.style.top = ((mind.y + e2.y + IB.render.pageOriginY(editPageIdx)) * v.scale + v.y) + 'px';
        wrap.style.width = (e2.w + 24) + 'px';
      }
    });
    ta.addEventListener('keydown', function (ev) {
      ev.stopPropagation();
      if (ev.key === 'Escape') { ev.preventDefault(); endEdit(true, ta.value); return; }
      if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); commit(true); return; }
      if (ev.key === 'Tab') { ev.preventDefault(); const v2 = ta.value; endEdit(true, v2); S.addChild(mind, node); return; }
    });
    ta.addEventListener('blur', function () {
      setTimeout(function () { if (editNode === node) endEdit(true, ta.value); }, 0);
    });
    setTimeout(function () {
      ta.focus();
      const len = ta.value.length;
      try { ta.setSelectionRange(len, len); } catch (_) { }
    }, 20);
  }
  S.editNode = function (mind, node) { beginEdit(mind, node); };

  function endEdit(save, value) {
    if (!editWrap) return;
    const wrap = editWrap, node = editNode, mind = editMind;
    editWrap = null; editNode = null; editMind = null;
    if (save && node) {
      const txt = value == null ? node.text : value;
      node.text = String(txt == null ? '' : txt).replace(/\s+$/, '');
      mind._lk = '';
      if (editBefore != null) S.commitChange(editPageIdx, editBefore, '编辑节点');
      editBefore = null;
      IB.doc.touch(); IB.doc.scheduleSave();
    }
    wrap.remove();
    IB.render.invalidate();
    IB.render.invalidateLive();
  }
  S.commitEdit = function () { endEdit(true); };
  S.isEditing = function () { return !!editWrap; };

  /* 视图变化时（缩放/平移）编辑框要跟着走 */
  S.syncEditBox = function () {
    if (!editWrap || !editMind || !editNode) return;
    const L = S.layout(editMind);
    const e = L && L.map.get(editNode.id);
    if (!e) return;
    const v = IB.render.view;
    editWrap.style.left = ((editMind.x + e.x + IB.render.pageOriginX(editPageIdx)) * v.scale + v.x) + 'px';
    editWrap.style.top = ((editMind.y + e.y + IB.render.pageOriginY(editPageIdx)) * v.scale + v.y) + 'px';
    editWrap.style.width = (e.w + 24) + 'px';
    editWrap.style.transform = 'scale(' + v.scale + ')';
  };

  /* ---------- 叠加层 ---------- */

  S.drawOverlay = function (ctx, scale, base) {
    if (!sel.type) return;
    ctx.save();
    /* 调用方是按「当前笔/光标所在页」平移过来的；选中的东西可能在另一页。
       并排时两页同屏，这个差不能忽略，否则选中框会贴在隔壁那页上。 */
    if (base && sel.pageIdx >= 0) {
      const dx = (IB.render.pageOriginX ? IB.render.pageOriginX(sel.pageIdx) : 0) - base.x;
      const dy = IB.render.pageOriginY(sel.pageIdx) - base.y;
      if (dx || dy) ctx.translate(dx, dy);
    }
    const accent = 'rgba(196,150,104,0.98)';
    if (sel.type === 'shape' && sel.shape) {
      const b = S.box(sel.shape);
      ctx.setLineDash([5 / scale, 4 / scale]);
      ctx.lineWidth = 1.3 / scale;
      ctx.strokeStyle = accent;
      ctx.strokeRect(b.x, b.y, b.w, b.h);
      ctx.setLineDash([]);
      /* 裁剪态：只在「正在拖边」的那一下压暗框外（松手就撤掉）。
         以前常驻压暗，整张纸一直灰蒙蒙的，看着像页面坏了。 */
      if (cropMode && drag && drag.kind === 'crop' && sel.shape.kind === 'image') {
        ctx.save();
        ctx.beginPath();
        ctx.rect(b.x - 4000, b.y - 4000, b.w + 8000, b.h + 8000);
        ctx.rect(b.x, b.y, b.w, b.h);
        ctx.fillStyle = 'rgba(24,21,17,0.13)';
        ctx.fill('evenodd');
        ctx.restore();
      }
      const hs = S.handles(sel.shape);
      const r = (cropMode ? 7 : 5.5) / scale;
      hs.forEach(function (h) {
        ctx.beginPath();
        ctx.rect(h.x - r, h.y - r, r * 2, r * 2);
        ctx.fillStyle = cropMode ? '#C8925A' : '#FFFDF7';
        ctx.fill();
        ctx.strokeStyle = cropMode ? '#FFFDF7' : accent;
        ctx.lineWidth = 1.4 / scale;
        ctx.stroke();
      });
    } else if (sel.type === 'node' && sel.mind) {
      const L = S.layout(sel.mind);
      const e = L && L.map.get(sel.node.id);
      if (e) {
        const x = sel.mind.x + e.x, y = sel.mind.y + e.y;
        ctx.setLineDash([5 / scale, 4 / scale]);
        ctx.lineWidth = 1.6 / scale;
        ctx.strokeStyle = accent;
        ctx.strokeRect(x - 3, y - 3, e.w + 6, e.h + 6);
        ctx.setLineDash([]);
      }
      if (hover) {
        const t = L && L.map.get(hover.node.id);
        if (t) {
          ctx.strokeStyle = 'rgba(120,160,255,0.95)';
          ctx.lineWidth = 2.2 / scale;
          ctx.strokeRect(sel.mind.x + t.x - 4, sel.mind.y + t.y - 4, t.w + 8, t.h + 8);
        }
      }
    }
    ctx.restore();
  };

  /* 叠加层变化时（拖动）要让整层重画 */
  S.overlayActive = function () { return !!drag || !!sel.type; };

  /* 叠加层这一帧占的页内范围：render 用它做局部清屏，不然拖动会拖出一条残影 */
  /* 返回的是「文档坐标」，不是页局部：并排之后选中框可能挂在左页、而光标在右页，
     由这里统一加页原点，render 那边就不必猜是哪一页。 */
  S.overlayBoxDoc = function () {
    const b = boxLocal();
    if (!b) return null;
    const ox = IB.render.pageOriginX ? IB.render.pageOriginX(sel.pageIdx) : 0;
    const oy = IB.render.pageOriginY(sel.pageIdx);
    return { x: b.x + ox, y: b.y + oy, w: b.w, h: b.h };
  };

  function boxLocal() {
    if (!sel.type) return null;
    if (sel.type === 'shape' && sel.shape) {
      const b = S.box(sel.shape);
      /* 裁剪拖动时整页都被压暗了，脏区必须也报整页；
         只报图框那圈的话，压暗的那一大片会永远留在 live 层上（页面越用越灰）。 */
      if (cropMode && drag && drag.kind === 'crop') {
        const pg = IB.doc.doc && IB.doc.doc.pages[IB.doc.pageIndex];
        if (pg) return { x: 0, y: 0, w: pg.w, h: pg.h };
      }
      const pad = 16;
      return { x: b.x - pad, y: b.y - pad, w: b.w + pad * 2, h: b.h + pad * 2 };
    }
    if (sel.type === 'node' && sel.mind && sel.node) {
      const L = S.layout(sel.mind);
      const e = L && L.map.get(sel.node.id);
      if (!e) return null;
      const pad = 18;
      return { x: sel.mind.x + e.x - pad, y: sel.mind.y + e.y - pad, w: e.w + pad * 2, h: e.h + pad * 2 };
    }
    return null;
  };

  /* ---------- 序列化 ---------- */

  /* 图片的 dataURL 只在「存档」里写一遍；撤销快照只存 id 引用，
     否则拖一次就复制一张几 MB 的图，内存会飞。 */
  const imgStore = new Map();
  /* 视频的首帧海报（一张 300px 的小 JPEG）也是同样的处理：
     撤销快照里只写 id，不然每拖一次视频就复制一份海报。 */
  const posterStore = new Map();

  S.cleanShape = function (sh) {
    const o = {
      id: sh.id, k: sh.kind,
      x: U.round(sh.x, 1), y: U.round(sh.y, 1),
      w: U.round(sh.w, 1), h: U.round(sh.h, 1),
      s: sh.stroke, f: sh.fill, lw: U.round(sh.width || 2.4, 1),
      sz: Math.round(sh.size || 28), c: sh.color
    };
    if (sh.text) o.t = sh.text;
    if (sh.dash) o.d = sh.dash;
    if (sh.kind === 'image') {
      if (sh.src) imgStore.set(sh.id, sh.src);
      o.img = sh.id;
      /* PDF 页：只记「哪份 PDF 的第几页」，原文件在 doc.pdfs 里存一份，
         600 页的文档因此从 740MB 掉到跟原 PDF 一个量级。 */
      if (sh.pdf) { o.pdf = sh.pdf; o.pn = sh.n || 0; }
      if (sh.crop) {
        o.cr = [
          Math.round(sh.crop.x * 1e4) / 1e4, Math.round(sh.crop.y * 1e4) / 1e4,
          Math.round(sh.crop.w * 1e4) / 1e4, Math.round(sh.crop.h * 1e4) / 1e4
        ];
      }
    }
    if (sh.kind === 'video') {
      /* 文件本身不在这里：o.vid 只是 IndexedDB 的钥匙，几十字节 */
      if (sh.poster) posterStore.set(sh.id, sh.poster);
      o.vid = sh.vid || null;
      o.pid = sh.id;
      o.vdur = U.round(sh.dur || 0, 2);
      o.vw = Math.round(sh.vw || 0);
      o.vh = Math.round(sh.vh || 0);
      o.sp = U.round(sh.speed || 1, 2);
      if (sh.loop) o.lp = 1;
      if (sh.mute) o.mu = 1;
      if (sh.t) o.vt = U.round(sh.t, 2);
    }
    return o;
  };
  /* 存档用：图片数据真写进去，不然重开就只剩个灰框 */
  S.cleanShapeForSave = function (sh) {
    const o = S.cleanShape(sh);
    if (sh.kind === 'image' && !sh.pdf) o.src = sh.src || '';
    if (sh.kind === 'video') o.poster = sh.poster || '';
    return o;
  };
  S.fromCleanShape = function (o) {
    const sh = {
      id: o.id || U.uid('sh'), kind: o.k || 'rect',
      x: o.x || 0, y: o.y || 0, w: o.w || 10, h: o.h || 10,
      stroke: o.s || '#B4794A', fill: o.f || 'paper', width: o.lw || 2.4,
      text: o.t || '', size: o.sz || 28, color: o.c || '#2B2A26', dash: o.d || 0
    };
    if (sh.kind === 'image') {
      if (o.pdf) {
        sh.pdf = o.pdf; sh.n = o.pn || 0; sh.src = '';
      } else {
        sh.src = o.src || imgStore.get(o.img || sh.id) || '';
        if (sh.src) imgStore.set(sh.id, sh.src);
      }
      if (o.cr && o.cr.length === 4) sh.crop = { x: o.cr[0], y: o.cr[1], w: o.cr[2], h: o.cr[3] };
    }
    if (sh.kind === 'video') {
      sh.vid = o.vid || '';
      sh.poster = o.poster || posterStore.get(o.pid || sh.id) || '';
      if (sh.poster) posterStore.set(sh.id, sh.poster);
      sh.dur = o.vdur || 0;
      sh.vw = o.vw || 0; sh.vh = o.vh || 0;
      sh.speed = o.sp || 1;
      sh.loop = !!o.lp;
      sh.mute = !!o.mu;
      sh.t = o.vt || 0;
    }
    return sh;
  };
  S.cleanMind = function (m) {
    return {
      id: m.id, x: U.round(m.x, 1), y: U.round(m.y, 1), theme: m.theme,
      nodes: m.nodes.map(function (n) {
        const o = { id: n.id, t: n.text, p: n.parent || null, s: n.side || 'r' };
        if (n.collapsed) o.c = 1;
        return o;
      })
    };
  };
  S.fromCleanMind = function (m) {
    return {
      id: m.id || U.uid('md'), x: m.x || 0, y: m.y || 0, theme: m.theme || 'copper',
      nodes: (m.nodes || []).map(function (n) {
        return { id: n.id || U.uid('nd'), text: n.t == null ? '' : n.t, parent: n.p || null, side: n.s || 'r', collapsed: !!n.c };
      })
    };
  };

  /* ---------- 搜索（给全文查找用） ---------- */
  S.searchIn = function (page, q, out, pageIdx) {
    const ql = String(q || '').toLowerCase();
    if (!ql) return;
    (page.shapes || []).forEach(function (sh) {
      if (sh.text && sh.text.toLowerCase().indexOf(ql) >= 0) {
        out.push({ page: pageIdx, kind: '图形', text: sh.text, focus: { type: 'shape', shape: sh } });
      }
    });
    (page.minds || []).forEach(function (m) {
      m.nodes.forEach(function (n) {
        if (n.text && n.text.toLowerCase().indexOf(ql) >= 0) {
          out.push({ page: pageIdx, kind: '导图', text: n.text, focus: { type: 'node', mind: m, node: n } });
        }
      });
    });
  };
})(window.IB);