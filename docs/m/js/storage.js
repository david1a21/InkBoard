/* InkBoard - storage.js
 * 存储抽象：Electron 内走主进程（原子写入 + 历史备份），浏览器里降级到 localStorage。
 */
window.IB = window.IB || {};
(function (IB) {
  'use strict';
  const U = IB.util;
  const LS_KEY = 'inkboard.docs.';
  const S = (IB.storage = { native: !!window.inkboard });

  S.info = async function () {
    if (S.native) return window.inkboard.info();
    return { platform: 'web', version: '1.0.0', dataDir: 'localStorage' };
  };

  S.save = async function (data) {
    /* 主进程那条路不用先在渲染进程里转一遍 JSON：IPC 本来就会把对象结构化克隆过去，
       之前这里多做的 JSON.parse(JSON.stringify(data)) 在大文档上净亏十几毫秒。 */
    if (S.native) {
      let res;
      if (window.inkboard.saveJson) {
        /* 自己转一次字符串再交出去：跨进程传字符串比传整棵对象快得多，
           主进程那边也不用再 stringify 一遍 */
        const json = JSON.stringify(data);
        const meta = {
          id: data.id,
          title: data.title || '',
          updatedAt: data.updatedAt || Date.now(),
          pages: (data.pages || []).length
        };
        res = await window.inkboard.saveJson(meta, json);
      } else {
        res = await window.inkboard.save(data);
      }
      S.lastPath = res.path;
      S.lastBackup = res.backup;
      return res;
    }
    const json = JSON.stringify(data);
    localStorage.setItem(LS_KEY + data.id, json);
    // 浏览器里也留一份历史备份
    try {
      const key = LS_KEY + 'backups.' + data.id;
      const arr = JSON.parse(localStorage.getItem(key) || '[]');
      arr.unshift({ at: Date.now(), json: json });
      localStorage.setItem(key, JSON.stringify(arr.slice(0, 10)));
    } catch (_) { }
    return { path: 'localStorage', size: json.length, at: Date.now() };
  };

  S.list = async function () {
    if (S.native) return window.inkboard.list();
    const out = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(LS_KEY) && !k.includes('backups.')) {
        try {
          const d = JSON.parse(localStorage.getItem(k));
          out.push({ id: d.id, title: d.title, updatedAt: d.updatedAt, size: localStorage.getItem(k).length, pages: (d.pages || []).length });
        } catch (_) { }
      }
    }
    return out.sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); });
  };

  S.load = async function (id) {
    if (S.native) return window.inkboard.load(id);
    const txt = localStorage.getItem(LS_KEY + id);
    return txt ? JSON.parse(txt) : null;
  };

  S.remove = async function (id) {
    if (S.native) return window.inkboard.remove(id);
    localStorage.removeItem(LS_KEY + id);
    return true;
  };

  S.backups = async function (id) {
    if (S.native) return window.inkboard.backups(id);
    const arr = JSON.parse(localStorage.getItem(LS_KEY + 'backups.' + id) || '[]');
    return arr.map(function (b, i) { return { name: '第 ' + (i + 1) + ' 份', at: b.at, size: b.json.length, inline: b.json }; });
  };

  S.restore = async function (ref) {
    if (S.native) return window.inkboard.restore(ref);
    return JSON.parse(ref);
  };

  S.exportFile = function (text, name) {
    if (S.native) return window.inkboard.exportFile({ data: text, suggestedName: name });
    const blob = new Blob([text], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
    return Promise.resolve({ canceled: false });
  };

  S.openFile = async function () {
    if (S.native) return window.inkboard.openFile({});
    return new Promise(function (resolve) {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.inkboard,.json';
      input.onchange = function () {
        const f = input.files[0];
        const fr = new FileReader();
        fr.onload = function () {
          const b64 = String(fr.result).split(',')[1] || '';
          resolve({ canceled: false, name: f.name, data: b64 });
        };
        fr.readAsDataURL(f);
      };
      input.click();
    });
  };

  S.saveImage = function (dataUrl, name) {
    if (S.native) return window.inkboard.saveImage({ dataUrl: dataUrl, name: name });
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = name || 'page.png';
    a.click();
    return Promise.resolve({ canceled: false });
  };

  /* 保存二进制（PDF 等）：native 走主进程另存为 */
  S.saveBytes = function (payload) {
    if (S.native) return window.inkboard.saveBytes(payload);
    const a = document.createElement('a');
    a.href = 'data:application/octet-stream;base64,' + payload.b64;
    a.download = payload.name || 'export.pdf';
    a.click();
    return Promise.resolve({ canceled: false, path: a.download });
  };

  /* 选一个文件夹（批量导出用）；浏览器里不支持 */
  S.chooseDir = function () {
    if (S.native) return window.inkboard.chooseDir();
    return Promise.resolve({ canceled: true, web: true });
  };

  /* 往指定文件夹写一个文件 */
  S.writeInto = function (payload) {
    if (S.native) return window.inkboard.writeInto(payload);
    S.saveBytes({ b64: payload.b64, name: payload.name });
    return Promise.resolve({ ok: true });
  };

  S.b64ToBytes = function (b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  };
})(window.IB);