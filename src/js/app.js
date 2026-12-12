/* InkBoard - app.js
 * 启动装配：载入文档 → 初始化渲染/输入/界面 → 自动保存与强制保存握手。
 */
(function (IB) {
  'use strict';
  const App = (IB.app = {});

  App.init = async function () {
    // 1. 恢复上次文档
    let data = null;
    try {
      const lastId = localStorage.getItem('inkboard.lastId');
      if (lastId) data = await IB.storage.load(lastId);
      if (!data) {
        const list = await IB.storage.list();
        if (list && list.length) data = await IB.storage.load(list[0].id);
      }
    } catch (e) {
      console.warn('恢复文档失败，将新建', e);
    }
    if (data && data.pages && data.pages.length) IB.doc.hydrate(data);
    else IB.doc.create({ title: '未命名笔记' });

    // 2. 渲染 + 输入 + 界面
    IB.render.init(document.getElementById('base'), document.getElementById('live'));
    IB.tools.init(document.getElementById('board') || document.getElementById('stage'));
    IB.ui.init();
    if (IB.hwr) IB.hwr.init();
    if (IB.media) IB.media.init();
    restoreWhereYouLeft();
    IB.ui.refreshAll();

    // 3. 自动保存：任何变更后 1.5 秒落盘
    IB.doc.on('change', function () { IB.doc.scheduleSave(1500); });
    IB.doc.on('saved', function () {
      try { localStorage.setItem('inkboard.lastId', IB.doc.doc.id); } catch (_) { }
    });

    // 4. 关闭前强制保存（主进程会等这一步完成）
    if (window.inkboard) {
      window.inkboard.onFlush(function () {
        IB.doc.saveNow('exit').then(function () {
          window.inkboard.flushDone();
        }).catch(function () {
          window.inkboard.flushDone();
        });
      });
      window.inkboard.onMenu(function (action) { IB.ui.handleMenu(action); });
    }
    window.addEventListener('beforeunload', function () {
      if (IB.doc.dirty) { try { IB.doc.saveNow('unload'); } catch (_) { } }
    });

    // 5. 出错兜底提示
    window.addEventListener('error', function (e) {
      console.error(e.error || e.message);
    });

    // 6. 首次使用的轻提示
    setTimeout(function () {
      IB.ui.toast('B 钢笔 · E 橡皮 · L 套索 · 空格拖动画布 · ⌘Z 撤销', 4200);
    }, 700);
  };

  /* 回到上次停的那一页与那个视角。
     参数坏掉（改了窗口尺寸、纸跑出屏幕、页码越界）就退回整页显示，不要给用户一片空白。 */
  function restoreWhereYouLeft() {
    try {
      const pv = IB.doc.pendingView;
      IB.doc.pendingView = null;
      if (pv) {
        const ok = IB.render.restoreView(pv) && IB.render.viewIsSane();
        if (ok) { IB.tools.syncPage && IB.tools.syncPage(); return; }
      }
      IB.render.fitPage(IB.doc.pageIndex || 0);
      IB.tools.syncPage && IB.tools.syncPage();
    } catch (e) {
      console.warn('恢复位置失败，按整页显示', e);
      try { IB.render.fitPage(IB.doc.pageIndex || 0); } catch (_) { }
    }
  }
  App.restoreWhereYouLeft = restoreWhereYouLeft;

  /* 打开另一个笔记本（就是另一个文档文件） */
  App.openNotebook = async function (id) {
    if (!id) return;
    try {
      /* 只是翻了页、挪了画面也算「状态变了」：这一本要先把位置记进自己的存档，
         否则切走再回来又回到第一页。 */
      IB.doc.rememberView();
      await IB.doc.saveNow('switch');
      const data = await IB.storage.load(id);
      if (!data || !data.pages) { IB.ui.toast('这个笔记本读不出来'); return; }
      IB.doc.hydrate(data);
      IB.render.layout();
      restoreWhereYouLeft();
      IB.ui.refreshAll();
      IB.ui.updatePageInfo && IB.ui.updatePageInfo();
      IB.tools.syncPage && IB.tools.syncPage();
      IB.doc.emit('invalidate');
      try { localStorage.setItem('inkboard.lastId', id); } catch (_) { }
      IB.ui.toast('已打开「' + (data.title || '未命名笔记') + '」');
    } catch (e) {
      console.error(e);
      IB.ui.toast('打开失败：' + e.message, 4000);
    }
  };

  /* 新建一个笔记本并切过去 */
  App.newNotebook = async function (title) {
    try {
      if (IB.doc.doc && IB.doc.dirty) await IB.doc.saveNow('new-book');
      const d = IB.doc.create({ title: title || '未命名笔记本' });
      await IB.doc.saveNow('create');
      IB.render.layout();
      IB.render.fitPage(0);
      IB.ui.refreshAll();
      try { localStorage.setItem('inkboard.lastId', d.id); } catch (_) { }
      IB.ui.toast('已新建笔记本，随时可以开始写');
      return d;
    } catch (e) {
      console.error(e);
      IB.ui.toast('新建失败：' + e.message, 4000);
    }
  };

  App.newDoc = function () {
    IB.doc.create({ title: '未命名笔记' });
    IB.render.fitPage(0);
    IB.ui.refreshAll();
    IB.ui.toast('已新建文档');
  };

  window.addEventListener('DOMContentLoaded', function () {
    App.init().catch(function (e) {
      console.error(e);
      document.body.innerHTML = '<pre style="color:#f88;padding:24px;font:12px/1.6 monospace">启动失败：' + (e && e.stack || e) + '</pre>';
    });
  });
})(window.IB);