/* InkBoard - ui.js
 * 界面装配：工具栏、图层面板、数位板设置、快捷键、HUD、弹窗。
 */
window.IB = window.IB || {};
(function (IB) {
  'use strict';
  const U = IB.util;
  const $ = function (s) { return document.querySelector(s); };
  const $$ = function (s) { return Array.prototype.slice.call(document.querySelectorAll(s)); };

  const PALETTE = ['#22252C', '#2F5BD8', '#1B7F5A', '#C4443B', '#8A4FBF', '#C98412', '#0E7490', '#E0538A'];
  const TOOL_SIZE_RANGE = {
    pen: [0.8, 18, 0.2],
    marker: [2, 46, 0.5],
    highlighter: [8, 64, 0.5],
    eraser: [6, 72, 0.5],
    lasso: [1, 10, 1],
    pan: [1, 10, 1]
  };

  const UI = (IB.ui = {});
  let toastTimer = null;

  UI.init = function () {
    buildSwatches();
    buildBgRow();
    bindTools();
    bindTopbar();
    bindPanel();
    bindKeys();
    bindDocEvents();
    UI.syncToolUI();
    UI.renderLayers();
    UI.syncSettings();
    UI.updatePageInfo();
    UI.updateZoom();
    UI.refreshBooks();
    UI.renderPages();

    const flash = document.createElement('div');
    flash.className = 'shape-flash';
    flash.id = 'shapeFlash';
    (document.getElementById('board') || document.getElementById('stage')).appendChild(flash);

    setInterval(UI.tickHud, 260);
  };

  /* ---------------- 颜色 ---------------- */
  function buildSwatches() {
    const box = $('#swatches');
    box.innerHTML = '';
    PALETTE.forEach(function (c) {
      const b = document.createElement('button');
      b.className = 'swatch';
      b.style.background = c;
      b.dataset.color = c;
      b.title = c;
      b.addEventListener('click', function () { setColor(c); });
      box.appendChild(b);
    });
  }

  function paletteFor(tool) {
    const s = IB.doc.doc.settings;
    if (tool === 'highlighter') return s.highlighterColor;
    if (tool === 'marker') return s.markerColor;
    return s.color;
  }

  function setColor(c) {
    const s = IB.doc.doc.settings;
    const tool = IB.tools.effectiveTool();
    if (tool === 'highlighter') s.highlighterColor = c;
    else if (tool === 'marker') s.markerColor = c;
    else s.color = c;
    s.color = c;
    IB.doc.touch();
    IB.doc.scheduleSave();
    UI.syncToolUI();
  }

  /* ---------------- 画布底色 ---------------- */
  const BG_PRESETS = [
    { c: '#12141A', n: '深夜' },
    { c: '#1E2430', n: '石墨' },
    { c: '#2A2F3A', n: '雾灰' },
    { c: '#DDE3EC', n: '浅灰' },
    { c: '#F2EEE3', n: '米白' },
    { c: '#DFE9DC', n: '护眼' }
  ];

  function buildBgRow() {
    const box = $('#bgRow');
    if (!box) return;
    box.innerHTML = '';
    BG_PRESETS.forEach(function (p) {
      const b = document.createElement('button');
      b.className = 'bg-dot';
      b.style.background = p.c;
      b.dataset.color = p.c;
      b.title = p.n + ' ' + p.c;
      b.addEventListener('click', function () { setBgColor(p.c); });
      box.appendChild(b);
    });
    const custom = document.createElement('label');
    custom.className = 'bg-dot';
    custom.title = '自定义底色';
    custom.style.background = 'conic-gradient(#FF6B6B,#FFD84D,#4FD1A5,#5B8CFF,#B47CFF,#FF6B6B)';
    const inp = document.createElement('input');
    inp.type = 'color';
    inp.id = 'bgColorInput';
    inp.style.cssText = 'position:absolute;inset:0;opacity:0;cursor:pointer;';
    inp.addEventListener('input', function (e) { setBgColor(e.target.value); });
    custom.appendChild(inp);
    box.appendChild(custom);
  }

  function setBgColor(c) {
    IB.doc.setSetting('bgColor', c);
    IB.render.invalidate();
    syncBgRow();
    const st = document.getElementById('stage');
    if (st) st.style.background = c;
  }

  function syncBgRow() {
    const cur = (IB.doc.doc.settings.bgColor || '#12141A').toLowerCase();
    $$('#bgRow .bg-dot').forEach(function (b) {
      b.classList.toggle('active', (b.dataset.color || '').toLowerCase() === cur);
    });
    const inp = $('#bgColorInput');
    if (inp && /^#[0-9a-f]{6}$/i.test(cur)) inp.value = cur;
  }

  /* ---------------- 工具 ---------------- */
  function bindTools() {
    $$('.tool').forEach(function (btn) {
      btn.addEventListener('click', function () { IB.tools.setTool(btn.dataset.tool); });
    });
    $('#colorInput').addEventListener('input', function (e) { setColor(e.target.value); });
    $('#sizeSlider').addEventListener('input', function (e) {
      const s = IB.doc.doc.settings;
      const tool = IB.tools.effectiveTool();
      if (!s.sizes[tool]) return;
      s.sizes[tool] = parseFloat(e.target.value);
      $('#sizeVal').textContent = s.sizes[tool].toFixed(1);
      IB.doc.touch();
      IB.doc.scheduleSave();
      IB.render.invalidateLive();
    });
  }

  UI.syncToolUI = function () {
    const tool = IB.tools.effectiveTool();
    $$('.tool').forEach(function (b) { b.classList.toggle('active', b.dataset.tool === tool); });
    const s = IB.doc.doc.settings;
    const range = TOOL_SIZE_RANGE[tool] || TOOL_SIZE_RANGE.pen;
    const slider = $('#sizeSlider');
    slider.min = range[0]; slider.max = range[1]; slider.step = range[2];
    const val = s.sizes[tool] != null ? s.sizes[tool] : 3;
    slider.value = val;
    $('#sizeVal').textContent = Number(val).toFixed(1);
    const color = paletteFor(tool);
    $('#colorInput').value = /^#[0-9a-f]{6}$/i.test(color) ? color : '#22252C';
    $$('.swatch').forEach(function (b) {
      b.classList.toggle('active', b.dataset.color.toLowerCase() === String(color).toLowerCase());
    });
    // 橡皮/套索时隐藏颜色
    const showColor = tool !== 'eraser' && tool !== 'lasso' && tool !== 'pan';
    $('#swatches').style.opacity = showColor ? 1 : 0.3;
    $('#colorInput').parentElement.style.opacity = showColor ? 1 : 0.3;
  };

  /* ---------------- 顶栏 ---------------- */
  function bindTopbar() {
    $('#btnUndo').addEventListener('click', function () { IB.doc.history.undo(); });
    $('#btnRedo').addEventListener('click', function () { IB.doc.history.redo(); });
    $('#btnPrevPage').addEventListener('click', function () { goPage(IB.doc.pageIndex - 1); });
    $('#btnNextPage').addEventListener('click', function () { goPage(IB.doc.pageIndex + 1); });
    $('#btnZoomIn').addEventListener('click', function () { IB.render.zoomAt(IB.render.cssW / 2, IB.render.cssH / 2, 1.25); });
    $('#btnZoomOut').addEventListener('click', function () { IB.render.zoomAt(IB.render.cssW / 2, IB.render.cssH / 2, 0.8); });
    $('#btnFit').addEventListener('click', function () { IB.render.fitPage(IB.doc.pageIndex); });
    $('#btnPanel').addEventListener('click', function () { $('#panel').classList.toggle('hidden'); IB.tools.refreshRect(); });
    $('#btnImportPdf').addEventListener('click', importPdf);
    $('#btnExport').addEventListener('click', showExport);
    $('#btnExportAll').addEventListener('click', showExport);
    $('#btnBooks').addEventListener('click', function () {
      const d = $('#bookDrawer');
      const open = d.classList.toggle('open');
      if (open) UI.refreshBooks();
    });
    $('#btnBookClose').addEventListener('click', function () { $('#bookDrawer').classList.remove('open'); });
    $('#btnNewBook').addEventListener('click', function () { IB.app.newNotebook(); });
    $('#btnAddPage2').addEventListener('click', function () { addPageAfterCurrent(); });
    $('#docTitle').addEventListener('change', function (e) {
      IB.doc.doc.title = e.target.value.trim() || '未命名笔记';
      IB.doc.touch();
      IB.doc.saveNow('title');
      IB.doc.emit('change', { reason: 'title' });
    });
  }

  function goPage(idx) {
    if (idx < 0 || idx >= IB.doc.doc.pages.length) return;
    IB.doc.pageIndex = idx;
    IB.tools.clearSelection();
    IB.render.centerOnPage(idx);
    UI.updatePageInfo();
    IB.doc.emit('change', { reason: 'page' });
  }
  UI.goPage = goPage;

  /* ---------------- 面板 ---------------- */
  function bindPanel() {
    $('#btnAddLayer').addEventListener('click', function () {
      IB.doc.addLayer();
      UI.renderLayers();
    });

    $('#templateGrid').addEventListener('click', function (e) {
      const btn = e.target.closest('.tpl');
      if (!btn) return;
      IB.doc.setPageTemplate(IB.doc.pageIndex, btn.dataset.tpl);
      UI.renderTemplates();
    });

    $('#btnAddPage').addEventListener('click', function () {
      IB.doc.addPage(IB.doc.pageIndex);
      goPage(IB.doc.pageIndex + 1);
    });
    $('#btnDelPage').addEventListener('click', function () {
      if (IB.doc.doc.pages.length <= 1) { UI.toast('至少保留一页'); return; }
      IB.doc.removePage(IB.doc.pageIndex);
      UI.updatePageInfo();
    });

    $('#curveSlider').addEventListener('input', function (e) {
      IB.doc.doc.settings.pressureCurve = parseFloat(e.target.value);
      $('#curveVal').textContent = parseFloat(e.target.value).toFixed(2);
      IB.doc.touch(); IB.doc.scheduleSave();
    });
    $('#smoothSlider').addEventListener('input', function (e) {
      IB.doc.doc.settings.smoothing = parseFloat(e.target.value);
      $('#smoothVal').textContent = Math.round(parseFloat(e.target.value) * 100) + '%';
      IB.doc.touch(); IB.doc.scheduleSave();
    });
    $('#eraserMode').addEventListener('click', function (e) {
      const b = e.target.closest('button');
      if (!b) return;
      IB.doc.setSetting('eraserMode', b.dataset.mode);
      UI.syncSettings();
    });
    $('#sidePrimary').addEventListener('change', function (e) { IB.doc.setSetting('sideKeyPrimary', e.target.value); });
    $('#sideSecondary').addEventListener('change', function (e) { IB.doc.setSetting('sideKeySecondary', e.target.value); });
    $('#touchToggle').addEventListener('change', function (e) { IB.doc.setSetting('touchGestures', e.target.checked); });
    $('#shapeToggle').addEventListener('change', function (e) { IB.doc.setSetting('shapeRecognize', e.target.checked); });
    $('#hudToggle').addEventListener('change', function (e) {
      IB.doc.setSetting('showHud', e.target.checked);
      $('#hud').classList.toggle('hidden', !e.target.checked);
    });

    const pc = $('#paperColor');
    if (pc) {
      pc.addEventListener('input', function (e) {
        IB.doc.doc.paper.color = e.target.value;
        IB.doc.touch();
        IB.doc.scheduleSave();
        IB.render.invalidate();
      });
    }

    $('#btnBackups').addEventListener('click', showBackups);
    $('#btnExportDoc').addEventListener('click', exportDoc);
    $('#btnOpenDoc').addEventListener('click', openDoc);
    const pngBtn = $('#btnExportPng');
    if (pngBtn) pngBtn.addEventListener('click', exportPng);
    $('#modalClose').addEventListener('click', closeModal);
    $('#modalMask').addEventListener('click', function (e) { if (e.target.id === 'modalMask') closeModal(); });
  }

  UI.syncSettings = function () {
    const s = IB.doc.doc.settings;
    $('#curveSlider').value = s.pressureCurve;
    $('#curveVal').textContent = Number(s.pressureCurve).toFixed(2);
    $('#smoothSlider').value = s.smoothing;
    $('#smoothVal').textContent = Math.round(s.smoothing * 100) + '%';
    $$('#eraserMode button').forEach(function (b) { b.classList.toggle('active', b.dataset.mode === s.eraserMode); });
    $('#sidePrimary').value = s.sideKeyPrimary || 'eraser';
    $('#sideSecondary').value = s.sideKeySecondary || 'undo';
    $('#touchToggle').checked = !!s.touchGestures;
    $('#shapeToggle').checked = !!s.shapeRecognize;
    $('#hudToggle').checked = s.showHud !== false;
    $('#hud').classList.toggle('hidden', s.showHud === false);
    const pc = $('#paperColor');
    if (pc && IB.doc.doc.paper.color) pc.value = IB.doc.doc.paper.color;
    UI.syncToolUI();
    UI.renderTemplates();
  };

  /* ---------------- 图层 ---------------- */
  const EYE_ON = '<svg viewBox="0 0 24 24"><path d="M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6-10-6-10-6z"/><circle cx="12" cy="12" r="2.6"/></svg>';
  const EYE_OFF = '<svg viewBox="0 0 24 24"><path d="M3 3l18 18"/><path d="M10.6 6.2A10.6 10.6 0 0 1 12 6c6.4 0 10 6 10 6a17 17 0 0 1-3.3 3.9M6.3 8.1A17.7 17.7 0 0 0 2 12s3.6 6 10 6c1.3 0 2.5-.2 3.6-.6"/></svg>';
  const LOCK_ON = '<svg viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';
  const LOCK_OFF = '<svg viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 7.5-2"/></svg>';

  UI.renderLayers = function () {
    const box = $('#layerList');
    const doc = IB.doc.doc;
    box.innerHTML = '';
    doc.layers.slice().reverse().forEach(function (l) {
      const row = document.createElement('div');
      row.className = 'layer-row' + (l.id === IB.doc.activeLayerId ? ' active' : '') + (l.visible ? '' : ' off');
      row.dataset.id = l.id;
      row.innerHTML =
        '<span class="dot" style="background:' + (l.id === IB.doc.activeLayerId ? '#5B8CFF' : '#3A4152') + '"></span>' +
        '<span class="ly-name">' + escapeHtml(l.name) + '</span>' +
        '<span class="ly-eye" title="显示/隐藏">' + (l.visible ? EYE_ON : EYE_OFF) + '</span>' +
        '<span class="ly-lock" title="锁定/解锁">' + (l.locked ? LOCK_ON : LOCK_OFF) + '</span>';
      row.addEventListener('click', function (e) {
        const eye = e.target.closest('.ly-eye');
        const lock = e.target.closest('.ly-lock');
        if (eye) {
          IB.doc.updateLayer(l.id, { visible: !l.visible }, '显示图层');
          UI.renderLayers();
          return;
        }
        if (lock) {
          IB.doc.updateLayer(l.id, { locked: !l.locked }, '锁定图层');
          UI.renderLayers();
          return;
        }
        IB.doc.activeLayerId = l.id;
        UI.renderLayers();
        IB.render.invalidateLive();
      });
      row.addEventListener('dblclick', function () {
        UI.promptModal('重命名图层', l.name, function (v) {
          if (v) { IB.doc.updateLayer(l.id, { name: v }, '重命名图层'); UI.renderLayers(); }
        });
      });
      box.appendChild(row);
    });
  };

  UI.renderTemplates = function () {
    const tpl = IB.doc.page() ? IB.doc.page().template : 'blank';
    $$('#templateGrid .tpl').forEach(function (b) { b.classList.toggle('active', b.dataset.tpl === tpl); });
  };

  /* ---------------- 状态显示 ---------------- */
  UI.updatePageInfo = function () {
    const total = IB.doc.doc.pages.length;
    const idx = IB.doc.pageIndex + 1;
    $('#pageNow').textContent = idx;
    $('#pageTotal').textContent = total;
    $('#docTitle').value = IB.doc.doc.title;
    UI.renderTemplates();
    const st = IB.doc.stats();
    $('#statLine').textContent = st.strokes + ' 条笔迹 · ' + st.points + ' 个点 · ' + st.pages + ' 页 · ' + st.layers + ' 图层';
    if (window.inkboard) window.inkboard.setTitle(IB.doc.doc.title + ' — InkBoard');
  };

  UI.updateZoom = function () {
    const pct = Math.round(IB.render.view.scale * 100);
    $('#zoomLabel').textContent = pct + '%';
    $('#hudZoom').textContent = pct + '%';
  };

  UI.tickHud = function () {
    const t = IB.tools;
    const lat = t.latencyAvg;
    const el = $('#hudLatency');
    if (el) {
      el.textContent = lat ? lat.toFixed(1) + ' ms' : '—';
      el.className = lat ? (lat <= 20 ? 'good' : 'warn') : '';
    }
    const fpsEl = $('#hudFps');
    if (fpsEl) {
      fpsEl.textContent = IB.render.fps + ' fps';
      fpsEl.className = IB.render.fps >= 55 ? 'good' : (IB.render.fps >= 40 ? 'warn' : '');
    }
    $('#hudPressure').textContent = t.lastPressure ? (Math.round(t.lastPressure * 2048) + '/2048') : '—';
    $('#hudDevice').textContent = t.penSeen ? '数位板' : '鼠标/触控';
  };

  UI.toast = function (msg, ms) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, ms || 2200);
  };

  UI.flashShape = function (type) {
    const el = document.getElementById('shapeFlash');
    if (!el) return;
    const name = { line: '直线', rect: '矩形', ellipse: '圆形' }[type] || '图形';
    el.textContent = '已规整为' + name;
    el.classList.add('show');
    setTimeout(function () { el.classList.remove('show'); }, 900);
  };

  /* ---------------- 弹窗 ---------------- */
  function openModal(title, html) {
    $('#modalTitle').textContent = title;
    $('#modalBody').innerHTML = html;
    $('#modalMask').classList.add('show');
  }
  UI.modal = openModal;
  function closeModal() { $('#modalMask').classList.remove('show'); }
  UI.closeModal = closeModal;

  UI.promptModal = function (title, value, cb) {
    openModal(title, '<div class="field"><input id="promptInput" style="width:100%;height:32px;border-radius:8px;border:1px solid rgba(255,255,255,.12);background:#1D212A;color:#E8EBF2;padding:0 10px;outline:none" value="' + escapeHtml(value || '') + '"/></div>' +
      '<div class="row-btns"><button class="ghost-btn" id="promptOk">确定</button><button class="ghost-btn" id="promptCancel">取消</button></div>');
    const input = document.getElementById('promptInput');
    input.focus(); input.select();
    document.getElementById('promptOk').onclick = function () { const v = input.value.trim(); closeModal(); cb(v); };
    document.getElementById('promptCancel').onclick = closeModal;
    input.onkeydown = function (e) {
      if (e.key === 'Enter') { const v = input.value.trim(); closeModal(); cb(v); }
      if (e.key === 'Escape') closeModal();
    };
  };

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* ---------------- 备份 / 导入导出 ---------------- */
  async function showBackups() {
    const list = await IB.storage.backups(IB.doc.doc.id);
    if (!list.length) { openModal('历史备份', '<p>还没有历史备份。每次自动保存都会同时生成一份快照，最多保留 40 份。</p>'); return; }
    let html = '<p style="color:#8B93A5">共 ' + list.length + ' 份，点击「恢复」会载入该版本（当前内容会先保存一份备份）。</p>';
    list.forEach(function (b, i) {
      html += '<div class="bk-row"><div class="grow"><b>' + U.fmtTime(b.at) + '</b><small>' + U.fmtBytes(b.size) + '</small></div>' +
        '<button class="ghost-btn sm" data-bk="' + i + '">恢复</button></div>';
    });
    openModal('历史备份', html);
    $$('#modalBody [data-bk]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        const b = list[parseInt(btn.dataset.bk, 10)];
        try {
          await IB.doc.saveNow('pre-restore');
          const data = await IB.storage.restore(IB.storage.native ? b.path : b.inline);
          IB.doc.hydrate(data);
          IB.render.fitPage(0);
          UI.refreshAll();
          closeModal();
          UI.toast('已恢复到 ' + U.fmtTime(b.at));
        } catch (e) {
          UI.toast('恢复失败：' + e.message);
        }
      });
    });
  }

  async function exportDoc() {
    const text = JSON.stringify(IB.doc.serialize(), null, 0);
    const name = (IB.doc.doc.title || 'inkboard') + '.inkboard';
    const res = await IB.storage.exportFile(text, name);
    if (res && !res.canceled) UI.toast('已导出到 ' + (res.path || name));
  }

  async function openDoc() {
    const res = await IB.storage.openFile();
    if (!res || res.canceled) return;
    try {
      const text = decodeURIComponent(escape(atob(res.data)));
      const data = JSON.parse(text);
      IB.doc.hydrate(data);
      IB.render.fitPage(0);
      UI.refreshAll();
      UI.toast('已打开 ' + (res.name || '文档'));
    } catch (e) {
      UI.toast('文件格式不正确');
    }
  }

  async function exportPng() {
    const dataUrl = IB.render.exportPagePNG(IB.doc.pageIndex, 2);
    const name = (IB.doc.doc.title || 'page') + '-' + (IB.doc.pageIndex + 1) + '.png';
    const res = await IB.storage.saveImage(dataUrl, name);
    if (res && !res.canceled) UI.toast('已导出 ' + name);
  }

  async function importPdf() {
    if (!window.inkboard) { UI.toast('浏览器模式下请把 PDF 拖进窗口'); return; }
    const res = await window.inkboard.openFile({ filters: [{ name: 'PDF', extensions: ['pdf'] }] });
    if (!res || res.canceled) return;
    UI.toast('正在解析 PDF…', 8000);
    try {
      const bytes = IB.storage.b64ToBytes(res.data);
      const pages = await IB.pdf.open(bytes, function (i, n) { });
      if (!pages.length) { UI.toast('PDF 没有可导入的页面'); return; }
      const mode = await askPdfMode();
      if (!mode) return;
      const info = IB.pdf.applyToDoc(pages, mode) || {};
      // 定位到刚导入的第一页，并确保有可书写的图层，否则用户会以为「写不上」
      if (typeof info.firstIndex === 'number' && info.firstIndex < IB.doc.doc.pages.length) {
        IB.doc.pageIndex = info.firstIndex;
      }
      const al = IB.doc.activeLayer();
      if (!al || al.locked || !al.visible) {
        const ok = IB.doc.doc.layers.filter(function (l) { return l.visible && !l.locked; })[0];
        if (ok) { IB.doc.activeLayerId = ok.id; UI.toast('已切到「' + ok.name + '」图层书写', 3200); }
      }
      if (IB.tools && IB.tools.setTool) IB.tools.setTool('pen');
      IB.render.layout();
      IB.render.fitPage(IB.doc.pageIndex);
      UI.refreshAll();
      IB.render.invalidate();
      IB.render.invalidateLive();
      UI.toast('已导入 ' + pages.length + ' 页 PDF，可以直接在上面写字');
    } catch (e) {
      console.error(e);
      UI.toast('PDF 导入失败：' + e.message, 4000);
    }
  }

  function askPdfMode() {
    return new Promise(function (resolve) {
      openModal('导入 PDF', '<p>共解析成功，请选择放置方式：</p>' +
        '<div class="row-btns"><button class="ghost-btn" data-pdf="replace">放在当前页（覆盖底图）</button>' +
        '<button class="ghost-btn" data-pdf="append">追加为新页面</button></div>');
      $$('#modalBody [data-pdf]').forEach(function (b) {
        b.onclick = function () { closeModal(); resolve(b.dataset.pdf); };
      });
      $('#modalClose').onclick = function () { closeModal(); resolve(null); };
    });
  }

  /* ---------------- 笔记本（抽屉） ---------------- */
  UI.refreshBooks = async function () {
    const box = $('#bookList');
    if (!box) return;
    let list = [];
    try { list = await IB.storage.list(); } catch (_) { list = []; }
    const curId = IB.doc.doc ? IB.doc.doc.id : '';
    box.innerHTML = '';
    if (!list.length) {
      box.innerHTML = '<p class="hint" style="padding:10px">还没有笔记本，点右上角的 + 建一个。</p>';
    }
    list.forEach(function (b) {
      const row = document.createElement('div');
      row.className = 'book-row' + (b.id === curId ? ' active' : '');
      const when = b.updatedAt ? relTime(b.updatedAt) : '';
      row.innerHTML = '<span class="bk-ic"></span>' +
        '<span class="bk-main"><span class="bk-name">' + escapeHtml(b.title || '未命名笔记') + '</span>' +
        '<span class="bk-meta">' + (b.pages || 0) + ' 页 · ' + when + '</span></span>' +
        '<span class="bk-act">' +
        '<button class="mini-btn" data-act="rename" title="重命名">✎</button>' +
        '<button class="mini-btn" data-act="del" title="删除">🗑</button>' +
        '</span>';
      row.addEventListener('click', function (e) {
        const act = e.target.closest('[data-act]');
        if (act && act.dataset.act === 'rename') { e.stopPropagation(); renameBook(b); return; }
        if (act && act.dataset.act === 'del') { e.stopPropagation(); deleteBook(b); return; }
        if (b.id === curId) { $('#bookDrawer').classList.remove('open'); return; }
        IB.app.openNotebook(b.id);
      });
      box.appendChild(row);
    });
  };

  function renameBook(b) {
    UI.promptModal('重命名笔记本', b.title || '未命名笔记', async function (v) {
      if (!v) return;
      if (b.id === IB.doc.doc.id) {
        IB.doc.doc.title = v;
        $('#docTitle').value = v;
        IB.doc.touch();
        await IB.doc.saveNow('rename');
      } else {
        const data = await IB.storage.load(b.id);
        if (!data) return;
        data.title = v;
        data.updatedAt = Date.now();
        await IB.storage.save(data);
      }
      UI.refreshBooks();
      UI.toast('已重命名为「' + v + '」');
    });
  }

  function deleteBook(b) {
    const cur = b.id === IB.doc.doc.id;
    openModal('删除笔记本', '<p>确定删除「' + escapeHtml(b.title || '未命名笔记') + '」？</p>' +
      '<p class="hint">这本笔记本里的所有页面和笔迹会一起删掉，历史备份仍保留在数据目录里。</p>' +
      '<div class="row-btns"><button class="ghost-btn" data-del="no">取消</button>' +
      '<button class="ghost-btn danger" data-del="yes">删除</button></div>');
    $$('#modalBody [data-del]').forEach(function (btn) {
      btn.onclick = async function () {
        closeModal();
        if (btn.dataset.del !== 'yes') return;
        await IB.storage.remove(b.id);
        UI.toast('已删除「' + (b.title || '未命名笔记') + '」');
        if (cur) {
          const rest = await IB.storage.list();
          if (rest && rest.length) await IB.app.openNotebook(rest[0].id);
          else IB.app.newNotebook();
        } else {
          UI.refreshBooks();
        }
      };
    });
  }

  /* ---------------- 页面缩略条 ---------------- */
  const thumbCache = new Map();

  function inkCount(p) {
    let n = 0;
    const keys = Object.keys(p.ink || {});
    for (let i = 0; i < keys.length; i++) n += (p.ink[keys[i]] || []).length;
    return n;
  }

  function relTime(ts) {
    const d = Date.now() - ts;
    if (d < 60e3) return '刚刚';
    if (d < 3600e3) return Math.floor(d / 60e3) + ' 分钟前';
    if (d < 86400e3) return Math.floor(d / 3600e3) + ' 小时前';
    const dt = new Date(ts);
    return (dt.getMonth() + 1) + '月' + dt.getDate() + '日';
  }

  UI.renderPages = function () {
    const box = $('#pageList');
    if (!box) return;
    const doc = IB.doc.doc;
    if (!doc) return;
    box.innerHTML = '';
    doc.pages.forEach(function (p, i) {
      const card = document.createElement('button');
      card.className = 'page-card' + (i === IB.doc.pageIndex ? ' active' : '');
      card.dataset.idx = i;
      card.title = (p.title || '第 ' + (i + 1) + ' 页') + '（双击改名）';
      card.innerHTML = '<img alt="" />' +
        (p.title ? '<span class="pc-title">' + escapeHtml(p.title) + '</span>' : '') +
        '<span class="pc-num">' + (i + 1) + '</span>' +
        (doc.pages.length > 1 ? '<span class="pc-del" title="删除本页">×</span>' : '');
      card.addEventListener('click', function (e) {
        if (e.target.closest('.pc-del')) {
          e.stopPropagation();
          if (doc.pages.length <= 1) { UI.toast('至少保留一页'); return; }
          IB.doc.removePage(i);
          UI.updatePageInfo();
          UI.renderPages();
          return;
        }
        goPage(i);
      });
      card.addEventListener('dblclick', function () {
        UI.promptModal('页面标题', p.title || ('第 ' + (i + 1) + ' 页'), function (v) {
          IB.doc.renamePage(i, v || '');
          UI.renderPages();
        });
      });
      box.appendChild(card);
    });

    const add = document.createElement('button');
    add.className = 'page-add';
    add.textContent = '+';
    add.title = '新建页面';
    add.addEventListener('click', addPageAfterCurrent);
    box.appendChild(add);

    // 缩略图：缓存命中直接塞，否则排队渲染，避免一次卡住主线程
    let qi = 0;
    const cards = Array.prototype.slice.call(box.querySelectorAll('.page-card'));
    function step() {
      if (qi >= cards.length) return;
      const card = cards[qi];
      const idx = Number(card.dataset.idx);
      const p = doc.pages[idx];
      if (!p) { qi++; setTimeout(step, 0); return; }
      const key = p.id + '@' + inkCount(p) + '@' + (p.template || '');
      const img = card.querySelector('img');
      const hit = thumbCache.get(key);
      if (hit) { img.src = hit; qi++; setTimeout(step, 0); return; }
      try {
        const url = IB.exporter ? IB.exporter.thumb(idx, 132) : '';
        if (url) { thumbCache.set(key, url); img.src = url; }
      } catch (_) { }
      qi++;
      setTimeout(step, 16);
    }
    setTimeout(step, 0);

    const cur = box.querySelector('.page-card.active');
    if (cur && cur.scrollIntoView) {
      try { cur.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (_) { }
    }
  };

  function addPageAfterCurrent() {
    IB.doc.addPage(IB.doc.pageIndex);
    goPage(IB.doc.pageIndex + 1);
    UI.renderPages();
  }
  UI.addPageAfterCurrent = addPageAfterCurrent;

  /* ---------------- 导出 ---------------- */
  function showExport() {
    const doc = IB.doc.doc;
    const pageName = doc.pages[IB.doc.pageIndex].title || ('第 ' + (IB.doc.pageIndex + 1) + ' 页');
    openModal('导出', 
      '<p class="hint">当前笔记本「' + escapeHtml(doc.title) + '」共 ' + doc.pages.length + ' 页。PDF 会把笔迹按 2 倍分辨率栅格化，任何设备都能打开。</p>' +
      '<div class="export-grid">' +
      '<button class="export-card" data-x="png-one"><b>PNG · 当前页</b><small>' + escapeHtml(pageName) + '</small></button>' +
      '<button class="export-card" data-x="png-all"><b>PNG · 全部页</b><small>选一个文件夹，逐页写出</small></button>' +
      '<button class="export-card" data-x="pdf-one"><b>PDF · 当前页</b><small>单页 PDF</small></button>' +
      '<button class="export-card" data-x="pdf-all"><b>PDF · 全部页</b><small>整本合成一个 PDF</small></button>' +
      '</div>');
    $$('#modalBody [data-x]').forEach(function (b) {
      b.addEventListener('click', function () { closeModal(); runExport(b.dataset.x); });
    });
  }
  UI.showExport = showExport;

  async function runExport(kind) {
    const doc = IB.doc.doc;
    const all = kind.endsWith('-all');
    const indices = all ? doc.pages.map(function (_, i) { return i; }) : [IB.doc.pageIndex];
    const base = (doc.title || 'InkBoard笔记').replace(/[\\/:*?"<>|]/g, '_');

    if (kind.startsWith('png')) {
      if (!all) {
        await exportPng();
        return;
      }
      const dir = await IB.storage.chooseDir();
      if (!dir || dir.canceled) { UI.toast('已取消'); return; }
      UI.toast('正在导出 ' + indices.length + ' 张 PNG…', 6000);
      let done = 0;
      for (let i = 0; i < indices.length; i++) {
        const idx = indices[i];
        const cv = IB.render.renderPageCanvas(idx, 2);
        const b64 = String(cv.toDataURL('image/png')).split(',')[1] || '';
        const nm = base + '-' + String(idx + 1).padStart(2, '0') + '.png';
        await IB.storage.writeInto({ dir: dir.dir, name: nm, b64: b64 });
        done++;
        if (i % 3 === 0) await new Promise(function (r) { setTimeout(r, 0); });
      }
      UI.toast('已导出 ' + done + ' 张 PNG 到所选文件夹', 4000);
      return;
    }

    // PDF
    UI.toast('正在生成 PDF…', 6000);
    await new Promise(function (r) { setTimeout(r, 30); });
    let bytes;
    try {
      bytes = IB.exporter.buildPdf(indices, { scale: 2, quality: 0.92 });
    } catch (e) {
      console.error(e);
      UI.toast('PDF 生成失败：' + e.message, 4000);
      return;
    }
    const b64 = IB.exporter.bytesToB64(bytes);
    const res = await IB.storage.saveBytes({
      b64: b64,
      name: (all ? base : base + '-' + (IB.doc.pageIndex + 1)) + '.pdf',
      filters: [{ name: 'PDF 文档', extensions: ['pdf'] }]
    });
    if (res && res.canceled) { UI.toast('已取消'); return; }
    const kb = Math.round(bytes.length / 1024);
    UI.toast('已导出 PDF（' + indices.length + ' 页 · ' + kb + ' KB）', 4200);
  }
  UI.runExport = runExport;

  /* ---------------- 快捷键 ---------------- */
  function bindKeys() {
    document.addEventListener('keydown', function (e) {
      const tag = (e.target.tagName || '').toUpperCase();
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || e.target.isContentEditable;
      const mod = e.metaKey || e.ctrlKey;

      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) IB.doc.history.redo(); else IB.doc.history.undo();
        UI.renderLayers();
        return;
      }
      if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); IB.doc.history.redo(); return; }
      if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); IB.doc.saveNow('manual').then(function () { UI.toast('已保存'); }); return; }
      if (mod && e.key.toLowerCase() === 'b') { e.preventDefault(); $('#bookDrawer').classList.toggle('open'); UI.refreshBooks(); return; }
      if (mod && e.key.toLowerCase() === 'e') { e.preventDefault(); showExport(); return; }
      if (mod && e.key === '0') { e.preventDefault(); IB.render.fitPage(IB.doc.pageIndex); return; }
      if (mod && (e.key === '=' || e.key === '+')) { e.preventDefault(); IB.render.zoomAt(IB.render.cssW / 2, IB.render.cssH / 2, 1.25); return; }
      if (mod && e.key === '-') { e.preventDefault(); IB.render.zoomAt(IB.render.cssW / 2, IB.render.cssH / 2, 0.8); return; }
      if (typing) return;

      const k = e.key.toLowerCase();
      if (k === 'b') { IB.tools.setTool('pen'); }
      else if (k === 'm') { IB.tools.setTool('marker'); }
      else if (k === 'h') { IB.tools.setTool('highlighter'); }
      else if (k === 'e') { IB.tools.setTool('eraser'); }
      else if (k === 'l') { IB.tools.setTool('lasso'); }
      else if (k === 'v') { IB.tools.setTool('pan'); }
      else if (e.key === 'Escape') { IB.tools.clearSelection(); closeModal(); }
      else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (IB.tools.deleteSelection()) { UI.renderLayers(); e.preventDefault(); }
      }
      else if (e.key === '[' || e.key === ']') {
        const s = IB.doc.doc.settings;
        const tool = IB.tools.effectiveTool();
        if (s.sizes[tool]) {
          s.sizes[tool] = Math.max(0.6, s.sizes[tool] + (e.key === ']' ? 1 : -1));
          UI.syncToolUI(); IB.render.invalidateLive(); IB.doc.scheduleSave();
        }
      }
      else if (e.key === 'PageUp') { goPage(IB.doc.pageIndex - 1); e.preventDefault(); }
      else if (e.key === 'PageDown') { goPage(IB.doc.pageIndex + 1); e.preventDefault(); }
      else if (e.key.startsWith('Arrow') && IB.tools.getSelection()) {
        const d = e.shiftKey ? 10 : 1;
        const dx = e.key === 'ArrowLeft' ? -d : e.key === 'ArrowRight' ? d : 0;
        const dy = e.key === 'ArrowUp' ? -d : e.key === 'ArrowDown' ? d : 0;
        IB.tools.nudgeSelection(dx, dy);
        e.preventDefault();
      }
      else if (['1', '2', '3', '4', '5'].indexOf(e.key) >= 0) {
        const tpl = ['blank', 'line', 'grid', 'dot', 'axis'][parseInt(e.key, 10) - 1];
        IB.doc.setPageTemplate(IB.doc.pageIndex, tpl);
        UI.renderTemplates();
      }
      else if (k === '\\') { $('#panel').classList.toggle('hidden'); }
    });
  }

  /* ---------------- 文档事件 ---------------- */
  function bindDocEvents() {
    IB.doc.on('invalidate', function () { IB.render.invalidate(); });
    IB.doc.on('view', function () { UI.updateZoom(); });
    IB.doc.on('layers', function () { UI.renderLayers(); });
    IB.doc.on('pages', function () { UI.updatePageInfo(); UI.renderPages(); });
    IB.doc.on('settings', function () {
      UI.syncSettings();
      syncBgRow();
      const st = document.getElementById('stage');
      if (st && IB.doc.doc) st.style.background = IB.doc.doc.settings.bgColor || '#12141A';
      IB.render.invalidate();
    });
    IB.doc.on('history', function () {
      $('#btnUndo').disabled = !IB.doc.history.canUndo();
      $('#btnRedo').disabled = !IB.doc.history.canRedo();
    });
    IB.doc.on('dirty', function (dirty) {
      const el = $('#saveState');
      el.classList.toggle('saving', !!dirty);
      el.querySelector('span').textContent = dirty ? '编辑中…' : '已保存';
    });
    IB.doc.on('saving', function () {
      const el = $('#saveState');
      el.classList.add('saving');
      el.querySelector('span').textContent = '保存中…';
    });
    IB.doc.on('saved', function (res) {
      const el = $('#saveState');
      el.classList.remove('saving', 'error');
      el.querySelector('span').textContent = '已保存 ' + new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      IB.doc.emit('history');
    });
    IB.doc.on('save-error', function () {
      const el = $('#saveState');
      el.classList.add('error');
      el.querySelector('span').textContent = '保存失败';
    });
    IB.doc.on('change', function (ev) {
      UI.updatePageInfo();
      if (ev && (ev.reason === 'page' || ev.reason === 'page-add' || ev.reason === 'page-remove')) UI.renderPages();
    });
  }

  UI.refreshAll = function () {
    UI.renderLayers();
    UI.syncSettings();
    UI.updatePageInfo();
    UI.updateZoom();
    syncBgRow();
    const st = document.getElementById('stage');
    if (st && IB.doc.doc) st.style.background = IB.doc.doc.settings.bgColor || '#12141A';
    UI.renderPages();
    UI.refreshBooks();
    $('#btnUndo').disabled = !IB.doc.history.canUndo();
    $('#btnRedo').disabled = !IB.doc.history.canRedo();
  };

  /* 供菜单事件调用 */
  UI.handleMenu = function (action) {
    switch (action) {
      case 'new': IB.app.newDoc(); break;
      case 'open': openDoc(); break;
      case 'save': IB.doc.saveNow('menu').then(function () { UI.toast('已保存'); }); break;
      case 'import-pdf': importPdf(); break;
      case 'export-png': exportPng(); break;
      case 'backups': showBackups(); break;
      case 'undo': IB.doc.history.undo(); break;
      case 'redo': IB.doc.history.redo(); break;
      case 'delete': if (IB.tools.deleteSelection()) UI.renderLayers(); break;
      case 'zoom-in': IB.render.zoomAt(IB.render.cssW / 2, IB.render.cssH / 2, 1.25); break;
      case 'zoom-out': IB.render.zoomAt(IB.render.cssW / 2, IB.render.cssH / 2, 0.8); break;
      case 'zoom-fit': IB.render.fitPage(IB.doc.pageIndex); break;
      case 'prev-page': goPage(IB.doc.pageIndex - 1); break;
      case 'next-page': goPage(IB.doc.pageIndex + 1); break;
      case 'settings': $('#panel').classList.remove('hidden'); break;
      case 'export': showExport(); break;
      case 'export-pdf': runExport('pdf-all'); break;
      case 'notebooks': $('#bookDrawer').classList.toggle('open'); UI.refreshBooks(); break;
      case 'new-page': addPageAfterCurrent(); break;
    }
  };
})(window.IB);