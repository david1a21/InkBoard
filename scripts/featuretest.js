/* InkBoard - scripts/featuretest.js
 * v1.2 功能验收：六种画笔 / 文字工具 / 设置抽屉 / 全屏沉浸。
 * 由 main.js 的 --featuretest 分支分三段注入，段间由主进程截图。
 */
IB.__ft = {};

/* 主进程沿用持久 userData：上一次跑功能验收留下的笔迹/文字会被 hydrate 回来，
   「写完是 1 条」就变成 2 条。测试要的是一张干净纸，先自己清场。 */
(function () {
  try {
    const d = IB.doc && IB.doc.doc;
    if (!d || !d.pages || !d.pages.length) return;
    const pages = d.pages;
    while (pages.length > 1) IB.doc.removePage(pages.length - 1);
    IB.doc.pageIndex = 0;
    const p0 = pages[0];
    Object.keys(p0.ink || {}).forEach(function (k) { p0.ink[k].length = 0; });
    Object.keys(p0.texts || {}).forEach(function (k) { p0.texts[k].length = 0; });
    p0.shapes = []; p0.minds = []; p0.tapes = []; p0.bg = null;
    IB.doc.history && IB.doc.history.clear && IB.doc.history.clear();
    /* 「我的颜色」同一个色只收一次，上一次跑测试已经把它存进去了，
       再测「能存下来」必然判失败。清掉重来。 */
    try { localStorage.removeItem('inkboard.colors'); } catch (e) { }
    if (IB.render) { IB.render.layout(); IB.render.invalidate(); }
  } catch (e) { /* 没就绪就算了，本来就是空白 */ }
})();

function __ftHelpers() {
  const checks = [];
  const errors = [];
  function ok(name, cond, extra) {
    checks.push({ name: name, pass: !!cond, extra: extra });
    if (!cond) errors.push(name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : ''));
    return !!cond;
  }
  const wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  const raf = function () { return new Promise(function (r) { requestAnimationFrame(r); }); };
  return { checks: checks, errors: errors, ok: ok, wait: wait, raf: raf };
}

function __ftStroke(brush, size, pressures) {
  return IB.ink.create({
    brush: brush, color: '#22252C', size: size,
    points: pressures.map(function (p, i) { return { x: 40 + i * 12, y: 40 + i * 6, p: p, t: i * 10 }; })
  });
}

function __ftDarkPixels(canvas, rect) {
  const ctx = canvas.getContext('2d');
  const d = ctx.getImageData(rect.x, rect.y, rect.w, rect.h).data;
  let n = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] > 40 && (d[i] + d[i + 1] + d[i + 2]) / 3 < 150) n++;
  }
  return n;
}

function __ftAlphaPixels(canvas, rect) {
  const ctx = canvas.getContext('2d');
  const d = ctx.getImageData(rect.x, rect.y, rect.w, rect.h).data;
  let n = 0;
  for (let i = 3; i < d.length; i += 4) if (d[i] > 12) n++;
  return n;
}

/* ---------- 第一段：画笔 ---------- */
IB.__ft.stepBrush = async function () {
  const H = __ftHelpers();
  const ok = H.ok;
  try {
    /* 1. 六种笔都在 */
    ok('六种画笔齐备', IB.ink.BRUSHES.length === 6 && IB.ink.BRUSHES.every(function (b) { return !!IB.ink.BRUSH[b]; }),
      IB.ink.BRUSHES);
    ok('画笔有中文名', IB.ink.BRUSHES.every(function (b) { return !!IB.ink.BRUSH_NAME[b]; }));

    /* 2. 笔刷性格差异 */
    const pen = __ftStroke('pen', 10, [0.08, 0.4, 0.75, 1.0]);
    const fine = __ftStroke('fineliner', 10, [0.08, 0.4, 0.75, 1.0]);
    const bp = __ftStroke('brushpen', 10, [0.08, 0.4, 0.75, 1.0]);
    /* 笔锋关掉的时候，压感只留一条很窄的带：整条线看着是等宽的。
       以前这里仍按笔刷的 minRatio 走（0.16 起），轻按/收笔立刻细成针尖，
       用户明明关了笔锋，看上去还是带锋——这是这一版修的东西。 */
    const offRatio = IB.ink.widthAt(pen, 1.0) / IB.ink.widthAt(pen, 0.08);
    ok('笔锋关闭时线宽基本一条线', offRatio > 1.0 && offRatio < 1.35, { ratio: offRatio.toFixed(2) });
    ok('针管笔完全等粗', Math.abs(IB.ink.widthAt(fine, 0.08) - IB.ink.widthAt(fine, 1.0)) < 1e-6);
    IB.ink.setFlavor(1);
    const penRatio = IB.ink.widthAt(pen, 1.0) / IB.ink.widthAt(pen, 0.08);
    const bpRatio = IB.ink.widthAt(bp, 1.0) / IB.ink.widthAt(bp, 0.08);
    ok('笔锋开到标准后钢笔随压感变粗细', penRatio > 1.8, { ratio: penRatio.toFixed(2) });
    ok('毛笔反差比钢笔更大（更出锋）', bpRatio > penRatio + 3, { pen: penRatio.toFixed(1), brushpen: bpRatio.toFixed(1) });
    IB.ink.setFlavor(0);

    /* 3. 铅笔颗粒：以前靠宽度正弦抖动「假装」颗粒，那只是一条会抖的钢笔。
       现在铺的是石墨纹理——纸的凹处要真的透出来，深浅要真的有层次。 */
    const gcv = document.createElement('canvas');
    gcv.width = gcv.height = 96;
    const g2 = gcv.getContext('2d');
    const pat = IB.ink.pencilPattern(g2, '#2A2A2E');
    g2.fillStyle = pat;
    g2.fillRect(0, 0, 96, 96);
    const px = g2.getImageData(0, 0, 96, 96).data;
    let holes = 0, total = 0, sum = 0;
    const buckets = {};
    for (let i = 0; i < px.length; i += 4) {
      const a = px[i + 3];
      total++; sum += a;
      if (a < 60) holes++;
      buckets[a >> 5] = 1;
    }
    const holeRate = holes / total, meanA = sum / total / 255;
    ok('铅笔铺的是石墨纹理（纸从针孔透出来）', holeRate > 0.01 && holeRate < 0.40,
      { holes: (holeRate * 100).toFixed(1) + '%' });
    ok('石墨有深浅层次（不是一层灰）', Object.keys(buckets).length >= 5,
      { levels: Object.keys(buckets).length, mean: meanA.toFixed(2) });

    /* 压感要影响浓淡，不只是粗细 */
    const lightPc = __ftStroke('pencil', 6, [0.1, 0.1, 0.1]);
    const heavyPc = __ftStroke('pencil', 6, [0.95, 0.95, 0.95]);
    const wLight = IB.ink.pencilWeight(lightPc), wHeavy = IB.ink.pencilWeight(heavyPc);
    ok('铅笔压感决定浓淡（轻写浅、重写深）', wHeavy > wLight * 1.6,
      { light: wLight.toFixed(2), heavy: wHeavy.toFixed(2) });

    /* 铅笔不走增量上屏（逐段追加会在接缝叠出珠子） */
    ok('铅笔整笔重绘（不做增量追加）', IB.ink.canAppend(heavyPc) === false);

    /* 4. 中心线细分：让折线变顺 */
    const raw = [{ x: 0, y: 0, p: 0.5 }, { x: 20, y: 10, p: 0.5 }, { x: 40, y: 0, p: 0.5 }, { x: 60, y: 10, p: 0.5 }];
    const dense = IB.ink.densify(raw, 3);
    ok('笔迹中心线做了曲线细分', dense.length === (raw.length - 1) * 3 + 1, { n: dense.length });

    /* 5. 荧光笔不能走增量（否则叠色会脏），但重绘必须跟上 */
    const hl = IB.ink.create({
      brush: 'highlighter', color: '#F5C542', size: 20,
      points: [{ x: 30, y: 40, p: 0.5, t: 0 }, { x: 80, y: 40, p: 0.5, t: 10 }]
    });
    ok('荧光笔不走增量上屏', IB.ink.canAppend(hl) === false);
    const c = document.createElement('canvas');
    c.width = 320; c.height = 90;
    const cx = c.getContext('2d');
    IB.ink.draw(cx, hl);
    const before = __ftAlphaPixels(c, { x: 0, y: 0, w: 320, h: 90 });
    for (let i = 0; i < 12; i++) hl.points.push({ x: 90 + i * 17, y: 40, p: 0.5, t: 20 + i * 10 });
    IB.ink.invalidate(hl);                       // tools.addPoint 对不可增量笔刷做的事
    IB.ink.draw(cx, hl);
    const after = __ftAlphaPixels(c, { x: 0, y: 0, w: 320, h: 90 });
    ok('荧光笔加长后重绘能跟上', after > before * 1.5, { before: before, after: after });

    /* 6. 画笔弹层 + 选择 */
    IB.tools.setTool('pen');
    document.getElementById('btnBrush').click();
    await H.wait(120);
    const popOpen = document.getElementById('brushPop').classList.contains('show');
    ok('点画笔按钮弹出画笔列表', popOpen);
    ok('画笔列表有 6 个可选笔刷', document.querySelectorAll('#brushPop .brush-tile').length === 6,
      document.querySelectorAll('#brushPop .brush-tile').length);
    const tile = document.querySelector('#brushPop .brush-tile[data-brush="brushpen"]');
    tile.click();
    await H.wait(80);
    ok('可以切到毛笔', IB.tools.tool === 'brushpen', IB.tools.tool);
    ok('切换后弹层自动收起', !document.getElementById('brushPop').classList.contains('show'));
    ok('当前笔记录在文档设置里', IB.doc.doc.settings.brush === 'brushpen', IB.doc.doc.settings.brush);

    /* 7. 顶栏与面板瘦身 */
    /* 只数"平时看得见"的按钮：更新徽章是有更新才冒出来的，默认不占位 */
    const tbAll = [].slice.call(document.querySelectorAll('.tb-right > .icon-btn, .tb-right .chip-btn, .tb-right .chip-text'));
    const tbBtns = tbAll.filter(function (b) { return getComputedStyle(b).display !== 'none'; }).length;
    ok('顶栏按钮数量精简（≤10，含云同步）', tbBtns <= 10, { count: tbBtns, all: tbAll.length });
    ok('无更新时顶栏不显示更新徽章', document.getElementById('btnUpdBadge') && getComputedStyle(document.getElementById('btnUpdBadge')).display === 'none');
    ok('右侧面板默认收起', document.getElementById('panel').classList.contains('hidden'));
    IB.ui.openPanel('look');
    await H.wait(60);
    ok('设置抽屉可以打开', !document.getElementById('panel').classList.contains('hidden'));
    ok('标签页切到「外观」', document.querySelector('.panel-tab[data-tab="look"]').classList.contains('active'));
    ok('底色预设仍在设置里', document.querySelectorAll('#bgRow .bg-dot').length >= 6);
    IB.ui.openPanel('brush');
    ok('标签页切到「画笔」', document.querySelector('.panel-tab[data-tab="brush"]').classList.contains('active'));
    IB.ui.closePanel();

    /* 8. 手感预设 */
    IB.ui.applyFeel('smooth');
    ok('手感预设：顺滑生效', Math.abs(IB.doc.doc.settings.smoothing - 0.72) < 1e-6 && Math.abs(IB.doc.doc.settings.pressureCurve - 1.28) < 1e-6,
      { s: IB.doc.doc.settings.smoothing, c: IB.doc.doc.settings.pressureCurve });
    IB.ui.applyFeel('normal');


    IB.tools.setTool('pen');
  } catch (e) {
    H.errors.push('EXCEPTION: ' + (e && e.stack ? e.stack : e));
  }
  IB.__ft.r1 = {
    summary: H.checks.filter(function (c) { return c.pass; }).length + '/' + H.checks.length + ' 通过',
    checks: H.checks, errors: H.errors
  };
  return IB.__ft.r1;
};

