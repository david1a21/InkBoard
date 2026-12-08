/* InkBoard - scripts/writetest.js
 * 书写手感压力测试
 * ① 200Hz 合成数位板事件的「单事件处理耗时」必须极小（主线程不能被输入堵死）
 * ② 上屏次数应该≈帧数，而不是≈事件数（增量上屏生效）
 * ③ 书写帧率不能比「只移动不落笔」明显下降（对照基线，避免受软件渲染环境影响）
 * ④ 真实输入→上屏延迟 < 20ms
 * ⑤ PDF 底图上能写字并且同样走增量上屏
 * 由 main.js 的 --writetest 分支注入执行。
 */
(async function () {
  const checks = [];
  const errors = [];
  function ok(name, cond, extra) {
    checks.push({ name, pass: !!cond, extra });
    if (!cond) errors.push(name + (extra ? ' :: ' + JSON.stringify(extra) : ''));
    return !!cond;
  }
  const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

  try {
    const cv = document.getElementById('live');
    const r0 = cv.getBoundingClientRect();

    function ev(type, x, y, pressure) {
      const e = new PointerEvent(type, {
        pointerId: 7, pointerType: 'pen', isPrimary: true,
        clientX: r0.left + x, clientY: r0.top + y,
        pressure: pressure, buttons: type === 'pointerup' ? 0 : 1,
        bubbles: true, cancelable: true
      });
      cv.dispatchEvent(e);
    }

    async function fpsFor(ms) {
      let n = 0, stop = false;
      (function f() { if (stop) return; n++; requestAnimationFrame(f); })();
      await sleep(ms);
      stop = true;
      return n / (ms / 1000);
    }

    /* 一趟 240 个点的手写轨迹：draw=false 时只悬停不落笔，作为对照基线 */
    async function runPass(draw) {
      const N = 240;
      let frames = 0, maxGap = 0, last = performance.now(), stop = false;
      (function tick() {
        if (stop) return;
        const now = performance.now();
        const gap = now - last; last = now;
        if (gap > maxGap) maxGap = gap;
        frames++;
        requestAnimationFrame(tick);
      })();

      IB.render.liveCalls = 0;
      IB.render.liveMaxMs = 0;
      IB.tools.latencyAvg = 0;
      let cost = 0;
      const start = performance.now();

      if (draw) { const a = performance.now(); ev('pointerdown', 120, 300, 0.35); cost += performance.now() - a; }
      for (let i = 1; i < N; i++) {
        const x = 120 + i * 2.2;
        const y = 300 + Math.sin(i / 14) * 60;
        const p = 0.35 + 0.5 * Math.abs(Math.sin(i / 9));
        const a = performance.now();
        ev('pointermove', x, y, p);
        cost += performance.now() - a;
        await sleep(5);                    // ≈200Hz
      }
      if (draw) { const a = performance.now(); ev('pointerup', 120 + N * 2.2, 300, 0); cost += performance.now() - a; }

      const elapsed = performance.now() - start;
      await sleep(150);
      stop = true;
      return {
        events: N, cost: cost / N, elapsed: elapsed,
        fps: frames / (elapsed / 1000), maxGap: maxGap,
        calls: IB.render.liveCalls || 0,
        liveMaxMs: IB.render.liveMaxMs || 0,
        latency: IB.tools.latencyAvg || 0
      };
    }

    const baseFps = await fpsFor(800);
    await sleep(150);
    const hover = await runPass(false);
    const write = await runPass(true);

    ok('单事件处理耗时 < 1ms（主线程不被输入堵死）', write.cost < 1, { ms: Math.round(write.cost * 1000) / 1000 });
    ok('上屏次数≈帧数，而不是事件数', write.calls < write.events * 0.6,
      { calls: write.calls, events: write.events });
    ok('单帧实时层耗时 < 6ms', write.liveMaxMs < 6, { maxMs: Math.round(write.liveMaxMs * 100) / 100 });
    ok('书写帧率相对「只悬停」不明显下降', write.fps >= hover.fps * 0.9,
      { write: Math.round(write.fps), hover: Math.round(hover.fps), idle: Math.round(baseFps) });
    ok('最长帧间隔 < 60ms（无明显卡顿）', write.maxGap < 60, { maxGap: Math.round(write.maxGap) });
    ok('真实输入→上屏延迟 < 20ms', write.latency < 20, { avg: write.latency });

    const page = IB.doc.doc.pages[0];
    const all = IB.doc.doc.layers.reduce(function (n, l) { return n + ((page.ink[l.id] || []).length); }, 0);
    ok('笔划已提交到页面', all >= 1, { strokes: all });

    /* ---- PDF 底图 ---- */
    const b64 = window.__PDFB64__ || '';
    ok('主进程注入了 PDF 字节', b64.length > 100, { len: b64.length });
    if (b64) {
      const pages = await IB.pdf.open(IB.storage.b64ToBytes(b64), function () {});
      IB.pdf.applyToDoc(pages, 'replace');
      const al = IB.doc.activeLayer();
      ok('导入后仍有可书写图层', !!al && !al.locked && al.visible, { layer: al && al.name });
      IB.render.layout();
      IB.render.fitPage(0);
      IB.render.invalidate();
      await sleep(200);

      const before = ((IB.doc.doc.pages[0].ink[al.id]) || []).length;
      IB.render.liveCalls = 0;
      ev('pointerdown', 300, 380, 0.5);
      for (let i = 1; i < 60; i++) {
        ev('pointermove', 300 + i * 3, 380 + Math.sin(i / 8) * 26, 0.5);
        await sleep(5);
      }
      ev('pointerup', 480, 380, 0);
      await sleep(250);
      const after = ((IB.doc.doc.pages[0].ink[al.id]) || []).length;
      ok('PDF 页面上能写入新笔划', after === before + 1, { before: before, after: after });
      ok('PDF 页书写时同样按帧上屏', IB.render.liveCalls < 60 * 0.7, { calls: IB.render.liveCalls });

      const shot = IB.render.exportPagePNG(0, 1);
      ok('导出画面含笔迹数据', typeof shot === 'string' && shot.length > 5000, { len: (shot || '').length });
    }
  } catch (e) {
    errors.push('EXCEPTION: ' + (e && e.stack ? e.stack : e));
  }

  const out = {
    summary: checks.filter(function (c) { return c.pass; }).length + '/' + checks.length + ' 通过',
    checks: checks, errors: errors
  };
  console.log('WRITETEST_SUMMARY ' + out.summary);
  return out;
})();