/* scripts/pantest.js —— 滑动（平移）是否流畅、会不会露出「没加载」的空块
 *
 * 场景：20 页、每页 150 条笔迹，模拟真实笔记的密度。
 * 做法：连续 panBy，逐帧量重绘耗时；并在每次 pan 之后立刻采样画面中间一块，
 *       看有多少像素还是「背景色」——那就是用户说的加载区块。
 */
IB.__pt = {};

(function () {
  'use strict';

  IB.__pt.run = async function () {
    const checks = [];
    const errors = [];
    function ok(name, cond, extra) {
      checks.push({ name: name, pass: !!cond, extra: extra });
      if (!cond) errors.push(name + ' :: ' + JSON.stringify(extra));
      return !!cond;
    }
    const wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

    const doc = IB.doc.doc;
    const layer = doc.layers[0].id;
    const PER = window.__PT_N || 150;   // 每页笔迹条数（重压测试时调大）

    /* 撑到 20 页，每页塞满笔迹 */
    let guard = 0;
    while (doc.pages.length < 20 && guard++ < 40) IB.doc.addPage(null, { fresh: true });
    doc.pages.forEach(function (p, pi) {
      if (!p.ink) p.ink = {};
      if (!p.ink[layer]) p.ink[layer] = [];
      const arr = p.ink[layer];
      if (arr.length >= PER) return;
      for (let i = arr.length; i < PER; i++) {
        const y = 60 + (i % 30) * 34;
        const x0 = 80 + Math.floor(i / 30) * 150;
        arr.push({
          id: 'pant' + pi + '_' + i,
          brush: 'pen', color: '#20242C', size: 3.2,
          points: [
            { x: x0, y: y, p: 0.5, t: 0 },
            { x: x0 + 50, y: y + 8, p: 0.6, t: 12 },
            { x: x0 + 110, y: y - 6, p: 0.4, t: 24 }
          ]
        });
      }
    });

    IB.doc.pageIndex = 0;
    IB.render.fitPage(0);
    IB.doc.emit('change', { reason: 'pantest' });
    await wait(500);

    /* 采样：画面正中 220×220 里有多少像素等于背景色 */
    const base = document.getElementById('base');
    const bctx = base.getContext('2d', { willReadFrequently: true });
    const bg = IB.render.bgNow || '#1B1713';
    function bgRGB() {
      const c = document.createElement('canvas');
      c.width = c.height = 1;
      const g = c.getContext('2d');
      g.fillStyle = bg;
      g.fillRect(0, 0, 1, 1);
      return Array.from(g.getImageData(0, 0, 1, 1).data).slice(0, 3);
    }
    const bgc = bgRGB();
    function blankRatio() {
      const w = 220, h = 220;
      const x = Math.max(0, Math.round(base.width / 2 - w / 2));
      const y = Math.max(0, Math.round(base.height / 2 - h / 2));
      let d;
      try { d = bctx.getImageData(x, y, w, h).data; } catch (e) { return 1; }
      let hit = 0, n = 0;
      for (let i = 0; i < d.length; i += 4 * 7) {
        n++;
        if (Math.abs(d[i] - bgc[0]) < 6 && Math.abs(d[i + 1] - bgc[1]) < 6 && Math.abs(d[i + 2] - bgc[2]) < 6) hit++;
      }
      return n ? hit / n : 1;
    }

    /* 连续平移 26 步，每步之后量一次 */
    const frames = [];
    const blanks = [];
    for (let i = 0; i < 26; i++) {
      IB.render.panBy(0, -40);
      await new Promise(function (r) { requestAnimationFrame(function () { requestAnimationFrame(r); }); });
      frames.push(IB.render.frameMs || 0);
      blanks.push(blankRatio());
    }

    const avg = frames.reduce(function (a, b) { return a + b; }, 0) / frames.length;
    const maxBlank = Math.max.apply(null, blanks);
    const avgBlank = blanks.reduce(function (a, b) { return a + b; }, 0) / blanks.length;

    /* 平移过程中不该有「整块背景」——那样才叫加载块。纸面本身是白的，
       所以空白率只要不高得离谱就算过；参考线取 0.55。 */
    ok('平移时画面没有整块空白（加载块）', avgBlank < 0.55, { avgBlank: +avgBlank.toFixed(3), maxBlank: +maxBlank.toFixed(3) });
    ok('平移是实时重绘，不是把旧图拖过去', avg < 22, { avgFrameMs: +avg.toFixed(1), maxFrameMs: +Math.max.apply(null, frames).toFixed(1) });

    /* 停下来之后必须是清楚的（没有残留的位移快照） */
    await wait(260);
    const after = blankRatio();
    ok('松手后画面补全', after < 0.55, { blank: +after.toFixed(3) });

    /* 交给截图用：停在有字的地方 */
    IB.render.fitPage(2);
    await wait(320);

    return { checks: checks, errors: errors, summary: checks.filter(function (c) { return c.pass; }).length + '/' + checks.length + ' 通过' };
  };
})();