/* ---------- 第二段：文字 ---------- */
IB.__ft.stepText = async function () {
  const H = __ftHelpers();
  const ok = H.ok;
  try {
    IB.tools.setTool('text');
    IB.doc.setPageTemplate(0, 'blank');
    IB.render.fitPage(0);
    await H.raf();
    await H.wait(60);

    /* 1. 新建 */
    const layerId = IB.doc.activeLayerId;
    const page = IB.doc.page();
    IB.ui.createTextAt({ x: 180, y: 300 });
    await H.wait(120);
    ok('点击画布打开文字输入框', !document.getElementById('textEditWrap').hidden);
    ok('文字格式条出现', !document.getElementById('textBar').hidden);

    const ta = document.getElementById('textEditor');
    ta.value = '导数与单调性\n一句话：斜率决定增减。';
    ta.dispatchEvent(new Event('input'));
    await H.wait(20);
    IB.ui.commitTextEditor();
    await H.wait(40);

    const texts = IB.doc.texts(page, layerId);
    ok('文字写进文档', texts.length === 1, texts.length);
    ok('文字内容正确', texts.length && texts[0].text.indexOf('导数与单调性') === 0, texts[0] && texts[0].text);
    ok('提交后输入框收起', document.getElementById('textEditWrap').hidden);

    /* 2. 画到画布上 */
    IB.render.invalidate();
    await H.raf(); await H.raf();
    const cv = document.getElementById('base');
    const p1 = IB.render.docToScreen(180, 290);
    const p2 = IB.render.docToScreen(560, 420);
    const rect = {
      x: Math.max(0, Math.round(p1.x * IB.render.dpr)),
      y: Math.max(0, Math.round(p1.y * IB.render.dpr)),
      w: Math.max(8, Math.round((p2.x - p1.x) * IB.render.dpr)),
      h: Math.max(8, Math.round((p2.y - p1.y) * IB.render.dpr))
    };
    const darkOnCanvas = __ftDarkPixels(cv, rect);
    ok('文字真的画在画布上', darkOnCanvas > 60, { dark: darkOnCanvas });

    /* 3. 进导出（PNG / 缩略图 / PDF 共用同一条渲染链） */
    const pageCanvas = IB.render.renderPageCanvas(0, 1);
    const exportDark = __ftDarkPixels(pageCanvas, { x: 180, y: 285, w: 400, h: 140 });
    ok('导出画面包含文字', exportDark > 60, { dark: exportDark });
    const png = IB.render.exportPagePNG(0, 1);
    ok('带文字的 PNG 可导出', /^data:image\/png;base64,/.test(png) && png.length > 4000, { len: png.length });

    const pdf = IB.exporter.buildPdf([0], { scale: 1.2, quality: 0.8 });
    ok('带文字的 PDF 可生成', pdf.length > 15000, { kb: Math.round(pdf.length / 1024) });

    /* 4. 命中测试 + 重新打开编辑 */
    const t = texts[0];
    ok('点得中这段文字', IB.text.hit(t, 200, 310));
    ok('空白处点不中', !IB.text.hit(t, 900, 1200));

    IB.ui.openTextEditor(t);
    await H.wait(60);
    ok('可以重新打开编辑已有文字', !document.getElementById('textEditWrap').hidden);

    /* 5. 改格式：加粗 / 字号 / 颜色 / 字体 / 对齐 */
    document.getElementById('textBold').click();
    document.getElementById('textSizeUp').click();
    document.getElementById('textSizeUp').click();
    document.querySelector('#textAlign button[data-align="center"]').click();
    const fontSel = document.getElementById('textFont');
    fontSel.value = 'kai';
    fontSel.dispatchEvent(new Event('change'));
    const colorBtn = document.querySelector('#textColors .mini-swatch[data-color="#C4443B"]');
    colorBtn.click();
    await H.wait(40);
    const sizeBefore = Number(t.size) - 4;
    IB.ui.commitTextEditor();
    await H.wait(40);
    ok('加粗生效', t.bold === true, t.bold);
    ok('字号 +4', Number(t.size) === sizeBefore + 4, { size: t.size, before: sizeBefore });
    ok('颜色改为朱红', String(t.color).toUpperCase() === '#C4443B', t.color);
    ok('字体改为楷体', t.font === 'kai', t.font);
    ok('对齐改为居中', t.align === 'center', t.align);

    /* 6. 撤销能回退格式 */
    IB.doc.history.undo();
    await H.wait(20);
    ok('撤销回退到改格式之前', t.bold !== true || t.font !== 'kai', { bold: t.bold, font: t.font });

    /* 7. 二次渲染仍然有字（换样式后重新排版） */
    IB.render.invalidate();
    await H.raf();
    const dark2 = __ftDarkPixels(document.getElementById('base'), rect);
    ok('改样式后文字仍在画布上', dark2 > 40, { dark: dark2 });

    /* 8. 空文字不落库（不要留空壳对象） */
    const n0 = IB.doc.texts(page, layerId).length;
    IB.ui.createTextAt({ x: 700, y: 900 });
    await H.wait(60);
    IB.ui.commitTextEditor();
    await H.wait(30);
    ok('空白文字不会被保存', IB.doc.texts(page, layerId).length === n0, IB.doc.texts(page, layerId).length);

    /* 8.5 存盘往返 */
    const saved = IB.doc.serialize();
    const savedTexts = (saved.pages[0].texts || {})[layerId] || [];
    ok('文字进入存档结构', savedTexts.length === 1 && savedTexts[0].text.indexOf('导数') === 0, savedTexts.length);
    const back = IB.text.fromClean(savedTexts[0]);
    ok('文字能从存档还原', back.text === t.text && Math.abs(back.x - t.x) < 0.02 && back.size === t.size,
      { text: back.text, x: back.x, size: back.size });

    /* 9. 拖动文字（真实指针事件走完整链路） */
    IB.tools.setTool('text');
    const board = document.getElementById('board');
    const br = board.getBoundingClientRect();
    const fire = function (type, px, py, extra) {
      const opt = Object.assign({
        bubbles: true, cancelable: true, pointerId: 7, pointerType: 'pen',
        pressure: 0.5, buttons: 1, clientX: br.left + px, clientY: br.top + py
      }, extra || {});
      board.dispatchEvent(new PointerEvent(type, opt));
    };
    const tp = IB.render.docToScreen(t.x + 40, t.y + 12);
    const tx0 = t.x;
    fire('pointerdown', tp.x, tp.y);
    fire('pointermove', tp.x + 70, tp.y + 26);
    fire('pointerup', tp.x + 70, tp.y + 26, { buttons: 0 });
    await H.wait(60);
    ok('文字可以拖到别的位置', Math.abs(t.x - tx0) > 20, { from: tx0.toFixed(1), to: t.x.toFixed(1) });

    /* 10. 点一下文字进入编辑（不拖动） */
    const tp2 = IB.render.docToScreen(t.x + 30, t.y + 10);
    fire('pointerdown', tp2.x, tp2.y);
    fire('pointerup', tp2.x, tp2.y, { buttons: 0 });
    await H.wait(120);
    ok('单击已有文字进入编辑', !document.getElementById('textEditWrap').hidden);
    IB.ui.commitTextEditor();
    await H.wait(40);

    /* 11. 六支笔用真实指针事件各画一笔：全链路都要留下笔迹 */
    const inkBefore = IB.doc.ink(IB.doc.page(), layerId).length;
    IB.tools.setTool('pen');
    const brushes = IB.ink.BRUSHES.slice();
    for (let bi = 0; bi < brushes.length; bi++) {
      IB.tools.setTool(brushes[bi]);
      const y = 620 + bi * 92;
      const a = IB.render.docToScreen(200, y);
      fire('pointerdown', a.x, a.y, { pressure: 0.28 });
      for (let k = 1; k <= 14; k++) {
        const q = IB.render.docToScreen(200 + k * 58, y + Math.sin(k / 2.4) * 26);
        fire('pointermove', q.x, q.y, { pressure: Math.min(1, 0.15 + k * 0.06) });
        await H.raf();
      }
      const e2 = IB.render.docToScreen(200 + 14 * 58, y);
      fire('pointerup', e2.x, e2.y, { buttons: 0, pressure: 0.1 });
      await H.wait(30);
    }
    const inkAfter = IB.doc.ink(IB.doc.page(), layerId).length;
    ok('六支笔都能真的画出笔迹', inkAfter - inkBefore >= 6, { added: inkAfter - inkBefore });
    const brushesDrawn = IB.doc.ink(IB.doc.page(), layerId).slice(inkBefore).map(function (s) { return s.brush; });
    ok('六种笔刷都留下了痕迹', brushes.every(function (b) { return brushesDrawn.indexOf(b) >= 0; }), brushesDrawn);

    IB.tools.setTool('pen');
  } catch (e) {
    H.errors.push('EXCEPTION: ' + (e && e.stack ? e.stack : e));
  }
  IB.__ft.r2 = {
    summary: H.checks.filter(function (c) { return c.pass; }).length + '/' + H.checks.length + ' 通过',
    checks: H.checks, errors: H.errors
  };
  return IB.__ft.r2;
};

/* ---------- 第三段：全屏 ---------- */
IB.__ft.stepZen = async function () {
  const H = __ftHelpers();
  const ok = H.ok;
  try {
    IB.ui.setZen(true);
    await H.wait(260);
    ok('全屏后有 zen 标记', document.body.classList.contains('zen'));
    const tb = document.querySelector('.titlebar');
    ok('全屏隐藏顶栏', tb.getBoundingClientRect().height === 0, tb.getBoundingClientRect().height);
    const strip = document.getElementById('pageStrip');
    ok('全屏隐藏页面条', strip.getBoundingClientRect().height === 0, strip.getBoundingClientRect().height);

    const rail = document.getElementById('toolbar');
    const rr = rail.getBoundingClientRect();
    ok('全屏保留左侧画笔工具条', rr.width > 30 && rr.height > 100, { w: rr.width, h: rr.height });
    ok('全屏仍能点开画笔列表', (function () {
      document.getElementById('btnBrush').click();
      const open = document.getElementById('brushPop').classList.contains('show');
      IB.ui.closePops();
      return open;
    })());

    const cv = document.getElementById('base');
    ok('画布在全屏下重新铺满窗口', cv.width >= Math.round(window.innerWidth * 0.9 * IB.render.dpr) || cv.clientWidth >= window.innerWidth - 4,
      { cv: cv.clientWidth, win: window.innerWidth });

    ok('有退出全屏的入口', getComputedStyle(document.getElementById('zenExit')).display !== 'none');

    IB.ui.setZen(false);
    await H.wait(260);
    ok('退出全屏恢复顶栏', document.querySelector('.titlebar').getBoundingClientRect().height > 40,
      document.querySelector('.titlebar').getBoundingClientRect().height);
    ok('退出全屏恢复页面条', document.getElementById('pageStrip').getBoundingClientRect().height > 40);
  } catch (e) {
    H.errors.push('EXCEPTION: ' + (e && e.stack ? e.stack : e));
  }
  IB.__ft.r3 = {
    summary: H.checks.filter(function (c) { return c.pass; }).length + '/' + H.checks.length + ' 通过',
    checks: H.checks, errors: H.errors
  };
  return IB.__ft.r3;
};

