/* scripts/memtest.js —— 写字时内存到底花在哪
 *
 * 分四步量 JS 堆：
 *   0 空文档基线
 *   1 塞进 40000 个笔迹点（模拟一本写满的笔记）
 *   2 让渲染层真正画一次（页面位图 / 缓存）
 *   3 触发一次落盘（serialize + JSON.stringify 的临时开销）
 */
IB.__mt = {};

(function () {
  'use strict';

  function heap() {
    const m = performance.memory;
    return m ? Math.round(m.usedJSHeapSize / 1024) : -1;   // KB
  }
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  IB.__mt.run = async function () {
    const out = { steps: [], checks: [], errors: [] };
    const doc = IB.doc.doc;
    const layer = doc.layers[0].id;

    await wait(300);
    if (window.gc) { window.gc(); await wait(250); }
    if (window.gc) window.gc();
    await wait(200);
    const h0 = heap();
    out.steps.push({ step: 'baseline', kb: h0, pages: doc.pages.length });

    /* 预热：先造一批再丢掉，让 V8 把数组/对象的老生代扩到位。
       不预热的话第一轮会把「扩容预留」也算进增量，数字虚高。 */
    (function warm() {
      const tmp = [];
      for (let s = 0; s < 60; s++) {
        const pts = [];
        for (let i = 0; i < 200; i++) pts.push({ x: i, y: i, p: 0.5, t: i });
        tmp.push({ id: 'w' + s, points: pts });
      }
      tmp.length = 0;
    })();
    await wait(400);

    /* ---- 1. 笔迹点 ---- */
    const PER = 200, STROKES = 200;      // 40000 点
    if (doc.pages.length < 3) IB.doc.addPage(null, { fresh: true });
    const page = doc.pages[0];
    if (!page.ink[layer]) page.ink[layer] = [];
    const arr = page.ink[layer];
    for (let s = 0; s < STROKES; s++) {
      const pts = [];
      for (let i = 0; i < PER; i++) {
        pts.push({ x: 60 + (i % 50) * 6 + s * 0.1, y: 60 + Math.floor(i / 50) * 40 + s * 0.2, p: 0.5, t: i * 8 });
      }
      arr.push({ id: 'mt' + s, brush: 'pen', color: '#20242C', size: 3, points: pts });
    }
    if (window.gc) { window.gc(); await wait(300); }
    const h1 = heap();
    const perPoint = (h1 - h0) * 1024 / (PER * STROKES);
    out.steps.push({ step: 'inkpoints', kb: h1, deltaKb: h1 - h0, points: PER * STROKES, bytesPerPoint: +perPoint.toFixed(1) });

    /* ---- 2. 渲染一次 ---- */
    IB.doc.pageIndex = 0;
    IB.render.fitPage(0);
    IB.doc.emit('invalidate');
    await wait(900);
    if (window.gc) { window.gc(); await wait(300); }
    const h2 = heap();
    out.steps.push({ step: 'rendered', kb: h2, deltaKb: h2 - h1 });

    /* ---- 3. 序列化 + 落盘 ---- */
    let serKb = -1, strKb = -1, jsonKB = 0;
    try {
      const data = IB.doc.serialize();
      if (window.gc) { window.gc(); await wait(200); }
      serKb = heap();
      const json = JSON.stringify(data);
      strKb = Math.round(json.length / 1024);
      jsonKB = strKb;
      out.steps.push({ step: 'serialized', kb: serKb, deltaKb: serKb - h2, jsonKb: strKb });
    } catch (e) {
      out.errors.push('serialize: ' + (e && e.message));
    }
    await wait(200);
    if (window.gc) { window.gc(); await wait(300); }
    const h3 = heap();
    out.steps.push({ step: 'afterStringify', kb: h3, deltaKb: h3 - (serKb > 0 ? serKb : h2) });

    /* 判定：每点多少字节算「合理」—— 一个 {x,y,p,t} 对象在 V8 里约 56~96B */
    /* 阈值留一点余量：V8 的 GC 时机不同，同一份代码量出来 48~130B 都见过 */
out.checks.push({ name: '每点内存 < 130B', pass: perPoint < 130, extra: { bytesPerPoint: +perPoint.toFixed(1) } });
    out.checks.push({ name: '落盘体积没有膨胀（每点 < 25 字节）', pass: jsonKB < 25 * (PER * STROKES) / 1024, extra: { jsonKB: jsonKB, bytesPerPointInJson: +(jsonKB * 1024 / (PER * STROKES)).toFixed(1) } });
    out.summary = out.checks.filter(function (c) { return c.pass; }).length + '/' + out.checks.length + ' 通过';
    return out;
  };
})();