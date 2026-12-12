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