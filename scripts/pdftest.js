/* InkBoard - scripts/pdftest.js
 * PDF 导入链路的端到端验证：读取真实 PDF 字节 → pdf.js 栅格化 → 落进文档背景层 → 截图。
 * 由 main.js 的 --pdftest 分支注入执行，结果打回终端。
 */
(async function () {
  const checks = [];
  const errors = [];
  function ok(name, cond, extra) {
    checks.push({ name, pass: !!cond, extra });
    if (!cond) errors.push(name + (extra ? ' :: ' + JSON.stringify(extra) : ''));
    return !!cond;
  }

  try {
    const b64 = window.__PDFB64__ || '';
    ok('主进程已注入 PDF 字节', b64.length > 100, { len: b64.length });
    console.log('STEP bytes ' + b64.length);
    const bytes = IB.storage.b64ToBytes(b64);
    ok('base64 → Uint8Array', bytes instanceof Uint8Array && bytes.length > 200, { n: bytes.length });
    ok('pdf.js 已加载', IB.pdf.ready() === true, { lib: typeof window.pdfjsLib });

    const t0 = performance.now();
    console.log('STEP open begin');
    const pages = await IB.pdf.open(bytes, function (i, n) { console.log('STEP page ' + i + '/' + n); });
    console.log('STEP open done ' + pages.length);
    const ms = Math.round(performance.now() - t0);

    ok('解析出 1 页', pages.length === 1, { pages: pages.length, ms });
    const pg = pages[0];
    ok('页面尺寸按 A4 比例映射', Math.abs(pg.w / pg.h - 595 / 842) < 0.02, { w: pg.w, h: pg.h });
    ok('栅格化产出 JPEG dataURL', /^data:image\/jpeg;base64,/.test(pg.src) && pg.src.length > 5000, { len: pg.src.length });

    /* 底图不能是纯白：抽检像素，确认真的画上了内容 */
    const img = new Image();
    await new Promise(function (res, rej) { img.onload = res; img.onerror = rej; img.src = pg.src; });
    const c = document.createElement('canvas');
    c.width = img.width; c.height = img.height;
    const cx = c.getContext('2d');
    cx.drawImage(img, 0, 0);
    const data = cx.getImageData(0, 0, c.width, c.height).data;
    let colored = 0;
    for (let i = 0; i < data.length; i += 4 * 37) {
      const r = data[i], g = data[i + 1], b = data[i + 2];
      if (Math.abs(r - 255) + Math.abs(g - 255) + Math.abs(b - 255) > 40) colored++;
    }
    ok('底图非空白（检出彩色/墨色像素）', colored > 200, { colored });
    ok('PDF 页面宽度接近 2480px', Math.abs(img.width - 2480) <= 8, { w: img.width, h: img.height });

    /* 落进文档 */
    IB.doc.newPage && null;
    IB.pdf.applyToDoc(pages, 'replace');
    const p0 = IB.doc.doc.pages[0];
    ok('文档首页背景已替换为 PDF', !!p0.bg && p0.bg.type === 'pdf' && p0.bg.src.length > 5000, { type: p0.bg && p0.bg.type });
    ok('模板切换为空白（避免压在 PDF 上）', p0.template === 'blank', { t: p0.template });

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
    const after = countInk();
    ok('批注笔划叠加在 PDF 之上', after === before + 1, { before, after });

    IB.render.fitPage(0);
    IB.render.renderBaseNow && IB.render.renderBaseNow();
    await new Promise(function (r) { setTimeout(r, 700); });

    return { ok: errors.length === 0, checks, errors, summary: checks.filter(function (c) { return c.pass; }).length + '/' + checks.length + ' 通过' };
  } catch (e) {
    errors.push('EXCEPTION ' + (e && e.message));
    return { ok: false, checks, errors, summary: '异常中断' };
  }
})();