/* InkBoard Mobile - idb.js
 * 手机上 localStorage 只有 5MB 左右，一本写满的笔记很容易超。
 * 这里用 IndexedDB 接管 IB.storage 的四个核心方法，桌面端的 doc.js 不用改。
 */
(function (IB) {
  'use strict';
  const S = IB.storage;
  const DB = 'inkboard-mobile';
  const STORE = 'docs';
  let dbp = null;

  function open() {
    if (dbp) return dbp;
    dbp = new Promise(function (resolve, reject) {
      let req;
      try { req = indexedDB.open(DB, 1); } catch (e) { reject(e); return; }
      req.onupgradeneeded = function () {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          const st = db.createObjectStore(STORE, { keyPath: 'id' });
          st.createIndex('updatedAt', 'updatedAt');
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
    return dbp;
  }

  function tx(mode) {
    return open().then(function (db) {
      return db.transaction(STORE, mode).objectStore(STORE);
    });
  }

  function wrap(req) {
    return new Promise(function (resolve, reject) {
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }

  const IDB = (IB.idb = {});

  IDB.ready = open;

  S.idbSave = async function (data) {
    const st = await tx('readwrite');
    await wrap(st.put({
      id: String(data.id),
      title: data.title || '未命名笔记',
      updatedAt: data.updatedAt || Date.now(),
      pages: (data.pages || []).length,
      json: JSON.stringify(data)
    }));
    return { path: 'indexeddb', size: 0, at: Date.now() };
  };

  S.idbList = async function () {
    const st = await tx('readonly');
    const all = await wrap(st.getAll());
    return all.map(function (r) {
      return { id: r.id, title: r.title, updatedAt: r.updatedAt, pages: r.pages, size: (r.json || '').length };
    }).sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); });
  };

  S.idbLoad = async function (id) {
    const st = await tx('readonly');
    const r = await wrap(st.get(String(id)));
    if (!r) return null;
    try { return JSON.parse(r.json); } catch (_) { return null; }
  };

  S.idbRemove = async function (id) {
    const st = await tx('readwrite');
    await wrap(st.delete(String(id)));
    return true;
  };

  /* 把 doc.js 用到的存储接口整体换到 IndexedDB（浏览器/原生壳都适用） */
  S.useIndexedDB = function () {
    S.backend = 'indexeddb';
    S.save = S.idbSave;
    S.list = S.idbList;
    S.load = S.idbLoad;
    S.remove = S.idbRemove;
    S.backups = async function () { return []; };
    S.restore = async function (ref) { return ref; };
  };
})(window.IB);