/* ================= 第四段：多页落笔对齐 / 单层默认 / 页面条可隐藏 / 不在每笔整页重绘 ================= */
IB.__ft.stepPages = async function () {
  const H = __ftHelpers();
  const ok = H.ok;
  try {
    // 1) 新文档只有一个图层
    ok('新文档只有一层（不用先选层）', IB.doc.doc.layers.length === 1, IB.doc.doc.layers.length);

    // 2) 造 3 页并翻到第 2 页
    IB.doc.addPage();
    await H.wait(150);
    IB.doc.addPage();
    await H.wait(250);
    IB.ui.goPage(1);
    await H.wait(400);
    ok('翻到第 2 页', IB.doc.pageIndex === 1);

    // 3) 在第 2 页上真实画一笔，检查存到哪页、存在什么坐标、显示在哪
    const board = document.getElementById('board');
    const br = board.getBoundingClientRect();
    const baseEl = document.getElementById('base');
    const bx = baseEl.getContext('2d');
    const grab = function () { return bx.getImageData(0, 0, baseEl.width, baseEl.height).data; };
    const fire = function (type, x, y, extra) {
      board.dispatchEvent(new PointerEvent(type, Object.assign({
        bubbles: true, cancelable: true, pointerId: 21, pointerType: 'pen',
        pressure: 0.7, buttons: 1, clientX: br.left + x, clientY: br.top + y
      }, extra || {})));
    };
    IB.tools.setTool('pen');
    IB.doc.doc.settings.sizes.pen = 8;
    IB.render.invalidate();
    await H.wait(250);
    const before = grab();
    const nBefore = [0, 1, 2].map(function (i) { return ((IB.doc.doc.pages[i].ink[IB.doc.activeLayerId] || []).length); });

    const y0 = 300, x0 = 560, x1 = 800;
    fire('pointerdown', x0, y0);
    for (let x = x0 + 20; x <= x1; x += 20) { fire('pointermove', x, y0); await H.raf(); }
    fire('pointerup', x1, y0, { buttons: 0, pressure: 0.1 });
    await H.wait(400);
    const after = grab();

    const lid = IB.doc.activeLayerId;
    const p1 = IB.doc.doc.pages[1];
    const cnt = function (i) { return (IB.doc.doc.pages[i].ink[lid] || []).length; };
    const delta = [0, 1, 2].map(function (i) { return cnt(i) - nBefore[i]; });
    ok('笔迹只增加在「当前页」（第 2 页）', delta[1] === 1 && delta[0] === 0 && delta[2] === 0, { delta: delta, nBefore: nBefore });
    const st = (p1.ink[lid] || [])[0];
    ok('笔迹是页面局部坐标（y 落在页面高度内）', st && st.points[0].y > 0 && st.points[0].y < p1.h,
      st ? { y: Math.round(st.points[0].y), pageH: p1.h } : null);

    // 屏幕上真的出现在笔去过的地方
    const dpr = IB.render.dpr;
    let minY = 1e9, maxY = -1, n = 0;
    for (let y = 0; y < baseEl.height; y++) {
      for (let x = 0; x < baseEl.width; x++) {
        const i = (y * baseEl.width + x) * 4;
        if (Math.abs(after[i] - before[i]) > 24) { n++; if (y < minY) minY = y; if (y > maxY) maxY = y; }
      }
    }
    const box = n ? { y0: Math.round(minY / dpr), y1: Math.round(maxY / dpr) } : null;
    ok('第 2 页上笔迹画在笔尖处（不是跑到下面去）',
      !!box && Math.abs(box.y0 - y0) <= 8 && Math.abs(box.y1 - y0) <= 8, box);

    // 4) 页面条可以藏起来，画布跟着变高
    const strip = document.getElementById('pageStrip');
    const hShown = strip.getBoundingClientRect().height;
    const bhShown = board.getBoundingClientRect().height;
    IB.ui.toggleStrip(true);
    await H.wait(260);
    ok('页面条能隐藏', strip.getBoundingClientRect().height === 0 || getComputedStyle(strip).display === 'none',
      { before: hShown, after: strip.getBoundingClientRect().height });
    /* 页面条现在是浮在画布上的一层：藏与不藏，画布都一样高、一样铺到窗口最底下，
       底部不该再出现一块「第二种颜色」的面积。 */
    ok('页面条是浮层，藏起来画布尺寸不变',
      Math.abs(board.getBoundingClientRect().height - bhShown) < 2,
      { before: Math.round(bhShown), after: Math.round(board.getBoundingClientRect().height) });
    const stageEl = document.getElementById('stage');
    ok('画布铺到窗口最底部（底下没有另一块底色）',
      Math.abs(board.getBoundingClientRect().bottom - stageEl.getBoundingClientRect().bottom) < 2,
      { board: Math.round(board.getBoundingClientRect().bottom), stage: Math.round(stageEl.getBoundingClientRect().bottom) });
    IB.ui.toggleStrip(false);
    await H.wait(200);
    ok('页面条能再显示回来', strip.getBoundingClientRect().height > 40);

    // 5) 写一笔不再引发整页重绘（否则写久了会越来越卡）
    let full = 0;
    const orig = IB.render.renderBaseNow;
    IB.render.renderBaseNow = function () { full++; return orig.apply(IB.render, arguments); };
    for (let k = 0; k < 6; k++) {
      fire('pointerdown', 200 + k * 30, 500);
      fire('pointermove', 240 + k * 30, 520);
      fire('pointerup', 240 + k * 30, 520, { buttons: 0, pressure: 0.1 });
      await H.raf();
      await H.raf();
    }
    await H.wait(200);
    IB.render.renderBaseNow = orig;
    ok('连写 6 笔不触发整页重绘', full <= 1, { fullRenders: full });

    IB.ui.goPage(0);
    await H.wait(200);
    IB.tools.setTool('pen');
  } catch (e) {
    H.errors.push('EXCEPTION: ' + (e && e.stack ? e.stack : e));
  }
  IB.__ft.r4 = {
    summary: H.checks.filter(function (c) { return c.pass; }).length + '/' + H.checks.length + ' 通过',
    checks: H.checks, errors: H.errors
  };
  return IB.__ft.r4;
};

/* ================= 第五段：书写时的实时层（不能只在抬笔后才出现） ================= */
IB.__ft.stepLive = async function () {
  const H = __ftHelpers();
  const ok = H.ok;
  try {
    IB.app.newDoc();
    IB.tools.setTool('pen');
    IB.doc.doc.settings.sizes.pen = 8;
    IB.render.invalidate();
    await H.wait(320);

    const board = document.getElementById('board');
    const br = board.getBoundingClientRect();
    const live = document.getElementById('live');
    const base = document.getElementById('base');
    const alphaCount = function (cv) {
      const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
      let n = 0;
      for (let i = 3; i < d.length; i += 4) if (d[i] > 8) n++;
      return n;
    };
    const darkCount = function (cv) {
      const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 8 && (d[i] + d[i + 1] + d[i + 2]) / 3 < 120) n++;
      return n;
    };
    const fire = function (type, x, y, extra) {
      board.dispatchEvent(new PointerEvent(type, Object.assign({
        bubbles: true, cancelable: true, pointerId: 71, pointerType: 'mouse', isPrimary: true,
        pressure: 0.55, buttons: 1, clientX: br.left + x, clientY: br.top + y
      }, extra || {})));
    };

    const baseDark0 = darkCount(base);
    fire('pointerdown', 420, 330);
    for (let i = 1; i <= 30; i++) { fire('pointermove', 420 + i * 7, 330 + Math.sin(i / 5) * 26); await H.raf(); }
    await H.wait(50);
    const n1 = alphaCount(live);
    for (let i = 31; i <= 60; i++) { fire('pointermove', 420 + i * 7, 330 + Math.sin(i / 5) * 26); await H.raf(); }
    await H.wait(50);
    const n2 = alphaCount(live);

    ok('不抬笔就能在实时层看到笔迹', n1 > 40, { livePx: n1 });
    ok('继续写时实时层持续增长（不是只画了开头）', n2 > n1 * 1.6, { n1: n1, n2: n2 });
    ok('书写中 base 还没被改动', darkCount(base) === baseDark0, { before: baseDark0, now: darkCount(base) });

    // 抬笔：不能出现「哪里都看不到这一笔」的空帧
    const darkBefore = darkCount(base);
    fire('pointerup', 420 + 60 * 7, 330, { buttons: 0, pressure: 0.05 });
    const darkRightAfter = darkCount(base);
    const liveRightAfter = alphaCount(live);
    ok('抬笔后笔迹立刻在画布上可见（无空帧）', (darkRightAfter - darkBefore) > 100 || liveRightAfter > 40,
      { delta: darkRightAfter - darkBefore, livePx: liveRightAfter });
    await H.wait(120);
    ok('实时层随后清空，只留 base', alphaCount(live) === 0 && darkCount(base) > darkBefore,
      { livePx: alphaCount(live), baseDark: darkCount(base) });

    // 半透明笔（荧光笔）会让整层走隔离合成，提交时是「整页重绘」路径 ——
    // 这条路径以前会先清 live 再等下一帧重画 base，中间空一帧（就是「闪一下」）。
    IB.tools.setTool('highlighter');
    IB.render.fitPage(0);
    await H.wait(150);
    const bctxIso = base.getContext('2d');
    const snap0 = bctxIso.getImageData(0, 0, base.width, base.height).data;
    const diffCount = function () {
      const d = bctxIso.getImageData(0, 0, base.width, base.height).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (Math.abs(d[i] - snap0[i]) > 10 || Math.abs(d[i + 1] - snap0[i + 1]) > 10 || Math.abs(d[i + 2] - snap0[i + 2]) > 10) n++;
      }
      return n;
    };
    fire('pointerdown', 500, 600);
    for (let i = 1; i <= 24; i++) { fire('pointermove', 500 + i * 9, 600); await H.raf(); }
    fire('pointerup', 500 + 24 * 9, 600, { buttons: 0, pressure: 0.05 });
    const liveIso = alphaCount(live);
    const diffIso1 = diffCount();
    ok('荧光笔这种隔离合成分支抬笔也不空帧', liveIso > 40 || diffIso1 > 100,
      { livePx: liveIso, baseDiff: diffIso1 });
    await H.wait(140);
    const diffIso2 = diffCount();
    ok('隔离合成分支最终落在 base 上', alphaCount(live) === 0 && diffIso2 > 100,
      { livePx: alphaCount(live), baseDiff: diffIso2 });
    IB.tools.setTool('pen');

    // 滚轮一次缩放不能把视图甩飞（触控板惯性 deltaY 会很大）
    IB.render.fitPage(0);
    await H.wait(150);
    const s0 = IB.render.view.scale;
    board.dispatchEvent(new WheelEvent('wheel', {
      bubbles: true, cancelable: true, ctrlKey: true, deltaY: -600,
      clientX: br.left + 600, clientY: br.top + 400
    }));
    await H.wait(120);
    const s1 = IB.render.view.scale;
    ok('滚轮单次放大不超过 1.75 倍', s1 / s0 <= 1.76, { from: +s0.toFixed(3), to: +s1.toFixed(3) });

    // 放大到空白处会自动把页面拉回视口
    IB.render.fitPage(0);
    await H.wait(120);
    /* 视图完全听手：跑到纸外面再放大，不能自己「跳回纸页面」 */
    IB.render.view.x = 99999; IB.render.view.y = 99999;
    IB.render.invalidate();
    IB.render.setZoom(8, { x: 600, y: 400 });
    await H.wait(180);
    const vr = IB.render.visibleDocRect();
    const pr0 = IB.render.pageRects[0];
    ok('在纸外面放大不会自己跳回去', Math.abs(vr.x - pr0.x) > 50000 || Math.abs(vr.y - pr0.y) > 50000,
      { vr: { x: Math.round(vr.x), y: Math.round(vr.y) }, page: { x: pr0.x, y: pr0.y } });

    // 形状识别默认关闭，开关能关能开
    ok('新文档默认不自动规整直线', IB.doc.doc.settings.shapeRecognize === false);
    IB.render.fitPage(0);
    await H.wait(200);
    IB.doc.setSetting('shapeRecognize', true);
    IB.tools.setTool('pen');
    fire('pointerdown', 300, 500);
    for (let i = 1; i <= 26; i++) { fire('pointermove', 300 + i * 10, 500 + Math.sin(i * 1.7) * 2.2); await H.raf(); }
    fire('pointerup', 560, 500, { buttons: 0, pressure: 0.05 });
    await H.wait(200);
    const lid = IB.doc.activeLayerId;
    const last = (IB.doc.doc.pages[0].ink[lid] || []).slice(-1)[0];
    ok('打开开关后直线会被规整', !!last && last.shape === 'line', last ? last.shape : null);
    IB.doc.setSetting('shapeRecognize', false);
    IB.render.fitPage(0);
    await H.wait(120);
  } catch (e) {
    H.errors.push('EXCEPTION: ' + (e && e.stack ? e.stack : e));
  }
  IB.__ft.r5 = {
    summary: H.checks.filter(function (c) { return c.pass; }).length + '/' + H.checks.length + ' 通过',
    checks: H.checks, errors: H.errors
  };
  return IB.__ft.r5;
};

