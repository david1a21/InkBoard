/* scripts/pdftexttest.js —— PDF 文字层 / 链接的验收（--pdftexttest <file.pdf>）
 *
 * 验的是四件事：
 *   ① 文字铺出来了，而且是「真能选中」的 DOM，不是画上去的位图
 *   ② 链接注释被认出来：外链有 URL、内链有目标页
 *   ③ 点内部链接真的会跳页
 *   ④ 切回笔之后这层立刻放手，不挡着写字
 */
IB.__ptt = {};

(function () {
  'use strict';

  IB.__ptt.run = async function (b64) {
    const checks = [];
    const errors = [];
    function ok(name, cond, extra) {
      checks.push({ name: name, pass: !!cond, extra: extra });
      if (!cond) errors.push(name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : ''));
      return !!cond;
    }
    const wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

    const bytes = Uint8Array.from(atob(b64), function (c) { return c.charCodeAt(0); });
    const pages = await IB.pdf.open(bytes, null, { name: 'linktest' });
    ok('PDF 解析出 2 页', pages.length === 2, pages.length);
    IB.pdf.applyToDoc(pages, 'replace');
    await wait(260);

    IB.pdftext.mount();
    const layer = document.getElementById('pdfTextLayer');
    ok('文字层这个容器建起来了', !!layer);

    /* 打开之前：这层不该接事件，否则笔在 PDF 上写不了字 */
    ok('没切到手之前，文字层不挡笔', !!layer && !!layer.hidden && !IB.pdftext.isActive());

    IB.tools.setTool('hand');
    await wait(700);

    const n = IB.pdftext.count();
    ok('第 1 页的文字铺出来了（≥4 块）', n >= 4, n);
    const nLinks = IB.pdftext.links();
    ok('两个链接注释都认出来了', nLinks === 2, nLinks);

    const spans = Array.prototype.slice.call(document.querySelectorAll('#pdfTextLayer .pt-s'));
    if (!spans.length) {
      ok('至少有一个可选的文字块', false, { err: IB.pdftext.lastError && IB.pdftext.lastError(), n: n, hidden: layer.hidden });
      return { checks: checks, errors: errors, summary: checks.filter(function (c) { return c.pass; }).length + '/' + checks.length + ' 通过' };
    }
    const joined = spans.map(function (s) { return s.textContent; }).join(' ');
    ok('文字内容与 PDF 里一致', /Derivative/.test(joined) && /stationary point/.test(joined), joined.slice(0, 80));

    /* 真的选中一段：能选中就意味着 Ctrl+C 能复制 */
    const sel = window.getSelection();
    sel.removeAllRanges();
    const rg = document.createRange();
    rg.selectNodeContents(spans[0]);
    sel.addRange(rg);
    ok('能选中（可复制）', String(sel).length > 3 && String(sel) === spans[0].textContent, String(sel).slice(0, 40));
    sel.removeAllRanges();

    /* 链接位置：应当在页面范围之内，而不是跑到纸外面去 */
    const ls = Array.prototype.slice.call(document.querySelectorAll('#pdfTextLayer .pt-link'));
    const pg = IB.doc.doc.pages[0];
    const inside = ls.every(function (a) {
      const l = parseFloat(a.style.left), t = parseFloat(a.style.top);
      return l >= 0 && t >= 0 && l < pg.w && t < pg.h;
    });
    ok('链接热区落在纸内', inside, ls.map(function (a) { return a.style.left + ',' + a.style.top; }));

    const titles = ls.map(function (a) { return a.getAttribute('title') || ''; }).join('|');
    ok('外链标题是网址、内链标题是「跳到第 N 页」',
      /example\.com/.test(titles) && /跳到第 2 页/.test(titles), titles);

    /* 点内部链接 → 跳到第 2 页 */
    const inner = ls.filter(function (a) { return /跳到第/.test(a.getAttribute('title') || ''); })[0];
    ok('找到内部跳转那一个', !!inner);
    if (inner) {
      inner.click();
      await wait(260);
      ok('点一下真的跳到第 2 页', IB.doc.pageIndex === 1, IB.doc.pageIndex);
      await wait(500);
      ok('新页的文字层也铺出来了', IB.pdftext.count() >= 1, IB.pdftext.count());
    }

    /* 在 PDF 原文里找字：库里能搜到、点了能跳回去 */
    const found = await IB.pdftext.search('derivative', { limit: 10 });
    ok('PDF 原文能搜到「derivative」', found.length >= 1 && found[0].index === 0, found.map(function (f) { return f.index + ':' + f.text.slice(0, 18); }));
    if (found.length) {
      IB.doc.pageIndex = 1;
      IB.pdftext.flash(found[0]);
      await wait(320);
      ok('点搜索结果跳回这一行所在页', IB.doc.pageIndex === 0, IB.doc.pageIndex);
      ok('命中行亮了一下', !!document.querySelector('#pdfTextLayer .pt-flash'));
    }

    /* 双页并排：同屏两页都得能选字，不能只有「当前页」是活的 */
    IB.doc.pageIndex = 0;
    IB.render.setCols(2);
    IB.render.fitPage(0);
    await wait(700);
    ok('双页时两页都铺了文字层', IB.pdftext.pages().join(',') === '0,1', IB.pdftext.pages());
    ok('两页各自的字都在（≥6 块）', IB.pdftext.count() >= 6, IB.pdftext.count());
    const blocks = Array.prototype.slice.call(document.querySelectorAll('#pdfTextLayer .pt-page'));
    ok('两页各有一个容器', blocks.length === 2, blocks.length);
    const leftX = parseFloat(blocks[0].style.left), rightX = parseFloat(blocks[1].style.left);
    ok('右页的容器排在右边', rightX > leftX, { left: leftX, right: rightX });

    IB.render.setCols(1);
    await wait(300);

    /* 切回笔：这层要立刻放手 */
    IB.tools.setTool('pen');
    await wait(120);
    ok('切回笔后文字层收起', !IB.pdftext.isActive() && layer.hidden);

    return { checks: checks, errors: errors, summary: checks.filter(function (c) { return c.pass; }).length + '/' + checks.length + ' 通过' };
  };
})();