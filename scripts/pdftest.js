/* InkBoard - scripts/pdftest.js
 * PDF 链路的端到端验证（v1.14 起：存原件 + 按需渲染）。
 * 由 main.js 的 --pdftest 分支注入执行：主进程把 PDF 字节放进 window.__PDFB64__。
 *
 * 断言重点：
 *   1) 导入只读元信息，不再逐页烤 JPEG（600 页也要秒级）
 *   2) 页面上只记「哪份 PDF 第几页」，序列化后体积跟原文件一个量级
 *   3) 翻到哪页才渲染哪页，渲染结果能真的画出内容（抽像素，不是白纸）
 *   4) 位图缓存有上限，翻很多页不会一路涨到吃光内存
 */
(async function () {
  const checks = [];
  const errors = [];
  function ok(name, cond, extra) {
    checks.push({ name, pass: !!cond, extra });
    if (!cond) errors.push(name + (extra ? ' :: ' + JSON.stringify(extra) : ''));
    return !!cond;
  }
  const wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  const now = function () { return (typeof performance !== 'undefined' ? performance.now() : Date.now()); };

  try {
    const b64 = window.__PDFB64__ || '';
    ok('主进程已注入 PDF 字节', b64.length > 100, { len: b64.length });
    const bytes = IB.storage.b64ToBytes(b64);
    ok('base64 → Uint8Array', bytes instanceof Uint8Array && bytes.length > 200, { n: bytes.length });
    ok('pdf.js 已加载', IB.pdf.ready() === true, { lib: typeof window.pdfjsLib });

    const isBig = bytes.length > 300000;
    const t0 = now();
    const pages = await IB.pdf.open(bytes, null, { name: 'pdftest.pdf', b64: b64 });
    const openMs = Math.round(now() - t0);
    console.log('STEP open ' + pages.length + ' 页 / ' + openMs + 'ms');
    ok('解析出页面元信息', pages.length >= 1, { pages: pages.length, openMs });
    ok('页对象只带 PDF 引用（不带 dataURL）',
      !pages[0].src && !!pages[0].pdfId && typeof pages[0].n === 'number',
      { keys: Object.keys(pages[0]) });
    ok('每页都有尺寸', pages[0].w > 100 && pages[0].h > 100, { w: pages[0].w, h: pages[0].h });

    if (pages.length === 1) {
      ok('页面尺寸按 A4 比例映射', Math.abs(pages[0].w / pages[0].h - 595 / 842) < 0.02,
        { w: pages[0].w, h: pages[0].h });
    }
    /* 导入速度：按旧实现一页 ~170ms 算，600 页要一百多秒。
       这里给一个宽松但足以区分新旧的门槛。 */
    ok('导入不再逐页栅格化（元信息读取足够快）', openMs < Math.max(2500, pages.length * 30),
      { openMs, pages: pages.length });

    /* 落进文档 */
    IB.pdf.applyToDoc(pages, 'replace');
    const p0 = IB.doc.doc.pages[0];
    ok('首页背景换成 PDF 页引用', !!p0.bg && p0.bg.type === 'pdfpage' && !!p0.bg.pdf, { bg: p0.bg && p0.bg.type });
    ok('底图不把 JPEG 塞进页面', !(p0.bg && p0.bg.src), { hasSrc: !!(p0.bg && p0.bg.src) });
    ok('模板切换为空白（避免压在 PDF 上）', p0.template === 'blank', { t: p0.template });
    ok('原文件存进 doc.pdfs', !!IB.doc.doc.pdfs && !!IB.doc.doc.pdfs[pages[0].pdfId],
      { ids: Object.keys(IB.doc.doc.pdfs || {}).length });

    /* 按需渲染：第一页应该被排队渲染出来 */
    const pdfId = pages[0].pdfId;
    let bmp = null;
    const tWait = now();
    for (let i = 0; i < 120; i++) {
      bmp = IB.pdf.peek(pdfId, 0);
      if (bmp) break;
      await wait(50);
    }
    const renderMs = Math.round(now() - tWait);
    ok('可见页按需渲染出位图', !!bmp, { renderMs });
    if (bmp) {
      const c = document.createElement('canvas');
      c.width = Math.min(400, bmp.width);
      c.height = Math.min(400, bmp.height);
      const cx = c.getContext('2d');
      cx.drawImage(bmp, 0, 0, c.width, c.height);
      const data = cx.getImageData(0, 0, c.width, c.height).data;
      let colored = 0;
      for (let i = 0; i < data.length; i += 4 * 37) {
        const r = data[i], g = data[i + 1], b = data[i + 2];
        if (Math.abs(r - 255) + Math.abs(g - 255) + Math.abs(b - 255) > 40) colored++;
      }
      ok('渲染结果不是白纸（检出墨色像素）', colored > 20, { colored });
      ok('按需渲染尺寸合理', bmp.width >= 400 && bmp.width <= 3600, { w: bmp.width, h: bmp.height });
    }

    /* 在 PDF 上写一笔，验证批注可以正常叠加 */
    function countInk() {
      const p = IB.doc.doc.pages[0];
      let n = 0;
      IB.doc.doc.layers.forEach(function (l) { n += (p.ink[l.id] || []).length; });
      return n;
    }
    const before = countInk();
    IB.doc.addStrokes(0, IB.doc.activeLayerId, [IB.ink.create({
      tool: 'pen', color: '#C0392B', size: 6, layerId: IB.doc.activeLayerId,
      points: [
        { x: 180, y: 300, p: 0.35, t: 0 },
        { x: 380, y: 340, p: 0.8, t: 10 },
        { x: 560, y: 300, p: 0.5, t: 20 },
        { x: 760, y: 380, p: 0.9, t: 30 }
      ]
    })]);
    ok('批注笔划叠加在 PDF 之上', countInk() === before + 1, { before, after: countInk() });

    /* 体积：序列化出来应该接近原 PDF，而不是每页一张 1.2MB 的 JPEG */
    const json = JSON.stringify(IB.doc.serialize());
    const jsonKB = Math.round(json.length / 1024);
    const rawKB = Math.round(b64.length / 1024);
    console.log('STEP serialize ' + jsonKB + 'KB（原文件 ' + rawKB + 'KB · ' + pages.length + ' 页）');
    ok('文档体积接近原 PDF（不是每页一张大图）', json.length < b64.length * 1.35 + 40000,
      { jsonKB, rawKB, pages: pages.length });
    ok('序列化带上了 pdfs 字段', json.indexOf('"pdfs"') > 0, {});

    /* 重绘耗时：只画可见页，页数不影响 */
    IB.render.fitPage(0);
    const tR0 = now();
    IB.render.renderBaseNow && IB.render.renderBaseNow();
    const repaintMs = Math.round(now() - tR0);
    ok('整页重绘与页数无关（只画可见页）', repaintMs < (pages.length > 100 ? 900 : 600),
      { repaintMs, pages: pages.length });

    /* 缓存上限：翻/预热很多页之后，占用的位图内存要有封顶 */
    if (pages.length > 20) {
      for (let i = 0; i < 24 && i < pages.length; i++) IB.pdf.prefetch(pdfId, i, 800);
      for (let i = 0; i < 60; i++) { await wait(100); if (!IB.pdf.stats().busy && !IB.pdf.stats().queue) break; }
      const st = IB.pdf.stats();
      console.log('STEP cache ' + JSON.stringify(st));
      ok('位图缓存有上限（超出会淘汰）', st.MB <= 140, st);
    }

    /* --- 双页模式：屏幕上那两页的位图一个字都不能丢 ---
       1.18.0 的「翻页后释放旧页位图」只认 pageIndex 那一页，
       双页时另一页被放掉 → 立刻变占位 → 重排 → 又被放掉，
       两页来回交替重建，肉眼就是「一页闪到另一页」。 */
    if (pages.length >= 2) {
      IB.render.setCols(2);
      IB.doc.pageIndex = 0;
      IB.render.fitPage(0);
      IB.render.renderBaseNow();
      const pid2 = pages[0].pdfId;
      for (let i = 0; i < 120; i++) {
        if (IB.pdf.peek(pid2, 0) && IB.pdf.peek(pid2, 1)) break;
        await wait(50);
      }
      const pins = IB.render.pdfPinKeys ? IB.render.pdfPinKeys() : [];
      ok('双页时两页都算「在屏幕上」', pins.length >= 2, { pins: pins.length });
      ok('双页两页位图都已就绪', !!(IB.pdf.peek(pid2, 0) && IB.pdf.peek(pid2, 1)), {});

      /* 打桩数 pdfArrived：trim 若把整层拆了重铺，这个数就会涨。
         注意渲染完成本身也会调 pdfArrived，所以先把队列等空、再取基线，
         这样窗口里多出来的次数只可能来自 trim。 */
      let arrived = 0;
      const origArrived = IB.render.pdfArrived;
      IB.render.pdfArrived = function () { arrived++; return origArrived.apply(this, arguments); };
      IB.doc.pageIndex = 1;
      IB.render.renderBaseNow();          // 触发 schedulePdfTrim，2.5s 后动手
      for (let i = 0; i < 100; i++) { await wait(80); if (!IB.pdf.stats().busy && !IB.pdf.stats().queue) break; }
      const baseArrived = arrived;
      const beforeTrim = IB.pdf.stats().entries;
      await wait(2600);                   // 让 2.5s 的定时器跑完
      /* 显式再走一遍同一条路径：pin 住屏幕上的页做 silent 释放 */
      IB.pdf.trim(IB.render.pdfPinKeys(), { silent: true });
      await wait(200);
      IB.render.pdfArrived = origArrived;
      ok('trim 释放不重铺整层（不闪）', arrived === baseArrived, { arrived, baseArrived, beforeTrim });
      ok('释放之后两页位图仍在', !!(IB.pdf.peek(pid2, 0) && IB.pdf.peek(pid2, 1)), {});

      /* 淘汰保护：把一堆页塞进缓存后，屏幕上那两页不许被顶掉 */
      const nPrefetch = Math.min(pages.length, 30);
      for (let i = 0; i < nPrefetch; i++) IB.pdf.prefetch(pid2, i, 1400);
      for (let i = 0; i < 80; i++) { await wait(80); if (!IB.pdf.stats().busy && !IB.pdf.stats().queue) break; }
      const st2 = IB.pdf.stats();
      console.log('STEP pin-evict ' + JSON.stringify(st2));
      ok('缓存塞了很多页之后，屏幕上的页仍未被淘汰',
        !!(IB.pdf.peek(pid2, 0) && IB.pdf.peek(pid2, 1)), { entries: st2.entries, MB: st2.MB });

      /* 连续翻双页：每跳一组，等渲染+trim 都跑完再过 2.9 秒看一眼，
         两页必须还在位。旧代码在这一步会把同行另一页放掉，那页每次都要重排。 */
      let flipBad = 0, flipArr = 0;
      const origFlip = IB.render.pdfArrived;
      IB.render.pdfArrived = function () { flipArr++; return origFlip.apply(this, arguments); };
      const groups = [];
      for (let g = 1; g <= 3 && g * 2 + 1 < pages.length; g++) groups.push(g * 2);
      for (let k = 0; k < groups.length; k++) {
        const pi2 = groups[k];
        IB.doc.pageIndex = pi2;
        IB.render.fitPage(pi2);
        IB.render.renderBaseNow();
        await wait(2900);
        if (!IB.pdf.peek(pid2, pi2) || !IB.pdf.peek(pid2, pi2 + 1)) flipBad++;
      }
      IB.render.pdfArrived = origFlip;
      ok('连续翻双页，每次停留后两页都在位（不闪）', flipBad === 0, { flipBad, flipArr, groups });

      /* 负向对照：不带 silent 的释放确实会重铺。
         没有这一条，上面那个「0 次」可能只是计数根本没生效。 */
      let arrived2 = 0;
      IB.render.pdfArrived = function () { arrived2++; return origArrived.apply(this, arguments); };
      IB.pdf.trim([], {});
      await wait(80);
      IB.render.pdfArrived = origArrived;
      ok('负向对照：非 silent 释放会重铺（说明计数有效）', arrived2 > 0, { arrived2 });

      IB.render.setCols(1);
      IB.doc.pageIndex = 0;
      IB.render.fitPage(0);
      IB.render.renderBaseNow();
    }

    await wait(500);
    return {
      ok: errors.length === 0, checks, errors,
      summary: checks.filter(function (c) { return c.pass; }).length + '/' + checks.length + ' 通过'
    };
  } catch (e) {
    errors.push('EXCEPTION ' + (e && e.message));
    return { ok: false, checks, errors, summary: '异常中断' };
  }
})();