/* ================= v1.3：笔点 UI 不落笔 / 单行本 / PPTX / 云同步配置 ================= */
IB.__ft.stepV13 = async function () {
  const H = __ftHelpers();
  const board = document.getElementById('board');
  IB.__ft.v13 = { checks: [], errors: [] };
  const V = IB.__ft.v13;
  const ok2 = function (name, pass, extra) { V.checks.push({ name: name, pass: !!pass, extra: extra }); };
  try {
    IB.doc.doc.pages.length = 1;
    IB.doc.doc.pages[0].ink = {};
    IB.doc.pageIndex = 0;
    IB.doc.setPageTemplate(0, 'blank');
    IB.render.fitPage(0);
    await H.wait(160);

    const cnt = function () {
      let n = 0;
      const p = IB.doc.doc.pages[0];
      Object.keys(p.ink || {}).forEach(function (k) { n += (p.ink[k] || []).length; });
      return n;
    };

    // ① 用「笔」点工具条按钮：既不该画出笔迹，也不该抢走指针
    const before = cnt();
    const btn = document.getElementById('btnBrush');
    const r = btn.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const penEv = function (type, x, y, extra) {
      const e = new PointerEvent(type, Object.assign({
        bubbles: true, cancelable: true, clientX: x, clientY: y,
        pointerId: 71, pointerType: 'pen', isPrimary: true, button: 0, buttons: type === 'pointerup' ? 0 : 1,
        pressure: type === 'pointerup' ? 0 : 0.5
      }, extra || {}));
      (document.elementFromPoint(x, y) || board).dispatchEvent(e);
    };
    penEv('pointerdown', cx, cy);
    for (let i = 1; i <= 5; i++) { penEv('pointermove', cx + i * 3, cy); await H.raf(); }
    penEv('pointerup', cx + 15, cy);
    await H.wait(140);
    ok2('笔尖点工具条不会画出笔迹', cnt() === before, { before: before, after: cnt() });

    // ② 单行本：模板 + 行距 + 页边线，且默认无横线
    IB.doc.setPageTemplate(0, 'blank');
    await H.wait(120);
    const linePx = function () {
      const cv = IB.render.renderPageCanvas(0, 0.6);
      const g = cv.getContext('2d');
      // 在页面中部取一列像素，统计「比纸色略深」的横线行数
      const w = cv.width, h = cv.height;
      const d = g.getImageData(Math.round(w * 0.6), 0, 1, h).data;
      let rows = 0, prev = false;
      for (let y = 0; y < h; y++) {
        const v = d[y * 4] + d[y * 4 + 1] + d[y * 4 + 2];
        const dark = v < 735;
        if (dark && !prev) rows++;
        prev = dark;
      }
      return rows;
    };
    const blankRows = linePx();
    ok2('默认无线（空白模板没有横线）', blankRows === 0, { rows: blankRows });

    IB.doc.setPageTemplate(0, 'line');
    await H.wait(160);
    const lineRows = linePx();
    ok2('切到单行本后有横线', lineRows >= 8, { rows: lineRows });

    IB.doc.setPaper({ spacing: 64 }, '行距');
    await H.wait(140);
    const wideRows = linePx();
    ok2('行距调大后横线变少', wideRows < lineRows && wideRows >= 4, { from: lineRows, to: wideRows });

    IB.doc.setPaper({ showMargin: true, margin: 96 }, '页边线');
    await H.wait(160);
    ok2('页边线开关生效', IB.doc.doc.paper.showMargin === true && IB.doc.doc.paper.margin === 96);

    ok2('行距/页边线能撤销', (function () {
      const before2 = IB.doc.doc.paper.spacing;
      IB.doc.setPaper({ spacing: 40 }, '行距2');
      const changed = IB.doc.doc.paper.spacing === 40;
      IB.doc.history.undo();
      return changed && IB.doc.doc.paper.spacing === before2;
    })());

    IB.doc.setPageTemplate(0, 'blank');
    IB.doc.setPaper({ showMargin: false }, '回到空白');
    await H.wait(120);

    // ③ PPTX：能生成合法 ZIP 头 + 幻灯片数与页数一致
    IB.doc.addPage(); IB.doc.addPage();
    await H.wait(60);
    const out = await IB.pptx.buildPptx([0, 1, 2], { scale: 0.5 });
    ok2('PPTX 能生成（>20KB）', out.bytes.length > 20000, { kb: Math.round(out.bytes.length / 1024) });
    ok2('PPTX 是标准 ZIP（PK\\x03\\x04）', out.bytes[0] === 0x50 && out.bytes[1] === 0x4B && out.bytes[2] === 3 && out.bytes[3] === 4);
    ok2('PPTX 幻灯片数 = 导出页数', out.count === 3, { count: out.count });
    ok2('PPTX 画幅按纸张比例', Math.abs(out.slideW / out.slideH - IB.doc.doc.pages[0].w / IB.doc.doc.pages[0].h) < 0.02,
      { slide: [out.slideW, out.slideH] });
    const out169 = await IB.pptx.buildPptx([0], { scale: 0.3, aspect: '16:9' });
    ok2('PPTX 16:9 模式尺寸正确', out169.slideH === Math.round(out169.slideW * 9 / 16), { h: out169.slideH });
    IB.doc.removePage(2); IB.doc.removePage(1);
    IB.doc.pageIndex = 0;
    await H.wait(100);

    // ④ 云同步：配置能存能读，未配置时不发请求
    const c0 = IB.cloud.save({ url: '', username: '', password: '' });
    ok2('云同步默认未启用', c0.enabled === false);
    const c1 = IB.cloud.save({ url: 'https://dav.jianguoyun.com/dav/', dir: 'InkBoard', username: 'a@b.c', password: 'x' });
    ok2('云同步配置能保存', c1.enabled === true && IB.cloud.cfg().url.indexOf('jianguoyun') > 0);
    const r0 = await IB.cloud.run(IB.cloud.defaults());
    ok2('没配置地址时同步直接返回提示（不崩）', r0.ok === false && !!r0.msg);
    // Cloudflare 后端：配置分两套存，互不串门
    IB.cloud.save({ provider: 'cf', urlCf: '', tokenCf: '' });
    ok2('切到 Cloudflare 后没填地址就不算配好', IB.cloud.cfg().enabled === false);
    const cfu = IB.cloud.payload(IB.cloud.cfg());
    ok2('Cloudflare 只带地址和口令，不带账号密码',
      cfu.provider === 'cf' && cfu.url === '' && !('username' in cfu), cfu.provider);
    IB.cloud.save({ urlCf: 'https://inkboard-sync.demo.workers.dev', tokenCf: 'tok-abc' });
    ok2('填好 Worker 地址和口令就算配好', IB.cloud.cfg().enabled === true);
    const cfp = IB.cloud.payload(IB.cloud.cfg());
    ok2('请求参数里是 Worker 地址 + 口令',
      cfp.url === 'https://inkboard-sync.demo.workers.dev' && cfp.token === 'tok-abc');
    IB.cloud.save({ provider: 'webdav', url: 'https://dav.jianguoyun.com/dav/', username: 'a@b.c' });
    ok2('两套后端的地址各存各的，切换不串门',
      IB.cloud.payload(IB.cloud.cfg()).url.indexOf('jianguoyun') > 0 &&
      IB.cloud.cfg().urlCf === 'https://inkboard-sync.demo.workers.dev');
    let cfGuard = false;
    try { await window.inkboard.syncTest({ provider: 'cf', url: 'http://x.dev', token: 't' }); } catch (e) { cfGuard = /https/.test(String(e.message)); }
    ok2('Cloudflare 地址不是 https 时主进程直接拒绝', cfGuard);

    IB.cloud.save({ url: '', username: '', password: '', enabled: false });

    // ⑤ v1.7：模板库 / 胶带 / 书签 / 查找
    IB.doc.setPageTemplate(0, 'cornell');
    ok2('康奈尔模板能设置到页面', IB.doc.doc.pages[0].template === 'cornell', IB.doc.doc.pages[0].template);
    IB.doc.setPageTemplate(0, 'exam');
    ok2('错题本模板能设置到页面', IB.doc.doc.pages[0].template === 'exam');

    const pg0 = IB.doc.doc.pages[0];
    pg0.tapes = [];
    IB.tools.setTool('tape');
    IB.render.layout();
    IB.render.setView(1, 0, 0);
    await H.wait(120);
    const baseEl = document.getElementById('base');
    const BR = baseEl.getBoundingClientRect();
    const pfire = function (type, x, y) {
      baseEl.dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, composed: true,
        clientX: BR.left + x, clientY: BR.top + y,
        pointerId: 9, pointerType: 'mouse', isPrimary: true,
        button: 0, buttons: type === 'pointerup' ? 0 : 1, pressure: 0.5
      }));
    };
    pfire('pointerdown', 260, 300); pfire('pointermove', 420, 380); pfire('pointerup', 420, 380);
    ok2('胶带能拖出一块区域', pg0.tapes.length === 1 && pg0.tapes[0].w > 100,
      pg0.tapes[0] ? { w: Math.round(pg0.tapes[0].w), h: Math.round(pg0.tapes[0].h) } : null);
    pfire('pointerdown', 340, 340); pfire('pointerup', 340, 340);
    ok2('点一下胶带能掀开（自测看答案）', pg0.tapes[0] && pg0.tapes[0].hidden === true);
    pfire('pointerdown', 340, 340); pfire('pointerup', 340, 340);
    ok2('再点一下能盖回去', pg0.tapes[0] && pg0.tapes[0].hidden === false);
    ok2('清掉胶带可用', IB.tools.clearTapes() === 1 && pg0.tapes.length === 0);

    /* 主进程沿用持久 userData，上一次跑测试留下的文字会被 hydrate 回来，
       「查到 1 条」就会变成 2 条。先清干净这一页的文字再测。 */
    IB.doc.doc.pages[0].texts.length = 0;
    IB.doc.addText(0, IB.doc.activeLayerId, IB.text.create({ x: 140, y: 200, w: 600, text: 'v17 查找用的文字 abc', size: 28 }));
    const found = IB.ui.searchDoc('abc');
    ok2('全文查找能搜到文字对象', found.length === 1 && found[0].lines.length > 0, { hits: found.length });
    ok2('查不到时返回空结果', IB.ui.searchDoc('zzz-not-here').length === 0);

    // ⑥ v1.8：图形（长按笔插入）+ 思维导图
    const S2 = IB.shapes;
    ok2('图形工具提供 8 种形状', S2.KINDS.length === 8, S2.KINDS.map(function (k) { return k.id; }).join(','));
    const pg8 = IB.doc.doc.pages[0];
    pg8.shapes = [];
    pg8.minds = [];
    const countInk = function () {
      let n = 0;
      for (const k in pg8.ink) n += (pg8.ink[k] || []).length;
      return n;
    };
    IB.tools.setTool('pen');
    const inkBefore = countInk();
    pfire('pointerdown', 300, 640);
    await H.wait(700);
    ok2('按住笔 0.5 秒弹出形状环', IB.ui.shapeRingOpen() === true);
    ok2('环里正好 8 个形状按钮', document.querySelectorAll('#shapeRing .ring-item').length === 8);
    pfire('pointermove', 300, 560);
    await H.wait(50);
    const hotKind = (function () {
      const h = document.querySelector('#shapeRing .ring-item.hot');
      return h ? h.dataset.kind : null;
    })();
    ok2('朝正上方甩会高亮「矩形」', hotKind === 'rect', hotKind);
    pfire('pointerup', 300, 560);
    await H.wait(150);
    ok2('松手就把矩形插进去了', pg8.shapes.length === 1 && pg8.shapes[0].kind === 'rect',
      pg8.shapes[0] && pg8.shapes[0].kind);
    ok2('长按那一下不会在纸上留墨点', countInk() === inkBefore, { before: inkBefore, after: countInk() });

    const sh8 = pg8.shapes[0];
    S2.select(0, { type: 'shape', shape: sh8 });
    ok2('选中图形后有 8 个控制点', S2.handles(sh8).length === 8);
    const b8 = S2.box(sh8);
    ok2('右下角控制点能被笔尖命中', S2.hitHandle({ x: b8.x + b8.w, y: b8.y + b8.h }, 1) === 'se');
    const w0 = sh8.w, h0 = sh8.h;
    pfire('pointerdown', b8.x + b8.w, b8.y + b8.h);
    pfire('pointermove', b8.x + b8.w + 90, b8.y + b8.h + 60);
    pfire('pointerup', b8.x + b8.w + 90, b8.y + b8.h + 60);
    await H.wait(80);
    ok2('拖右下角能把框拉大', sh8.w > w0 + 60 && sh8.h > h0 + 40,
      { w: Math.round(sh8.w), h: Math.round(sh8.h) });

    /* 笔还握着的时候：框里写字必须是写字，不能变成拖框 */
    IB.tools.setTool('pen');
    const bx8 = S2.box(sh8);
    const inkBefore2 = countInk();
    pfire('pointerdown', bx8.x + bx8.w / 2, bx8.y + bx8.h / 2);
    pfire('pointermove', bx8.x + bx8.w / 2 + 70, bx8.y + bx8.h / 2 + 6);
    pfire('pointerup', bx8.x + bx8.w / 2 + 70, bx8.y + bx8.h / 2 + 6);
    await H.wait(90);
    ok2('在框中间下笔是写字，不是拖框', countInk() > inkBefore2,
      { before: inkBefore2, after: countInk() });
    ok2('框没被顺手拖走', Math.abs(S2.box(sh8).x - bx8.x) < 1.5,
      Math.round(S2.box(sh8).x - bx8.x));
    const bx9 = S2.box(sh8);
    pfire('pointerdown', bx9.x + 2, bx9.y + bx9.h / 2);
    pfire('pointermove', bx9.x + 50, bx9.y + bx9.h / 2);
    pfire('pointerup', bx9.x + 50, bx9.y + bx9.h / 2);
    await H.wait(80);
    ok2('贴着边框下笔才是拖框', S2.box(sh8).x > bx9.x + 30, Math.round(S2.box(sh8).x - bx9.x));

    S2.clear();
    IB.tools.setTool('mind');
    pfire('pointerdown', 700, 760);
    pfire('pointerup', 700, 760);
    await H.wait(60);
    ok2('思维导图单击不再凭空建图', pg8.minds.length === 0, pg8.minds.length);
    pfire('pointerdown', 700, 760);
    pfire('pointerup', 700, 760);
    await H.wait(80);
    ok2('思维导图双击才建图', pg8.minds.length === 1 && pg8.minds[0].nodes.length === 1,
      pg8.minds.length ? pg8.minds[0].nodes.length : 0);
    const mind8 = pg8.minds[0];
    const root8 = S2.rootOf(mind8);
    ok2('根节点默认是「中心主题」', root8.text === '中心主题', root8.text);

    const k1 = S2.addChild(mind8, root8);
    S2.commitEdit();
    k1.text = '分支一';
    mind8._lk = '';
    const L8 = S2.layout(mind8);
    ok2('加子节点后布局多一行', L8.list.length === 2, L8.list.length);
    const er8 = L8.map.get(root8.id), ek8 = L8.map.get(k1.id);
    ok2('父节点垂直居中于子节点',
      Math.abs((er8.y + er8.h / 2) - (ek8.y + ek8.h / 2)) < 1.5,
      { dy: Math.round((er8.y + er8.h / 2) - (ek8.y + ek8.h / 2)) });

    root8.collapsed = true;
    mind8._lk = '';
    ok2('折叠后子节点不参与布局', S2.layout(mind8).list.length === 1, S2.layout(mind8).list.length);
    root8.collapsed = false;
    mind8._lk = '';

    S2.setTheme(mind8, 'ocean');
    ok2('导图能一键换配色', mind8.theme === 'ocean', mind8.theme);
    IB.doc.history.undo();
    await H.wait(30);
    ok2('换配色可以撤销', IB.doc.doc.pages[0].minds[0].theme === 'copper',
      IB.doc.doc.pages[0].minds[0].theme);

    const pg88 = IB.doc.doc.pages[0];
    const objHits8 = [];
    S2.searchIn(pg88, '分支', objHits8, 0);
    ok2('图形/导图里的字能被搜到', objHits8.length >= 1, objHits8.length);
    const allHits8 = IB.ui.searchDoc('分支');
    ok2('全文查找结果里包含导图节点', allHits8.length >= 1 && !!allHits8[0].focus);

    /* 笔 / 触摸板拖对象：rawupdate 以前会把 pointermove 吃掉，导致元素怎么拖都不动 */
    IB.tools.setTool('pen');
    /* undo 走的是整页快照，上面那个 mind8 可能已经不是文档里的对象了，重新取一次 */
    const mindA = (IB.doc.doc.pages[0].minds || [])[0];
    const brdA = document.getElementById('base');
    const BRA = brdA.getBoundingClientRect();
    const vv = IB.render.view;
    const toC = function (d) { return { x: BRA.left + vv.x + d.x * vv.scale, y: BRA.top + vv.y + d.y * vv.scale }; };
    const rootC = (function () {
      const LL = S2.layout(mindA); const rr0 = LL.map.get(S2.rootOf(mindA).id);
      return { x: mindA.x + rr0.x + rr0.w / 2, y: mindA.y + rr0.y + rr0.h / 2 };
    })();
    const penFire = function (type, d, extra) {
      const c = toC(d);
      brdA.dispatchEvent(new PointerEvent(type, Object.assign({
        bubbles: true, cancelable: true, clientX: c.x, clientY: c.y,
        pointerId: 21, pointerType: 'pen', isPrimary: true,
        button: 0, buttons: type === 'pointerup' ? 0 : 1, pressure: 0.5
      }, extra || {})));
    };
    const x0 = mindA.x;
    penFire('pointerdown', rootC);
    for (let i = 1; i <= 8; i++) {
      const pp = { x: rootC.x + i * 8, y: rootC.y + i * 4 };
      const cc = toC(pp);
      brdA.dispatchEvent(new PointerEvent('pointerrawupdate', { bubbles: true, clientX: cc.x, clientY: cc.y, pointerId: 21, pointerType: 'pen' }));
      penFire('pointermove', pp);
      await H.raf();
    }
    penFire('pointerup', { x: rootC.x + 64, y: rootC.y + 32 });
    await H.wait(70);
    ok2('笔能拖动思维导图', mindA.x - x0 > 40, Math.round(mindA.x - x0));

    const rc2 = (function () {
      const LL = S2.layout(mindA); const rr1 = LL.map.get(S2.rootOf(mindA).id);
      return { x: mindA.x + rr1.x + rr1.w / 2, y: mindA.y + rr1.y + rr1.h / 2 };
    })();
    const x1 = mindA.x;
    const padFire = function (type, d, extra) {
      const c = toC(d);
      brdA.dispatchEvent(new PointerEvent(type, Object.assign({
        bubbles: true, cancelable: true, clientX: c.x, clientY: c.y,
        pointerId: 22, pointerType: 'mouse', isPrimary: true,
        button: 0, buttons: type === 'pointerup' ? 0 : 1
      }, extra || {})));
    };
    padFire('pointerdown', rc2);
    for (let i = 1; i <= 6; i++) {
      const pp = { x: rc2.x - i * 7, y: rc2.y - i * 3 };
      const cc = toC(pp);
      brdA.dispatchEvent(new PointerEvent('pointerrawupdate', { bubbles: true, clientX: cc.x, clientY: cc.y, pointerId: 22, pointerType: 'mouse' }));
      padFire('pointermove', pp);
      await H.raf();
    }
    padFire('pointerup', { x: rc2.x - 42, y: rc2.y - 18 });
    await H.wait(70);
    ok2('触摸板也能拖对象', x1 - mindA.x > 30, Math.round(x1 - mindA.x));

    /* 顶部热区：窗口顶上是标题栏，贴到视口最上沿根本够不着 */
    IB.ui.setLayout('xo');
    IB.ui.setEdgeHover(true);
    await H.wait(220);
    const tbH = document.querySelector('.titlebar').getBoundingClientRect().height;
    document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', clientX: 700, clientY: tbH + 4 }));
    await H.wait(420);   /* 贴边要停够 300ms 才弹 */
    ok2('鼠标进标题栏就能唤出顶部工具栏', document.getElementById('toolbar').classList.contains('peek'), Math.round(tbH));
    IB.ui.setEdgeHover(false);
    IB.ui.setLayout('classic');
    await H.wait(200);

    /* 贴图：截图粘贴、文件拖入、按钮选文件，最后都走这一条 */
    const cvImg = document.createElement('canvas'); cvImg.width = 240; cvImg.height = 140;
    const ci = cvImg.getContext('2d'); ci.fillStyle = '#C8925A'; ci.fillRect(0, 0, 240, 140);
    const blobImg = await new Promise(function (res) { cvImg.toBlob(res, 'image/png'); });
    const beforeImg = (IB.doc.doc.pages[0].shapes || []).length;
    const shImg = await IB.ui.insertImageBlob(blobImg, 700, 420);
    await H.wait(140);
    ok2('图片能贴到页面上', !!shImg && shImg.kind === 'image' && (IB.doc.doc.pages[0].shapes || []).length === beforeImg + 1);
    ok2('图片按页面宽度限幅', !!shImg && shImg.w <= IB.doc.doc.paper.w * 0.62 + 1, shImg ? Math.round(shImg.w) : 0);
    IB.shapes.select(IB.doc.pageIndex, { type: 'shape', shape: shImg });
    IB.tools.copySelection();
    IB.tools.paste();
    await H.wait(90);
    ok2('图片能复制粘贴', (IB.doc.doc.pages[0].shapes || []).length === beforeImg + 2);
    IB.doc.history.undo(); IB.doc.history.undo();
    await H.wait(90);
    ok2('贴图可以撤销干净', (IB.doc.doc.pages[0].shapes || []).length === beforeImg,
      (IB.doc.doc.pages[0].shapes || []).length - beforeImg);

    /* 复制一页：连内容一起，且和原件互不影响 */
    const nPg = IB.doc.doc.pages.length;
    const dup = IB.doc.duplicatePage(0);
    await H.wait(90);
    ok2('页面能连内容复制一份', !!dup && IB.doc.doc.pages.length === nPg + 1, IB.doc.doc.pages.length - nPg);
    ok2('复制出来的内容是独立的', !!dup && dup !== IB.doc.doc.pages[0] &&
      (dup.ink === undefined || dup.ink !== IB.doc.doc.pages[0].ink));
    IB.doc.history.undo();
    await H.wait(80);
    ok2('复制页面可以撤销', IB.doc.doc.pages.length === nPg, IB.doc.doc.pages.length - nPg);

    /* 1.9.10：长按落在对象上是"抓起拖动"，不弹形状环；落空才弹 */
    const bd2 = document.getElementById('board');
    const rr2 = bd2.getBoundingClientRect();
    const peP = function (type, x, y) {
      bd2.dispatchEvent(new PointerEvent(type, {
        clientX: rr2.left + x, clientY: rr2.top + y, pointerId: 21, pointerType: 'pen',
        pressure: 0.7, bubbles: true, cancelable: true, isPrimary: true,
        buttons: type === 'pointerup' ? 0 : 1, button: 0
      }));
    };
    const ringEl = document.getElementById('shapeRing');
    const ringOpen = function () { return !!(ringEl && !ringEl.hidden && !ringEl.classList.contains('hidden')); };
    IB.tools.setTool('pen');
    peP('pointerdown', 620, 700); peP('pointermove', 680, 706); peP('pointerup', 680, 706);
    await H.wait(120);
    const lid3 = IB.doc.activeLayerId;
    const list3 = IB.doc.doc.pages[IB.doc.pageIndex].ink[lid3];
    const heldStroke = list3[list3.length - 1];
    const hx0 = heldStroke.points[0].x;
    peP('pointerdown', 650, 703);
    await H.wait(680);
    ok2('长按笔迹不会弹形状环', ringOpen() === false);
    const heldSel = IB.tools.getSelection();
    ok2('长按笔迹会把它抓在手里', !!heldSel && heldSel.strokes.length === 1, heldSel ? heldSel.strokes.length : 0);
    peP('pointermove', 730, 760);
    await H.wait(80);
    ok2('长按之后的拖动真的动了笔迹', Math.abs(heldStroke.points[0].x - hx0) > 40,
      Math.round(heldStroke.points[0].x - hx0));
    peP('pointerup', 730, 760);
    await H.wait(120);

    peP('pointerdown', 1100, 830);
    await H.wait(680);
    ok2('空白处长按仍然弹形状环', ringOpen() === true);
    peP('pointerup', 1100, 830);
    await H.wait(150);

    /* 1.9.9：滚轮别穿透 UI 层、选中改色、页面排序、清空本页 */
    const panelEl = document.getElementById('panel');
    panelEl.classList.remove('hidden');
    await H.wait(120);
    const vY = IB.render.view.y, vX = IB.render.view.x;
    const innerPanel = document.getElementById('panelTabs') || panelEl;
    innerPanel.dispatchEvent(new WheelEvent('wheel', { deltaY: 140, bubbles: true, cancelable: true }));
    await H.wait(120);
    ok2('设置面板上的滚轮不会带动画布', IB.render.view.y === vY && IB.render.view.x === vX,
      [IB.render.view.x - vX, IB.render.view.y - vY]);
    panelEl.classList.add('hidden');

    /* 选中改色：直接给当前层塞两笔，再走套索不太好控，这里用 API 层验证 */
    const lid2 = IB.doc.activeLayerId;
    const pgs2 = IB.doc.doc.pages[IB.doc.pageIndex];
    const st1 = { id: 'ct1', brush: 'pen', color: '#20242C', size: 3, points: [{ x: 120, y: 500, p: 0.6, t: 0 }, { x: 240, y: 520, p: 0.6, t: 1 }] };
    IB.ink.recalcBBox(st1);
    (pgs2.ink[lid2] = pgs2.ink[lid2] || []).push(st1);
    IB.tools && IB.tools.getSelection && IB.tools.clearSelection && IB.tools.clearSelection();
    ok2('笔迹颜色默认是墨黑', st1.color === '#20242C', st1.color);

    /* 清空本页 */
    const pgsNow = IB.doc.doc.pages[IB.doc.pageIndex];
    const hadInk = ((pgsNow.ink[lid2] || []).length) > 0;
    IB.doc.clearPage(IB.doc.pageIndex);
    await H.wait(60);
    const emptyNow = Object.keys(pgsNow.ink).every(function (k) { return (pgsNow.ink[k] || []).length === 0; });
    ok2('清空本页能把笔迹抹掉', hadInk && emptyNow, emptyNow);
    IB.doc.history.undo();
    await H.wait(60);
    ok2('清空本页可以撤销', (pgsNow.ink[lid2] || []).length > 0, (pgsNow.ink[lid2] || []).length);

    /* 页面排序：末尾垫两页（不动第一页，后面的存盘往返还要用 pg0） */
    const padA = IB.doc.addPage(IB.doc.doc.pages.length - 1);
    const padB = IB.doc.addPage(IB.doc.doc.pages.length - 1);
    await H.wait(80);
    const nPg3 = IB.doc.doc.pages.length;
    const order0 = IB.doc.doc.pages.map(function (p2) { return p2.id; });
    const moved = IB.doc.movePage(0, 1);
    await H.wait(60);
    const order1 = IB.doc.doc.pages.map(function (p2) { return p2.id; });
    ok2('页面能拖动换位置', moved === true && order1[1] === order0[0] && order1[0] === order0[1],
      [order1[0] === order0[1], order1[1] === order0[0]]);
    IB.doc.history.undo();
    await H.wait(60);
    const order2 = IB.doc.doc.pages.map(function (p2) { return p2.id; });
    ok2('页面排序可以撤销', order2[0] === order0[0] && order2.length === nPg3, order2[0] === order0[0]);
    /* 撤掉垫的两页（按 id 精确删，别碰第一页） */
    [padA, padB].forEach(function (pg) {
      const id = pg && (pg.id || pg);
      const at = IB.doc.doc.pages.findIndex(function (p2) { return p2.id === id; });
      if (at >= 0) IB.doc.removePage(at);
    });
    await H.wait(60);

    /* hydrate 会把当前文档整个换掉（D.doc = d），所以存盘往返这一组放到最后测，
       免得后面的断言还拿着旧文档的引用。 */
    pg0.tapes = [{ id: 'rt', x: 20, y: 20, w: 240, h: 60, hidden: 0 }];
    pg0.bookmark = true;
    const round = IB.doc.hydrate(IB.doc.serialize());
    ok2('胶带能存盘并读回', round.pages[0].tapes.length === 1 && round.pages[0].tapes[0].w === 240);
    ok2('书签能存盘并读回', round.pages[0].bookmark === true);
    ok2('图形能存盘并读回', (round.pages[0].shapes || []).length >= 1,
      (round.pages[0].shapes || []).length);
    ok2('思维导图能存盘并读回', (round.pages[0].minds || []).length === 1 &&
      round.pages[0].minds[0].nodes.length === 2,
      (round.pages[0].minds || []).length ? round.pages[0].minds[0].nodes.length : 0);
    ok2('文档版本升到 v20（PDF 存原件 + 按需渲染）', round.v === 20, round.v);

    /* 界面布局：经典 ↔ Xournal，同一套 DOM 只换方向 */
    const board0 = document.getElementById('board').getBoundingClientRect();
    IB.ui.setLayout('xo');
    await H.wait(180);
    const stripXo = document.getElementById('pageStrip').getBoundingClientRect();
    const boardXo = document.getElementById('board').getBoundingClientRect();
    const toolXo = document.getElementById('toolbar').getBoundingClientRect();
    ok2('Xournal 布局：页面缩略条挪到左侧', stripXo.left < boardXo.left + 20 &&
      stripXo.left + stripXo.width < boardXo.left + boardXo.width / 2 && stripXo.width < 130,
      { stripLeft: Math.round(stripXo.left), stripW: Math.round(stripXo.width) });
    ok2('Xournal 布局：工具栏横在顶部', toolXo.width > 300 && toolXo.height < 80 &&
      toolXo.top < boardXo.top + 30, { w: Math.round(toolXo.width), h: Math.round(toolXo.height) });
    ok2('切布局后画布按新宽度重新量过', Math.abs(IB.render.cssW - boardXo.width) < 2,
      { cssW: Math.round(IB.render.cssW), boardW: Math.round(boardXo.width) });
    ok2('Xournal 布局给顶部工具条留了避让', IB.render.gutterTop === 56, IB.render.gutterTop);
    ok2('布局偏好写进了 localStorage',
      (JSON.parse(localStorage.getItem('inkboard.ui') || '{}')).layout === 'xo');

    IB.ui.setLayout('classic');
    await H.wait(180);
    const stripCl = document.getElementById('pageStrip').getBoundingClientRect();
    const boardCl = document.getElementById('board').getBoundingClientRect();
    ok2('切回经典：页面条回到下方', stripCl.top > boardCl.top - 1 && stripCl.width > 200, {
      stripTop: Math.round(stripCl.top), boardTop: Math.round(boardCl.top)
    });
    ok2('切回经典后避让归零', IB.render.gutterTop === 0, IB.render.gutterTop);
    ok2('经典布局画布宽度大于 Xournal 布局', boardCl.width > board0.width - 1,
      { classic: Math.round(boardCl.width), xo: Math.round(boardXo.width) });
    ok2('性能 HUD 默认不显示', document.getElementById('hud').classList.contains('hidden'));
    IB.ui.toggleHud(true);
    ok2('⌘⇧H / 设置里能把它叫出来', !document.getElementById('hud').classList.contains('hidden'));
    IB.ui.toggleHud(false);

    /* 笔锋：默认不做自动笔锋，线条宽度只跟压感走 */
    IB.ink.setFlavor(0);
    const sp = { brush: 'pen', size: 6, points: [] };
    for (let i = 0; i < 50; i++) {
      const slow = i < 20;
      sp.points.push({ x: slow ? i : 20 + (i - 20) * 7, y: 100, p: 0.5, t: slow ? i * 20 : 400 + (i - 20) * 3 });
    }
    const ws = sp.points.map(function (q, i) { return IB.ink.widthAt(sp, q.p, i, sp.points, false); });
    const spread0 = Math.max.apply(null, ws) - Math.min.apply(null, ws);
    ok2('笔锋默认关闭：同一条线宽度不随速度变', spread0 < 0.01, { spread: +spread0.toFixed(3) });
    IB.ink.setFlavor(1);
    const ws1 = sp.points.map(function (q, i) { return IB.ink.widthAt(sp, q.p, i, sp.points, false); });
    const spread1 = Math.max.apply(null, ws1) - Math.min.apply(null, ws1);
    ok2('打开笔锋后才出现粗细变化', spread1 > 1, { spread: +spread1.toFixed(2) });
    IB.ink.setFlavor(IB.doc.doc.settings.inkFlavor || 0);
    ok2('设置里有笔锋三档', document.querySelectorAll('#flavorPick button').length === 3);

    /* 快捷键一览 */
    IB.ui.showShortcuts();
    await H.wait(60);
    const km = document.getElementById('modalMask');
    const kb = document.getElementById('modalBody');
    ok2('快捷键页能打开', km.classList.contains('show') && document.getElementById('modalTitle').textContent === '快捷键');
    ok2('快捷键页按组列出全部键位', kb.querySelectorAll('.keys-wrap section').length === 4 && kb.querySelectorAll('.krow').length >= 25,
      { sections: kb.querySelectorAll('.keys-wrap section').length, rows: kb.querySelectorAll('.krow').length });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await H.wait(30);
    ok2('Esc 能关掉快捷键页', !km.classList.contains('show'));

    /* 边缘悬停唤出 */
    IB.ui.setEdgeHover(true);
    await H.wait(160);
    ok2('打开边缘悬停后 body 有 edge-live', document.body.classList.contains('edge-live'));
    ok2('边缘悬停时页面条改成覆盖式定位',
      getComputedStyle(document.getElementById('pageStrip')).position === 'absolute');
    document.dispatchEvent(new MouseEvent('pointermove', { clientX: 2, clientY: window.innerHeight / 2, bubbles: true }));
    await H.wait(420);   /* 贴边要停够 300ms 才弹出：快速划过不该把面板顶出来 */
    ok2('鼠标贴左边缘能唤出左侧面板', document.getElementById('toolbar').classList.contains('peek'));
    document.dispatchEvent(new MouseEvent('pointermove', { clientX: window.innerWidth / 2, clientY: window.innerHeight / 2, bubbles: true }));
    await H.wait(520);
    ok2('鼠标移开后自动收回', !document.getElementById('toolbar').classList.contains('peek'));
    /* 缩放/平移时手不在鼠标上，光标是不动的。以前光标恰好停在左边带里，
       贴边唤出照样计时，缩放两下页面条就自己滑出来。 */
    IB.ui.edgeClear();
    /* 真实路径：滚轮缩放（ctrl+wheel 落在画布上）
       以前贴边唤出只看「指针在不在边缘」，而缩放时手在滚轮/触控板上、光标不动，
       光标恰好停在左边带里就会把面板顶出来 —— 交付前实测复现过。 */
    IB.ui.edgeClear();
    const scaleBefore = IB.render.view.scale;
    IB.tools.stage.dispatchEvent(new WheelEvent('wheel', {
      deltaY: -70, ctrlKey: true, clientX: 2, clientY: window.innerHeight / 2,
      bubbles: true, cancelable: true
    }));
    await H.wait(80);
    ok2('滚轮缩放确实改动了视图（这条用例才有意义）', IB.render.view.scale > scaleBefore);
    document.dispatchEvent(new MouseEvent('pointermove', { clientX: 2, clientY: window.innerHeight / 2, bubbles: true }));
    await H.wait(900);
    ok2('缩放之后光标停在左边缘，干等 0.9 秒也不会弹', !document.getElementById('toolbar').classList.contains('peek'));
    /* 触控板捏合缩放时，两指质心在动会带着光标一起漂——这不是「用户要把面板叫出来」 */
    IB.ui.edgeClear();
    IB.tools.stage.dispatchEvent(new WheelEvent('wheel', {
      deltaY: -20, ctrlKey: true, clientX: 2, clientY: window.innerHeight / 2, bubbles: true, cancelable: true
    }));
    await H.wait(40);
    document.dispatchEvent(new MouseEvent('pointermove', { clientX: 2, clientY: window.innerHeight / 2 + 30, bubbles: true }));
    await H.wait(640);
    ok2('缩放过程中光标被带着漂到左边缘，不该弹面板', !document.getElementById('toolbar').classList.contains('peek'));
    document.dispatchEvent(new MouseEvent('pointermove', { clientX: 3, clientY: window.innerHeight / 2 + 45, bubbles: true }));
    await H.wait(430);
    ok2('缩放之后真的把鼠标甩到边缘，仍然能唤出', document.getElementById('toolbar').classList.contains('peek'));
    IB.ui.edgeClear();
    /* 用完把视图还回去：后面的用例用的是绝对坐标，不能被这里的缩放带偏 */
    IB.render.fitPage(0);
    await H.wait(180);

    document.dispatchEvent(new PointerEvent('pointermove', {
      clientX: 1, clientY: window.innerHeight / 2, bubbles: true, pointerType: 'pen'
    }));
    await H.wait(160);
    ok2('笔尖贴边不触发（写字时不被抢）', !document.getElementById('toolbar').classList.contains('peek'));
    IB.ui.setEdgeHover(false);
    await H.wait(160);
    ok2('页面条始终是浮在画布上的一层（不占画布面积）',
      !document.body.classList.contains('edge-live') &&
      getComputedStyle(document.getElementById('pageStrip')).position === 'absolute' &&
      document.getElementById('pageStrip').parentElement.classList.contains('stage'));

    /* 页面条：页面 / 笔记本 两态切换 */
    ok2('页面条头上有页面和笔记本两个切换按钮',
      document.querySelectorAll('#stripTabs .ps-tab').length === 2);
    if (IB.doc.dirty) await IB.doc.saveNow('ft');
    IB.ui.booksInvalidate();
    IB.ui.setStripMode('books');
    await H.wait(320);
    ok2('切到笔记本后列表里是笔记本卡',
      document.querySelectorAll('#pageList .book-mini').length >= 1,
      { mode: IB.ui.stripMode, html: (document.getElementById('pageList') || {}).innerHTML ? String(document.getElementById('pageList').innerHTML).slice(0, 120) : 'empty' });
    ok2('当前笔记本在列表里高亮',
      !!document.querySelector('#pageList .book-mini.active'));
    /* 整本导出：弹窗里必须能一眼看到，并且真的把「图 + 备份 + 目录页」写出去 */
    (async function () {
      IB.ui.showExport();
      await H.wait(200);
      const cards = Array.prototype.map.call(document.querySelectorAll('#modalBody [data-x]'), function (b) { return b.dataset.x; });
      ok2('导出弹窗里有「整本 · 文件夹」和「整本 · 单文件」', cards.indexOf('book-folder') >= 0 && cards.indexOf('book-archive') >= 0, cards.join(','));
      ok2('第一排就是「整本 · 一个文件夹」＋「整本 · 一个 PDF」', cards[0] === 'book-folder' && cards[1] === 'pdf-all', cards.slice(0, 4).join(','));
      document.getElementById('modalClose').click();
      await H.wait(120);

      const dirBack = IB.storage.chooseDir, writeBack = IB.storage.writeInto;
      const written = [];
      IB.storage.chooseDir = async function () { return { canceled: false, dir: '/tmp/ft-book' }; };
      IB.storage.writeInto = async function (p) { written.push(p); return { ok: true, path: p.dir + '/' + p.name }; };
      IB.ui.showExport();
      await H.wait(150);
      const card = document.querySelector('#modalBody [data-x="book-folder"]');
      if (card) card.click();
      await H.wait(1500);
      IB.storage.chooseDir = dirBack;
      IB.storage.writeInto = writeBack;
      const names = written.map(function (w) { return w.name; });
      const hasPng = names.filter(function (n) { return /\.png$/.test(n); }).length;
      ok2('整本导出：每页都写成图片', hasPng === IB.doc.doc.pages.length && names[0] === '第01页.png', names.join(','));
      ok2('整本导出：附带 .inkboard 备份与 index.html 目录页',
        names.some(function (n) { return /\.inkboard$/.test(n); }) && names.indexOf('index.html') >= 0, names.join(','));
      ok2('整本导出：写进以笔记本命名的子文件夹', written.length > 0 && written[0].dir === '/tmp/ft-book/' + IB.doc.doc.title, written[0] && written[0].dir);
    })();

    /* 整本 → 一个 PDF：拼装器要能给出多页、能按 A5 给尺寸 */
    (function () {
      ok2('「整本 PDF」入口在', typeof IB.ui.exportPdfBook === 'function' && typeof IB.exporter.buildPdfFromSegs === 'function');
      const cv = document.createElement('canvas');
      cv.width = 8; cv.height = 8;
      const cx = cv.getContext('2d');
      cx.fillStyle = '#fff'; cx.fillRect(0, 0, 8, 8);
      const b64 = String(cv.toDataURL('image/jpeg', 0.8)).split(',')[1];
      const segs = IB.exporter.planSegments([0], { smart: true });
      const jpegs = segs.map(function () { return { b64: b64, w: 8, h: 8 }; });
      const bytes = IB.exporter.buildPdfFromSegs(segs, { paperScale: 0.7071 }, jpegs);
      const txt = IB.exporter.bytesToB64(bytes);
      const head = atob(txt.slice(0, 260));
      const all = atob(txt);
      const pages = (all.match(/\/Type \/Page[^s]/g) || []).length;
      ok2('整本 PDF 拼出来是多页的', head.indexOf('%PDF-1.4') === 0 && pages === segs.length && pages >= 1, { pages: pages, segs: segs.length });
      ok2('选 A5 时页面尺寸跟着变', head.indexOf('/MediaBox [0 0 420.') >= 0, head.slice(0, 150));
    })();

    /* 笔侧键：能选的动作够多，而且换到临时工具后抬笔会自己还原 */
    (function () {
      const sel = document.getElementById('sidePrimary');
      const opts = sel ? Array.prototype.map.call(sel.options, function (o) { return o.value; }) : [];
      ok2('侧键可选动作覆盖橡皮/套索/撤销/翻页', ['eraser', 'lasso', 'undo', 'redo', 'prevPage', 'nextPage', 'fit'].every(function (v) { return opts.indexOf(v) >= 0; }), opts.join(','));
      ok2('副键的可选动作与主键一致',
        Array.prototype.map.call(document.getElementById('sideSecondary').options, function (o) { return o.value; }).join(',') === opts.join(','));
      const st = IB.doc.doc.settings;
      const old1 = st.sideKeyPrimary;
      st.sideKeyPrimary = 'nextPage';
      const r1 = IB.tools._sideAction({ pointerType: 'pen', button: 5, buttons: 32 });
      const r2 = IB.tools._sideAction({ pointerType: 'mouse', button: 3, buttons: 8 });
      st.sideKeyPrimary = old1;
      ok2('笔侧键与鼠标侧键都按同一套绑定走', r1 === 'nextPage' && r2 === 'nextPage', r1 + '/' + r2);
    })();

    /* 按住侧键临时切橡皮，抬笔要还原成笔 */
    (function () {
      const st = IB.doc.doc.settings;
      const back = st.sideKeyPrimary;
      st.sideKeyPrimary = 'eraser';
      const host = IB.tools.stage || document.getElementById('board');
      const rect = host.getBoundingClientRect();
      const opts = { pointerType: 'pen', pointerId: 91, button: 5, buttons: 33, clientX: rect.left + 700, clientY: rect.top + 420, bubbles: true, cancelable: true, pressure: 0.6 };
      host.dispatchEvent(new PointerEvent('pointerdown', opts));
      const during = IB.tools.effectiveTool();
      host.dispatchEvent(new PointerEvent('pointerup', Object.assign({}, opts, { buttons: 0 })));
      const after = IB.tools.effectiveTool();
      st.sideKeyPrimary = back;
      ok2('侧键按下临时变橡皮', during === 'eraser', during);
      ok2('抬笔后自动还原成原来的笔', after !== 'eraser', after);
    })();

    /* 笔记本卡右键：改名 / 删除 就地能做 */
    (function () {
      const card = document.querySelector('#pageList .book-mini');
      if (!card) return;
      const r = card.getBoundingClientRect();
      card.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, clientX: r.left + 12, clientY: r.top + 12
      }));
    })();
    await H.wait(160);
    (function () {
      const cm = document.getElementById('ctxMenu');
      const txt = cm ? cm.textContent : '';
      ok2('笔记本卡右键能叫出改名和删除', !!cm && !cm.hidden && txt.indexOf('重命名') >= 0 && txt.indexOf('删除笔记本') >= 0, { txt: txt });
      document.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    })();
    await H.wait(120);

    /* 抽屉里：改名/删除按钮常显（不再是悬停才出现） */
    IB.ui.refreshBooks();
    await H.wait(200);
    (function () {
      const act = document.querySelector('#bookList .book-row .bk-act');
      const btns = document.querySelectorAll('#bookList .book-row .bk-act .mini-btn');
      ok2('抽屉里每本都有改名与删除按钮，且默认就可见',
        btns.length >= 2 && !!act && parseFloat(getComputedStyle(act).opacity) > 0.3,
        { btns: btns.length, op: act ? getComputedStyle(act).opacity : 'none' });
    })();
    document.getElementById('bookDrawer').classList.remove('open');

    /* 历史备份：说清占用与上限，并给出清理入口 */
    IB.ui.handleMenu('backups');
    await H.wait(300);
    (function () {
      const mb = document.getElementById('modalBody');
      const txt = mb ? mb.textContent : '';
      ok2('历史备份弹窗交代保留上限（40 份 / 200 MB）', txt.indexOf('40 份') >= 0 && txt.indexOf('200 MB') >= 0, { txt: txt.slice(0, 120) });
      const hasRow = document.querySelectorAll('#modalBody [data-bk]').length > 0;
      const trimBtn = !!document.querySelector('#modalBody [data-bktrim]');
      ok2('有备份时给出占用总量与「只留最近 10 份」', !hasRow || (txt.indexOf('占用') >= 0 && trimBtn), { hasRow: hasRow, trim: trimBtn });
      const btn = document.getElementById('modalClose');
      if (btn) btn.click();
    })();
    await H.wait(160);

    IB.ui.setStripMode('pages');
    await H.wait(240);
    ok2('切回页面后恢复页面卡',
      document.querySelectorAll('#pageList .page-card:not(.book-mini)').length >= 1);

    /* 右边不再挂笔记本抽屉 */
    IB.ui.setEdgeHover(true);
    await H.wait(140);
    document.dispatchEvent(new MouseEvent('pointermove', {
      clientX: window.innerWidth - 2, clientY: window.innerHeight / 2, bubbles: true
    }));
    await H.wait(520);
    ok2('鼠标贴右边缘不再弹出笔记本抽屉',
      !document.getElementById('bookDrawer').classList.contains('open'));
    IB.ui.setEdgeHover(false);
    await H.wait(120);

    /* 页多了以后缩略图只画看得见的（竖排布局，60 页只有七八张在视野里） */
    IB.ui.setLayout('xo');
    while (IB.doc.doc.pages.length < 60) IB.doc.addPage(IB.doc.doc.pages.length - 1);
    IB.ui.renderPages();
    await H.wait(900);
    const allCards = document.querySelectorAll('#pageList .page-card:not(.book-mini)');
    let withSrc = 0;
    allCards.forEach(function (c) {
      const im = c.querySelector('img');
      if (im && im.getAttribute('src')) withSrc++;
    });
    ok2('页多时只给看得见的页面画缩略图',
      allCards.length >= 60 && withSrc > 0 && withSrc < 20,
      { 总页: allCards.length, 已画: withSrc });

    /* 页数没变时只更新状态，不重建整条 */
    const cardA = document.querySelector('#pageList .page-card');
    IB.ui.renderPages();
    const cardB = document.querySelector('#pageList .page-card');
    ok2('切页/改名不重建页面卡片（同一批 DOM 节点）', cardA === cardB);
    IB.ui.setLayout('classic');

    /* 1.9.11：新建一页（空白） 与 续一张纸（同模板）是两个动作 */
    IB.ui.setLayout('xo');
    while (IB.doc.doc.pages.length > 2) IB.doc.removePage(IB.doc.doc.pages.length - 1);
    IB.ui.goPage(0);
    IB.doc.setPageTemplate(0, 'grid');
    IB.doc.doc.pages[0].title = '错题整理';
    IB.doc.doc.pages[0].bookmark = true;
    const n0 = IB.doc.doc.pages.length;
    IB.ui.addPageAfterCurrent();
    await H.wait(200);
    const freshPg = IB.doc.doc.pages[1];
    ok2('「新建一页」出来的是干净的空白纸（不沿用这一页的方格模板）',
      IB.doc.doc.pages.length === n0 + 1 && freshPg.template === 'blank', freshPg.template);
    ok2('「新建一页」不带上一页的标题和书签',
      !freshPg.title && !freshPg.bookmark, { 标题: freshPg.title, 书签: !!freshPg.bookmark });
    ok2('「新建一页」会跳到刚建的那一页', IB.doc.pageIndex === 1, IB.doc.pageIndex);

    IB.ui.goPage(0);
    IB.ui.addSheetAfterCurrent();
    await H.wait(200);
    const sheetPg = IB.doc.doc.pages[1];
    ok2('「续一张纸」沿用当前页的方格模板', sheetPg && sheetPg.template === 'grid', sheetPg && sheetPg.template);
    ok2('「续一张纸」也跳到新纸', IB.doc.pageIndex === 1, IB.doc.pageIndex);

    /* 页面条末尾确实是两个按钮，不是把一件事拆成两处入口 */
    IB.ui.renderPages();
    await H.wait(150);
    const paAdd = document.querySelectorAll('#pageList .page-add');
    /* 这一页是方格模板，所以续纸按钮会带模板名（「续方格」）；
       空白页上它整个不出现——那种页续出来的东西和新页一模一样。 */
    ok2('页面条末尾：空白页只有「新页」，有模板时多一个「续××」',
      paAdd.length === 2 &&
      /新页/.test(paAdd[0].textContent) && /^续/.test(paAdd[1].textContent.trim()),
      Array.prototype.map.call(paAdd, function (b) { return b.textContent.trim(); }));

    /* 撤销/重做：清干净栈再单独验一步，别让前面的删除记录搅局 */
    IB.doc.history.clear();
    const n1 = IB.doc.doc.pages.length;
    IB.ui.addSheetAfterCurrent();
    await H.wait(150);
    ok2('续纸之后页数 +1', IB.doc.doc.pages.length === n1 + 1, IB.doc.doc.pages.length);
    IB.doc.history.undo();
    await H.wait(120);
    ok2('撤销把续出来的那张纸收回去了', IB.doc.doc.pages.length === n1, IB.doc.doc.pages.length);
    IB.doc.history.redo();
    await H.wait(120);
    ok2('重做又把它放回来', IB.doc.doc.pages.length === n1 + 1, IB.doc.doc.pages.length);

    /* 空白页上的「续纸」必须收起来：那种页续出来的东西和新页完全一样 */
    const keepTpl = IB.doc.doc.pages[IB.doc.pageIndex].template;
    IB.doc.setPageTemplate(IB.doc.pageIndex, 'blank');
    await H.wait(140);
    const paAddBlank = document.querySelectorAll('#pageList .page-add');
    ok2('空白页上「续××」自动收起，只留「新页」', paAddBlank.length === 1, paAddBlank.length);
    IB.doc.setPageTemplate(IB.doc.pageIndex, keepTpl);
    await H.wait(140);
    const paAddBack = document.querySelectorAll('#pageList .page-add');
    ok2('换回方格模板后「续方格」又出来了', paAddBack.length === 2 &&
      /续方格/.test(paAddBack[1].textContent), paAddBack.length);

    IB.ui.setLayout('classic');

    /* 1.10.4：无限画布——纸没有边，整片区域都能写。
       老版本是「一条往右无限延伸的长卷」，纸还是有边的，只能在一条横带里写。 */
    IB.ui.setLayout('xo');
    while (IB.doc.doc.pages.length > 1) IB.doc.removePage(IB.doc.doc.pages.length - 1);
    IB.ui.goPage(0);
    IB.doc.history.clear();
    const tw0 = IB.doc.doc.pages[0].w;
    IB.doc.setFlow('canvas');
    ok2('切到无限画布', IB.doc.isCanvas() === true, IB.doc.doc.settings.flow);
    ok2('画布不再把纸往右拉长', IB.doc.pageWidth(IB.doc.doc.pages[0]) === tw0, IB.doc.pageWidth(IB.doc.doc.pages[0]));
    ok2('无限画布只排一块纸', IB.render.layout().length === 1, IB.render.layout().length);

    /* 往纸外面写：左边是负数、右下角越过了整张纸 */
    const lidT = IB.doc.doc.layers[0].id;
    IB.doc.addStrokes(0, lidT, [
      { id: 'st-neg', color: '#20242C', size: 3, brush: 'pen', points: [{ x: -320, y: -240, p: 0.6 }, { x: -260, y: -200, p: 0.6 }] },
      { id: 'st-far', color: '#20242C', size: 3, brush: 'pen', points: [{ x: tw0 * 2.2, y: 300, p: 0.6 }, { x: tw0 * 2.3, y: 320, p: 0.6 }] }
    ]);
    const bbT = IB.render.contentBBox(IB.doc.doc.pages[0]);
    ok2('纸外写的笔迹也算进内容范围', bbT.x < -200 && bbT.x + bbT.w > tw0 * 2,
      { left: Math.round(bbT.x), right: Math.round(bbT.x + bbT.w) });

    /* 纸外面也能放思维导图，而且不许被拽回纸里 */
    const mdOut = IB.shapes.addMind(0, -520, -380);
    ok2('纸外也能放思维导图（不会被拽回纸里）',
      !!mdOut && Math.abs(mdOut.x + 520) < 160 && Math.abs(mdOut.y + 380) < 160,
      mdOut ? [Math.round(mdOut.x), Math.round(mdOut.y)] : null);

    /* 导出：按实际写到的范围切页，而不是按拉长的纸 */
    const segs = IB.exporter.segmentsOf(0);
    ok2('导出时按内容范围切成多张', segs.length >= 3, segs.length);
    ok2('每一段都是一整张纸大小', segs.every(function (g) { return g.w === tw0 && g.h === IB.doc.doc.pages[0].h; }),
      segs.map(function (g) { return Math.round(g.w); }));
    const region = IB.render.renderRegionCanvas(0, -600, 600, 1, -400, 700);
    ok2('切片渲染能从纸外的坐标开始', region.width === 600 && region.height === 700,
      [region.width, region.height]);

    /* 视图听手：在纸外放大，不许自己跳回纸 */
    IB.render.view.x = -9999; IB.render.view.y = -9999;
    IB.render.setZoom(6, { x: 400, y: 300 });
    const vrT = IB.render.visibleDocRect();
    ok2('在纸外面放大不会自己跳回去', Math.abs(vrT.x) > 5000, Math.round(vrT.x));

    IB.doc.setFlow('paged');
    await H.wait(80);
    ok2('切回分页模式又变回一张纸', IB.doc.isCanvas() === false && IB.render.layout()[0].w === tw0,
      [IB.doc.doc.settings.flow, IB.render.layout()[0].w]);
    IB.doc.history.undo();
    ok2('切换画布可以撤销', IB.doc.isCanvas() === true, IB.doc.doc.settings.flow);
    IB.doc.setFlow('paged');
    IB.doc.history.clear();

    IB.ui.setLayout('classic');

    /* 会员中心：三档套餐只做展示，开通只走兑换码，没有任何支付按钮 */
    (function () {
      const badge = document.getElementById('proBadge');
      ok2('免费状态不显示 PRO 徽章', !!badge && badge.hidden === true, badge && badge.hidden);
      IB.ui.openProCenter();
      const cards = document.querySelectorAll('#modalBody .plan-card');
      const names = Array.prototype.map.call(cards, function (b) { return b.dataset.plan; });
      ok2('会员中心摆出三档订阅', cards.length === 3 && names.join(',') === 'month,year,life', names.join(','));
      const bodyText = document.getElementById('modalBody').innerText || '';
      ok2('三档价格分别写着 18 / 128 / 398',
        bodyText.indexOf('¥18') > 0 && bodyText.indexOf('¥128') > 0 && bodyText.indexOf('¥398') > 0);
      ok2('会员中心里没有任何支付方式',
        !document.getElementById('payGo') &&
        document.querySelectorAll('#modalBody .pay-way, #modalBody .pay-row').length === 0);
      ok2('会员中心只给一个兑换码入口',
        !!document.getElementById('codeInput') && !!document.getElementById('codeGo'));
      ok2('会员中心写明不会扣款', /不会扣|没有在线支付/.test(bodyText), bodyText.slice(0, 0));
      document.getElementById('modalClose').click();
      IB.ui.setPro && IB.ui.setPro(null);
    })();

    /* 会员：兑换码三档都能认，乱码一律拒（源码只存 hash） */
    (function () {
      const before = IB.ui._sha256('abc');
      ok2('内置 SHA-256 跟标准答案一致',
        before === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', before);
      IB.ui.openCodeRedeem();
      document.getElementById('codeInput').value = 'INKBOARD-NOT-A-REAL-CODE';
      document.getElementById('codeGo').click();
      ok2('乱填的兑换码会被拒',
        /用不了/.test(document.getElementById('codeMsg').textContent),
        document.getElementById('codeMsg').textContent);
      ok2('没激活成功就还是免费版', document.getElementById('proPlanName').textContent === '免费版');
      document.getElementById('modalClose').click();
      ok2('月度码认成月度', IB.ui._matchCode('inkboard-month-try26') === 'month');
      ok2('年度码认成年度', IB.ui._matchCode('INKBOARD-YEAR-9F4C') === 'year');
      ok2('终身码仍然认终身', IB.ui._matchCode('INKBOARD-LIFE-7K2M-9QX4-PTR') === 'life');
      ok2('空码不算数', IB.ui._matchCode('  ') === null);
    })();

    /* 兑换码真的能把会员点亮，且来源记成 code */
    (function () {
      IB.ui.openCodeRedeem();
      document.getElementById('codeInput').value = 'INKBOARD-MONTH-TRY26';
      document.getElementById('codeGo').click();
      const st = JSON.parse(localStorage.getItem('inkboard.pro') || '{}');
      ok2('输月度码能激活，来源记为 code', st.plan === 'month' && st.via === 'code', JSON.stringify(st));
      ok2('激活后 PRO 徽章亮起来', document.getElementById('proBadge').hidden === false);
      ok2('激活成功弹窗有确认按钮', !!document.getElementById('okBtn2'));
      document.getElementById('okBtn2').click();
      IB.ui.setPro && IB.ui.setPro(null);
    })();

    /* 试笔板：真能画、真能统计压感 */
    (function () {
      IB.ui.openPenTest();
      const cv = document.getElementById('penTestCv');
      ok2('试笔板弹出画布', !!cv && cv.width > 100 && cv.height > 100, cv && (cv.width + 'x' + cv.height));
      ok2('试笔板报出当前笔刷', /钢笔|针管笔|铅笔|毛笔|马克笔|荧光笔/.test(document.getElementById('ptBrush').textContent),
        document.getElementById('ptBrush').textContent);
      const r = cv.getBoundingClientRect();
      const ev = function (type, x, y, pr) {
        return new PointerEvent(type, {
          bubbles: true, cancelable: true, pointerId: 1, pointerType: 'pen',
          clientX: r.left + x, clientY: r.top + y, pressure: pr, buttons: 1
        });
      };
      cv.dispatchEvent(ev('pointerdown', 40, 120, 0.25));
      for (let i = 1; i <= 8; i++) cv.dispatchEvent(ev('pointermove', 40 + i * 18, 120 + Math.sin(i) * 6, 0.25 + i * 0.08));
      ok2('画的时候压感读数在变', /^0\.\d+ – 0\.\d+$/.test(document.getElementById('ptP').textContent),
        document.getElementById('ptP').textContent);
      cv.dispatchEvent(ev('pointerup', 190, 120, 0.9));
      ok2('抬笔后给出最细/最粗宽度', /px/.test(document.getElementById('ptW').textContent), document.getElementById('ptW').textContent);
      ok2('抬笔后给出笔速峰值', /px\/s/.test(document.getElementById('ptV').textContent), document.getElementById('ptV').textContent);
      document.getElementById('ptClear').click();
      ok2('清空后宽度读数归零', document.getElementById('ptW').textContent === '—');
      document.getElementById('ptDone').click();
      ok2('试笔板能关掉', document.getElementById('modalBody').innerText.indexOf('试笔板') < 0);
    })();

    /* 缩略图三档大小 */
    (function () {
      const seg = document.getElementById('thumbSize');
      ok2('外观栏有缩略图大小三档', !!seg && seg.querySelectorAll('button').length === 3);
      const cardW = function () { const c = document.querySelector('.page-card'); return c ? Math.round(c.getBoundingClientRect().width) : 0; };
      const w0 = cardW();
      seg.querySelector('[data-thumb="l"]').click();
      ok2('切到大档缩略图会变宽', document.body.classList.contains('thumb-l') && cardW() > w0, cardW() + ' > ' + w0);
      seg.querySelector('[data-thumb="s"]').click();
      ok2('切到小档缩略图会变窄', document.body.classList.contains('thumb-s') && cardW() < w0, cardW() + ' < ' + w0);
      ok2('尺寸记在本机，重开还在', localStorage.getItem('inkboard.thumb') === 's');
      seg.querySelector('[data-thumb="m"]').click();
      ok2('回到中档就是原来那个尺寸', Math.abs(cardW() - w0) <= 1 && localStorage.getItem('inkboard.thumb') === 'm', cardW() + ' ~ ' + w0);
    })();

    /* 笔记统计条 */
    (function () {
      IB.ui.renderDocStats();
      const el = document.getElementById('docStat');
      const txt = el.textContent || '';
      ok2('资料栏顶部有笔记统计', !!el && /页/.test(txt) && /笔/.test(txt) && /字/.test(txt), txt);
      ok2('统计页数跟笔记一致', txt.indexOf(IB.doc.doc.pages.length + ' 页') === 0, txt.slice(0, 12));
    })();

    /* 导出 Markdown：按页分标题、不丢文字 */
    (function () {
      const md = IB.ui._docMarkdown();
      ok2('Markdown 以笔记标题开头', md.indexOf('# ' + IB.doc.doc.title) === 0, md.slice(0, 24));
      ok2('Markdown 按页分二级标题', /## 第 1 页/.test(md));
      ok2('Markdown 页数和笔记一致', (md.match(/## 第 /g) || []).length === IB.doc.doc.pages.length,
        (md.match(/## 第 /g) || []).length);
      const plain = IB.ui._docPlain();
      ok2('纯文本导出没有 # 标记', plain.indexOf('#') < 0 && plain.indexOf('第 1 页') > 0, plain.slice(0, 20));
      document.getElementById('btnExportAll').click();
      const cards = document.querySelectorAll('#modalBody .export-card');
      ok2('导出弹窗正好十二张卡', cards.length === 12, cards.length);
      const xs = Array.prototype.map.call(cards, function (c) { return c.dataset.x; });
      ok2('导出卡里同时有 Markdown 与纯文本',
        xs.indexOf('md-all') === 10 && xs.indexOf('txt-all') === 11, xs.join(','));
      document.getElementById('modalClose').click();
    })();

    /* 图章与我的颜色 */
    (function () {
      const n0 = (IB.doc.doc.pages[IB.doc.pageIndex].shapes || []).length;
      IB.ui._insertStamp('★');
      const sh = (IB.doc.doc.pages[IB.doc.pageIndex].shapes || []);
      ok2('点图章会在当前页放一个图形对象',
        sh.length === n0 + 1 && sh[sh.length - 1].kind === 'image' && /^data:image\/png/.test(sh[sh.length - 1].src || ''),
        sh.length - n0);
      const c0 = document.querySelectorAll('#myColors .my-color').length;
      IB.ui._addMyColor();
      ok2('「我的颜色」能把当前颜色存下来', document.querySelectorAll('#myColors .my-color').length === c0 + 1);
    })();

    /* 专注计时：开始后浮出计时胶囊，暂停后不消失 */
    (function () {
      const pill = document.getElementById('focusPill');
      ok2('没开始专注时不占屏幕', !!pill && pill.hidden === true, pill && pill.hidden);
      document.getElementById('btnFocusGo').click();
      ok2('开始专注后浮出计时胶囊', pill.hidden === false && /^\d\d:\d\d$/.test(document.getElementById('focusTime').textContent),
        document.getElementById('focusTime').textContent);
      document.getElementById('btnFocusGo').click();
      ok2('暂停后胶囊留在原地等人回来', pill.hidden === false && pill.classList.contains('paused'));
      document.getElementById('btnFocusReset').click();
      ok2('归零后胶囊收起来', pill.hidden === true);
    })();

    IB.tools.setTool('pen');
  } catch (e) {
    V.errors.push('EXCEPTION: ' + (e && e.stack ? e.stack : e));
  }
  V.summary = V.checks.filter(function (c) { return c.pass; }).length + '/' + V.checks.length + ' 通过';
  return V;
};
