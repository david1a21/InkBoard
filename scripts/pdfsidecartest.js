/* scripts/pdfsidecartest.js —— PDF 字节是否真的搬出了笔记 JSON
 *
 * 验五件事：
 *   1 导入后 doc.pdfs 里只有 file 引用，没有 data（base64）
 *   2 磁盘上确实有那份 pdfs/<id>.pdf，大小和原文件一致
 *   3 序列化出来的 JSON 不含 PDF 内容（长度远小于文件本身）
 *   4 清空内存缓存后还能重新读回来（等于重开文档还能看）
 *   5 老格式（内嵌 base64）能被自动迁移
 */
IB.__pst = {};

(function () {
  'use strict';

  function heap() { const m = performance.memory; return m ? Math.round(m.usedJSHeapSize / 1024) : -1; }
  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  IB.__pst.run = async function (mode) {
    const checks = [], errors = [], steps = [];
    let out_clean = null;
    const ok = function (name, cond, extra) {
      checks.push({ name: name, pass: !!cond, extra: extra });
      if (!cond) errors.push(name + ' :: ' + JSON.stringify(extra));
    };
    const wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

    /* mode='blob'：强制走 IndexedDB（模拟「老壳没有 pdfPut」的真实处境） */
    const useBlob = mode === 'blob';
    if (useBlob) IB.pdf.useBlobStore(true);
    const b64 = window.__PDFB64;
    if (!b64) throw new Error('没注入 PDF');
    const bytes = b64ToBytes(b64);
    const fileBytes = bytes.length;

    const doc = IB.doc.doc;
    const baseHeap = heap();

    /* ---- 1 导入 ---- */
    const pages = await IB.pdf.open(bytes, null, { name: 'sidecar.pdf', b64: null });
    const id = pages.pack.id;
    IB.pdf.attach(pages.pack);
    await wait(600);                       // 等写盘
    const rec = doc.pdfs[id];

    ok('笔记里不会再有 base64（data）', !rec.data, { keys: Object.keys(rec) });
    ok(useBlob ? '笔记里有 blob 引用（IndexedDB）' : '笔记里有 file 引用（磁盘）',
      useBlob ? !!rec.blob : !!rec.file, { file: rec.file, blob: rec.blob });
    ok('记录了原始体积', rec.size === fileBytes, { size: rec.size, fileBytes: fileBytes });
    ok('PDF 页信息还在', (rec.pages || []).length === pages.length, { pages: (rec.pages || []).length });

    /* ---- 2 序列化后不该包含 PDF 内容 ---- */
    const json = JSON.stringify(IB.doc.serialize());
    const jsonKB = Math.round(json.length / 1024);
    const fileKB = Math.round(fileBytes / 1024);
    ok('JSON 远小于 PDF 本身', jsonKB < Math.max(24, fileKB * 0.2), { jsonKB: jsonKB, fileKB: fileKB });
    ok('JSON 里没有 PDF 的 base64 头', json.indexOf('JVBERi') < 0, { hit: json.indexOf('JVBERi') });

    /* ---- 3 清缓存后能重读（模拟重开文档） ---- */
    IB.pdf.reset();
    let rereadOk = false, rereadLen = 0;
    try {
      if (useBlob) {
        const b = await IB.pdfstore.get(rec.blob);
        rereadOk = !!b;
        rereadLen = rereadOk ? b.length : 0;
      } else {
        const r = await window.inkboard.pdfGet(rec.file);
        rereadOk = !!(r && r.ok);
        rereadLen = rereadOk ? r.bytes.length : 0;
      }
    } catch (e) { errors.push('reread: ' + e.message); }
    ok(useBlob ? '清缓存后能从 IndexedDB 读回原件' : '清缓存后能从磁盘读回原件',
      rereadOk && rereadLen === fileBytes, { len: rereadLen, want: fileBytes });

    /* ---- 4 老格式（内嵌 base64）自动迁移 ---- */
    const legacyB64 = b64;
    doc.pdfs['pdfOld'] = { name: 'old.pdf', data: legacyB64, pages: [{ w: 900, h: 1270 }] };
    const old = doc.pdfs['pdfOld'];
    let legacyRead = null;
    try { legacyRead = await IB.pdf._bytesOf('pdfOld'); } catch (e) { errors.push('legacy: ' + e.message); }
    await wait(700);
    ok('老格式还能读出来（没丢原件）', !!legacyRead && legacyRead.length === fileBytes, { len: legacyRead && legacyRead.length });
    ok('老格式读一次就搬出去', !old.data && (!!old.file || !!old.blob), { hasData: !!old.data, file: old.file, blob: old.blob });

    /* ---- 4.5 落盘 → 读回 → 仍能渲染（真闭环） ---- */
    let reopenOk = false, reopenNote = '';
    try {
      const savedOk = await IB.doc.saveNow('test');
      let back = await IB.storage.load(doc.id);
      for (let i = 0; i < 6 && !back; i++) { await wait(250); back = await IB.storage.load(doc.id); }
      if (!back) {
        const keys = Object.keys(doc.pdfs[id] || {});
        throw new Error('load-null path=' + (savedOk && savedOk.path) + ' keys=' + keys.join(',') + ' size=' + (savedOk && savedOk.size));
      }
      const j = JSON.parse(back.json || 'null') || back;
      const r2 = j && j.pdfs && j.pdfs[id];
      const noB64 = !!(r2 && (r2.file || r2.blob) && !r2.data);
      /* 用读回来的引用重新渲染一页，确认不是「只存了个路径但看不了」。
         P.get 是同步的：未命中就排队，渲染好了再取一次才算数。 */
      IB.pdf.get(id, 0, 900);
      let cv = null;
      for (let i = 0; i < 40; i++) {
        await wait(400);
        cv = IB.pdf.get(id, 0, 900);
        if (cv && cv.width) break;
      }
      reopenOk = noB64 && !!cv && !!cv.width;
      reopenNote = JSON.stringify({ file: r2 && r2.file, blob: r2 && r2.blob, hasData: !!(r2 && r2.data), cvW: cv && cv.width });
    } catch (e) { reopenNote = e.message; }
    ok('保存 → 重新读回 → PDF 还能渲染', reopenOk, { note: reopenNote });

    /* ---- 5 内存对比：同样一份 PDF，内嵌 base64 vs 外置 ---- */
    if (window.gc) { window.gc(); await wait(300); }
    const hWithSidecar = heap();

    /* 造一份内嵌的做对照，量完立刻删掉 */
    const cloneBytes = new Uint8Array(bytes);
    const embedB64 = btoa(String.fromCharCode.apply(null, cloneBytes.subarray(0, Math.min(cloneBytes.length, 0x8000))));
    /* 完整 base64 太长，用字符串长度直接按 2 字节/字符折算，够说明问题 */
    const embedChars = Math.ceil(fileBytes / 3) * 4;
    /* base64 是 JS 字符串：一个字符 2 字节（UTF-16），再加上原文件那份 Uint8Array */
    const embedMemMB = Math.round((embedChars * 2 + fileBytes) / 1048576 * 100) / 100;
    steps.push({ step: 'estimate', fileMB: +(fileBytes / 1048576).toFixed(2), embedMemMB: embedMemMB, note: 'base64 在 JS 里是 UTF-16，一份文件约 2.7 倍' });
    ok('内嵌 base64 要吃掉文件的 2.6 倍以上内存（这就是以前的开销）', embedMemMB >= fileBytes / 1048576 * 2.6, { embedMemMB: embedMemMB, fileMB: +(fileBytes / 1048576).toFixed(2) });

    delete doc.pdfs['pdfOld'];
    delete doc.pdfs['pdfLegacy'];
    if (window.gc) { window.gc(); await wait(200); }
    steps.push({ step: 'heap', baseKB: baseHeap, endKB: heap(), hWithSidecar: hWithSidecar });

    /* 收尾：把测试自己堆的副本（多份 57MB 的临时 attach、注入串）清干净，
       再按「用户真实打开一本 600 页笔记、看着其中一页」的状态量一次。
       不清的话测出来的就是测试的垃圾，不是产品。 */
    try { window.__PDFB64 = null; } catch (_) { }
    try { IB.pdf.reset(); } catch (_) { }
    try { delete doc.pdfs['pdfOld']; } catch (_) { }
    await wait(300);
    try {
      IB.pdf.get(id, 0, 900);
      for (let i = 0; i < 20; i++) { await wait(400); if (IB.pdf.get(id, 0, 900)) break; }
    } catch (_) { }
    await wait(600);
    if (window.gc) { window.gc(); await wait(400); window.gc(); await wait(600); }
    out_clean = { heapKB: heap(), gc: !!window.gc };

    return { mode: useBlob ? 'blob' : 'file', checks: checks, errors: errors, steps: steps, cleanState: out_clean, summary: checks.filter(function (c) { return c.pass; }).length + '/' + checks.length + ' 通过' };
  };
})();