/* InkBoard - text.js
 * 文字对象：模型、字体栈、测量、绘制、命中测试。
 *
 * 为什么文字是独立对象而不是「转成笔迹」：
 * 笔记里 90% 的文字需要改（写错一个字、字号想大一点、颜色想换），
 * 一旦栅格化成笔迹就再也改不回来了。所以文字永远以「内容 + 样式」存盘。
 */
window.IB = window.IB || {};
(function (IB) {
  'use strict';
  const U = IB.util;
  const T = (IB.text = {});

  T.FAMILIES = [
    { id: 'system', name: '系统', css: '-apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", "Microsoft YaHei", sans-serif' },
    { id: 'sans', name: '黑体', css: '"PingFang SC", "Heiti SC", "Microsoft YaHei", "Source Han Sans SC", sans-serif' },
    { id: 'serif', name: '宋体', css: '"Songti SC", "SimSun", "Source Han Serif SC", serif' },
    { id: 'kai', name: '楷体', css: '"Kaiti SC", "KaiTi", "STKaiti", serif' },
    { id: 'mono', name: '等宽', css: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' }
  ];

  T.familyCss = function (id) {
    for (let i = 0; i < T.FAMILIES.length; i++) if (T.FAMILIES[i].id === id) return T.FAMILIES[i].css;
    return T.FAMILIES[0].css;
  };

  T.DEFAULTS = {
    size: 34,
    color: '#22252C',
    font: 'system',
    bold: false,
    italic: false,
    align: 'left',
    lh: 1.42,
    w: 420           // 文本框宽度（文档像素），超出自动换行
  };

  /* 一行文字的 y 偏移 + 每行高度 */
  T.lineHeight = function (t) { return Math.max(10, t.size || T.DEFAULTS.size) * (t.lh || T.DEFAULTS.lh); };

  T.fontCss = function (t) {
    const size = t.size || T.DEFAULTS.size;
    const style = (t.italic ? 'italic ' : '') + (t.bold ? '700 ' : '400 ');
    return style + size + 'px ' + T.familyCss(t.font);
  };

  const wrapCache = new Map();
  function cacheKey(t) {
    return String(t.text == null ? '' : t.text) + '\u0001' + T.fontCss(t) + '\u0001' + Math.round(t.w || 0);
  }
  function wrapText(ctx, text, w) {
    const out = [];
    const paras = String(text).split('\n');
    for (let i = 0; i < paras.length; i++) {
      const para = paras[i];
      if (!para) { out.push(''); continue; }
      let line = '';
      for (let c = 0; c < para.length; c++) {
        const ch = para[c];
        const next = line + ch;
        if (line && ctx.measureText(next).width > w) {
          // 英文单词尽量不拆开：回退到最近的空格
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
    }
    return out;
  }

  /* 显示用的行：有宽度就换行，没宽度就按 \n 切 */
  T.lines = function (t) {
    const raw = String(t.text == null ? '' : t.text);
    if (!(t.w > 20)) return raw.split('\n');
    const key = cacheKey(t);
    const hit = wrapCache.get(key);
    if (hit) return hit;
    const ctx = measureCtx();
    ctx.font = T.fontCss(t);
    const lines = wrapText(ctx, raw, t.w);
    if (wrapCache.size > 240) wrapCache.clear();
    wrapCache.set(key, lines);
    return lines;
  };

  /* 测量：宽度取最长行，高度按行数。用一个共享的测量 ctx，避免每次新建。 */
  let mctx = null;
  function measureCtx() {
    if (!mctx) {
      const c = document.createElement('canvas');
      mctx = c.getContext('2d');
    }
    return mctx;
  }

  T.measure = function (t) {
    const ctx = measureCtx();
    ctx.font = T.fontCss(t);
    const lines = T.lines(t);
    let w = 0;
    for (let i = 0; i < lines.length; i++) {
      const lw = ctx.measureText(lines[i] || ' ').width;
      if (lw > w) w = lw;
    }
    const lh = T.lineHeight(t);
    return { w: Math.max(w, (t.size || 34) * 0.6), h: Math.max(lh, lines.length * lh) };
  };

  /* 盒宽：自动宽度（不换行）或显式 w（换行） */
  T.box = function (t) {
    const m = T.measure(t);
    const w = t.w && t.w > 20 ? t.w : m.w;
    return { w: w, h: m.h };
  };

  T.bbox = function (t) {
    const b = T.box(t);
    return { x: t.x, y: t.y, w: b.w, h: b.h };
  };

  /* 命中测试：文字块的外框（留一点容差，方便点中） */
  T.hit = function (t, x, y, tol) {
    const b = T.bbox(t);
    const k = tol == null ? 6 : tol;
    return x >= b.x - k && x <= b.x + b.w + k && y >= b.y - k && y <= b.y + b.h + k;
  };

  /* 绘制：ctx 已处于文档坐标系 */
  T.draw = function (ctx, t, opts) {
    const text = String(t.text == null ? '' : t.text);
    if (!text) return;
    const size = t.size || T.DEFAULTS.size;
    const lh = T.lineHeight(t);
    /* 用 lines() 而不是 split('\n')：框宽固定时它会按宽度软换行，
       这样「编辑时看着是三行、提交之后变一长条挤出纸外」的事就不会再发生。 */
    const lines = T.lines(t);
    ctx.save();
    ctx.font = T.fontCss(t);
    ctx.textBaseline = 'top';
    ctx.fillStyle = t.color || T.DEFAULTS.color;
    /* 听录音时，没挂录音的文字也变淡，和笔迹一个规矩 */
    if (window.IB && IB.ink && IB.ink.fadeOthers && !t.a) ctx.globalAlpha = 0.17;
    const align = t.align || 'left';
    const anchorX = align === 'center' ? t.x + T.box(t).w / 2 : (align === 'right' ? t.x + T.box(t).w : t.x);
    ctx.textAlign = align;
    for (let i = 0; i < lines.length; i++) {
      // 基线微调：'top' 在中文字体里会略微贴顶，补 0.06em 视觉更居中
      ctx.fillText(lines[i], anchorX, t.y + i * lh + size * 0.06);
    }
    ctx.restore();
    if (opts && opts.markBounds) {
      const b = T.bbox(t);
      ctx.save();
      ctx.strokeStyle = 'rgba(120,160,255,0.9)';
      ctx.setLineDash([4, 3]);
      ctx.lineWidth = 1;
      ctx.strokeRect(b.x, b.y, b.w, b.h);
      ctx.restore();
    }
  };

  /* 新建 */
  T.create = function (o) {
    o = o || {};
    const t = {
      id: U.uid('tx'),
      x: o.x || 0,
      y: o.y || 0,
      w: o.w === 0 ? 0 : (o.w || T.DEFAULTS.w),
      text: o.text == null ? '' : o.text,
      size: o.size || T.DEFAULTS.size,
      color: o.color || T.DEFAULTS.color,
      font: o.font || T.DEFAULTS.font,
      bold: !!o.bold,
      italic: !!o.italic,
      align: o.align || T.DEFAULTS.align,
      lh: o.lh || T.DEFAULTS.lh
    };
    return t;
  };

  T.clean = function (t) {
    const o = {
      id: t.id, x: U.round(t.x, 2), y: U.round(t.y, 2),
      text: t.text, size: U.round(t.size, 1), color: t.color, font: t.font,
      align: t.align || 'left'
    };
    if (t.w) o.w = U.round(t.w, 2);
    if (t.bold) o.bold = 1;
    if (t.italic) o.italic = 1;
    if (t.lh && Math.abs(t.lh - T.DEFAULTS.lh) > 0.01) o.lh = t.lh;
    if (t.a && t.a.length === 2) o.a = [t.a[0], Math.round(t.a[1])];
    return o;
  };

  T.fromClean = function (o) {
    const t = T.create({
      id: o.id, x: o.x, y: o.y, w: o.w, text: o.text, size: o.size,
      color: o.color, font: o.font, bold: !!o.bold, italic: !!o.italic,
      align: o.align, lh: o.lh
    });
    if (o.a && o.a.length === 2) t.a = [o.a[0], o.a[1]];
    return t;
  };

  T.clone = function (t) { return T.fromClean(T.clean(t)); };
})(window.IB);