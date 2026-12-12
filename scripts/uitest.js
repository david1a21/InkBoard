/* InkBoard - scripts/uitest.js
 * 界面与导出链路验证：画布底色、多页/笔记本、PDF 导出、PNG 导出、缩略图。
 * 由 main.js 的 --uitest 分支注入执行（分三步，主进程在每步之间截图）。
 */
IB.__uitest = {};

IB.__uitest.step1 = async function () {
  const checks = [];
  const errors = [];
  function ok(name, cond, extra) {
    checks.push({ name, pass: !!cond, extra });
    if (!cond) errors.push(name + (extra ? ' :: ' + JSON.stringify(extra) : ''));
    return !!cond;
  }
  const wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  const raf = function () { return new Promise(function (r) { requestAnimationFrame(r); }); };

  try {
    /* ---- 1. 画布底色 ---- */
    IB.doc.setSetting('bgColor', '#F2EEE3');
    IB.render.invalidate();
    await raf(); await raf();
    await wait(400);                      // 等 CSS 过渡走完再读实际颜色
    ok('画布底色生效（渲染层记录）', String(IB.render.bgNow).toLowerCase() === '#f2eee3', IB.render.bgNow);
    const stageBg = getComputedStyle(document.getElementById('stage')).backgroundColor;
    ok('舞台背景同步', stageBg.replace(/\s/g, '') === 'rgb(242,238,227)', stageBg);
    ok('浅色底不再叠加冷色光晕', IB.render.luminance('#F2EEE3') > 0.45, IB.render.luminance('#F2EEE3'));

    /* ---- 2. 多页 ---- */
    const before = IB.doc.doc.pages.length;
    IB.doc.addPage(0);
    IB.doc.renamePage(1, '例题二');
    IB.doc.addPage(1);
    IB.render.layout();
    IB.ui.renderPages();
    ok('可以新建多页', IB.doc.doc.pages.length === before + 2, { pages: IB.doc.doc.pages.length });
    ok('页面标题可改', IB.doc.doc.pages[1].title === '例题二', IB.doc.doc.pages[1].title);
    const cards = document.querySelectorAll('#pageList .page-card').length;
    ok('页面缩略条列出全部页面', cards === IB.doc.doc.pages.length, { cards: cards });

    // 在第 2 页画一笔，缩略图应该有内容
    const cur = IB.doc.pageIndex;
    IB.ui.goPage(1);
    await wait(60);
    const al = IB.doc.activeLayer();
    IB.doc.addStrokes(1, al.id, [IB.ink.create({
      brush: 'pen', color: '#C4443B', size: 6,
      points: [[300, 300], [500, 420], [700, 320], [900, 500]].map(function (p, i) {
        return { x: p[0], y: p[1], p: 0.5, t: i * 16 };
      })
    })]);
    IB.render.invalidate();
    await raf();
    ok('第 2 页写入成功', (IB.doc.doc.pages[1].ink[al.id] || []).length === 1, (IB.doc.doc.pages[1].ink[al.id] || []).length);

    /* ---- 3. 缩略图 ---- */
    const th = IB.exporter.thumb(1, 132);
    ok('页面缩略图生成成功', /^data:image\/jpeg/.test(th) && th.length > 800, { len: th ? th.length : 0 });

    /* ---- 4. 导出 PNG ---- */
    const cv = IB.render.renderPageCanvas(1, 2);
    ok('PNG 导出尺寸为 2 倍', Math.abs(cv.width - IB.doc.doc.pages[1].w * 2) < 3, { w: cv.width, h: cv.height });
    const png = IB.render.exportPagePNG(1, 1);
    ok('PNG dataURL 有效', /^data:image\/png;base64,/.test(png) && png.length > 4000, { len: png.length });

    /* ---- 5. 导出 PDF（单页 / 全部页） ---- */
    const one = IB.exporter.buildPdf([1], { scale: 1.5, quality: 0.85 });
    const txt1 = String.fromCharCode.apply(null, one.subarray(0, 8));
    ok('PDF 文件头正确', txt1.indexOf('%PDF-1.4') === 0, txt1);
    const s1 = new TextDecoder('latin1').decode(one);
    ok('单页 PDF 页数为 1', s1.indexOf('/Count 1') > 0);
    ok('PDF 含图片对象（DCTDecode）', s1.indexOf('/DCTDecode') > 0);
    ok('PDF 结尾为 %%EOF', s1.trim().slice(-5) === '%%EOF', s1.trim().slice(-8));
    ok('PDF 内 xref 偏移可用', /startxref\s+\d+/.test(s1));
    ok('单页 PDF 体积合理', one.length > 20000, { kb: Math.round(one.length / 1024) });

    const all = IB.exporter.buildPdf([0, 1, 2], { scale: 1.2, quality: 0.8 });
    const s2 = new TextDecoder('latin1').decode(all);
    ok('全部页 PDF 页数为 3', s2.indexOf('/Count 3') > 0, s2.match(/\/Count \d+/));
    ok('多页 PDF 含 3 个页面对象', (s2.match(/\/Type \/Page[^s]/g) || []).length === 3,
      (s2.match(/\/Type \/Page[^s]/g) || []).length);

    const xrefAt = Number((s2.match(/startxref\s+(\d+)/) || [])[1]);
    ok('startxref 指向 xref 表', s2.slice(xrefAt, xrefAt + 4) === 'xref', s2.slice(xrefAt, xrefAt + 8));
    // 真正的验收：把导出的 PDF 丢给 pdf.js（独立的 PDF 解析器）读一遍
    IB.__uitest.pdfB64 = IB.exporter.bytesToB64(all);
    try {
      const reopened = await IB.pdf.open(IB.storage.b64ToBytes(IB.__uitest.pdfB64), function () { });
      ok('导出的 PDF 能被 PDF 解析器打开', reopened.length === 3, { pages: reopened.length });
      /* v1.20 之后页面对象不再带 src（只存 PDF 引用 + 页号），
         要验“画得出来”就直接按需渲染这一页，再从画布抽像素 */
      const pageCv = await IB.pdf.renderNow(reopened[1].pdfId, reopened[1].n, 320);
      const c = document.createElement('canvas');
      c.width = 240; c.height = 320;
      const cx = c.getContext('2d');
      cx.drawImage(pageCv, 0, 0, 240, 320);
      const data = cx.getImageData(0, 0, 240, 320).data;
      let nonWhite = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (Math.abs(data[i] - 255) + Math.abs(data[i + 1] - 255) + Math.abs(data[i + 2] - 255) > 40) nonWhite++;
      }
      ok('导出的 PDF 里真的画着内容', nonWhite > 120, { nonWhite: nonWhite });
    } catch (e) {
      ok('导出的 PDF 能被 PDF 解析器打开', false, { err: String(e && e.message) });
    }

    IB.ui.goPage(0);
    IB.ui.refreshBooks();
    await wait(200);
  } catch (e) {
    errors.push('EXCEPTION: ' + (e && e.stack ? e.stack : e));
  }

  IB.__uitest.r1 = {
    summary: checks.filter(function (c) { return c.pass; }).length + '/' + checks.length + ' 通过',
    checks: checks, errors: errors
  };
  return IB.__uitest.r1;
};

