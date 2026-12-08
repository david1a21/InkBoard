/* InkBoard - cloud.js
 * 云同步的前端部分：配置读写、调用主进程 WebDAV、自动同步节流。
 * 真正的网络请求在主进程（src/sync.js），这里只做 UI 与节奏控制。
 */
window.IB = window.IB || {};
(function (IB) {
  'use strict';

  const KEY = 'inkboard.sync';
  const C = (IB.cloud = {});

  C.defaults = function () {
    return {
      url: '',
      dir: 'InkBoard',
      username: '',
      password: '',
      auto: true,        // 保存后自动同步（限频）
      enabled: false,    // 是否已配置好
      lastAt: 0,
      lastMsg: ''
    };
  };

  C.cfg = function () {
    try {
      const raw = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (!raw) return C.defaults();
      return Object.assign(C.defaults(), raw);
    } catch (_) { return C.defaults(); }
  };

  C.save = function (patch) {
    const next = Object.assign(C.cfg(), patch || {});
    next.enabled = !!(next.url && next.username);
    try { localStorage.setItem(KEY, JSON.stringify(next)); } catch (_) { }
    return next;
  };

  C.available = function () {
    return !!(window.inkboard && window.inkboard.syncRun);
  };

  C.errorText = function (e) {
    let m = String((e && e.message) || e || '未知错误');
    // Electron 会把主进程抛的错包一层，剥掉免得用户看到一长串英文
    m = m.replace(/^Error invoking remote method '[^']+':\s*/, '').replace(/^Error:\s*/, '');
    if (/AbortError|aborted/i.test(m)) return '连接超时，检查一下网络或服务器地址';
    if (/fetch failed|ENOTFOUND|EAI_AGAIN/i.test(m)) return '连不上服务器：域名写错 / 没联网 / 需要 VPN';
    if (/certificate|self.signed|UNABLE_TO_VERIFY/i.test(m)) return '证书不被信任（自签名服务器常见），可以先用 http 或换正规证书';
    return m.replace(/^Error:\s*/, '');
  };

  C.test = async function (cfg) {
    const c = cfg || C.cfg();
    if (!C.available()) return { ok: false, msg: '当前环境不支持（请在桌面端使用）' };
    if (!c.url) return { ok: false, msg: '先填服务器地址' };
    try {
      const r = await window.inkboard.syncTest(c);
      return { ok: true, msg: '连接正常 · ' + r.ms + 'ms · 远端已有 ' + r.remoteCount + ' 本笔记' };
    } catch (e) {
      return { ok: false, msg: C.errorText(e) };
    }
  };

  /* 同步前先把当前笔记落盘，否则会漏掉刚写的内容 */
  C.run = async function (cfg) {
    const c = cfg || C.cfg();
    if (!C.available()) return { ok: false, msg: '当前环境不支持（请在桌面端使用）' };
    if (!c.url) return { ok: false, msg: '还没配置云同步' };
    try {
      if (IB.doc && IB.doc.saveNow) await IB.doc.saveNow('sync');
    } catch (_) { }
    try {
      const s = await window.inkboard.syncRun(c);
      C.save({ lastAt: Date.now(), lastMsg: '↑' + s.up + ' ↓' + s.down });
      return {
        ok: s.errors.length === 0,
        stats: s,
        list: s.list || [],
        msg: '上传 ' + s.up + ' 本 · 下载 ' + s.down + ' 本' +
          (s.same ? ' · 未变 ' + s.same + ' 本' : '') +
          (s.errors.length ? ' · ' + s.errors.length + ' 个问题' : '')
      };
    } catch (e) {
      return { ok: false, msg: C.errorText(e) };
    }
  };

  /* 保存后自动同步：节流到 20 秒一次，避免每写一笔就发请求 */
  let timer = null;
  let running = false;
  C.autoKick = function () {
    const c = C.cfg();
    if (!c.enabled || !c.auto || !C.available()) return;
    if (running) return;
    const wait = Math.max(4000, 20000 - (Date.now() - (c.lastAt || 0)));
    if (timer) clearTimeout(timer);
    timer = setTimeout(async function () {
      timer = null;
      if (running) return;
      running = true;
      try {
        const r = await C.run(c);
        if (r.ok && IB.ui && IB.ui.setSyncStatus) IB.ui.setSyncStatus(r.msg, true);
        else if (IB.ui && IB.ui.setSyncStatus) IB.ui.setSyncStatus(r.msg, false);
      } finally {
        running = false;
      }
    }, wait);
  };
})(window.IB);