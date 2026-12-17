/* InkBoard Tauri 桥 —— 由 app:// 协议在 index.html 里内联注入。
 * 对渲染层暴露与 Electron preload.js 完全同名的 window.inkboard，
 * 因此 src/ 下的界面代码不需要任何修改即可跑在 Tauri 壳里。
 */
(function () {
  'use strict';
  var T = window.__TAURI__;
  if (!T || !T.core) return;
  var inv = function (cmd, args) { return T.core.invoke(cmd, args || {}); };
  function on(name, cb) {
    try { T.event.listen(name, function (e) { try { cb(e.payload); } catch (_) { } }); } catch (_) { }
  }

  window.inkboard = {
    info: function () { return inv('app_info'); },
    clipImage: function () { return inv('clip_image').catch(function () { return ''; }); },
    save: function (data) { return inv('storage_save', { data: data }); },
    saveJson: function (meta, json) { return inv('storage_save_json', { meta: meta, json: json }); },
    list: function () { return inv('storage_list'); },
    load: function (id) { return inv('storage_load', { id: id }); },
    remove: function (id) { return inv('storage_delete', { id: id }); },
    deletedList: function () { return inv('storage_deleted'); },
    syncDryRun: function (payload) { return inv('sync_dry', { payload: payload }); },
    backups: function (id) { return inv('storage_backups', { id: id }); },
    backupsTrim: function (id, keep) { return inv('storage_backups_trim', { id: id, keep: keep }); },
    backupsPurge: function (id) { return inv('storage_backups_purge', { id: id }); },
    revealBackups: function (id) { return inv('storage_reveal_backups', { id: id }); },
    restore: function (file) { return inv('storage_restore', { file: file }); },
    reveal: function (id) { return inv('storage_reveal', { id: id }); },

    /* PDF 原字节外置：写的时候把 Uint8Array 转成普通数组过 IPC；
       读的时候 Rust 返回 raw ArrayBuffer（tauri::ipc::Response），这里包成渲染层的 { ok, bytes }。 */
    pdfPut: function (id, bytes) {
      var u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
      var arr = new Array(u8.length);
      for (var i = 0; i < u8.length; i++) arr[i] = u8[i];
      return inv('pdf_put', { id: id, bytes: arr });
    },
    pdfGet: function (rel) {
      return inv('pdf_get', { rel: rel }).then(function (buf) {
        return { ok: true, bytes: new Uint8Array(buf) };
      }).catch(function (e) {
        return { ok: false, error: String(e) };
      });
    },
    pdfDel: function (rel) { return inv('pdf_del', { rel: rel }); },
    pdfList: function () { return inv('pdf_list'); },

    exportFile: function (payload) { return inv('file_export', { payload: payload }); },
    openLink: function (url) { return inv('link_open', { url: url }); },
    openFile: function (opts) { return inv('file_open', { opts: opts || {} }); },
    saveImage: function (payload) { return inv('file_save_image', { payload: payload }); },
    saveBytes: function (payload) { return inv('file_save_bytes', { payload: payload }); },
    chooseDir: function () { return inv('file_choose_dir'); },
    writeInto: function (payload) { return inv('file_write_into', { payload: payload }); },

    officeStatus: function () { return inv('office_status'); },
    officeConvert: function (payload) { return inv('office_convert', { payload: payload }); },
    officeOpen: function (p) { return inv('office_open', { path: p }); },
    readPath: function (p) { return inv('office_read_path', { path: p }); },
    officeReveal: function (p) { return inv('office_reveal', { path: p }); },
    officeClean: function (dir) { return inv('office_clean', { dir: dir }); },

    setTitle: function (t) { return inv('window_set_title', { title: t }); },
    fullscreen: function (on) { return inv('window_fullscreen', { on: on == null ? null : !!on }); },
    onFullscreen: function (cb) { on('ui:fullscreen', cb); },
    close: function () { return inv('window_close'); },
    minimize: function () { return inv('window_minimize'); },
    maximize: function () { return inv('window_maximize'); },

    updateState: function () { return inv('update_state'); },
    updateCheck: function (arg) { return inv('update_check', { arg: arg }); },
    updateApply: function (arg) { return inv('update_apply', { arg: arg }); },
    updateReset: function () { return inv('update_reset'); },
    updateRestart: function () { return inv('update_restart'); },

    syncTest: function (cfg) { return inv('sync_test', { cfg: cfg }); },
    syncRun: function (cfg) { return inv('sync_run', { cfg: cfg }); },

    onMenu: function (cb) { on('menu', cb); },
    onFlush: function (cb) { on('app:flush', cb); },
    flushDone: function () { return inv('app_flush_done'); }
  };

  /* 原生压感桥（macOS）：壳里 NSEvent 本地监听器读出数位板压力后按 event 名推过来。
     渲染层若没有消费这个事件，它只是安静地待着，不影响 Electron 版。 */
  window.__inkboardNativePressure = { available: false, pen: false, value: 0, x: 0, y: 0, t: 0 };
  on('pen-proximity', function (p) {
    var s = window.__inkboardNativePressure;
    s.pen = !!(p && p.active);
    if (s.pen) s.available = true;
  });
  on('pressure', function (p) {
    var s = window.__inkboardNativePressure;
    if (!p) return;
    s.available = true;
    /* 原生壳只在识别为笔/数位板事件时推送 pressure，因此收到样本即可标记为笔。
       tools.js 在 pointer 采样时直接读本对象，不再额外派发 DOM 事件造成无谓唤醒。 */
    s.pen = true;
    s.value = (typeof p.value === 'number') ? p.value : 0;
    s.x = (typeof p.x === 'number') ? p.x : 0;
    s.y = (typeof p.y === 'number') ? p.y : 0;
    s.t = (typeof p.t === 'number') ? p.t : Date.now();
  });
  inv('pressure_supported').then(function (v) { window.__inkboardNativePressure.available = !!v; }).catch(function () { });

  /* 启动自检：只有带 INKBOARD_SMOKE=1 启动时才落一行日志，正常使用完全静默 */
  function log(msg) { try { inv('smoke_log', { msg: msg }); } catch (_) { } }
  function runSmoke() {
    if (!window.__INKBOARD_SMOKE__) return;
    var info = {
      href: String(location.href),
      hasIB: !!window.IB,
      native: !!(window.IB && window.IB.storage && window.IB.storage.native),
      canvas: !!document.getElementById('base'),
      title: document.title
    };
    log('boot ' + JSON.stringify(info));
    if (window.__INKBOARD_SMOKE__) { try { document.title = 'InkBoard · smoke ' + (info.native ? 'native' : 'web') + ' IB=' + info.hasIB; } catch (_) { } }
    if (!window.IB || !window.IB.storage) return;
    var id = '__tauri_smoke__';
    var meta = { id: id, title: 'Tauri smoke', updatedAt: Date.now(), pages: 1 };
    var body = JSON.stringify({ id: id, title: 'Tauri smoke', pages: [] });
    window.inkboard.saveJson(meta, body).then(function (r) {
      log('save ok ' + JSON.stringify({ size: r.size, backup: r.backup }));
      return window.inkboard.list();
    }).then(function (list) {
      log('list count ' + (list ? list.length : -1));
      return window.inkboard.load(id);
    }).then(function (d) {
      log('load ' + JSON.stringify({ id: d && d.id, title: d && d.title }));
      return window.inkboard.remove(id);
    }).then(function () {
      log('remove ok');
      return window.inkboard.list();
    }).then(function (list) {
      var still = (list || []).some(function (x) { return x && x.id === id; });
      log('smoke ' + (still ? 'FAIL' : 'PASS'));
    }).catch(function (e) { log('smoke ERROR ' + String(e)); });
  }
  setTimeout(runSmoke, 3200);
})();