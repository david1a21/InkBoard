/* InkBoard - pdfstore.js
 *
 * PDF 原始字节放在浏览器的 IndexedDB 里（存 Blob，二进制，不是 base64）。
 *
 * 为什么要这一层：
 *   桌面端更愿意把原件存成 pdfs/<id>.pdf 文件（用户看得见、能备份），
 *   但那需要 preload 暴露新接口——而 preload 属于「壳」，热更新覆盖不到。
 *   IndexedDB 完全跑在渲染进程里，不需要任何 IPC，所以老版本壳也能用：
 *   热更下来的代码立刻就生效，不用重新装一次安装包。
 *
 * 存 Blob 而不是字符串：Blob 由 Chromium 管磁盘，不占 JS 堆，
 * 一份 57MB 的 PDF 不会变成 154MB 的 UTF-16 字符串。
 */
window.IB = window.IB || {};
(function (IB) {
  'use strict';

  const DB = 'inkboard.pdfs';
  const VER = 1;
  const STORE = 'blobs';
  let dbp = null;

  const P = (IB.pdfstore = {});

  P.ok = function () {
    try { return !!window.indexedDB; } catch (_) { return false; }
  };

  function open() {
    if (dbp) return dbp;
    dbp = new Promise(function (res, rej) {
      if (!P.ok()) { rej(new Error('no-idb')); return; }
      let req;
      try { req = indexedDB.open(DB, VER); } catch (e) { rej(e); return; }
      req.onupgradeneeded = function () {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      req.onsuccess = function () { res(req.result); };
      req.onerror = function () { rej(req.error || new Error('idb-open')); };
      req.onblocked = function () { rej(new Error('idb-blocked')); };
    });
    /* 打开失败别把失败的 Promise 永久缓存住，下次还应该能重试 */
    dbp.catch(function () { dbp = null; });
    return dbp;
  }

  function run(mode, fn) {
    return open().then(function (db) {
      return new Promise(function (res, rej) {
        let t;
        try { t = db.transaction(STORE, mode); } catch (e) { rej(e); return; }
        let req = null;
        try { req = fn(t.objectStore(STORE)); } catch (e) { rej(e); return; }
        t.oncomplete = function () { res(req ? req.result : undefined); };
        t.onerror = function () { rej(t.error || new Error('idb-tx')); };
        t.onabort = function () { rej(t.error || new Error('idb-abort')); };
      });
    });
  }

  /* 存：bytes 是 Uint8Array，转 Blob 交给浏览器管磁盘 */
  P.put = function (key, bytes) {
    if (!key) return Promise.reject(new Error('no-key'));
    const blob = new Blob([bytes], { type: 'application/pdf' });
    return run('readwrite', function (st) { return st.put(blob, key); }).then(function () {
      return { key: key, size: bytes.length };
    });
  };

  /* 取：返回 Uint8Array（没有就 null） */
  P.get = function (key) {
    if (!key) return Promise.resolve(null);
    return run('readonly', function (st) { return st.get(key); }).then(function (blob) {
      if (!blob) return null;
      if (blob.arrayBuffer) return blob.arrayBuffer().then(function (buf) { return new Uint8Array(buf); });
      /* 老浏览器没有 Blob.arrayBuffer：退回 FileReader */
      return new Promise(function (res, rej) {
        const fr = new FileReader();
        fr.onload = function () { res(new Uint8Array(fr.result)); };
        fr.onerror = function () { rej(fr.error); };
        fr.readAsArrayBuffer(blob);
      });
    });
  };

  P.has = function (key) {
    return run('readonly', function (st) { return st.count(key); }).then(function (n) { return n > 0; });
  };

  P.del = function (key) {
    return run('readwrite', function (st) { return st.delete(key); }).then(function () { return true; });
  };

  P.list = function () {
    return run('readonly', function (st) {
      const out = [];
      const req = st.openCursor();
      req.onsuccess = function () {
        const c = req.result;
        if (!c) return out;
        out.push({ key: c.key, size: c.value && c.value.size || 0 });
        c.continue();
      };
      return { get result() { return out; } };
    }).then(function (arr) { return arr || []; });
  };

  /* 整体占用（设置里显示「PDF 缓存占多少」用） */
  P.usage = function () {
    return P.list().then(function (arr) {
      let n = 0;
      arr.forEach(function (x) { n += x.size || 0; });
      return { count: arr.length, bytes: n };
    });
  };
})(window.IB);