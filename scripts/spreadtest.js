/* scripts/spreadtest.js —— 双页并排的验收（--spreadtest）
 *
 * 验五件事：
 *   ① 打开双页后，第 1、2 页真的并排（同一行、x 不同、页距不为负）
 *   ② 第 3、4 页在下一行，且跟上一行有间距（不会叠在一起）
 *   ③ 在右页写一笔：笔迹必须落在第 2 页，且页内坐标要减掉该页的 x 原点
 *   ④ 命中测试：点在右页上，认出来的是第 2 页（不是第 1 页）
 *   ⑤ 切回单页，排版立刻恢复成一列
 */
IB.__spt = {};

(function () {
  'use strict';

  IB.__spt.run = async function () {
    const checks = [];
    const errors = [];
    function ok(name, cond, extra) {
      checks.push({ name: name, pass: !!cond, extra: extra });
      if (!cond) errors.push(name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : ''));
      return !!cond;
    }
    const wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

    const doc = IB.doc.doc;
    /* 六页空白纸，够排三行 */
    let guard = 0;
    while (doc.pages.length < 6 && guard++ < 10) IB.doc.addPage(null, { fresh: true });
    ok('至少有 4 页可排', doc.pages.length >= 4, doc.pages.length);

    IB.doc.pageIndex = 0;
    IB.render.setCols(2);
    IB.render.fitPage(0);
    await wait(240);

    let rects = IB.render.pageRects;
    ok('第 1、2 页在同一行', rects[0].y === rects[1].y, { y0: rects[0].y, y1: rects[1].y });
    ok('第 2 页在第 1 页右边', rects[1].x > rects[0].x, { x0: rects[0].x, x1: rects[1].x });
    ok('两页之间有缝', rects[1].x >= rects[0].x + rects[0].w, { x: rects[1].x, rw: rects[0].w });
    ok('第 3 页换到下一行', rects[2].y > rects[0].y, { y2: rects[2].y, y0: rects[0].y });
    ok('下一行不压上一行', rects[2].y >= rects[0].y + rects[0].h, { y2: rects[2].y, h0: rects[0].h });

    /* 双页下「适应页面」应把整行装进屏幕：两页都该看得见 */
    const v = IB.render.view;
    const scale = v.scale;
    const right = (rects[1].x + rects[1].w) * scale + v.x;
    ok('整行都落在屏幕宽度内', right <= IB.render.cssW + 2, { right: right, cssW: IB.render.cssW });

    /* ---- 在右页写一笔 ---- */
    IB.tools.setTool('pen');
    /* 笔的监听挂在 #board 上（不是 #stage），事件目标也必须是它或它里面的 canvas */
    const stage = document.getElementById('board');
    /* 合成事件没有真正的指针，setPointerCapture 会抛 NotFoundError，
       真实笔不会。这里把它按住，测的才是坐标换算本身。 */
    stage.setPointerCapture = function () { };
    stage.releasePointerCapture = function () { };
    const sr = stage.getBoundingClientRect();
    const r1 = rects[1];
    const px = sr.left + (r1.x + r1.w * 0.5) * scale + v.x;
    const py0 = sr.top + (r1.y + r1.h * 0.35) * scale + v.y;
    const mk = function (type, x, y) {
      const ev = new PointerEvent(type, {
        clientX: x, clientY: y, pointerId: 1, pointerType: 'pen', pressure: 0.6,
        bubbles: true, cancelable: true, button: 0, buttons: 1
      });
      stage.dispatchEvent(ev);
    };
    const __errs = [];
    window.addEventListener('error', function (ev) { __errs.push(String(ev.message || ev.error)); });
    mk('pointerdown', px, py0);
    await wait(30);
    const snap0 = IB.tools.liveSnapshot ? IB.tools.liveSnapshot() : null;
    ok('落笔后进入书写状态', !!snap0, { snap: snap0, errs: __errs, pageNow: IB.doc.pageIndex, busy: !!(IB.shapes && IB.shapes.busy && IB.shapes.busy()) });
    for (let i = 1; i <= 8; i++) mk('pointermove', px + i * 3, py0 + i * 2);
    mk('pointerup', px + 27, py0 + 18);
    await wait(160);

    const layerId = doc.layers[0].id;
    const ink1 = (doc.pages[1].ink[layerId] || []);
    const ink0 = (doc.pages[0].ink[layerId] || []);
    ok('这一笔存进了第 2 页', ink1.length === 1 && ink0.length === 0, { p1: ink1.length, p0: ink0.length });

    if (ink1.length) {
      const st = ink1[0];
      const first = st.points[0];
      const expectX = px - sr.left - v.x;
      /* 屏幕 → 文档 → 页内：应当等于 (屏幕x - view.x)/scale - rect.x */
      const wantX = expectX / scale - r1.x;
      const wantY = (py0 - sr.top - v.y) / scale - r1.y;
      const dx = Math.abs(first.x - wantX), dy = Math.abs(first.y - wantY);
      ok('笔迹横坐标减掉了右页的 x 原点', dx < 3, { got: +first.x.toFixed(1), want: +wantX.toFixed(1) });
      ok('笔迹纵坐标对得上', dy < 3, { got: +first.y.toFixed(1), want: +wantY.toFixed(1) });
      ok('笔迹没有跑到左页范围里', first.x > r1.w * 0.2, +first.x.toFixed(1));
    }

    /* ---- 命中测试 ---- */
    const d2 = IB.render.screenToDoc(px - sr.left, py0 - sr.top);
    const pr = IB.render.pageRectAtPoint(d2.x, d2.y);
    ok('点右页认出来的是第 2 页', !!pr && pr.index === 1, pr ? pr.index : null);

    /* ---- 翻到第 2 页：居中的是整行，画面不该左右跳 ---- */
    IB.doc.pageIndex = 1;
    IB.render.centerOnPage(1);
    await wait(80);
    const r2 = IB.render.pageRects[1];
    const screenX = (r2.x + r2.w / 2) * IB.render.view.scale + IB.render.view.x;
    ok('第 2 页居中后还在画面里', screenX > 0 && screenX < IB.render.cssW, Math.round(screenX));

    /* ---- 切回单页 ---- */
    IB.render.setCols(1);
    await wait(200);
    rects = IB.render.pageRects;
    ok('切回单页：所有页 x 都归零', rects.every(function (r) { return r.x === 0; }));
    ok('切回单页：第 2 页回到第 1 页下面', rects[1].y > rects[0].y, { y1: rects[1].y });
    ok('切回单页：没有多出来的空行', rects[1].y === rects[0].y + rects[0].h + IB.render.gap, {
      y1: rects[1].y, want: rects[0].y + rects[0].h + IB.render.gap
    });

    return { checks: checks, errors: errors, summary: checks.filter(function (c) { return c.pass; }).length + '/' + checks.length + ' 通过' };
  };
})();