IB.__uitest.stepBooks = async function () {
  const checks = [];
  const errors = [];
  function ok(name, cond, extra) {
    checks.push({ name, pass: !!cond, extra });
    if (!cond) errors.push(name + (extra ? ' :: ' + JSON.stringify(extra) : ''));
    return !!cond;
  }
  try {
    const firstId = IB.doc.doc.id;
    await IB.doc.saveNow('test');
    const n0 = (await IB.storage.list()).length;
    await IB.app.newNotebook('高二历史');
    IB.doc.renamePage(0, '东汉末年');
    await IB.doc.saveNow('test');
    const n1 = (await IB.storage.list()).length;
    ok('新建笔记本后出现在列表里', n1 === n0 + 1, { before: n0, after: n1 });
    ok('新笔记本是独立文档', IB.doc.doc.id !== firstId, { id: IB.doc.doc.id });

    IB.ui.refreshBooks();
    await new Promise(function (r) { setTimeout(r, 300); });
    const rows = document.querySelectorAll('#bookList .book-row').length;
    ok('抽屉列出所有笔记本', rows === n1, { rows: rows, list: n1 });

    await IB.app.openNotebook(firstId);
    ok('切回原笔记本', IB.doc.doc.id === firstId, { id: IB.doc.doc.id });
    IB.ui.refreshBooks();
    await new Promise(function (r) { setTimeout(r, 250); });
  } catch (e) {
    errors.push('EXCEPTION: ' + (e && e.stack ? e.stack : e));
  }
  IB.__uitest.r2 = {
    summary: checks.filter(function (c) { return c.pass; }).length + '/' + checks.length + ' 通过',
    checks: checks, errors: errors
  };
  return IB.__uitest.r2;
};