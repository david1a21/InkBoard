/* scripts/memtest2.js —— 真实使用场景下的内存占用
 *
 * 和 memtest.js 的区别：那个只量「一堆笔迹点占多少 JS 堆」，
 * 这个模拟一个人真的在用一个装满 PDF 的笔记本：
 *   导入多份 PDF -> 翻页 -> 缩放 -> 平移 -> 在 PDF 页上写字 -> 清掉 -> 保存
 * 然后连跑十几轮同样的动作，看堆是不是一路往上爬（泄漏）。
 */
/* 跑法（仅开发用）：主进程临时加一个 --memtest2 分支，
 * 把 /tmp/p1~p3.pdf 读成 base64 塞进 window.__PDFS，再 executeJavaScript 调 IB.__mt2.run()。
 * 分支不进仓库——main.js 属于壳，改了会逼用户重装。 */
IB.__mt2 = {};

(function () {
  'use strict';

  const wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  function kb() {
    const m = performance.memory;
    return m ? Math.round(m.usedJSHeapSize / 1024) : -1;
  }
  async function settle() {
    if (window.gc) { window.gc(); await wait(240); window.gc(); await wait(160); }
    else await wait(200);
  }

  IB.__mt2.run = async function (files) {
    const out = { steps: [], errors: [], notes: {} };
    const doc = IB.doc.doc;
    const layer = doc.layers[0].id;
    let last = 0;

    async function mark(name, extra) {
      await settle();
      const h = kb();
      const row = { step: name, heapKb: h, deltaKb: h - last, t: Math.round(performance.now()) };
      if (extra) Object.keys(extra).forEach(function (k) { row[k] = extra[k]; });
      out.steps.push(row);
      last = h;
      return h;
    }

    try {
      await wait(300);
      await mark('baseline', { pages: doc.pages.length });

      /* ---------- 1. 导入三份 PDF ---------- */
      const packs = [];
      window.__PDFS = window.__PDFS || {};
      for (let i = 0; i < files.length; i++) {
        const t0 = performance.now();
        const b64 = window.__PDFS[files[i].name];
        window.__PDFS[files[i].name] = null;   // 解码完立刻放开，别让 base64 字符串赖在堆里
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let q = 0; q < bin.length; q++) bytes[q] = bin.charCodeAt(q);
        const pages = await IB.pdf.open(bytes, null, { name: files[i].name });
        if (pages.pack) IB.pdf.attach(pages.pack);
        packs.push({ name: files[i].name, bytes: bytes.length, pages: pages.length, packId: pages.pack && pages.pack.id, ms: Math.round(performance.now() - t0) });
        await wait(120);
      }
      out.notes.packs = packs;
      await mark('pdf-opened', { totalBytes: packs.reduce(function (a, p) { return a + p.bytes; }, 0) });

      /* ---------- 2. 把 PDF 页铺到画布上 ---------- */
      const ids = Object.keys(doc.pdfs || {});
      out.notes.pdfRecords = ids.map(function (id) {
        const r = doc.pdfs[id];
        return { id: id, pages: (r.pages || []).length, hasData: !!r.data, hasFile: !!r.file, hasBlob: !!r.blob, missing: !!r.missing };
      });
      let placed = 0;
      for (let k = 0; k < ids.length; k++) {
        const rec = doc.pdfs[ids[k]];
        const n = Math.min(6, (rec.pages || []).length);
        for (let j = 0; j < n; j++) {
          IB.doc.addPage(null, { fresh: true });
          const idx = doc.pages.length - 1;
          const pg = rec.pages[j] || { w: 595, h: 842 };
          const W = Math.min((doc.pages[idx].w || 900) - 80, 820);
          const H = Math.round(W * (pg.h || 842) / (pg.w || 595));
          IB.shapes.addPdfPage(idx, 40 + W / 2, 60 + H / 2, ids[k], j + 1, W, H);
          placed++;
          await wait(20);
        }
      }
      out.notes.placedPages = placed;
      await mark('pdf-placed', { docPages: doc.pages.length });

      /* ---------- 3. 真的把每一页画出来 ---------- */
      const pdfPages = [];
      for (let i = 0; i < doc.pages.length; i++) {
        const sh = (doc.pages[i].shapes || []).filter(function (s) { return s.pdf; });
        if (sh.length) pdfPages.push(i);
      }
      out.notes.pdfPageIdx = pdfPages.slice(0, 4);
      for (let i = 0; i < pdfPages.length; i++) {
        IB.doc.pageIndex = pdfPages[i];
        IB.render.fitPage(pdfPages[i]);
        await wait(150);
      }
      await mark('pdf-rendered', { rendered: pdfPages.length });

      /* ---------- 4. 翻页来回扫 ---------- */
      for (let r = 0; r < 2; r++) {
        for (let i = 0; i < pdfPages.length; i++) {
          IB.doc.pageIndex = pdfPages[i];
          IB.render.fitPage(pdfPages[i]);
          await wait(90);
        }
      }
      await mark('paged-around');

      /* ---------- 5. 缩放 ---------- */
      IB.doc.pageIndex = pdfPages[0] || 0;
      IB.render.fitPage(IB.doc.pageIndex);
      const center = { x: IB.render.cssW / 2, y: IB.render.cssH / 2 };
      for (let i = 0; i < 10; i++) {
        IB.render.zoomAt(center.x, center.y, 1.35, true);
        await wait(70);
      }
      for (let i = 0; i < 10; i++) {
        IB.render.zoomAt(center.x, center.y, 1 / 1.35, true);
        await wait(70);
      }
      await mark('zoomed');

      /* ---------- 6. 平移 ---------- */
      for (let i = 0; i < 60; i++) {
        IB.render.panBy((i % 2 ? 1 : -1) * 24, (i % 3 ? 1 : -1) * 12);
        await wait(16);
      }
      await mark('panned');

      /* ---------- 7. 在 PDF 页上写字 ---------- */
      const target = pdfPages[0] || 0;
      const tp = doc.pages[target];
      if (!tp.ink[layer]) tp.ink[layer] = [];
      const inkArr = tp.ink[layer];
      const INK_BASE = inkArr.length;
      for (let s = 0; s < 300; s++) {
        const pts = [];
        for (let i = 0; i < 80; i++) {
          pts.push({ x: 80 + (i % 40) * 8 + s * 0.3, y: 120 + Math.floor(i / 40) * 12 + s * 0.5, p: 0.4 + (i % 5) * 0.1, t: i * 7 });
        }
        inkArr.push({ id: 'mt2' + s, brush: 'pen', color: '#20242C', size: 3, points: pts });
      }
      IB.doc.touch();
      IB.render.invalidate();
      await wait(500);
      await mark('written', { strokes: 300, points: 300 * 80 });

      /* ---------- 8. 清掉这批字 ---------- */
      inkArr.length = INK_BASE;
      IB.doc.touch();
      IB.render.invalidate();
      await wait(350);
      await mark('cleared');

      /* ---------- 9. 落盘 ---------- */
      const t0 = performance.now();
      const data = IB.doc.serialize();
      const json = JSON.stringify(data);
      out.notes.saveMs = Math.round(performance.now() - t0);
      out.notes.saveJsonKb = Math.round(json.length / 1024);
      await mark('serialized', { jsonKb: out.notes.saveJsonKb });

      /* ---------- 10. 泄漏循环：同样的动作反复来 ---------- */
      const rounds = [];
      for (let r = 0; r < 12; r++) {
        IB.doc.pageIndex = pdfPages[r % pdfPages.length] || 0;
        IB.render.fitPage(IB.doc.pageIndex);
        await wait(45);
        IB.render.zoomAt(center.x, center.y, 1.2, true);
        await wait(45);
        IB.render.zoomAt(center.x, center.y, 1 / 1.2, true);
        await wait(45);
        IB.render.panBy(30, 18);
        await wait(30);
        const p = doc.pages[pdfPages[r % Math.max(1, pdfPages.length)] || 0];
        if (p && p.ink[layer]) {
          const keep = p.ink[layer].length;
          for (let s = 0; s < 40; s++) {
            const pts = [];
            for (let i = 0; i < 40; i++) pts.push({ x: 50 + i * 4, y: 80 + s * 3, p: 0.5, t: i * 6 });
            p.ink[layer].push({ id: 'lp' + r + '_' + s, brush: 'pen', color: '#20242C', size: 2, points: pts });
          }
          IB.render.invalidate();
          await wait(90);
          p.ink[layer].length = keep;
          IB.render.invalidate();
        }
        await wait(60);
        await settle();
        rounds.push({ round: r + 1, heapKb: kb() });
      }
      out.notes.leakRounds = rounds;
      const firstR = rounds[0].heapKb, lastR = rounds[rounds.length - 1].heapKb;
      out.notes.leakGrowthKb = lastR - firstR;

      await mark('leak-loop-done');

      /* ---------- 判定 ---------- */
      const base0 = out.steps[0].heapKb;
      const afterPdf = out.steps.find(function (s) { return s.step === 'pdf-opened'; });
      out.checks = [];
      out.checks.push({
        name: 'PDF 原件没有以 base64 常驻内存',
        pass: out.notes.pdfRecords.every(function (r) { return !r.hasData; }),
        extra: out.notes.pdfRecords
      });
      out.checks.push({
        name: '十二轮重复动作后内存基本不涨（< 6MB）',
        pass: out.notes.leakGrowthKb < 6 * 1024,
        extra: { growthKb: out.notes.leakGrowthKb, rounds: rounds.length }
      });
      out.checks.push({
        name: '打开三份 PDF 只占住小头（< 12MB JS 堆）',
        pass: (afterPdf ? afterPdf.deltaKb : 0) < 12 * 1024,
        extra: { deltaKb: afterPdf ? afterPdf.deltaKb : -1 }
      });
      out.summary = out.checks.filter(function (c) { return c.pass; }).length + '/' + out.checks.length + ' 通过';
      return out;
    } catch (e) {
      out.errors.push(e && (e.stack || e.message) || String(e));
      return out;
    }
  };
})();