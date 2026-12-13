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
        /* 调用方（doc.saveNow）通常已经把字符串转好了，这里直接用；
           没有就自己转一次：跨进程传字符串比传整棵对象快得多。 */
        const json = data.__json || JSON.stringify(data);
        const meta = {
          id: data.id,
          title: data.title || '',
          updatedAt: data.updatedAt || Date.now(),
          pages: data.pageCount != null ? data.pageCount : (data.pages || []).length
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
    /* 浏览器模式下备份也在这台机器的 localStorage 里，
       主档删了备份还留着，等于「删了还占着地方」，一起清掉 */
    try { localStorage.removeItem(LS_KEY + 'backups.' + id); } catch (_) { }
    return true;
  };

  /* 备份清单：一律返回「数组 + 挂在数组上的 total/count/dir」，
     老版本安装包只回一个数组，这里做兼容。 */
  S.backups = async function (id) {
    if (S.native) {
      const r = await window.inkboard.backups(id);
      if (Array.isArray(r)) {
        const t = r.reduce(function (n, b) { return n + (b.size || 0); }, 0);
        r.total = t; r.count = r.length; r.dir = '';
        return r;
      }
      const items = (r && r.items) || [];
      items.total = (r && r.total) || 0;
      items.count = (r && r.count) || items.length;
      items.dir = (r && r.dir) || '';
      return items;
    }
    const arr = JSON.parse(localStorage.getItem(LS_KEY + 'backups.' + id) || '[]');
    const out = arr.map(function (b, i) { return { name: '第 ' + (i + 1) + ' 份', at: b.at, size: b.json.length, inline: b.json }; });
    out.total = out.reduce(function (n, b) { return n + b.size; }, 0);
    out.count = out.length;
    out.dir = 'localStorage';
    return out;
  };

  /* 主进程版本够新才有这两个动作：老安装包里没有，界面上就不显示那个按钮 */
  S.canPruneBackups = function () { return !!(S.native && window.inkboard.backupsTrim); };

  S.backupsTrim = async function (id, keep) {
    if (S.canPruneBackups()) return window.inkboard.backupsTrim(id, keep);
    if (!S.native) {
      const key = LS_KEY + 'backups.' + id;
      const arr = JSON.parse(localStorage.getItem(key) || '[]');
      localStorage.setItem(key, JSON.stringify(arr.slice(0, Math.max(1, keep || 10))));
      return { count: Math.min(arr.length, keep || 10), total: 0 };
    }
    return null;
  };

  S.backupsPurge = async function (id) {
    if (S.native && window.inkboard.backupsPurge) return window.inkboard.backupsPurge(id);
    if (!S.native) { localStorage.removeItem(LS_KEY + 'backups.' + id); return { count: 0, total: 0 }; }
    return null;
  };

  S.reveal = function (id) {
    if (S.native && window.inkboard.reveal) return window.inkboard.reveal(id);
    return Promise.resolve(false);
  };

  S.revealBackups = function (id) {
    if (S.native && window.inkboard.revealBackups) return window.inkboard.revealBackups(id);
    return Promise.resolve('');
  };

  S.restore = async function (ref) {
    if (S.native) return window.inkboard.restore(ref);
    return JSON.parse(ref);
  };

  S.exportFile = async function (text, name) {
    if (S.isMobileNative()) {
      const bytes = new TextEncoder().encode(String(text));
      const r = await S.saveMobile({ name: name, b64: S.bytesToB64(bytes) });
      if (r && r.ok) return { canceled: false, path: r.uri, mobile: true };
      if (r && !r.ok) throw new Error('保存失败：' + r.error);
    }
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

  /* ---------------- 手机端（Capacitor）保存 ----------------
     手机上没有「另存为」对话框：先写进 App 缓存目录，再交给系统分享面板，
     用户能存到「文件」、发到微信、或者直接扔相册。
     没有装 Filesystem 插件（老版本壳）时返回 null，外层退回原来的 a[download]。 */
  S.isMobileNative = function () {
    try {
      const C = window.Capacitor;
      return !!(C && typeof C.isNativePlatform === 'function' && C.isNativePlatform());
    } catch (_) { return false; }
  };

  function mobilePlugins() {
    if (!S.isMobileNative()) return null;
    const C = window.Capacitor;
    const FS = C.Plugins && C.Plugins.Filesystem;
    if (!FS) return null;
    return { FS: FS, SH: (C.Plugins && C.Plugins.Share) || null };
  }
  S.hasMobileExport = function () { return !!mobilePlugins(); };

  S.saveMobile = async function (payload) {
    const p = mobilePlugins();
    if (!p) return null;
    const name = payload.name || 'inkboard-export';
    try {
      const w = await p.FS.writeFile({
        path: name,
        data: payload.b64 || '',
        directory: 'CACHE',
        recursive: true
      });
      if (p.SH && w && w.uri) {
        await p.SH.share({ title: name, url: w.uri, dialogTitle: '保存或分享' });
        return { ok: true, uri: w.uri, shared: true };
      }
      return { ok: true, uri: (w && w.uri) || '', shared: false };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  };

  S.saveImage = async function (dataUrl, name) {
    if (S.isMobileNative()) {
      /* 手机上没有「另存为」，也不一定有分享插件。最稳的是把图摆出来让用户长按
         存进相册——这是 WebView 的系统行为，任何 Android/iOS 版本都认。
         UI 层注册了这个回调；万一没有，再退回插件分享。 */
      if (typeof S.onMobileImage === 'function') {
        S.onMobileImage(dataUrl, name || 'page.png');
        return { canceled: false, mobile: true, viaLongPress: true };
      }
      const r = await S.saveMobile({ name: name || 'page.png', b64: String(dataUrl).split(',')[1] || '' });
      if (r && r.ok) return { canceled: false, path: r.uri, mobile: true };
      if (r && !r.ok) throw new Error('保存失败：' + r.error);
    }
    if (S.native) return window.inkboard.saveImage({ dataUrl: dataUrl, name: name });
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = name || 'page.png';
    a.click();
    return Promise.resolve({ canceled: false });
  };

  /* 保存二进制（PDF 等）：native 走主进程另存为 */
  S.saveBytes = async function (payload) {
    if (S.isMobileNative()) {
      const r = await S.saveMobile(payload);
      if (r && r.ok) return { canceled: false, path: r.uri, mobile: true };
      if (r && !r.ok) throw new Error('保存失败：' + r.error);
      throw new Error('mobile-no-share');
    }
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
    /* 手机上没有「选一个文件夹」这回事（沙盒 + 没有系统目录对话框）。
       标记 mobile，让导出面板改成整本 PDF 走分享。 */
    if (S.isMobileNative()) return Promise.resolve({ canceled: true, mobile: true });
    return Promise.resolve({ canceled: true, web: true });
  };

  /* 往指定文件夹写一个文件 */
  S.writeInto = async function (payload) {
    if (S.isMobileNative()) {
      const r = await S.saveMobile({ name: payload.name, b64: payload.b64 });
      if (r && r.ok) return { ok: true, mobile: true };
      throw new Error('保存失败：' + ((r && r.error) || '未知错误'));
    }
    if (S.native) return window.inkboard.writeInto(payload);
    S.saveBytes({ b64: payload.b64, name: payload.name });
    return Promise.resolve({ ok: true });
  };

  /* 反过来：字节 → base64（Office 重新排版时要把磁盘上的原件再交给主进程） */
  S.bytesToB64 = function (bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
    let out = '';
    const CH = 0x8000;
    for (let i = 0; i < u8.length; i += CH) {
      out += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    }
    return btoa(out);
  };

  S.b64ToBytes = function (b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  };
})(window.IB);