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
  const TEXT_COLORS = ['#22252C', '#C4443B', '#2F5BD8', '#1B7F5A', '#8A4FBF', '#C98412'];
  const TOOL_SIZE_RANGE = {
    pen: [0.8, 18, 0.2],
    fineliner: [0.6, 12, 0.2],
    pencil: [0.8, 16, 0.2],
    brushpen: [2, 60, 0.5],
    marker: [2, 46, 0.5],
    highlighter: [8, 64, 0.5],
    eraser: [6, 72, 0.5],
    text: [10, 120, 1],
    lasso: [1, 10, 1],
    pan: [1, 10, 1]
  };

  /* 六支笔：图标用一段同样的波浪线，靠粗细 / 透明度 / 虚线表达性格 */
  const BRUSH_META = [
    { id: 'pen', name: '钢笔', desc: '压感收尖', sw: 2.4, op: 1 },
    { id: 'fineliner', name: '针管笔', desc: '等粗锐利', sw: 1.5, op: 1 },
    { id: 'pencil', name: '铅笔', desc: '颗粒感', sw: 2.2, op: 0.62, dash: '2 1.4' },
    { id: 'brushpen', name: '毛笔', desc: '强笔锋', sw: 5, op: 0.95 },
    { id: 'marker', name: '马克笔', desc: '实心宽笔', sw: 7, op: 0.9 },
    { id: 'highlighter', name: '荧光笔', desc: '叠加高亮', sw: 10, op: 0.42, color: '#F5C542' }
  ];
  const SQUIGGLE = 'M4 15c4.5-9 8.5-9 12-2s8 6 12-2';

  const UI = (IB.ui = {});
  let toastTimer = null;

  UI.init = function () {
    /* 保存失败别只丢在控制台：用户只看到内容「回去了」却不知道为什么 */
    if (IB.doc && IB.doc.on) {
      IB.doc.on('save-error', function (e) {
        const msg = String((e && e.message) || e || '');
        const tip = /quota|exceed|storage/i.test(msg)
          ? '存不下了：这页图片太大或笔记太多，删几张再试'
          : '写入磁盘失败，先别关窗口';
        UI.toast('保存失败 · ' + tip, 6000);
      });
    }

    UI.applyTheme();
    buildSwatches();
    buildBgRow();
    buildBrushGrids();
    buildTextColors();
    bindTools();
    bindTopbar();
    bindPanel();
    bindPanelTabs();
    bindSync();
    bindTextEditor();
    bindKeys();
    bindShapeDblClick();
    bindDocEvents();
    applyUiPrefs();
    UI.syncToolUI();
    UI.renderLayers();
    UI.syncSettings();
    UI.updatePageInfo();
    UI.updateZoom();
    UI.refreshBooks();
    UI.renderPages();

    initSelectionBar();

    const flash = document.createElement('div');
    flash.className = 'shape-flash';
    flash.id = 'shapeFlash';
    (document.getElementById('board') || document.getElementById('stage')).appendChild(flash);

    setInterval(UI.tickHud, 260);
    // 工具条上的粗细滑杆是常驻的，开机先按真实值铺一次填充
    syncRanges();
  };


  /* ---------------- 选中工具条（1.9.9） ----------------
     套索圈出几笔之后，最想干的事不是"再点一次工具"，而是就地换个颜色把答案标红。
     这条小工具条跟着选择框走，改色、改粗细、复制、删除都在手边。 */
  const SEL_COLORS = ['#20242C', '#D9534F', '#3A6EA5', '#3E8E5A', '#C8925A', '#7A5AA6'];
  let selBar = null, selRAF = 0;

  function buildSelBar() {
    if (selBar) return selBar;
    selBar = document.createElement('div');
    selBar.className = 'selbar hidden';
    selBar.innerHTML =
      '<div class="selbar-colors" id="selColors"></div>' +
      '<span class="selbar-sep"></span>' +
      '<button class="selbar-btn" data-act="thin" title="把选中的笔迹调细一点">−</button>' +
      '<button class="selbar-btn" data-act="thick" title="把选中的笔迹调粗一点">＋</button>' +
      '<span class="selbar-sep"></span>' +
      '<button class="selbar-btn" data-act="copy" title="复制一份（⌘C 也行）">复制</button>' +
      '<button class="selbar-btn" data-act="rec" title="把手写笔迹认成文字（设置里可关）">识别</button>' +
      '<button class="selbar-btn" data-act="card" title="把圈住的这块做成学习卡">卡片</button>' +
      '<button class="selbar-btn danger" data-act="del" title="删掉（Delete 也行）">删除</button>';
    const box = document.getElementById('board') || document.getElementById('stage');
    box.appendChild(selBar);

    const colors = selBar.querySelector('#selColors');
    SEL_COLORS.forEach(function (c) {
      const b = document.createElement('button');
      b.className = 'selbar-dot';
      b.style.background = c;
      b.dataset.color = c;
      b.title = '换成这个颜色';
      b.addEventListener('click', function (ev) {
        ev.stopPropagation();
        if (IB.tools.recolorSelection && IB.tools.recolorSelection(c)) UI.toast('这几笔换成新颜色了');
      });
      colors.appendChild(b);
    });

    selBar.addEventListener('pointerdown', function (ev) { ev.stopPropagation(); });
    selBar.addEventListener('wheel', function (ev) { ev.stopPropagation(); });
    selBar.addEventListener('click', function (ev) {
      const b = ev.target.closest('button[data-act]');
      if (!b) return;
      ev.stopPropagation();
      const act = b.dataset.act;
      if (act === 'thin') IB.tools.resizeSelection(0.8);
      else if (act === 'thick') IB.tools.resizeSelection(1.25);
      else if (act === 'copy') { if (IB.tools.copySelection()) { IB.tools.paste(); UI.toast('复制了一份，拖到想要的位置'); } }
      else if (act === 'rec') {
        if (IB.hwr) IB.hwr.fromSelection();
      }
      else if (act === 'card') {
        if (IB.study) IB.study.makeFromSelection();
      }
      else if (act === 'del') { IB.tools.deleteSelection(); }
    });
    return selBar;
  }

  function syncRecBtn() {
    if (!selBar) return;
    const b = selBar.querySelector('[data-act="rec"]');
    if (!b) return;
    const on = !!(IB.hwr && IB.hwr.cfg && IB.hwr.cfg.enabled);
    b.classList.toggle('hidden', !on);
  }

  function placeSelBar() {
    const sel = IB.tools.getSelection && IB.tools.getSelection();
    if (!sel || !sel.bbox || !selBar) return;
    const v = IB.render.view;
    const cx = (sel.bbox.x + sel.bbox.w / 2) * v.scale + v.x;
    let ty = sel.bbox.y * v.scale + v.y - 46;
    if (ty < 10) ty = (sel.bbox.y + sel.bbox.h) * v.scale + v.y + 14;
    selBar.style.left = Math.round(cx) + 'px';
    selBar.style.top = Math.round(ty) + 'px';
  }

  function loopSelBar() {
    if (!selBar || selBar.classList.contains('hidden')) { selRAF = 0; return; }
    placeSelBar();
    selRAF = requestAnimationFrame(loopSelBar);
  }

  function syncSelColors(sel) {
    const dots = $$('#selColors .selbar-dot');
    if (!sel || !sel.strokes || !sel.strokes.length) { dots.forEach(function (b) { b.classList.remove('active'); }); return; }
    const first = String(sel.strokes[0].color || '').toLowerCase();
    const same = sel.strokes.every(function (s) { return String(s.color || '').toLowerCase() === first; });
    dots.forEach(function (b) {
      b.classList.toggle('active', same && b.dataset.color.toLowerCase() === first);
    });
  }

  function initSelectionBar() {
    buildSelBar();
    IB.tools.onSelection = function (sel) {
      if (!selBar) buildSelBar();
      /* 套索现在也圈文字和图形：只要圈到了东西就把工具条亮出来，
         以前只判 strokes，圈一段文字就没有工具条，改色/删除/做卡片全都够不着。 */
      const nStr = (sel && sel.strokes && sel.strokes.length) || 0;
      const nTxt = (sel && sel.texts && sel.texts.length) || 0;
      const nSh = (sel && sel.shapes && sel.shapes.length) || 0;
      if (!sel || (!nStr && !nTxt && !nSh)) {
        selBar.classList.add('hidden');
        return;
      }
      selBar.classList.remove('hidden');
      syncRecBtn();
      syncSelColors(sel);
      placeSelBar();
      if (!selRAF) selRAF = requestAnimationFrame(loopSelBar);
    };
  }
  UI.initSelectionBar = initSelectionBar;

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
    /* 打开软件的那一瞬间 doc 还没建好，这里得能空跑 */
    const s = (IB.doc.doc && IB.doc.doc.settings) || {};
    if (tool === 'highlighter') return s.highlighterColor || '#F5C542';
    if (tool === 'marker') return s.markerColor || '#FF8A65';
    return s.color || '#20242C';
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
  /* ---------------- 界面配色（1.9.8） ----------------
     一套主题 = 壳色 + 强调色 + 纸色 + 画布底色。以前"画布底色"只动画布，
     标题栏/工具条/面板纹丝不动，看着像换了张纸却还是同一个屋子；
     现在换主题是整屋子一起换。纸色仍可按文档单独微调，以文档里的为准。 */
  const THEMES = [
    { id: 'copper', name: '暖铜', accent: '#C8925A', paper: '#FFFDF7', bg: '#12100E' },
    { id: 'indigo', name: '靛蓝', accent: '#6C8BD6', paper: '#FCFCFE', bg: '#0E1118' },
    { id: 'pine', name: '松绿', accent: '#5FA37F', paper: '#FBFBF5', bg: '#0C1210' },
    { id: 'graphite', name: '石墨', accent: '#9AA6B2', paper: '#F7F7F5', bg: '#101112' },
    { id: 'sakura', name: '樱粉', accent: '#D08C9B', paper: '#FFF8F7', bg: '#14100F' }
  ];
  const THEME_KEY = 'inkboard.theme';
  UI.theme = 'copper';

  function themeOf(id) {
    for (let i = 0; i < THEMES.length; i++) if (THEMES[i].id === id) return THEMES[i];
    return THEMES[0];
  }

  function paintTheme(id) {
    UI.theme = id;
    if (id && id !== 'copper') document.body.dataset.theme = id;
    else document.body.removeAttribute('data-theme');
  }

  function buildThemeRow() {
    const box = $('#themeRow');
    if (!box) return;
    box.innerHTML = '';
    THEMES.forEach(function (t) {
      const cell = document.createElement('div');
      cell.className = 'theme-cell';
      const b = document.createElement('button');
      b.className = 'theme-dot';
      b.dataset.theme = t.id;
      b.title = t.name;
      /* 小样：壳色打底 + 中间一点强调色 + 底边一条纸色细线，
         三种颜色同时露一眼，比纯色圆点更能看出"这套是什么调子" */
      b.style.background = t.bg;
      b.style.color = t.accent;
      b.style.setProperty('--dot-paper', t.paper);
      b.appendChild(document.createElement('i'));
      b.addEventListener('click', function () { UI.setTheme(t.id); });
      const n = document.createElement('div');
      n.className = 'theme-name';
      n.textContent = t.name;
      cell.appendChild(b);
      cell.appendChild(n);
      box.appendChild(cell);
    });
  }

  function syncThemeRow() {
    $$('#themeRow .theme-dot').forEach(function (b) {
      b.classList.toggle('active', b.dataset.theme === UI.theme);
    });
  }

  /* ---------------- 深色 / 浅色（1.10.1） ----------------
     明暗只换"光和纸的距离"：壳、面板、边框、滚动条、滑杆轨道；
     强调色仍由五套配色决定。两件事分开，才不会像以前那样
     "换了个颜色，屋子还是那个屋子"。 */
  const MODE_KEY = 'inkboard.mode';
  UI.mode = 'dark';
  const MODE_LIGHT_BG = {
    '#1b1713': '#EAE3D5', '#12100e': '#EAE3D5', '#0e1118': '#DEE5F0', '#0c1210': '#E0EADD',
    '#101112': '#E8EBEE', '#14100f': '#F5EFE6'
  };
  const MODE_DARK_BG = {
    '#E7E2D8': '#12100E', '#DDE3EC': '#0E1118', '#DFE9DC': '#0C1210',
    '#E6E9EE': '#101112', '#F2EEE3': '#14100F'
  };

  function paintMode(m) {
    UI.mode = m === 'light' ? 'light' : 'dark';
    if (UI.mode === 'light') document.body.dataset.mode = 'light';
    else document.body.removeAttribute('data-mode');
    const box = $('#modePick');
    if (box) {
      $$('#modePick button').forEach(function (b) {
        b.classList.toggle('active', (b.dataset.mode || 'dark') === UI.mode);
      });
    }
  }

  UI.setMode = function (m) {
    paintMode(m);
    try { localStorage.setItem(MODE_KEY, UI.mode); } catch (e) {}
    /* 画布底色在浅色下也要跟着浅：深壳配深画布倒还好，浅壳中间嵌一块深色斑就太突兀。
       这里只改画布那一层，文档里存的值不动——切回深色原样回来。 */
    applyStageBg();
    if (UI.syncRanges) UI.syncRanges(document);
    IB.render.invalidate();
    UI.toast(UI.mode === 'light' ? '切到浅色了——壳变浅，纸还是那张暖白的' : '切回深色');
  };

  /* 把任意底色提亮到浅色模式能用（保留色相，往白里混） */
  function lightened(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
    if (!m) return '#E7E2D8';
    const k = 0.84;
    const r = parseInt(m[1].slice(0, 2), 16), g = parseInt(m[1].slice(2, 4), 16), b = parseInt(m[1].slice(4, 6), 16);
    const j = function (v) { return Math.round(v + (255 - v) * k); };
    return '#' + [j(r), j(g), j(b)].map(function (v) { return ('0' + Math.max(0, Math.min(255, v)).toString(16)).slice(-2); }).join('').toUpperCase();
  }

  function stageBg() {
    const doc = IB.doc.doc;
    const cur = String((doc && doc.settings && doc.settings.bgColor) || '#1B1713');
    if (UI.mode !== 'light') return cur;
    return MODE_LIGHT_BG[cur.toLowerCase()] || lightened(cur);
  }

  function applyStageBg() {
    const st = document.getElementById('stage');
    if (st) st.style.background = stageBg();
  }
  UI.applyStageBg = applyStageBg;
  UI.canvasBg = stageBg;

  function bindModePick() {
    const box = $('#modePick');
    if (!box) return;
    box.addEventListener('click', function (e) {
      const b = e.target.closest('button[data-mode]');
      if (b) UI.setMode(b.dataset.mode);
    });
  }

  /* 启动恢复：只还原外观，绝不碰文档里的纸色 */
  UI.applyTheme = function () {
    let id = 'copper', mode = 'dark';
    try {
      id = localStorage.getItem(THEME_KEY) || 'copper';
      mode = localStorage.getItem(MODE_KEY) || 'dark';
    } catch (e) {}
    paintTheme(themeOf(id).id);
    paintMode(mode);
    bindModePick();
    buildThemeRow();
    syncThemeRow();
  };

  /* 用户主动换主题：外观 + 纸色 + 画布底色一起走，这才叫"换了一整套" */
  UI.setTheme = function (id) {
    const t = themeOf(id);
    paintTheme(t.id);
    try { localStorage.setItem(THEME_KEY, t.id); } catch (e) {}
    const doc = IB.doc.doc;
    if (doc && doc.paper) {
      doc.paper.color = t.paper;
      if (doc.settings) doc.settings.bgColor = t.bg;
      applyStageBg();
      IB.doc.touch();
      IB.doc.scheduleSave();
      IB.render.invalidate();
      const pc = $('#paperColor');
      if (pc) pc.value = t.paper;
      syncBgRow();
      if (UI.renderLayers) UI.renderLayers();
    }
    syncThemeRow();
    UI.toast('配色换成「' + t.name + '」了：外壳、纸张、底色一起变的');
  };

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
    custom.style.background = 'conic-gradient(#FF6B6B,#FFD84D,#4FD1A5,#C8925A,#B47CFF,#FF6B6B)';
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
    applyStageBg();
  }

  function syncBgRow() {
    const cur = (IB.doc.doc.settings.bgColor || '#1B1713').toLowerCase();
    $$('#bgRow .bg-dot').forEach(function (b) {
      b.classList.toggle('active', (b.dataset.color || '').toLowerCase() === cur);
    });
    const inp = $('#bgColorInput');
    if (inp && /^#[0-9a-f]{6}$/i.test(cur)) inp.value = cur;
  }

  /* ---------------- 工具 / 画笔 ---------------- */
  function brushSvg(meta, size, forceLight) {
    const w = size || 26;
    // 工具条上的图标跟随按钮前景色（深色墨色在深色栏上看不清），
    // 弹层里的预览才用笔刷本色 / 荧光黄。
    const stroke = forceLight ? 'currentColor' : (meta.color || 'currentColor');
    /* 铅笔的预览要像铅笔：一层灰晕 + 一段断续的细线 + 一道更淡的笔芯，
       只画一条虚线的话，看着还是支「会断的钢笔」。 */
    if (meta.id === 'pencil' && !forceLight) {
      const sq = 'M4 15c4.5-9 8.5-9 12-2s8 6 12-2';
      return '<svg viewBox="0 0 40 22" width="' + w + '" height="' + Math.round(w * 0.55) + '" fill="none" ' +
        'stroke="' + stroke + '" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="' + sq + '" stroke-width="5.2" opacity="0.10"/>' +
        '<path d="' + sq + '" stroke-width="3.2" opacity="0.30" stroke-dasharray="1.6 0.9"/>' +
        '<path d="' + sq + '" stroke-width="1.5" opacity="0.55" stroke-dasharray="0.8 1.1"/>' +
        '</svg>';
    }
    return '<svg viewBox="0 0 40 22" width="' + w + '" height="' + Math.round(w * 0.55) + '" fill="none" ' +
      'stroke="' + stroke + '" stroke-linecap="round" stroke-linejoin="round" ' +
      'stroke-width="' + meta.sw + '" opacity="' + (forceLight ? 0.95 : meta.op) + '"' +
      (meta.dash ? ' stroke-dasharray="' + meta.dash + '"' : '') + '><path d="' + SQUIGGLE + '"/></svg>';
  }

  function buildBrushGrids() {
    [$('#brushGrid'), $('#brushGridPanel')].forEach(function (box) {
      if (!box) return;
      box.innerHTML = '';
      BRUSH_META.forEach(function (m) {
        const b = document.createElement('button');
        b.className = 'brush-tile';
        b.dataset.brush = m.id;
        b.title = m.name + ' · ' + m.desc;
        b.innerHTML = '<span class="bt-preview">' + brushSvg(m) + '</span>' +
          '<span class="bt-name">' + m.name + '</span>' +
          '<span class="bt-desc">' + m.desc + '</span>';
        b.addEventListener('click', function () {
          IB.tools.setTool(m.id);
          closePops();
        });
        box.appendChild(b);
      });
    });
  }

  function buildTextColors() {
    const box = $('#textColors');
    if (!box) return;
    box.innerHTML = '';
    TEXT_COLORS.forEach(function (c) {
      const b = document.createElement('button');
      b.className = 'mini-swatch';
      b.dataset.color = c;
      b.style.background = c;
      b.title = c;
      b.addEventListener('click', function () { setTextStyle({ color: c }); });
      box.appendChild(b);
    });
    const lab = document.createElement('label');
    lab.className = 'mini-swatch custom';
    lab.title = '自定义文字颜色';
    const inp = document.createElement('input');
    inp.type = 'color';
    inp.id = 'textColorInput';
    inp.value = '#22252C';
    inp.addEventListener('input', function (e) { setTextStyle({ color: e.target.value }); });
    lab.appendChild(inp);
    box.appendChild(lab);
  }

  function bindTools() {
    $$('.tool').forEach(function (btn) {
      if (btn.id === 'btnRec' || btn.id === 'btnInsert' || btn.id === 'btnToolMore') return;   // 录音/插入/更多是开关与弹层，不参与「选工具」
      btn.addEventListener('click', function () {
        if (btn.id === 'btnBrush') {
          // 画笔按钮：当前是笔就弹出换笔，否则切回上次用的笔
          if (IB.tools.isInkTool(IB.tools.effectiveTool())) togglePop('#brushPop', btn);
          else IB.tools.setTool(IB.doc.doc.settings.brush || 'pen');
          return;
        }
        IB.tools.setTool(btn.dataset.tool);
      });
    });
    /* 更多工具：默认把胶带、导图、手写识别、点哪听哪收起来，工具栏只留常用的那几颗；
       点一下展开，选择记在本机，下次开口还是你上次的样子。 */
    const more = document.getElementById('btnToolMore');
    const TK = 'inkboard.toolsExpanded';
    let expanded = false;
    try { expanded = localStorage.getItem(TK) === '1'; } catch (_) { }
    function applyToolDensity() {
      document.body.classList.toggle('tools-compact', !expanded);
      if (more) more.classList.toggle('on', expanded);
    }
    applyToolDensity();
    if (more) {
      /* 第一次打开给个小红点：不然「工具怎么少了几个」会让人以为功能没了 */
      let hinted = false;
      try { hinted = localStorage.getItem('inkboard.toolsHinted') === '1'; } catch (_) { }
      if (!hinted && !expanded) more.classList.add('hint');
      more.addEventListener('click', function (e) {
        e.stopPropagation();
        more.classList.remove('hint');
        try { localStorage.setItem('inkboard.toolsHinted', '1'); } catch (_) { }
        expanded = !expanded;
        try { localStorage.setItem(TK, expanded ? '1' : '0'); } catch (_) { }
        applyToolDensity();
        UI.toast(expanded ? '都摆出来了' : '低频工具收起来了，点 ⋯ 随时展开', 1500);
      });
    }
    UI.applyToolDensity = applyToolDensity;

    /* 插入：一颗按钮弹出图片 / 视频 / 录音，选完自动收起 */
    const ins = $('#btnInsert');
    if (ins) {
      ins.addEventListener('click', function (e) { e.stopPropagation(); togglePop('#insertPop', this); });
      const pop = $('#insertPop');
      if (pop) {
        pop.addEventListener('click', function (e) {
          if (e.target.closest('.ins-item')) setTimeout(closePops, 0);
        });
      }
    }
    $('#btnColor').addEventListener('click', function (e) { e.stopPropagation(); togglePop('#colorPop', this); });
    $('#colorInput').addEventListener('input', function (e) { setColor(e.target.value); });
    $('#sizeSlider').addEventListener('input', function (e) {
      setBrushSize(parseFloat(e.target.value));
    });
    $('#sizeSlider2').addEventListener('input', function (e) {
      setBrushSize(parseFloat(e.target.value));
    });
    const sm = $('#sizeSliderM');
    if (sm) sm.addEventListener('input', function (e) { setBrushSize(parseFloat(e.target.value)); });
    document.addEventListener('click', function (e) {
      if (e.target.closest('.popover') || e.target.closest('#btnBrush') || e.target.closest('#btnColor') || e.target.closest('#btnZoom')) return;
      closePops();
    });
  }

  function setBrushSize(v) {
    const s = IB.doc.doc.settings;
    const tool = IB.tools.effectiveTool();
    if (!s.sizes[tool]) return;
    s.sizes[tool] = Math.round(v * 10) / 10;
    IB.doc.touch();
    IB.doc.scheduleSave();
    UI.syncToolUI();
    IB.render.invalidateLive();
  }

  UI.syncToolUI = function () {
    const tool = IB.tools.effectiveTool();
    const isInk = IB.tools.isInkTool(tool);
    $$('.tool').forEach(function (b) {
      /* 没有 data-tool 的按钮（插入、更多、手写识别…）不是工具，不能跟着 tool===undefined 一起亮 */
      const on = isInk ? b.id === 'btnBrush' : (!!b.dataset.tool && b.dataset.tool === tool);
      b.classList.toggle('active', on);
    });

    // 画笔按钮：图标 + 颜色点 + 尺寸点
    const s = IB.doc.doc ? IB.doc.doc.settings : {};
    const meta = BRUSH_META.filter(function (m) { return m.id === (isInk ? tool : s.brush); })[0] || BRUSH_META[0];
    const glyph = $('#brushGlyph');
    if (glyph) glyph.innerHTML = brushSvg(meta, 24, true);
    const dot = $('#brushDot');
    if (dot) {
      dot.style.background = isInk ? paletteFor(tool) : (s.color || '#22252C');
      dot.style.display = isInk ? 'block' : 'none';
    }

    // 笔刷图块高亮
    $$('.brush-tile').forEach(function (b) {
      b.classList.toggle('active', isInk && b.dataset.brush === tool);
    });

    const range = TOOL_SIZE_RANGE[tool] || TOOL_SIZE_RANGE.pen;
    const val = s.sizes[tool] != null ? s.sizes[tool] : 4;
    [$('#sizeSlider'), $('#sizeSlider2'), $('#sizeSliderM')].forEach(function (el) {
      if (!el) return;
      el.min = range[0]; el.max = range[1]; el.step = range[2];
      el.value = val;
    });
    const sv1 = $('#sizeVal'), sv2 = $('#sizeVal2'), sv3 = $('#sizeValM');
    if (sv1) sv1.textContent = Number(val).toFixed(1);
    if (sv2) sv2.textContent = Number(val).toFixed(1);
    if (sv3) sv3.textContent = Number(val).toFixed(1);

    const color = paletteFor(tool);
    const ci = $('#colorInput');
    if (ci && /^#[0-9a-f]{6}$/i.test(color)) ci.value = color;
    $$('.swatch').forEach(function (b) {
      b.classList.toggle('active', b.dataset.color.toLowerCase() === String(color).toLowerCase());
    });
    const hint = $('#brushHint');
    if (hint) hint.textContent = (IB.ink.BRUSH_NAME[tool] || '钢笔') + ' · ' + Number(val).toFixed(1) + 'px';

    // 橡皮 / 套索 / 平移不出颜色
    const showColor = tool !== 'eraser' && tool !== 'lasso' && tool !== 'pan';
    const sw = $('#swatches'), cp = $('.color-pick');
    if (sw) sw.style.opacity = showColor ? 1 : 0.32;
    if (cp) cp.style.opacity = showColor ? 1 : 0.32;
    const cd = $('#colorDot');
    if (cd) cd.style.opacity = showColor ? 1 : 0.4;
  };

  /* ---------------- 顶栏 ---------------- */
  function bindTopbar() {
    $('#btnUndo').addEventListener('click', function () { IB.doc.history.undo(); });
    $('#btnRedo').addEventListener('click', function () { IB.doc.history.redo(); });
    $('#btnPrevPage').addEventListener('click', function () { goScreen(-1); });
    $('#btnNextPage').addEventListener('click', function () { goScreen(1); });
    $('#btnPageJump').addEventListener('click', function () { openPanel('page'); });
    $('#btnZoom').addEventListener('click', function (e) {
      e.stopPropagation();
      togglePop('#zoomPop', this);
    });
    $$('#zoomPop [data-z]').forEach(function (b) {
      b.addEventListener('click', function () {
        const z = b.dataset.z;
        if (z === 'in') IB.render.zoomAt(IB.render.cssW / 2, IB.render.cssH / 2, 1.25, true);
        else if (z === 'out') IB.render.zoomAt(IB.render.cssW / 2, IB.render.cssH / 2, 0.8, true);
        else if (z === 'fit') IB.render.fitPage(IB.doc.pageIndex);
        else if (z === '100') IB.render.setZoom(1, null, true);
        closePops();
      });
    });
    $('#btnExport').addEventListener('click', showExport);
    $('#btnExportAll').addEventListener('click', showExport);
    $('#btnFull').addEventListener('click', function () { UI.toggleFullscreen(); });
    $('#btnSettings').addEventListener('click', function () { togglePanel(); });
    $('#btnPanelClose').addEventListener('click', function () { closePanel(); });
    $('#btnBooks').addEventListener('click', function () {
      const d = $('#bookDrawer');
      const open = d.classList.toggle('open');
      if (open) UI.refreshBooks();
    });
    $('#btnBookClose').addEventListener('click', function () { $('#bookDrawer').classList.remove('open'); });
    const stabs = $('#stripTabs');
    if (stabs) stabs.addEventListener('click', function (e) {
      const b = e.target.closest('.ps-tab');
      if (b) UI.setStripMode(b.dataset.strip);
    });
    $('#btnNewBook').addEventListener('click', function () { IB.app.newNotebook(); });
    const addPageBtn = $('#btnAddPage2');
    if (addPageBtn) addPageBtn.addEventListener('click', function () { addPageAfterCurrent(); });
    $('#zenExit').addEventListener('click', function () { UI.toggleFullscreen(false); });
    $('#docTitle').addEventListener('change', function (e) {
      IB.doc.doc.title = e.target.value.trim() || '未命名笔记';
      IB.doc.touch();
      IB.doc.saveNow('title');
      IB.doc.emit('change', { reason: 'title' });
    });
  }

  /* ---- 弹层通用 ---- */
  function closePops() {
    $$('.popover').forEach(function (p) { p.classList.remove('show'); });
  }
  function togglePop(sel, anchor) {
    const el = $(sel);
    if (!el) return;
    const wasOpen = el.classList.contains('show');
    closePops();
    if (wasOpen) return;
    el.classList.add('show');
    // 贴住触发按钮：画笔/颜色在左侧竖排，缩放弹层在顶栏右侧
    if (anchor) {
      const r = anchor.getBoundingClientRect();
      const pr = el.getBoundingClientRect();
      if (sel === '#zoomPop') {
        el.style.left = Math.max(8, r.right - pr.width) + 'px';
        el.style.top = (r.bottom + 8) + 'px';
      } else if (document.body.classList.contains('layout-xo')) {
        /* 工具栏横在顶上：弹层从按钮正下方展开，左右夹在窗口内 */
        const left = Math.max(8, Math.min(window.innerWidth - pr.width - 12, r.left - 10));
        el.style.left = left + 'px';
        el.style.top = Math.min(window.innerHeight - pr.height - 12, r.bottom + 10) + 'px';
      } else {
        el.style.left = (r.right + 10) + 'px';
        el.style.top = Math.min(window.innerHeight - pr.height - 12, Math.max(8, r.top - 6)) + 'px';
      }
    }
  }
  UI.closePops = closePops;

  /* ---- 全屏 / 沉浸 ---- */
  UI.isZen = false;
  UI.setZen = function (on) {
    UI.isZen = !!on;
    document.body.classList.toggle('zen', !!on);
    const btn = $('#btnFull');
    if (btn) btn.classList.toggle('active', !!on);
    if (on) closePops();
    setTimeout(function () {
      IB.render.resize();
      IB.tools.refreshRect();
      IB.render.invalidate();
    }, 140);
  };
  UI.toggleFullscreen = async function (force) {
    const next = force == null ? !UI.isZen : !!force;
    let handled = false;
    try {
      if (window.inkboard && window.inkboard.fullscreen) {
        await window.inkboard.fullscreen(next);
        handled = true;
      }
    } catch (_) { handled = false; }
    UI.setZen(next);
    if (!handled) UI.toast(next ? '已进入沉浸模式（浏览器里没有系统全屏）' : '已退出沉浸模式');
    return next;
  };

  /* 翻页按「一屏」走：双页并排时，下一页 = 下一行（+2），
     否则点一下箭头只从左边那页挪到右边那页，画面一动不动，像按钮坏了。 */
  function goScreen(dir) {
    const cols = IB.render.colsNow ? IB.render.colsNow() : 1;
    if (cols <= 1) return goPage(IB.doc.pageIndex + dir);
    const maxRow = Math.floor((IB.doc.doc.pages.length - 1) / cols);
    const row = Math.max(0, Math.min(maxRow, Math.floor(IB.doc.pageIndex / cols) + dir));
    goPage(row * cols);
  }
  UI.goScreen = goScreen;

  function goPage(idx) {
    if (idx < 0 || idx >= IB.doc.doc.pages.length) return;
    UI.commitTextEditor();
    IB.doc.pageIndex = idx;
    IB.tools.clearSelection();
    IB.render.centerOnPage(idx);
    IB.tools.syncPage && IB.tools.syncPage();
    UI.updatePageInfo();
    if (UI.updateAddButtons) UI.updateAddButtons(IB.doc.doc);
    IB.doc.emit('change', { reason: 'page' });
  }
  UI.goPage = goPage;

  /* 平移/缩放只 emit view，不产生内容变更，所以不会触发自动保存 ——
     不补这一下，「看完第 5 页就关掉」下次还是回到第 1 页。 */
  let viewSaveTimer = 0;
  IB.doc.on('view', function () {
    if (viewSaveTimer) return;
    viewSaveTimer = setTimeout(function () {
      viewSaveTimer = 0;
      try { IB.doc.rememberView(); IB.doc.scheduleSave(900); } catch (_) { }
    }, 700);
  });

  /* 点一下画布就收起抽屉：不要一直挡着纸面 */
  document.addEventListener('pointerdown', function (e) {
    const panel = $('#panel');
    if (!panel || panel.classList.contains('hidden')) return;
    if (panel.contains(e.target)) return;
    if (e.target.closest && e.target.closest('#btnSettings')) return;
    closePanel();
  }, true);

  /* ---------------- 设置抽屉 ---------------- */
  function openPanel(tab) {
    const p = $('#panel');
    p.classList.remove('hidden');
    if (tab) selectTab(tab);
    syncRanges(p);
    UI.refreshMem();
    IB.tools.refreshRect();
  }

  /* ---------------- 内存读数 ----------------
     笔记本身是几 MB 级的，真正吃内存的是浏览器替我们留着的位图：
     PDF 页渲染出来的像素、插入图片解码后的像素。这些不进 JS 堆，
     任务管理器里看到的就是它们。给个能按的「释放」，比让人干着急强。 */
  function fmtMb(mb) {
    if (mb == null || mb < 0) return '—';
    return mb >= 100 ? Math.round(mb) + ' MB' : mb.toFixed(1) + ' MB';
  }
  UI.refreshMem = function () {
    const h = $('#memHeap'), pd = $('#memPdf'), im = $('#memImg');
    if (!h || !pd || !im) return;
    try {
      const m = performance.memory;
      h.textContent = m ? fmtMb(m.usedJSHeapSize / 1048576) : '—';
    } catch (_) { h.textContent = '—'; }
    try {
      const st = IB.pdf && IB.pdf.cacheStats ? IB.pdf.cacheStats() : null;
      pd.textContent = st ? fmtMb(st.mb) : '—';
    } catch (_) { pd.textContent = '—'; }
    try {
      const st = IB.render.imageCacheStats ? IB.render.imageCacheStats() : null;
      im.textContent = st ? fmtMb(st.mb) : '—';
    } catch (_) { im.textContent = '—'; }
  };
  UI.freeMemory = function () {
    let freed = 0;
    try { if (IB.pdf && IB.pdf.trimAll) IB.pdf.trimAll(); } catch (_) { }
    try { if (IB.render && IB.render.clearImageCache) freed = IB.render.clearImageCache(); } catch (_) { }
    try { if (IB.render && IB.render.invalidate) IB.render.invalidate(); } catch (_) { }
    UI.refreshMem();
    UI.toast('已释放位图缓存' + (freed ? '（' + freed + ' 张图片）' : '') + '，翻到哪页会自动重画', 2200);
  };

  /* 滑块的值画成一段填充：不用去读右边那串数字，一眼就知道现在多粗、多强 */
  function paintRange(el) {
    if (!el || el.type !== 'range') return;
    const min = el.min === '' ? 0 : parseFloat(el.min);
    const max = el.max === '' ? 100 : parseFloat(el.max);
    const v = parseFloat(el.value);
    const p = max > min ? Math.max(0, Math.min(1, (v - min) / (max - min))) : 0;
    el.style.setProperty('--p', (p * 100).toFixed(2) + '%');
  }
  function syncRanges(root) {
    const list = (root || document).querySelectorAll('input[type="range"]');
    for (let i = 0; i < list.length; i++) paintRange(list[i]);
  }
  UI.paintRange = paintRange;
  UI.syncRanges = syncRanges;
  document.addEventListener('input', function (e) { paintRange(e.target); }, true);
  document.addEventListener('change', function (e) { paintRange(e.target); }, true);
  function closePanel() {
    $('#panel').classList.add('hidden');
    IB.tools.refreshRect();
  }
  function togglePanel() {
    const p = $('#panel');
    if (p.classList.contains('hidden')) openPanel(); else closePanel();
  }
  UI.openPanel = openPanel;
  UI.closePanel = closePanel;
  UI.togglePanel = togglePanel;

  function selectTab(name) {
    $$('#panelTabs button').forEach(function (b) { b.classList.toggle('active', b.dataset.tab === name); });
    $$('.panel-tab').forEach(function (s) { s.classList.toggle('active', s.dataset.tab === name); });
    const body = document.querySelector('.panel-body');
    if (body) body.scrollTop = 0;
    if (name === 'study' && UI.renderStudyPane) UI.renderStudyPane();
  }
  UI.selectTab = selectTab;

  function bindPanelTabs() {
    $('#panelTabs').addEventListener('click', function (e) {
      const b = e.target.closest('button[data-tab]');
      if (b) selectTab(b.dataset.tab);
    });
  }

  /* ---------------- 底部页面条：可隐藏 ---------------- */
  const UI_PREF_KEY = 'inkboard.ui';
  function uiPrefs() {
    try { return JSON.parse(localStorage.getItem(UI_PREF_KEY) || '{}') || {}; } catch (_) { return {}; }
  }
  function setUiPref(k, v) {
    const p = uiPrefs();
    p[k] = v;
    try { localStorage.setItem(UI_PREF_KEY, JSON.stringify(p)); } catch (_) { }
  }

  UI.toggleStrip = function (force) {
    /* 边缘悬停开着时，页面条由贴边唤出接管，这里的开关就别再改布局了 */
    if (document.body.classList.contains('edge-live')) {
      UI.toast('边缘悬停已开：页面条改成贴边唤出，鼠标贴住左边缘（或下边缘）就出来', 2400);
      return false;
    }
    const next = force == null ? !document.body.classList.contains('no-strip') : !!force;
    document.body.classList.toggle('no-strip', next);
    setUiPref('noStrip', next);
    const chk = $('#chkStrip');
    if (chk) chk.checked = !next;
    // 画布区域变了，重算尺寸与命中矩形
    IB.render.resize();
    IB.tools.refreshRect();
    IB.render.centerOnPage(IB.doc.pageIndex);
    return next;
  };

  /* ---------------- 边缘悬停唤出面板 ----------------
     鼠标贴到屏幕边缘时，把平时藏起来的面板叫出来：
       上边 -> 工具条（Xournal 布局）
       左边 -> 页面缩略图（Xournal）/ 工具条（经典）
       下边 -> 页面缩略图（经典）
       右边 -> 笔记本抽屉
     默认关闭。这种「自己冒出来」的东西一旦默认开，总在你不想看它的时候挡画面。 */
  const EDGE_HOT = 8;      // 距边缘多少像素算贴边
  /* 上边这条不能按 8 像素算：窗口顶上先是标题栏（54px），再往上是 macOS 的菜单栏，
     鼠标根本没法稳稳停在「视口最上沿 8px」里。改成覆盖整条标题栏再加一点余量，
     全屏（zen）没有标题栏，就直接让顶上 22px 都能唤出。 */
  const EDGE_TOP_ZEN = 22;
  const EDGE_HOLD = 340;   // 离开后多久收回（毫秒），留出从边缘移到面板的时间
  let edgeCur = null, edgeTimer = 0, edgeRaf = 0, edgePt = null;
  /* 指针进热区后先等一小会儿才真的弹出来。
     以前是「碰到边缘 8px 就弹」，鼠标斜着划过左边缘、或者从窗口外扫回来，
     面板就自己蹦出来挡在纸上——写字的人最烦这个。 */
  const EDGE_DWELL = 300;
  let edgeWant = null, edgeDwellTimer = 0;
  /* 缩放/平移之后把贴边唤出锁死：这两类操作手在滚轮或触控板上，光标是不动的。
     用「时间窗口」不够 —— 窗口一过，光标还停在边缘的话面板照样会滑出来。
     改成「锁」：动过视图就锁住，直到指针真的位移超过 6px 才解锁。
     你缩放时手不在鼠标上，指针没动，它就永远不会弹。 */
  let edgeLocked = false, edgeLastViewOp = 0;
  const EDGE_UNLOCK_PX = 10;
  /* 视图操作之后的静默期：触控板捏合时手指一移动，光标会跟着漂，
     那不是「用户要把面板叫出来」。这段时间里的指针活动只更新坐标，不参与边缘判定。 */
  const EDGE_VIEW_GRACE = 520;

  function edgeLive() { return document.body.classList.contains('edge-live'); }

  function edgeTopY() {
    if (document.body.classList.contains('zen')) return EDGE_TOP_ZEN;
    const tb = document.querySelector('.titlebar');
    const h = tb ? tb.getBoundingClientRect().height : 0;
    return h + 10;
  }
  function edgeMap() {
    const xo = document.body.classList.contains('layout-xo');
    /* 右边不再挂笔记本：笔记本列表已经搬到页面条里，用条头的「笔记本」切过去。
       右侧留空，免得贴着屏幕右边划一下就冒出个抽屉挡纸。 */
    return xo
      ? { top: $('#toolbar'), left: $('#pageStrip'), bottom: null, right: null }
      : { top: null, left: $('#toolbar'), bottom: $('#pageStrip'), right: null };
  }
  function edgeDrawer(on) {
    const d = $('#bookDrawer');
    if (!d) return;
    if (on) { d.classList.add('open'); if (UI.refreshBooks) UI.refreshBooks(); }
    else d.classList.remove('open');
  }
  function edgeClear() {
    const m = edgeMap();
    ['top', 'left', 'bottom'].forEach(function (k) { if (m[k]) m[k].classList.remove('peek'); });
    if (edgeCur === 'right') edgeDrawer(false);
    edgeCur = null;
  }
  UI.edgeClear = edgeClear;

  function edgeShow(want) {
    const m = edgeMap();
    if (!m[want] && want !== 'right') return;
    if (edgeCur === want) return;
    ['top', 'left', 'bottom'].forEach(function (k) { if (k !== want && m[k]) m[k].classList.remove('peek'); });
    if (edgeCur === 'right') edgeDrawer(false);
    edgeCur = want;
    if (want === 'right') edgeDrawer(true);
    else m[want].classList.add('peek');
  }

  function edgeTick() {
    edgeRaf = 0;
    const pt = edgePt;
    if (!pt || !edgeLive()) return;
    if (edgeLocked) {
      if (edgeDwellTimer) { clearTimeout(edgeDwellTimer); edgeDwellTimer = 0; edgeWant = null; }
      return;
    }
    const m = edgeMap();
    const W = window.innerWidth, H = window.innerHeight;

    /* 指针已经落在唤出来的面板里 -> 按住它，别再收。
       留 10px 容差：面板是滑出来的，动画跑到一半时 rect 还没到位，
       严格比较会把「鼠标已经在面板上」当成「离开了」，刚弹出就缩回去。 */
    if (edgeCur) {
      const el = edgeCur === 'right' ? $('#bookDrawer') : m[edgeCur];
      if (el) {
        const r = el.getBoundingClientRect();
        const pad = 10;
        if (pt.x >= r.left - pad && pt.x <= r.right + pad && pt.y >= r.top - pad && pt.y <= r.bottom + pad) {
          if (edgeTimer) { clearTimeout(edgeTimer); edgeTimer = 0; }
          return;
        }
      }
    }

    let want = null;
    if (m.top && pt.y <= edgeTopY()) want = 'top';
    else if (m.left && pt.x <= EDGE_HOT) want = 'left';
    else if (m.bottom && pt.y >= H - EDGE_HOT) want = 'bottom';
    else if (m.right && pt.x >= W - EDGE_HOT) want = 'right';

    if (!want) {
      /* 离开了热区：取消还没兑现的唤出，并安排收回 */
      if (edgeDwellTimer) { clearTimeout(edgeDwellTimer); edgeDwellTimer = 0; edgeWant = null; }
      if (edgeCur && !edgeTimer) {
        edgeTimer = setTimeout(function () { edgeTimer = 0; edgeClear(); }, EDGE_HOLD);
      }
      return;
    }

    if (edgeTimer) { clearTimeout(edgeTimer); edgeTimer = 0; }
    if (edgeCur === want) return;

    /* 在热区里要待够 EDGE_DWELL 才真弹：鼠标斜着划过左边缘不再把面板顶出来 */
    if (edgeDwellTimer) {
      if (edgeWant === want) return;
      clearTimeout(edgeDwellTimer);
      edgeDwellTimer = 0;
    }
    edgeWant = want;
    edgeDwellTimer = setTimeout(function () {
      edgeDwellTimer = 0;
      const w = edgeWant;
      edgeWant = null;
      if (!w || !edgeLive() || edgeLocked) return;
      /* 到期前这一小会儿里要是动过视图（缩放、平移），就不弹 —— 定时器排下去之后
         才开始缩放的情况，靠这一步兜住。 */
      if (performance.now() - edgeLastViewOp < EDGE_VIEW_GRACE) return;
      /* 也别信排期那一刻的判断：到期时指针得还在热区里 */
      const p2 = edgePt;
      if (!p2) return;
      const m2 = edgeMap();
      const W2 = window.innerWidth, H2 = window.innerHeight;
      const still =
        (w === 'top' && m2.top && p2.y <= edgeTopY()) ||
        (w === 'left' && m2.left && p2.x <= EDGE_HOT) ||
        (w === 'bottom' && m2.bottom && p2.y >= H2 - EDGE_HOT) ||
        (w === 'right' && m2.right && p2.x >= W2 - EDGE_HOT);
      if (!still) return;
      edgeShow(w);
    }, EDGE_DWELL);
  }

  function edgeMove(e) {
    if (!edgeLive()) return;
    /* 设置面板/弹层开着时不动手，否则鼠标在右侧滑一下就把笔记本抽屉顶出来了 */
    const pn = $('#panel');
    if (pn && !pn.classList.contains('hidden')) return;
    if (document.querySelector('.popover.show') || $('#modalMask').classList.contains('show')) return;
    /* 只认鼠标：笔和手指贴边通常是正在写字，别在这儿抢戏 */
    if (e.pointerType && e.pointerType !== 'mouse') return;
    const nx = e.clientX, ny = e.clientY;
    const prev = edgePt;
    edgePt = { x: nx, y: ny };
    /* 刚动过视图（缩放/平移）的这一小会儿，指针活动一律不算数。
       触控板捏合缩放时两指质心在动，光标会跟着飘到左边去——以前这些漂移
       全被当成「鼠标甩到边缘」，放大到一定程度就正好飘进热区把面板顶出来。 */
    if (performance.now() - edgeLastViewOp < EDGE_VIEW_GRACE) return;
    /* 光标原地抖动（1~2px）也不该算「把鼠标甩到边上」 */
    const moved = !prev || Math.abs(nx - prev.x) > 2 || Math.abs(ny - prev.y) > 2;
    const bigMove = !prev || Math.abs(nx - prev.x) > EDGE_UNLOCK_PX || Math.abs(ny - prev.y) > EDGE_UNLOCK_PX;
    if (edgeLocked) {
      if (!bigMove) return;
      edgeLocked = false;
    }
    if (!moved) return;
    if (!edgeRaf) edgeRaf = requestAnimationFrame(edgeTick);
  }
  document.addEventListener('pointermove', edgeMove, { passive: true });
  /* 鼠标直接穿过窗口边缘出去时，pointermove 不再进来，
     那 340ms 的收回计时器根本等不到下一次移动——顺手在离开窗口时立刻收。 */
  document.addEventListener('pointerleave', function () {
    if (edgeDwellTimer) { clearTimeout(edgeDwellTimer); edgeDwellTimer = 0; edgeWant = null; }
    if (edgeCur) edgeClear();
  });
  window.addEventListener('blur', function () {
    if (edgeDwellTimer) { clearTimeout(edgeDwellTimer); edgeDwellTimer = 0; edgeWant = null; }
    if (edgeCur) edgeClear();
  });

  /* 视图动过（缩放/平移）之后锁住贴边唤出，直到指针真的挪动过 */
  UI.edgeHold = function () {
    edgeLocked = true;
    edgeLastViewOp = performance.now();
    if (edgeDwellTimer) { clearTimeout(edgeDwellTimer); edgeDwellTimer = 0; edgeWant = null; }
  };

  UI.setEdgeHover = function (on) {
    const next = !!on;
    document.body.classList.toggle('edge-live', next);
    try { localStorage.setItem('inkboard.edgeHover', next ? '1' : '0'); } catch (_) { }
    if (!next) edgeClear();
    else {
      /* 页面条改由「贴边唤出」接管，先把 no-strip 摘掉，免得被 display:none 压死 */
      document.body.classList.remove('no-strip');
      const chk = $('#chkStrip');
      if (chk) chk.checked = true;
      setUiPref('noStrip', false);
    }
    const chk = $('#edgeToggle');
    if (chk) chk.checked = next;
    requestAnimationFrame(function () {
      IB.render.resize();
      IB.tools.refreshRect();
      IB.render.centerOnPage(IB.doc.pageIndex);
    });
    return next;
  };

  /* 布局：classic（工具在左、页面在下）/ xo（工具在顶、页面在左） */
  UI.layout = 'classic';
  UI.setLayout = function (name) {
    const next = name === 'xo' ? 'xo' : 'classic';
    UI.layout = next;
    document.body.classList.toggle('layout-xo', next === 'xo');
    IB.render.gutterTop = next === 'xo' ? 56 : 0;
    setUiPref('layout', next);
    $$('#layoutPick button').forEach(function (b) {
      b.classList.toggle('active', b.dataset.layout === next);
    });
    /* 画布可用宽度变了（页面条从底部挪到左边），要重算尺寸与命中矩形。
       放到下一帧做，等 flex 重排之后再量。 */
    requestAnimationFrame(function () {
      IB.render.resize();
      IB.tools.refreshRect();
      IB.render.centerOnPage(IB.doc.pageIndex);
      UI.renderPages();          // 缩略图尺寸变了（132 → 196），重出一遍
      const cur = $('#pageList') && $('#pageList').querySelector('.page-card.active');
      if (cur && cur.scrollIntoView) {
        try { cur.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (_) { }
      }
    });
    return next;
  };

  function applyUiPrefs() {
    /* 1.9.3 起性能 HUD 默认不显示。老笔记里那个值是早期默认值写进去的 true，
       升级时统一关一次（记 hudV2 标记，之后用户手动打开就不再覆盖）。 */
    const st = IB.doc && IB.doc.doc && IB.doc.doc.settings;
    if (st && !st.hudV2) {
      st.hudV2 = true;
      if (st.showHud) { st.showHud = false; try { IB.doc.touch(); } catch (_) { } }
    }
    const p = uiPrefs();
    if (p.noStrip) {
      document.body.classList.add('no-strip');
    }
    if (p.layout === 'xo') {
      UI.layout = 'xo';
      document.body.classList.add('layout-xo');
    }
    IB.render.gutterTop = UI.layout === 'xo' ? 56 : 0;
    $$('#layoutPick button').forEach(function (b) {
      b.classList.toggle('active', b.dataset.layout === UI.layout);
    });
    const chk = $('#chkStrip');
    if (chk) chk.checked = !p.noStrip;
    /* 边缘悬停：存独立的 localStorage，第一次启动默认关 */
    let edgeOn = false;
    try { edgeOn = localStorage.getItem('inkboard.edgeHover') === '1'; } catch (_) { }
    if (edgeOn) {
      document.body.classList.add('edge-live');
      document.body.classList.remove('no-strip');
    }
    const echk = $('#edgeToggle');
    if (echk) echk.checked = edgeOn;
    try { UI.stripMode = localStorage.getItem('inkboard.stripMode') === 'books' ? 'books' : 'pages'; } catch (_) { }
    $$('#stripTabs .ps-tab').forEach(function (b) {
      b.classList.toggle('active', b.dataset.strip === UI.stripMode);
    });
  }
  UI.applyUiPrefs = applyUiPrefs;

  /* ---------------- 云同步 UI ---------------- */
  /* 按后端切换两组输入框（两套地址各存各的，不会互相覆盖） */
  function paintProvider(p) {
    $$('#syncProvider button').forEach(function (b) { b.classList.toggle('on', b.dataset.p === p); });
    $$('[data-when]').forEach(function (box) { box.hidden = box.dataset.when !== p; });
  }
  UI.paintProvider = paintProvider;

  function syncFill() {
    const c = IB.cloud.cfg();
    const set = function (sel, v) { const el = $(sel); if (el) el.value = v == null ? '' : v; };
    set('#syncUrl', c.url);
    set('#syncDir', c.dir || 'InkBoard');
    set('#syncUser', c.username);
    set('#syncPass', c.password);
    set('#syncCfUrl', c.urlCf);
    set('#syncCfToken', c.tokenCf);
    const autoEl = $('#syncAuto');
    if (autoEl) autoEl.checked = c.auto !== false;
    paintProvider(c.provider || 'webdav');
    paintSyncState(c);
  }
  UI.syncFill = syncFill;

  function paintSyncState(c) {
    const dot = $('#syncDot');
    const btn = $('#btnSync');
    const st = $('#syncStatus');
    const on = IB.cloud.ready ? IB.cloud.ready(c) : !!(c.url && c.username);
    if (dot) {
      dot.className = 'sync-dot' + (on ? (c.lastMsg ? ' ok' : ' on') : '');
      dot.title = on ? '云同步已开启' : '云同步未配置';
    }
    if (btn) btn.classList.toggle('sync-on', on);
    if (st) {
      if (!on) st.textContent = '未配置 · 笔记始终以本机为准，同步只是多一份备份和跨设备带回';
      else if (c.lastAt) st.textContent = '上次同步：' + new Date(c.lastAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) + ' · ' + (c.lastMsg || '');
      else st.textContent = '已配置，点「立即同步」跑第一次';
    }
  }

  UI.setSyncStatus = function (msg, ok) {
    const st = $('#syncStatus');
    if (st) { st.textContent = msg; st.classList.toggle('bad', !ok); }
    const dot = $('#syncDot');
    if (dot) dot.className = 'sync-dot ok' + (ok ? '' : ' bad');
  };

  function syncBusy(on) {
    ['#btnSyncTest', '#btnSyncNow', '#btnSyncSave'].forEach(function (sel) {
      const el = $(sel);
      if (el) el.disabled = !!on;
    });
  }

  let syncRunning = false;
  async function doSync(manual) {
    if (syncRunning) return;
    const c = IB.cloud.save({
      url: ($('#syncUrl') || {}).value || '',
      dir: ($('#syncDir') || {}).value || 'InkBoard',
      username: ($('#syncUser') || {}).value || '',
      password: ($('#syncPass') || {}).value || '',
      urlCf: ($('#syncCfUrl') || {}).value || '',
      tokenCf: ($('#syncCfToken') || {}).value || '',
      auto: !!($('#syncAuto') || {}).checked
    });
    if (!IB.cloud.ready(c)) {
      UI.toast(c.provider === 'cf' ? '先填 Worker 地址和同步口令' : '先填服务器地址和账号');
      IB.selectTab && IB.selectTab('more');
      return;
    }
    syncRunning = true;
    syncBusy(true);
    UI.setSyncStatus('正在同步…', true);
    const r = await IB.cloud.run(c);
    syncRunning = false;
    syncBusy(false);
    UI.setSyncStatus(r.msg, r.ok);
    paintSyncState(IB.cloud.cfg());
    if (r.list && r.list.length) { UI.refreshBooks && UI.refreshBooks(); }
    if (manual || !r.ok) UI.toast(r.ok ? '同步完成：' + r.msg : '同步没成功：' + r.msg, r.ok ? 3000 : 6000);
  }
  UI.doSync = doSync;

  function bindSync() {
    if (!IB.cloud) return;
    syncFill();
    const saveCfg = function () {
      const c = IB.cloud.save({
        provider: (IB.cloud.cfg().provider || 'webdav'),
        url: ($('#syncUrl') || {}).value || '',
        dir: ($('#syncDir') || {}).value || 'InkBoard',
        username: ($('#syncUser') || {}).value || '',
        password: ($('#syncPass') || {}).value || '',
        urlCf: ($('#syncCfUrl') || {}).value || '',
        tokenCf: ($('#syncCfToken') || {}).value || '',
        auto: !!($('#syncAuto') || {}).checked
      });
      paintSyncState(c);
      return c;
    };
    $$('#syncProvider button').forEach(function (b) {
      b.addEventListener('click', function () {
        IB.cloud.save({ provider: b.dataset.p });
        paintProvider(b.dataset.p);
        paintSyncState(IB.cloud.cfg());
        UI.toast(b.dataset.p === 'cf' ? '用 Cloudflare（自己的 R2 桶）' : '用 WebDAV 网盘');
      });
    });
    /* 常见网点一键填好：地址模板 + 注意点。填完还是要自己点「保存设置」。 */
    const PRESETS = {
      openlist: {
        url: 'http://127.0.0.1:5244/dav',
        dir: 'InkBoard',
        tip: '先在本机（或 NAS、VPS）跑 OpenList，把百度网盘挂进去，挂载路径叫「百度网盘」的话地址就是 ' +
          'http://127.0.0.1:5244/dav/百度网盘；账号密码填 OpenList 的登录账号，不是百度账号。' +
          '非会员下载受限速影响，几 MB 一本的笔记同步会慢，适合当备份。'
      },
      jianguoyun: {
        url: 'https://dav.jianguoyun.com/dav/',
        dir: 'InkBoard',
        tip: '地址填这个就行；密码是坚果云后台「安全选项 → 应用密码」生成的那一串，不是登录密码。'
      },
      synology: {
        url: 'http://192.168.1.100:5005/',
        dir: 'InkBoard',
        tip: '群晖要在套件中心装「WebDAV Server」，端口默认 5005（http）/ 5006（https），把地址里的 IP 换成你的 NAS。'
      }
    };
    $$('#syncPreset [data-preset]').forEach(function (b) {
      b.addEventListener('click', function () {
        const p = PRESETS[b.dataset.preset];
        if (!p) return;
        const u = $('#syncUrl');
        if (u) u.value = p.url;
        const d = $('#syncDir');
        if (d) d.value = p.dir;
        const h = $('#syncPresetHint');
        if (h) { h.textContent = p.tip; h.hidden = false; }
      });
    });

    ['#syncUrl', '#syncDir', '#syncUser', '#syncPass', '#syncCfUrl', '#syncCfToken'].forEach(function (sel) {
      const el = $(sel);
      if (el) el.addEventListener('change', saveCfg);
    });
    const autoEl = $('#syncAuto');
    if (autoEl) autoEl.addEventListener('change', function () { saveCfg(); UI.toast(autoEl.checked ? '保存后会自动同步' : '已关闭自动同步'); });

    const t = $('#btnSyncTest');
    if (t) t.addEventListener('click', async function () {
      syncBusy(true);
      UI.setSyncStatus('正在连接…', true);
      const c = saveCfg();
      const r = await IB.cloud.test(c);
      syncBusy(false);
      UI.setSyncStatus(r.msg, r.ok);
      UI.toast(r.ok ? r.msg : r.msg, r.ok ? 3000 : 6000);
    });

    const n = $('#btnSyncNow');
    if (n) n.addEventListener('click', function () { doSync(true); });

    const sv = $('#btnSyncSave');
    if (sv) sv.addEventListener('click', function () { const c = saveCfg(); UI.toast(c.enabled ? '设置已保存' : '设置已保存（还差地址或账号）'); });

    const top = $('#btnSync');
    if (top) top.addEventListener('click', function () {
      const c = IB.cloud.cfg();
      if (!c.enabled) { IB.selectTab && IB.selectTab('more'); UI.toast('先在「资料」里把云同步配好'); return; }
      doSync(true);
    });
  }
  UI.bindSync = bindSync;

  function bindPanel() {
    const chkStrip = $('#chkStrip');
    if (chkStrip) chkStrip.addEventListener('change', function () { UI.toggleStrip(!chkStrip.checked); });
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

    const bNewDeck = $('#btnNewDeck');
    if (bNewDeck) bNewDeck.addEventListener('click', function () {
      UI.promptModal('新建卡组', '历史·东汉末年', function (name) {
        if (!name) return;
        IB.study.addDeck(name);
        UI.renderStudyPane();
        UI.toast('卡组建好了：套索圈住要背的内容，点工具条上的「卡片」', 4200);
      });
    });
    const bExpCards = $('#btnExportCards');
    if (bExpCards) bExpCards.addEventListener('click', function () { IB.study.exportCsv(); });
    const bOutline = $('#btnOutline');
    if (bOutline) bOutline.addEventListener('click', function () { UI.showOutline(); });

    $('#btnAddPage').addEventListener('click', function () {
      addPageAfterCurrent();
    });
    $('#btnDelPage').addEventListener('click', function () {
      if (IB.doc.doc.pages.length <= 1) { UI.toast('至少保留一页'); return; }
      IB.doc.removePage(IB.doc.pageIndex);
      UI.updatePageInfo();
    });

    const spacing = $('#spacingSlider');
    if (spacing) {
      spacing.addEventListener('input', function (e) {
        const v = parseInt(e.target.value, 10);
        $('#spacingVal').textContent = v;
        IB.doc.setPaper({ spacing: v }, '行距');
      });
    }
    const margin = $('#marginToggle');
    if (margin) {
      margin.addEventListener('change', function (e) {
        IB.doc.setPaper({ showMargin: e.target.checked }, e.target.checked ? '显示页边线' : '隐藏页边线');
      });
    }
    /* 无限画布：纸不再有边界，整片画面都是纸，往哪写都行 */
    const spread = $('#spreadToggle');
    if (spread) {
      spread.addEventListener('change', function (e) {
        const on = !!e.target.checked;
        if (IB.doc.isCanvas && IB.doc.isCanvas()) {
          UI.toast('无限画布里没有「页」，先切回分页再开双页', 3200);
          e.target.checked = false;
          return;
        }
        IB.render.setCols(on ? 2 : 1);
        UI.renderPages();
        UI.toast(on ? '双页并排：左页右页摊开，翻页一次走两页' : '回到单页竖排', 2600);
      });
    }

    const tile = $('#tileToggle');
    if (tile) {
      tile.addEventListener('change', function (e) {
        const on = !!e.target.checked;
        IB.doc.setFlow(on ? 'canvas' : 'paged');
        IB.ui.renderPages();
        IB.ui.syncSettings();     /* 无限画布时把「双页」开关置灰，免得点了没反应 */
        IB.render.fitPage(IB.doc.pageIndex);
        if (on) {
          UI.toast('无限画布：整片画面都是纸，往哪写都行，不用翻页。其它页先收起来，切回分页就能看到', 4600);
        } else {
          UI.toast('已切回分页模式，画布内容按纸宽折回一页一页', 3600);
        }
      });
    }

    $('#curveSlider').addEventListener('input', function (e) {
      IB.doc.doc.settings.pressureCurve = parseFloat(e.target.value);
      $('#curveVal').textContent = parseFloat(e.target.value).toFixed(2);
      IB.doc.doc.settings.feelPreset = 'custom';
      UI.syncFeel();
      IB.doc.touch(); IB.doc.scheduleSave();
    });
    $('#smoothSlider').addEventListener('input', function (e) {
      IB.doc.doc.settings.smoothing = parseFloat(e.target.value);
      $('#smoothVal').textContent = Math.round(parseFloat(e.target.value) * 100) + '%';
      IB.doc.doc.settings.feelPreset = 'custom';
      UI.syncFeel();
      IB.doc.touch(); IB.doc.scheduleSave();
    });
    $('#feelPreset').addEventListener('click', function (e) {
      const b = e.target.closest('button');
      if (!b) return;
      UI.applyFeel(b.dataset.feel);
    });
    $('#flavorPick').addEventListener('click', function (e) {
      const b = e.target.closest('button');
      if (!b) return;
      IB.doc.setSetting('inkFlavor', parseFloat(b.dataset.flavor));
      UI.syncSettings();
      UI.toast(parseFloat(b.dataset.flavor) > 0 ? '笔锋已开，会按速度收放' : '笔锋已关，线宽只听压感', 1600);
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
    $('#edgeToggle').addEventListener('change', function (e) { UI.setEdgeHover(e.target.checked); });
    if ($('#btnMemFree')) $('#btnMemFree').addEventListener('click', function () { UI.freeMemory(); });
    $('#hwrFixToggle').addEventListener('change', function (e) {
      if (IB.hwr) IB.hwr.setAutocorrect(e.target.checked);
      UI.toast(e.target.checked ? '英文纠错开了' : '英文纠错关了，认成什么就是什么');
    });
    $('#hwrToggle').addEventListener('change', function (e) {
      if (IB.hwr) IB.hwr.setEnabled(e.target.checked);
      syncRecBtn();
      UI.toast(e.target.checked ? '手写识别开了，套索圈住笔迹就能认字' : '手写识别关了');
    });
    $('#btnKeys').addEventListener('click', function () { UI.showShortcuts(); });
    $('#hudToggle').addEventListener('change', function (e) {
      IB.doc.setSetting('showHud', e.target.checked);
      $('#hud').classList.toggle('hidden', !e.target.checked);
    });
    /* HUD 自己也能收：点一下那排数字就消失，设置里的开关跟着同步 */
    const hudEl = $('#hud');
    if (hudEl) {
      hudEl.title = '点一下收起（⌘⇧H 再打开）';
      hudEl.addEventListener('click', function () {
        IB.doc.setSetting('showHud', false);
        hudEl.classList.add('hidden');
        const t = $('#hudToggle');
        if (t) t.checked = false;
      });
    }
    const layoutPick = $('#layoutPick');
    if (layoutPick) {
      layoutPick.addEventListener('click', function (e) {
        const b = e.target.closest('button[data-layout]');
        if (!b) return;
        UI.setLayout(b.dataset.layout);
        UI.toast(UI.layout === 'xo' ? '已切到 Xournal 布局：工具在顶、页面在左' : '已切回经典布局：工具在左、页面在下');
      });
    }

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
    $('#btnImportPdf').addEventListener('click', importPdf);
    if ($('#btnImportWord')) $('#btnImportWord').addEventListener('click', importDocx);
    if ($('#btnOffice')) $('#btnOffice').addEventListener('click', function () { UI.openOfficeSheet(); });
    if ($('#findInput')) {
      $('#findInput').addEventListener('input', function () { UI.renderFind(); });
    }
    if ($('#btnBookmark')) $('#btnBookmark').addEventListener('click', toggleBookmark);
    if ($('#btnBookmarks')) $('#btnBookmarks').addEventListener('click', listBookmarks);
    if ($('#btnTapeClear')) $('#btnTapeClear').addEventListener('click', function () {
      const n = IB.tools.clearTapes ? IB.tools.clearTapes() : 0;
      UI.toast(n ? '清掉了 ' + n + ' 条胶带' : '这一页没有胶带', 2200);
      UI.renderPages();
    });
    $('#modalClose').addEventListener('click', closeModal);
    $('#modalMask').addEventListener('click', function (e) { if (e.target.id === 'modalMask') closeModal(); });
  }

  const FEEL = {
    precise: { smoothing: 0.28, pressureCurve: 1.0, label: '精准' },
    normal: { smoothing: 0.5, pressureCurve: 1.15, label: '标准' },
    smooth: { smoothing: 0.72, pressureCurve: 1.28, label: '顺滑' }
  };
  UI.applyFeel = function (id) {
    const f = FEEL[id];
    if (!f) return;
    const s = IB.doc.doc.settings;
    s.smoothing = f.smoothing;
    s.pressureCurve = f.pressureCurve;
    s.feelPreset = id;
    IB.doc.touch();
    IB.doc.scheduleSave();
    UI.syncSettings();
    UI.toast('手感：' + f.label + '（平滑 ' + Math.round(f.smoothing * 100) + '% · 压感 ' + f.pressureCurve.toFixed(2) + '）');
  };

  UI.syncFeel = function () {
    const s = IB.doc.doc ? IB.doc.doc.settings : {};
    $$('#feelPreset button').forEach(function (b) {
      b.classList.toggle('active', b.dataset.feel === s.feelPreset);
    });
  };

  UI.syncPaper = function () {
    const p = (IB.doc.doc && IB.doc.doc.paper) || {};
    const sp = $('#spacingSlider'), sv = $('#spacingVal'), mg = $('#marginToggle');
    if (sp) sp.value = p.spacing || 46;
    if (sv) sv.textContent = p.spacing || 46;
    if (mg) mg.checked = !!p.showMargin;
    const tt = $('#tileToggle');
    if (tt) tt.checked = !!(IB.doc.isCanvas && IB.doc.isCanvas());
    const spreadBox = $('#spreadToggle');
    if (spreadBox) {
      const isTwo = (IB.render.colsNow ? IB.render.colsNow() : 1) === 2;
      spreadBox.checked = isTwo && !(IB.doc.isCanvas && IB.doc.isCanvas());
      spreadBox.disabled = !!(IB.doc.isCanvas && IB.doc.isCanvas());
    }
  };

  UI.syncSettings = function () {
    const s = IB.doc.doc.settings;
    /* 笔锋：把设置灌进 ink，并点亮对应档位。老文档没有这个字段 -> 按关闭处理 */
    const flav = s.inkFlavor == null ? 0 : Number(s.inkFlavor);
    if (IB.ink && IB.ink.setFlavor) IB.ink.setFlavor(flav);
    const fv = $('#flavorVal');
    if (fv) fv.textContent = flav <= 0 ? '关闭' : (flav < 0.8 ? '轻' : '标准');
    $$('#flavorPick button').forEach(function (b) {
      b.classList.toggle('active', Math.abs(parseFloat(b.dataset.flavor) - flav) < 0.01);
    });
    $('#curveSlider').value = s.pressureCurve;
    $('#curveVal').textContent = Number(s.pressureCurve).toFixed(2);
    $('#smoothSlider').value = s.smoothing;
    $('#smoothVal').textContent = Math.round(s.smoothing * 100) + '%';
    $$('#eraserMode button').forEach(function (b) { b.classList.toggle('active', b.dataset.mode === s.eraserMode); });
    $('#sidePrimary').value = s.sideKeyPrimary || 'eraser';
    $('#sideSecondary').value = s.sideKeySecondary || 'undo';
    $('#touchToggle').checked = !!s.touchGestures;
    $('#shapeToggle').checked = !!s.shapeRecognize;
    $('#hudToggle').checked = !!s.showHud;
    if ($('#hwrToggle') && IB.hwr) $('#hwrToggle').checked = !!IB.hwr.cfg.enabled;
    if ($('#hwrFixToggle') && IB.hwr) $('#hwrFixToggle').checked = IB.hwr.cfg.autocorrect !== false;
    $('#hud').classList.toggle('hidden', !s.showHud);
    const pc = $('#paperColor');
    if (pc && IB.doc.doc.paper.color) pc.value = IB.doc.doc.paper.color;
    UI.syncFeel();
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
        '<span class="dot" style="background:' + (l.id === IB.doc.activeLayerId ? '#C8925A' : '#3A4152') + '"></span>' +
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
        /* 锁定/隐藏的层不该被点成「当前层」，否则用户点了它、然后发现写不上 */
        if (!l.visible || l.locked) {
          UI.toast(l.locked ? '这层锁住了，先解锁再写' : '这层是隐藏的，先显示再写', 2600);
          return;
        }
        IB.doc.setActiveLayer(l.id);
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
    IB.ui.syncPaper();
  };

  /* ---------------- 状态显示 ---------------- */
  UI.updatePageInfo = function () {
    const total = IB.doc.doc.pages.length;
    const idx = IB.doc.pageIndex + 1;
    $('#pageNow').textContent = idx;
    $('#pageTotal').textContent = '/ ' + total;
    $('#docTitle').value = IB.doc.doc.title;
    UI.renderTemplates();
    const st = IB.doc.stats();
    $('#statLine').textContent = st.strokes + ' 条笔迹 · ' + st.texts + ' 段文字 · ' + st.pages + ' 页 · ' + st.layers + ' 图层';
    if (window.inkboard) window.inkboard.setTitle(IB.doc.doc.title + ' — InkBoard');
  };

  UI.updateZoom = function () {
    const pct = Math.round(IB.render.view.scale * 100);
    $('#zoomLabel').textContent = pct + '%';
    $('#hudZoom').textContent = pct + '%';
  };

  UI.tickHud = function () {
    const hud = $('#hud');
    if (!hud || hud.classList.contains('hidden')) return;   // 关掉 HUD 就别白刷 DOM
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

  UI.toggleHud = function (force) {
    const on = force == null ? !IB.doc.doc.settings.showHud : !!force;
    IB.doc.setSetting('showHud', on);
    $('#hud').classList.toggle('hidden', !on);
    const t = $('#hudToggle');
    if (t) t.checked = on;
    return on;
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
  function openModal(title, html, cls) {
    $('#modalTitle').textContent = title;
    $('#modalBody').innerHTML = html;
    $('#modal').className = 'modal' + (cls ? ' ' + cls : '');
    $('#modalMask').classList.add('show');
  }
  UI.modal = openModal;
  function closeModal() { $('#modalMask').classList.remove('show'); }
  UI.closeModal = closeModal;

  /* ---------------- 快捷键一览 ---------------- */
  /* 键位本来就散在 ui.js / tools.js / shapes.js 三处，与其让用户自己摸，
     不如摊开一页看清楚。注意：这里必须和真实注册保持一致，改键位时同步改这里。 */
  function keyMod() { return /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || '') ? '\u2318' : 'Ctrl'; }
  UI.showShortcuts = function () {
    const M = keyMod();
    const groups = [
      { t: '拿起工具', rows: [
        ['画笔', 'B'], ['马克笔', 'M'], ['荧光笔', 'H'], ['橡皮', 'E'],
        ['套索', 'L'], ['平移画布', 'V'], ['文字', 'T'], ['胶带', 'G'],
        ['图形', 'S'], ['思维导图', 'N'], ['点哪听哪（耳机）', 'P'], ['手（选字 / 链接）', 'U'], ['换下一支笔', 'X']
      ] },
      { t: '书写与画布', rows: [
        ['笔变细 / 变粗', '[   ]'],
        ['临时抓手（按住不放）', 'Space'],
        ['放大 / 缩小', M + ' + / −'],
        ['整页塞进视野', M + ' 0'],
        ['上一页 / 下一页', 'PgUp PgDn'],
        ['这一页往前 / 往后挪', M + ' ⌥ ↑ / ↓'],
        ['换页面模板', '1 – 5'],
        ['长按笔身唤出形状环', '按住 0.4 秒']
      ] },
      { t: '编辑', rows: [
        ['套索选中后改色 / 改粗细', '上方弹出的小条'],
        ['撤销', M + ' Z'],
        ['重做', M + ' ⇧ Z'],
        ['删除选中', 'Delete'],
        ['微移选中（⇧ 加大步长）', '方向键'],
        ['导图：加子节点 / 加同级', 'Tab / Enter'],
        ['退出当前状态', 'Esc']
      ] },
      { t: '文件与界面', rows: [
        ['保存', M + ' S'],
        ['导出', M + ' E'],
        ['笔记本列表', M + ' B'],
        ['设置面板', M + ' ,  或  \\'],
        ['帧率 HUD', M + ' ⇧ H'],
        ['全屏', 'F11'],
        ['快捷键说明', '?']
      ] }
    ];
    const html = '<div class="keys-wrap">' + groups.map(function (g) {
      return '<section><h4>' + g.t + '</h4>' + g.rows.map(function (r) {
        return '<div class="krow"><span>' + r[0] + '</span><kbd>' + r[1] + '</kbd></div>';
      }).join('') + '</section>';
    }).join('') + '</div>' +
      '<p class="hint" style="margin-top:14px">' + (M === '\u2318'
        ? 'Windows 上把 ⌘ 换成 Ctrl，⇧ 换成 Shift。'
        : 'macOS 上把 Ctrl 换成 ⌘，Shift 换成 ⇧。') +
      ' 单键快捷键在输入文字时不生效，不会打断你打字。</p>';
    openModal('快捷键', html, 'modal-keys');
  };

  /* ---------------- 进度浮层 ----------------
     导入导出都是长流水线（一页页渲染、一页页压图），中间必须反复把主线程让出来，
     否则浏览器根本没机会重画进度条 —— 用户看到的就是「卡住几十秒然后突然完成」。
     用法：const p = UI.progress('导出 PDF'); p.set(i/n, '渲染第 i 页'); … p.close(); */
  UI.progress = function (title, note, opts) {
    const mask = $('#progMask');
    if (!mask) return { set: function () { }, step: function () { }, close: function () { }, cancelled: false };
    opts = opts || {};
    const tEl = $('#progTitle'), stepEl = $('#progStep'), fillEl = $('#progFill'), pctEl = $('#progPct'), noteEl = $('#progNote');
    const actsEl = $('#progActs'), cancelEl = $('#progCancel');
    tEl.textContent = title || '正在处理';
    noteEl.textContent = note || '';
    stepEl.textContent = '准备中…';
    fillEl.style.width = '0%';
    pctEl.textContent = '0%';
    mask.classList.add('show');
    /* 取消：只置标志位，具体什么时候停由调用方在每页边界上决定——
       中途硬切会把正在渲染的那一页留在半成品状态 */
    const api = { cancelled: false };
    if (actsEl) actsEl.hidden = !opts.cancelable;
    if (opts.cancelable && cancelEl) {
      cancelEl.disabled = false;
      cancelEl.textContent = opts.cancelText || '取消';
      cancelEl.onclick = function () {
        api.cancelled = true;
        cancelEl.disabled = true;
        cancelEl.textContent = '正在停止…';
        stepEl.textContent = '正在停止…';
      };
    }
    let last = -1;
    api.set = function (f, label) {
      const v = Math.max(0, Math.min(1, f || 0));
      if (label) stepEl.textContent = label;
      const p = Math.round(v * 100);
      if (p !== last) { fillEl.style.width = p + '%'; pctEl.textContent = p + '%'; last = p; }
    };
    api.step = function (label) { stepEl.textContent = label; };
    api.note = function (s) { noteEl.textContent = s; };
    api.close = function () {
      mask.classList.remove('show');
      if (actsEl) actsEl.hidden = true;
      if (cancelEl) cancelEl.onclick = null;
    };
    return api;
  };
  /* 让出一帧：先 rAF 再 setTimeout，保证这一帧真的画出去了 */
  UI.tick = function () {
    return new Promise(function (r) {
      requestAnimationFrame(function () { setTimeout(r, 0); });
    });
  };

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
    const id = IB.doc.doc.id;
    const list = await IB.storage.backups(id);
    const total = list.total || 0;
    const canPrune = IB.storage.canPruneBackups && IB.storage.canPruneBackups();
    const head = '<p style="color:#8B93A5">' +
      (list.length
        ? '共 ' + (list.count || list.length) + ' 份 · 占用 ' + U.fmtBytes(total) +
          (canPrune ? '（单个笔记本最多 40 份、总量 200 MB，超了会自动淘汰最旧的）' : '')
        : '还没有历史备份。每次自动保存会顺手留一份快照，同一本 4 分钟最多一份；单个笔记本最多 40 份、总量 200 MB，超了自动淘汰最旧的。') +
      '</p>';
    const tools = (canPrune && list.length)
      ? '<div class="row-btns" style="margin:2px 0 10px">' +
        '<button class="ghost-btn sm" data-bktrim="10">只留最近 10 份</button>' +
        '<button class="ghost-btn sm" data-bkopen="1">打开备份文件夹</button>' +
        '<button class="ghost-btn sm danger" data-bkpurge="1">全部清掉</button></div>'
      : '';
    if (!list.length) { openModal('历史备份', head); return; }
    let html = head + tools;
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
    const t = $('#modalBody [data-bktrim]');
    if (t) t.onclick = async function () {
      const r = await IB.storage.backupsTrim(id, 10);
      UI.toast('已清理，剩 ' + ((r && r.count) || 0) + ' 份' + (r && r.total ? ' · ' + U.fmtBytes(r.total) : ''));
      closeModal();
      setTimeout(showBackups, 60);
    };
    const o = $('#modalBody [data-bkopen]');
    if (o) o.onclick = function () { IB.storage.revealBackups(id); };
    const pg = $('#modalBody [data-bkpurge]');
    if (pg) pg.onclick = async function () {
      await IB.storage.backupsPurge(id);
      UI.toast('这本笔记本的历史备份已清空');
      closeModal();
    };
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
    await IB.pdf.ensurePage(IB.doc.doc.pages[IB.doc.pageIndex], 2);
    const dataUrl = IB.render.exportPagePNG(IB.doc.pageIndex, 2);
    const name = (IB.doc.doc.title || 'page') + '-' + (IB.doc.pageIndex + 1) + '.png';
    const res = await IB.storage.saveImage(dataUrl, name);
    if (res && !res.canceled) UI.toast('已导出 ' + name);
  }

  async function importPdf() {
    if (!window.inkboard) { UI.toast('浏览器模式下请把 PDF 拖进窗口'); return; }
    /* raw: 直接拿二进制，不经过 base64 */
    const res = await window.inkboard.openFile({ filters: [{ name: 'PDF', extensions: ['pdf'] }], raw: true });
    if (!res || res.canceled) return;
    const prog = UI.progress('导入 PDF', res.name || '');
    await UI.tick();
    let pages;
    try {
      const bytes = res.bytes ? new Uint8Array(res.bytes) : IB.storage.b64ToBytes(res.data);
      /* 现在导入只读「页尺寸 + 目录」，不再把每页烤成 JPEG：
         600 页以前要一分半，现在一秒多就完；真正画的时候才渲染当前页。 */
      pages = await IB.pdf.open(bytes, function (i, n) {
        prog.set(i / (n + 1), '正在读取第 ' + i + ' / ' + n + ' 页');
      }, { name: res.name, b64: res.bytes ? null : res.data });
      prog.set(1, '完成');
    } catch (e) {
      prog.close();
      console.error(e);
      UI.toast('PDF 导入失败：' + e.message, 4000);
      return;
    }
    prog.close();
    if (!pages.length) { UI.toast('PDF 没有可导入的页面'); return; }
    /* 无限画布没有「页」，只有一整块纸。
       以前这里照样走 applyToDoc：PDF 被塞进 pages[1..n]，
       而画布从头到尾只渲染当前那一页，所以导入完眼前一片空白，
       用户以为「没导入成功」。现在改成把每一页当成一张大图，纵向铺在画布上，
       往下滚就能一页页接着看，笔照样能压在上面写。 */
    if (IB.doc.isCanvas && IB.doc.isCanvas()) {
      try {
        UI.importPdfPagesToCanvas(pages);
      } catch (e) {
        console.error(e);
        UI.toast('PDF 导入失败：' + e.message, 4000);
      }
      return;
    }
    try {
      const mode = await askPdfMode();
      if (!mode) return;
      /* 「当图片放进当前页」：不走底图，而是变成可选中的图片对象，
         拖着走、右键「裁剪图片」都行——底图是纸的一部分，本来就没法挪。 */
      if (mode === 'object') {
        if (pages.pack) IB.pdf.attach(pages.pack);
        IB.doc.history.group('导入 PDF', function () {
          const p0 = IB.doc.page();
          const W = Math.min(p0.w - 160, 900);
          let y = 90;
          pages.forEach(function (pg) {
            const h = Math.max(1, Math.round((pg.h || 1200) * W / (pg.w || 900)));
            IB.shapes.addPdfPage(IB.doc.pageIndex, 80 + W / 2, y + h / 2, pg.pdfId, pg.n, W, h);
            y += h + 40;
          });
        });
        if (IB.shapes && IB.shapes.clear) IB.shapes.clear();
        IB.render.layout();
        IB.render.fitPage(IB.doc.pageIndex);
        UI.refreshAll();
        IB.render.invalidate();
        UI.toast('已放进 ' + pages.length + ' 张页面：拖它换位置，右键「裁剪图片…」裁白边', 4600);
        return;
      }
      const beforeCount = IB.doc.doc.pages.length;
      const info = IB.pdf.applyToDoc(pages, mode) || {};
      /* PDF 自带的目录（大纲）跟着存进文档，面板 → 页面 → 「打开目录」就能跳章节。
         大纲里记的是「PDF 的第几页」，换算成文档里的绝对页号。 */
      if (pages.outline && pages.outline.length) {
        const base = mode === 'replace' ? IB.doc.pageIndex : beforeCount;
        IB.doc.doc.outline = pages.outline.map(function (o) {
          return { t: o.t, lv: o.lv, p: o.p == null ? null : base + o.p };
        });
        IB.doc.touch();
      }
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

  /* 无限画布专用：把 PDF / Word 的每一页当成一张大图，纵向铺在画布上。
     画布没有页边界，铺成一条长列最直观——滚动一页页看，笔直接写在上面。 */
  UI.importPdfPagesToCanvas = function (pages, opts) {
    if (!pages || !pages.length) return false;
    opts = opts || {};
    if (pages.pack) IB.pdf.attach(pages.pack);
    const pageIdx = IB.doc.pageIndex;
    const firstW = Math.min(pages[0].w || 900, 900);
    const gap = 56;
    let y = 80;
    /* 一次铺 N 张图算「一次操作」：撤销按一下整批退回，不用按 N 次 */
    IB.doc.history.group(opts.office ? '导入 Office 文档' : '导入 PDF', function () {
      pages.forEach(function (pg) {
        const w = firstW;
        const h = Math.max(1, Math.round((pg.h || 1200) * w / (pg.w || 900)));
        const sh = IB.shapes.addPdfPage(pageIdx, 80 + w / 2, y + h / 2, pg.pdfId, pg.n, w, h);
        /* 打个标：Office 文档重新排版时靠它找到「这些是排进来的页」 */
        if (sh && opts.office) sh._office = true;
        y += h + gap;
      });
    });
    if (IB.shapes && IB.shapes.clear) IB.shapes.clear();
    const al = IB.doc.activeLayer();
    if (!al || al.locked || !al.visible) {
      const ok = IB.doc.doc.layers.filter(function (l) { return l.visible && !l.locked; })[0];
      if (ok) IB.doc.activeLayerId = ok.id;
    }
    if (IB.tools && IB.tools.setTool) IB.tools.setTool('pen');
    IB.render.layout();
    IB.render.fitPage(pageIdx);
    /* fitPage 在画布模式下会把整列都框进来——页数一多就缩到看不清字，
       看着又像「没导入」。所以这里改成：对准第一页，宽度铺满，顶部留点空。 */
    try {
      const v = IB.render.view;
      if (v && v.scale < 0.42) {
        const sc = Math.min(1.15, Math.max(0.42, (IB.render.cssW * 0.84) / firstW));
        v.scale = sc;
        v.x = (IB.render.cssW - firstW * sc) / 2 - 80 * sc;
        v.y = 58 - 80 * sc;
      }
    } catch (_) { }
    UI.refreshAll();
    IB.render.invalidate();
    IB.render.invalidateLive();
    IB.doc.scheduleSave();
    UI.toast(opts.office
      ? ('已把 ' + pages.length + ' 页文档铺在画布上，往下滚动接着看，笔可以直接写在上面')
      : ('已把 ' + pages.length + ' 页 PDF 铺在画布上，往下滚动接着看，笔可以直接写在上面'));
    return true;
  };

  async function importDocx() {
    if (!window.inkboard) { UI.toast('浏览器模式下请把 .docx 拖进窗口'); return; }
    const res = await window.inkboard.openFile({ filters: [{ name: 'Word 文档', extensions: ['docx'] }] });
    if (!res || res.canceled) return;
    const prog = UI.progress('导入 Word', res.name || '');
    await UI.tick();
    let pages;
    try {
      const bytes = IB.storage.b64ToBytes(res.data);
      pages = await IB.docx.readDocx(bytes, IB.doc.doc.paper, function (f, label) { prog.set(f, label); });
      prog.set(1, '完成');
    } catch (e) {
      prog.close();
      console.error(e);
      UI.toast('Word 导入失败：' + (e.message || e), 4500);
      return;
    }
    prog.close();
    if (!pages.length) { UI.toast('这份 Word 里没有可导入的文字'); return; }
    try {
      const mode = await askPdfMode('导入 Word', '替换当前页文字');
      if (!mode) return;
      const info = IB.docx.applyToDoc(pages, mode) || {};
      if (typeof info.firstIndex === 'number' && info.firstIndex < IB.doc.doc.pages.length) {
        IB.doc.pageIndex = info.firstIndex;
      }
      if (IB.tools && IB.tools.setTool) IB.tools.setTool('pen');
      IB.render.layout();
      IB.render.fitPage(IB.doc.pageIndex);
      UI.refreshAll();
      IB.render.invalidate();
      IB.render.invalidateLive();
      UI.toast('已导入 ' + pages.length + ' 页文字，可以直接在上面批注');
    } catch (e) {
      console.error(e);
      UI.toast('Word 导入失败：' + (e.message || e), 4500);
    }
  }

  function askPdfMode(title, replaceLabel) {
    return new Promise(function (resolve) {
      /* 「当图片」放第一个：多数人导进来第一件事就是想挪位置、裁掉白边，
         以前它藏在第三个，等于默认给人一条动不了的路。 */
      openModal(title || '导入 PDF', '<p>解析成功，请选择放置方式：</p>' +
        '<div class="row-btns"><button class="ghost-btn" data-pdf="object">当图片放进当前页<br><span class="hint">能随便拖、能裁剪</span></button>' +
        '<button class="ghost-btn" data-pdf="replace">' + (replaceLabel || '放在当前页（覆盖底图）') + '</button>' +
        '<button class="ghost-btn" data-pdf="append">追加为新页面</button></div>');
      $$('#modalBody [data-pdf]').forEach(function (b) {
        b.onclick = function () { closeModal(); resolve(b.dataset.pdf); };
      });
      $('#modalClose').onclick = function () { closeModal(); resolve(null); };
    });
  }


  /* ---------------- Office 文档（LibreOffice 当排版引擎） ----------------
     面板只做三件事：说清楚「谁在干活」、把文件接进来、把进度讲明白。
     LibreOffice 得先启动进程再排一遍版，头一次要几秒，所以进度文字要像人在说话，
     而不是一根不知道要转多久的环形动画。 */
  const OFFICE_ACCEPT = ['docx', 'doc', 'pptx', 'ppt', 'xlsx', 'xls', 'odt', 'odp', 'ods', 'rtf', 'csv'];
  let officeBusy = false;

  function officeIcon(kind) {
    if (kind === 'impress') return '▤';
    if (kind === 'calc') return '▦';
    return '▤';
  }

  UI.openOfficeSheet = async function () {
    const st = await IB.office.status(true);
    const last = IB.office.last && IB.office.last();
    const stText = st.ok ? 'LibreOffice 已连接' : (st.reason === 'web' ? '网页版只做只读查看' : '没找到 LibreOffice');
    const stCls = st.ok ? 'ok' : 'warn';
    const lastHtml = last ? (
      '<div class="of-last">' +
      '<div class="of-last-main"><span class="of-last-name">' + escapeHtml(last.name || '') + '</span>' +
      '<span class="of-last-meta">' + (last.pages || 0) + ' 页 · ' + relTime(last.at) + '</span></div>' +
      '<div class="row-btns wrap">' +
      '<button class="ghost-btn sm" data-of="open">打开原件</button>' +
      '<button class="ghost-btn sm" data-of="reflow">重新排版</button>' +
      '</div></div>'
    ) : '';

    openModal('Office 文档', '' +
      '<div class="of-hero">' +
      '<p class="of-sub">LibreOffice 负责排版，每一页就是一张纸，笔直接压在上面。</p>' +
      '<div class="of-status ' + stCls + '"><i></i>' + stText + '</div>' +
      '</div>' +
      '<div class="of-drop" id="ofDrop" tabindex="0">' +
      '<div class="of-drop-in">' +
      '<span class="of-drop-ic"><svg viewBox="0 0 24 24" aria-hidden="true">' +
      '<path d="M12 3.5v11.2M7.4 10.4 12 15l4.6-4.6M5 19.5h14"/></svg></span>' +
      '<b>把文档拖进来</b>' +
      '<span class="of-drop-hint">点一下也能选文件</span>' +
      '<div class="of-chips">' +
      '<span>docx</span><span>pptx</span><span>xlsx</span><span>odt</span><span>rtf</span><span>csv</span>' +
      '</div>' +
      '</div>' +
      '</div>' +
      '<div class="of-progress" id="ofProg"><div class="of-bar"><i></i></div><span id="ofProgText">正在准备</span></div>' +
      lastHtml +
      (st.ok ? '' : '<p class="of-tip">装一个 <b>LibreOffice</b>（免费开源）就能高保真排版；不装的话，Word 还能用内置的精简解析导入，只是版式没那么准。</p>'),
      'modal-office');
    $('#modalClose').onclick = function () { closeModal(); };

    const drop = $('#ofDrop');
    if (drop) {
      drop.addEventListener('click', function () { officePickFile(); });
      drop.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); officePickFile(); } });
      drop.addEventListener('dragover', function (e) {
        e.preventDefault(); e.stopPropagation();
        drop.classList.add('hot');
      });
      drop.addEventListener('dragleave', function () { drop.classList.remove('hot'); });
      drop.addEventListener('drop', function (e) {
        e.preventDefault(); e.stopPropagation();
        drop.classList.remove('hot');
        const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (f) officeHandleFile(f);
      });
    }
    $$('#modalBody [data-of]').forEach(function (b) {
      b.onclick = function () {
        if (b.dataset.of === 'open') {
          IB.office.openSource().then(function (ok) {
            UI.toast(ok ? '已用 LibreOffice 打开原件，改完存盘再回来点「重新排版」' : '原件找不到了，可能被移动了', 4200);
          });
        } else {
          officeReflow();
        }
      };
    });
  };

  function officeSetStage(text, pct) {
    const box = $('#ofProg');
    if (!box) return;
    box.classList.add('on');
    box.classList.toggle('indet', pct == null);
    const t = $('#ofProgText');
    if (t && text) t.textContent = text;
    const bar = box.querySelector('.of-bar i');
    if (bar && pct != null) bar.style.width = Math.round(pct * 100) + '%';
  }

  function officePickFile() {
    if (!window.inkboard) { UI.toast('网页版请把文件拖进来'); return; }
    window.inkboard.openFile({
      filters: [{ name: 'Office 文档', extensions: OFFICE_ACCEPT }, { name: '所有文件', extensions: ['*'] }]
    }).then(function (r) {
      if (!r || r.canceled) return;
      officeImport(r.name, r.data);
    });
  }

  function fileToB64(file) {
    return new Promise(function (resolve, reject) {
      const fr = new FileReader();
      fr.onload = function () {
        const s = String(fr.result || '');
        resolve(s.slice(s.indexOf(',') + 1));
      };
      fr.onerror = function () { reject(new Error('读不出这个文件')); };
      fr.readAsDataURL(file);
    });
  }

  async function officeHandleFile(f) {
    const name = f.name || 'document.docx';
    if (!IB.office.isOfficeFile(name) && !/^image\//.test(f.type || '')) {
      if (/^image\//.test(f.type || '')) { UI.insertImageBlob(f); closeModal(); return; }
      UI.toast('这个格式还认不出来：' + (IB.office.ext(name) || '未知'));
      return;
    }
    const b64 = await fileToB64(f);
    officeImport(name, b64);
  }

  async function officeImport(name, b64) {
    if (officeBusy) { UI.toast('上一份还在排版，稍等一下'); return; }
    officeBusy = true;
    const drop = $('#ofDrop');
    if (drop) drop.classList.add('busy');
    officeSetStage('把文件交给 LibreOffice', 0.06);
    try {
      const st = await IB.office.status();
      if (!st.ok) {
        /* 没有 LibreOffice：Word 还能用内置解析顶上，其它格式老实说做不了 */
        if (/\.docx$/i.test(name) && IB.docx && IB.docx.readDocx) {
          closeModal();
          UI.toast('没装 LibreOffice，先用内置解析导入 Word', 3600);
          const pages = await IB.docx.readDocx(IB.storage.b64ToBytes(b64), IB.doc.doc.paper, function (f, label) {
            officeSetStage(label, f);
          });
          if (pages && pages.length) {
            const info = IB.docx.applyToDoc(pages, 'append') || {};
            IB.render.layout();
            IB.render.fitPage(IB.doc.pageIndex);
            UI.refreshAll();
            IB.render.invalidate();
          }
          officeBusy = false;
          return;
        }
        officeSetStage('', null);
        UI.toast('没找到 LibreOffice，装一个再回来（也可以用「导入 PDF」）', 4800);
        officeBusy = false;
        if (drop) drop.classList.remove('busy');
        return;
      }
      const res = await IB.office.importFile({ name: name, b64: b64 }, {
        onStage: function (s) { officeSetStage(s, null); },
        onProgress: function (i, n) { officeSetStage('渲染第 ' + i + ' / ' + n + ' 页', 0.55 + 0.45 * i / Math.max(1, n)); }
      });
      officeSetStage('排好了，放上纸面', 1);
      let mode = 'append';
      if (!(IB.doc.isCanvas && IB.doc.isCanvas())) {
        const asked = await askPdfMode('放进当前笔记', '放在当前页（覆盖底图）');
        if (!asked) { officeBusy = false; return; }
        mode = asked;
      }
      closeModal();
      IB.office.place(res.pages, mode);
      const kind = IB.office.kindOf(name);
      UI.toast('「' + name + '」排好了，' + res.pages.length + ' 页 · ' +
        (kind === 'calc' ? '表格也可以直接在上面圈重点' : '笔直接写在上面就行'), 4200);
    } catch (e) {
      console.error(e);
      officeSetStage('', null);
      const msg = String(e && e.message || e);
      if (msg === 'no-libreoffice') UI.toast('没找到 LibreOffice', 4000);
      else if (msg === 'convert-failed') UI.toast('LibreOffice 没能排出这份文件，可能是文件损坏或格式太老', 5000);
      else UI.toast('转换失败：' + msg, 4600);
      if (drop) drop.classList.remove('busy');
    } finally {
      officeBusy = false;
      const d2 = $('#ofDrop');
      if (d2) d2.classList.remove('busy');
    }
  }

  async function officeReflow() {
    try {
      UI.toast('重新读原件，稍等', 3000);
      const n = await IB.office.reflow(function (s) { UI.toast(s, 2400); });
      closeModal();
      IB.render.layout();
      IB.render.fitPage(IB.doc.pageIndex);
      UI.refreshAll();
      IB.render.invalidate();
      IB.render.invalidateLive();
      UI.toast('重新排版完成，' + n + ' 页；你的笔迹一条没动', 4200);
    } catch (e) {
      const msg = String(e && e.message || e);
      if (msg === 'no-libreoffice') UI.toast('没找到 LibreOffice', 4000);
      else if (msg === 'no-anchor') UI.toast('这份文档是上次打开时导入的，已经记不住它铺在哪了；把文件重新拖进来就行', 5000);
      else UI.toast('重新排版失败：' + msg, 4600);
    }
  }
  UI.officeReflow = officeReflow;
  /* 从窗口里拖进来的文档走这条：先亮面板（这样有进度可看），再把文件递进去 */
  UI.officeImportFile = function (name, b64) {
    if (!$('#modalMask').classList.contains('show') || !$('#ofDrop')) {
      UI.openOfficeSheet().then(function () { setTimeout(function () { officeImport(name, b64); }, 60); });
    } else {
      officeImport(name, b64);
    }
  };

  /* ---------------- 笔记本（抽屉） ---------------- */
  UI.refreshBooks = async function () {
    const box = $('#bookList');
    if (!box) return;
    /* 抽屉里的本子也能拖着换顺序（只绑一次，行是每次重画的） */
    if (!box.__rowsSortable) {
      box.__rowsSortable = true;
      makeSortable(box, {
        item: '.book-row',
        axis: 'y',
        onDrop: function (from, dest) {
          const rows = Array.prototype.slice.call(box.querySelectorAll('.book-row'));
          reorderBooksFrom(from, dest, rows.map(function (el) { return el.dataset.book; }));
        }
      });
    }
    let list = [];
    try { list = await UI.booksList(); } catch (_) { list = []; }
    const curId = IB.doc.doc ? IB.doc.doc.id : '';
    box.innerHTML = '';
    if (!list.length) {
      box.innerHTML = '<p class="hint" style="padding:10px">还没有笔记本，点右上角的 + 建一个。</p>';
    }
    list.forEach(function (b) {
      const row = document.createElement('div');
      row.className = 'book-row' + (b.id === curId ? ' active' : '');
      row.dataset.book = b.id;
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
      /* 右键同一套动作：抽屉里、笔记本条上都能叫出来，不用去找那两个小按钮 */
      row.addEventListener('contextmenu', function (e) {
        e.preventDefault();
        bookMenu(e.clientX, e.clientY, b);
      });
      box.appendChild(row);
    });
  };

  /* 笔记本的右键菜单：改名 / 删除 / 在本子所在位置看看 */
  function bookMenu(x, y, b) {
    UI.openCtxMenu(x, y, 'book', { book: b });
  }
  UI.bookMenu = bookMenu;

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

  /* 真正干活的一半单独抽出来：确认弹窗只负责「问」，
     删除动作（切断保存 → 删文件 → 登记墓碑 → 切到下一本）必须只有一份实现，
     测试和手机端都调这一个，避免哪天只修了其中一处。 */
  async function deleteBookNow(b) {
    const cur = !!(IB.doc.doc && b.id === IB.doc.doc.id);
    /* 删的正好是眼前这本：先让它「死」掉，再删文件。
       不然紧接着的「切到下一本」会先 saveNow 一次，把刚删的文件原样写回去。 */
    if (cur && IB.doc.markGone) IB.doc.markGone();
    await IB.storage.remove(b.id);
    UI.booksInvalidate();
    try {
      if (localStorage.getItem('inkboard.lastId') === b.id) localStorage.removeItem('inkboard.lastId');
    } catch (_) { }
    if (cur) {
      const rest = await IB.storage.list();
      if (rest && rest.length) await IB.app.openNotebook(rest[0].id);
      else await IB.app.newNotebook();
    } else {
      UI.renderPages();
      UI.refreshBooks();
    }
    return true;
  }
  UI.deleteBookNow = deleteBookNow;

  function deleteBook(b) {
    const cur = b.id === IB.doc.doc.id;
    const prune = IB.storage.canPruneBackups && IB.storage.canPruneBackups();
    openModal('删除笔记本', '<p>确定删除「' + escapeHtml(b.title || '未命名笔记') + '」？</p>' +
      '<p class="hint">这本笔记本里的所有页面和笔迹会一起删掉，' +
      (prune ? '它的历史备份也一并清掉，磁盘上不留东西。' : '历史备份仍保留在数据目录里。') + '</p>' +
      '<div class="row-btns"><button class="ghost-btn" data-del="no">取消</button>' +
      '<button class="ghost-btn danger" data-del="yes">删除</button></div>');
    $$('#modalBody [data-del]').forEach(function (btn) {
      btn.onclick = async function () {
        closeModal();
        if (btn.dataset.del !== 'yes') return;
        UI.toast('已删除「' + (b.title || '未命名笔记') + '」');
        await deleteBookNow(b);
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

  /* ---------------- 全文查找 / 书签（v1.7） ---------------- */
  /* 只搜「文字对象 + 页标题 + 书签」，不做手写 OCR —— 本地没有任何 OCR 引擎，
     假装能做只会给出错误结果。手写部分靠胶带自测和缩略图找。 */
  UI.searchDoc = function (q) {
    const out = [];
    const doc = IB.doc.doc;
    if (!doc || !q) return out;
    const needle = q.toLowerCase();
    doc.pages.forEach(function (p, i) {
      const hit = { index: i, title: '', lines: [], bookmark: !!p.bookmark };
      if (p.title && p.title.toLowerCase().indexOf(needle) >= 0) hit.title = p.title;
      doc.layers.forEach(function (l) {
        (p.texts && p.texts[l.id] || []).forEach(function (t) {
          const txt = String(t.text || '');
          if (txt.toLowerCase().indexOf(needle) >= 0) {
            const at = txt.toLowerCase().indexOf(needle);
            hit.lines.push(txt.slice(Math.max(0, at - 12), at + needle.length + 26).replace(/\n/g, ' '));
          }
        });
      });
      if (hit.title || hit.lines.length) out.push(hit);
      /* v1.8：框里的字和导图节点上的字也要能搜到 */
      if (IB.shapes && IB.shapes.searchIn) {
        const objHits = [];
        IB.shapes.searchIn(p, needle, objHits, i);
        objHits.forEach(function (x) {
          out.push({ index: i, title: '', lines: [x.text], label: x.kind, focus: x.focus });
        });
      }
    });
    return out;
  };

  /* 点搜索结果：把那个图形/节点选中，并挪到屏幕中间 */
  function focusObj(hit) {
    const f = hit.focus;
    if (!f || !IB.shapes) return;
    let x = 0, y = 0;
    if (f.type === 'shape') {
      const b = IB.shapes.box(f.shape);
      x = b.x + b.w / 2; y = b.y + b.h / 2;
      IB.shapes.select(hit.index, { type: 'shape', shape: f.shape });
    } else {
      const L = IB.shapes.layout(f.mind);
      const e = L && L.map.get(f.node.id);
      if (e) { x = f.mind.x + e.x + e.w / 2; y = f.mind.y + e.y + e.h / 2; }
      IB.shapes.select(hit.index, { type: 'node', mind: f.mind, node: f.node });
    }
    const oy = IB.render.pageOriginY(hit.index);
    const ox = IB.render.pageOriginX(hit.index);
    const v = IB.render.view;
    IB.render.setView(v.scale, IB.render.cssW / 2 - (ox + x) * v.scale, IB.render.cssH / 2 - (oy + y) * v.scale);
  }

  function markHtml(text, q) {
    const esc = escapeHtml(text);
    if (!q) return esc;
    const safeQ = escapeHtml(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return esc.replace(new RegExp(safeQ, 'gi'), function (m) { return '<em>' + m + '</em>'; });
  }

  UI.renderFind = function () {
    const box = $('#findList');
    if (!box) return;
    const input = $('#findInput');
    const q = input ? input.value.trim() : '';
    box.innerHTML = '';
    if (!q) return;
    const hits = UI.searchDoc(q);
    const none = !hits.length;
    const draw = function (h) {
      const row = document.createElement('button');
      row.className = 'find-row';
      const label = h.title ? markHtml(h.title, q) : markHtml(h.lines[0] || '', q);
      row.innerHTML = '<b>' + (h.index + 1) + '</b><span>' +
        (h.label ? '<i class="find-kind">' + h.label + '</i>' : '') + label + '</span>';
      row.addEventListener('click', function () {
        goPage(h.index);
        if (h.focus) setTimeout(function () { focusObj(h); }, 30);
      });
      box.appendChild(row);
    };
    hits.slice(0, 40).forEach(draw);

    /* PDF 原文里的字：课本上找一个定义、一个单词，比翻缩略图快得多。
       这一路是异步的（一页一页解文字层），所以结果边找边往下贴。 */
    if (!IB.pdftext || !IB.pdftext.search) return;
    const seq = (UI._findSeq = (UI._findSeq || 0) + 1);
    const head = document.createElement('p');
    head.className = 'hint';
    head.style.cssText = 'padding:8px 2px 2px';
    head.textContent = none ? '正在找…' : '正在 PDF 原文里找…';
    box.appendChild(head);
    let pending = [];
    let timer = 0;
    const flush = function () {
      timer = 0;
      if (seq !== UI._findSeq || !pending.length) return;
      head.textContent = 'PDF 原文里的命中：';
      pending.forEach(function (h) {
        const row = document.createElement('button');
        row.className = 'find-row';
        row.innerHTML = '<b>' + (h.index + 1) + '</b><span><i class="find-kind">PDF</i>' +
          markHtml(h.text.slice(0, 60), q) + '</span>';
        row.addEventListener('click', function () {
          if (IB.pdftext && IB.pdftext.flash) IB.pdftext.flash(h);
        });
        box.appendChild(row);
      });
      pending = [];
    };
    IB.pdftext.search(q, {
      limit: 30,
      maxPages: 400,
      onHit: function (h) {
        if (seq !== UI._findSeq) return;
        pending.push(h);
        if (!timer) timer = setTimeout(flush, 90);
      }
    }).then(function (all) {
      if (seq !== UI._findSeq) return;
      if (timer) { clearTimeout(timer); timer = 0; }
      flush();
      if (!all.length) {
        if (none) head.textContent = '没找到包含「' + q + '」的内容（PDF 原文也找过了）。手写笔迹不会进搜索结果。';
        else if (head.parentNode) head.parentNode.removeChild(head);
      }
    }).catch(function () {
      if (head.parentNode) head.parentNode.removeChild(head);
    });
  };

  function toggleBookmark() {
    const page = IB.doc.doc.pages[IB.doc.pageIndex];
    if (!page) return;
    page.bookmark = !page.bookmark;
    IB.doc.touch();
    IB.doc.emit('change', { reason: 'bookmark' });
    UI.renderPages();
    UI.toast(page.bookmark ? '已加书签（第 ' + (IB.doc.pageIndex + 1) + ' 页）' : '已取消书签', 2200);
  }

  function listBookmarks() {
    const doc = IB.doc.doc;
    const rows = [];
    doc.pages.forEach(function (p, i) { if (p.bookmark) rows.push({ i: i, t: p.title }); });
    if (!rows.length) { UI.toast('还没有书签。翻到想记的页，点「书签本页」', 3000); return; }
    openModal('书签', '<p>共 ' + rows.length + ' 个书签，点一行跳过去：</p>' +
      '<div class="find-list" style="max-height:340px">' +
      rows.map(function (r) {
        return '<button class="find-row" data-goto="' + r.i + '"><b>' + (r.i + 1) + '</b><span>' +
          escapeHtml(r.t || '第 ' + (r.i + 1) + ' 页') + '</span></button>';
      }).join('') + '</div>');
    $$('#modalBody [data-goto]').forEach(function (b) {
      b.onclick = function () { closeModal(); goPage(parseInt(b.dataset.goto, 10)); };
    });
  }

  /* 页面条有两种内容：当前笔记本的页面列表、所有笔记本的列表。
     切换按钮放在条头，两态各自记住。 */
  UI.stripMode = 'pages';
  UI.setStripMode = function (m) {
    const prev = UI.stripMode;
    UI.stripMode = m === 'books' ? 'books' : 'pages';
    if (UI.stripMode === 'books' && prev !== 'books') {
      let seen = '';
      try { seen = localStorage.getItem('inkboard.stripHint') || ''; } catch (_) { }
      if (!seen) {
        UI.toast('这一列现在是笔记本列表，点哪本切哪本');
        try { localStorage.setItem('inkboard.stripHint', '1'); } catch (_) { }
      }
    }
    try { localStorage.setItem('inkboard.stripMode', UI.stripMode); } catch (_) { }
    $$('#stripTabs .ps-tab').forEach(function (b) {
      b.classList.toggle('active', b.dataset.strip === UI.stripMode);
    });
    UI.renderPages();
  };

  /* 笔记本列表（塞进页面条，尺寸和页面卡一致） */
  async function renderBookStrip() {
    const box = $('#pageList');
    if (!box) return;
    /* 先取清单再动 DOM：清空放在 await 后面，否则两次调用叠在一起会画两遍 */
    const list = await UI.booksList();
    if (UI.stripMode !== 'books' || !box.isConnected) return;
    box.innerHTML = '';
    const curId = IB.doc.doc ? IB.doc.doc.id : '';
    if (!list.length) {
      box.innerHTML = '<p class="hint" style="padding:8px;font-size:10px">还没有别的笔记本</p>';
      return;
    }
    list.forEach(function (b) {
      const card = document.createElement('button');
      card.className = 'page-card book-mini' + (b.id === curId ? ' active' : '');
      card.title = (b.title || '未命名笔记') + ' · ' + (b.pages || 0) + ' 页' +
        (b.updatedAt ? ' · ' + relTime(b.updatedAt) : '');
      card.dataset.book = b.id;
      card.innerHTML = '<span class="bm-name">' + escapeHtml(b.title || '未命名笔记') + '</span>' +
        '<span class="pc-num">' + (b.pages || 0) + ' 页</span>';
      /* 右键＝改名/删除：笔记本条上直接动手，不用先开抽屉 */
      card.addEventListener('contextmenu', function (e) {
        e.preventDefault();
        e.stopPropagation();
        bookMenu(e.clientX, e.clientY, b);
      });
      box.appendChild(card);
    });
    const add = document.createElement('button');
    add.className = 'page-add';
    add.textContent = '+';
    add.title = '新建笔记本';
    add.addEventListener('click', function () { IB.app.newNotebook(); });
    box.appendChild(add);
  }

  /* ---------------- 笔记本顺序 ----------------
     主进程给的是「文件列表」，顺序由文件系统决定，用户改不了。
     这里在本地记一份自定义顺序（localStorage，跟着这台设备走）：
     拖动之后保存 id 数组，下次打开就按这个顺序排；没记录的本子排在后面。 */
  const BOOK_ORDER_KEY = 'inkboard.bookOrder.v1';
  function bookOrder() {
    try { return JSON.parse(localStorage.getItem(BOOK_ORDER_KEY)) || []; } catch (_) { return []; }
  }
  function saveBookOrder(ids) {
    try { localStorage.setItem(BOOK_ORDER_KEY, JSON.stringify(ids || [])); } catch (_) { }
  }
  function applyBookOrder(list) {
    const ord = bookOrder();
    if (!ord.length || !list.length) return list;
    const at = new Map();
    ord.forEach(function (id, i) { at.set(id, i); });
    return list.slice().sort(function (a, b) {
      const ia = at.has(a.id) ? at.get(a.id) : 1e9;
      const ib = at.has(b.id) ? at.get(b.id) : 1e9;
      return ia - ib;
    });
  }
  UI.bookOrder = bookOrder;

  /* 把「第 from 个拖到第 dest 个」的结果存下来，再让两处列表重画 */
  function reorderBooksFrom(from, dest, idOf) {
    const list = idOf.slice();
    const moved = list.splice(from, 1)[0];
    if (!moved) return;
    list.splice(dest, 0, moved);
    saveBookOrder(list);
    UI.refreshBooks();
    if (UI.stripMode === 'books') renderBookStrip();
    UI.toast('笔记本顺序已更新', 1300);
  }
  UI.reorderBooksFrom = reorderBooksFrom;

  /* 笔记本清单缓存：打开抽屉/切到这个 tab 不必每次都让主进程把每个文件读一遍 */
  let booksCache = { at: 0, data: null };
  UI.booksList = async function (force) {
    if (!force && booksCache.data && Date.now() - booksCache.at < 3000) return applyBookOrder(booksCache.data);
    let list = [];
    try { list = await IB.storage.list(); } catch (_) { list = []; }
    booksCache = { at: Date.now(), data: list };
    return applyBookOrder(list);
  };
  UI.booksInvalidate = function () { booksCache = { at: 0, data: null }; };

  /* ---------- 页面条：卡片、缩略图懒渲染、事件委托 ---------- */
  let stripBound = false;
  const paintQueue = [];
  let painting = false;

  /* 拖动排序：往左/往上拖是"插到它前面"，往右/往下拖是"插到它后面"。
     xo 布局的页面条是竖列，判定方向也跟着换轴。 */
  function isBeforeDrop(e, card) {
    const r = card.getBoundingClientRect();
    const vertical = document.body.classList.contains('layout-xo');
    return vertical ? (e.clientY < r.top + r.height / 2) : (e.clientX < r.left + r.width / 2);
  }

  /* ---------------- 通用拖动排序 ----------------
     为什么不用浏览器自带的 draggable：它只认鼠标，手指在手机或触屏板上一辈子拖不动；
     而且文本框、图片会先把事件抢走，拖一半变成拖图片文件。
     这里用指针事件自己算：鼠标、手指、笔都能拖，规则只有一条 —— 拖过一个卡片的
     中线就插到它前面，松手落位。 */
  function makeSortable(box, opts) {
    if (!box) return null;
    const sel = opts.item;
    /* 同一个容器里要有两套规则：页面卡一套、笔记本卡一套（页面条两个 tab 共用一块 DOM） */
    if (!box.__sortables) box.__sortables = new Set();
    if (box.__sortables.has(sel)) return null;
    box.__sortables.add(sel);
    let from = -1, el0 = null, sx = 0, sy = 0, active = false, insertAt = -1, ptr = null;
    let suppress = false;

    const items = function () {
      return Array.prototype.slice.call(box.querySelectorAll(sel)).filter(function (el) {
        return el.getClientRects().length > 0;
      });
    };
    const axisOf = function () {
      if (typeof opts.axis === 'function') return opts.axis();
      return opts.axis || 'x';
    };
    const clear = function () {
      items().forEach(function (el) { el.classList.remove('drop-before', 'drop-after'); });
    };

    function onDown(e) {
      if (e.button > 0) return;
      const el = e.target.closest && e.target.closest(sel);
      if (!el || !box.contains(el)) return;
      if (e.target.closest('[data-no-drag]')) return;
      const i = items().indexOf(el);
      if (i < 0) return;
      from = i; el0 = el; sx = e.clientX; sy = e.clientY; active = false; ptr = e.pointerId;
    }

    function onMove(e) {
      if (from < 0 || (ptr != null && e.pointerId !== ptr)) return;
      if (!active) {
        /* 手指轻轻抖一下不算拖：要先走够 7 像素，点击和滚动才不会被抢 */
        if (Math.abs(e.clientX - sx) + Math.abs(e.clientY - sy) < 7) return;
        active = true;
        el0.classList.add('dragging');
        box.classList.add('sorting');
        document.body.classList.add('drag-sorting');
        try { el0.setPointerCapture(e.pointerId); } catch (_) { }
      }
      if (e.cancelable) e.preventDefault();
      clear();
      const ax = axisOf();
      const list = items();
      insertAt = list.length;
      for (let i = 0; i < list.length; i++) {
        const r = list[i].getBoundingClientRect();
        const mid = ax === 'y' ? r.top + r.height / 2 : r.left + r.width / 2;
        const v = ax === 'y' ? e.clientY : e.clientX;
        if (v < mid) {
          insertAt = i;
          if (list[i] !== el0) list[i].classList.add('drop-before');
          break;
        }
      }
      if (insertAt === list.length && list.length && list[list.length - 1] !== el0) {
        list[list.length - 1].classList.add('drop-after');
      }
      /* 拖到边上自动滚：几百页的笔记不用一边拖一边手动滚 */
      const br = box.getBoundingClientRect();
      const edge = 36;
      if (br.height > br.width * 1.35) {
        if (e.clientY < br.top + edge) box.scrollTop -= 16;
        else if (e.clientY > br.bottom - edge) box.scrollTop += 16;
      } else {
        if (e.clientX < br.left + edge) box.scrollLeft -= 16;
        else if (e.clientX > br.right - edge) box.scrollLeft += 16;
      }
    }

    function onUp() {
      if (from < 0) return;
      const wasActive = active;
      const f = from, at = insertAt;
      from = -1; active = false; insertAt = -1;
      if (el0) el0.classList.remove('dragging');
      box.classList.remove('sorting');
      document.body.classList.remove('drag-sorting');
      clear();
      if (!wasActive) return;
      /* 拖完手指抬起的这一下 click 是「拖拽的尾巴」，不能当成点击去打开什么 */
      suppress = true;
      setTimeout(function () { suppress = false; }, 80);
      if (at < 0) return;
      let dest = at;
      if (dest > f) dest -= 1;
      if (dest === f) return;
      if (opts.onDrop) opts.onDrop(f, dest);
    }

    box.addEventListener('pointerdown', onDown);
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    box.addEventListener('click', function (e) {
      if (suppress) { suppress = false; e.stopPropagation(); e.preventDefault(); }
    }, true);
    return { items: items };
  }

  /* 页面缩略图：拖动换顺序。原来那套 HTML5 draggable 在触屏上是死的，
     这里换成指针版，鼠标和手指同一套。 */
  function bindPageDrag(box) {
    makeSortable(box, {
      item: '.page-card:not([data-book])',
      axis: function () { return document.body.classList.contains('layout-xo') ? 'y' : 'x'; },
      onDrop: function (from, dest) {
        if (!IB.doc.movePage(from, dest)) return;
        UI.renderPages();
        UI.updatePageInfo();
        UI.toast('第 ' + (from + 1) + ' 页挪到第 ' + (dest + 1) + ' 位了', 1500);
      }
    });
  }

  function bindStripOnce(box) {
    if (stripBound) return;
    stripBound = true;
    bindPageDrag(box);
    /* 笔记本条：拖动换顺序，顺序存本地，下次打开还是这个排法 */
    makeSortable(box, {
      item: '.page-card[data-book]',
      axis: function () { return document.body.classList.contains('layout-xo') ? 'y' : 'x'; },
      onDrop: function (from, dest) {
        const els = Array.prototype.slice.call(box.querySelectorAll('.page-card[data-book]'));
        reorderBooksFrom(from, dest, els.map(function (el) { return el.dataset.book; }));
      }
    });
    box.addEventListener('click', function (e) {
      const card = e.target.closest('.page-card');
      if (!card) return;
      if (card.dataset.book) {
        const id = card.dataset.book;
        if (id !== (IB.doc.doc && IB.doc.doc.id)) IB.app.openNotebook(id);
        return;
      }
      const idx = Number(card.dataset.idx);
      if (e.target.closest('.pc-del')) {
        e.stopPropagation();
        if (IB.doc.doc.pages.length <= 1) { UI.toast('至少保留一页'); return; }
        IB.doc.removePage(idx);
        UI.updatePageInfo();
        UI.renderPages();
        return;
      }
      goPage(idx);
    });
    let scrollTick = false;
    box.addEventListener('scroll', function () {
      if (scrollTick) return;
      scrollTick = true;
      requestAnimationFrame(function () { scrollTick = false; queueVisible(box); });
    }, { passive: true });
    /* 右键页面卡：复制 / 删除。复制一页比"新建一页再重画线"省太多事 */
    box.addEventListener('contextmenu', function (e) {
      const card = e.target.closest('.page-card');
      if (!card || card.dataset.book) return;
      e.preventDefault();
      openPageMenu(Number(card.dataset.idx), e.clientX, e.clientY);
    });
    box.addEventListener('dblclick', function (e) {
      const card = e.target.closest('.page-card');
      if (!card || card.dataset.book) return;
      const idx = Number(card.dataset.idx);
      const p = IB.doc.doc.pages[idx];
      if (!p) return;
      UI.promptModal('页面标题', p.title || ('第 ' + (idx + 1) + ' 页'), function (v) {
        IB.doc.renamePage(idx, v || '');
        UI.renderPages();
      });
    });
  }

  let pageMenuEl = null;
  function closePageMenu() {
    if (pageMenuEl && pageMenuEl.parentNode) pageMenuEl.parentNode.removeChild(pageMenuEl);
    pageMenuEl = null;
  }
  function openPageMenu(idx, x, y) {
    closePageMenu();
    const el = document.createElement('div');
    el.className = 'page-menu';
    const mk = function (label, fn) {
      const b = document.createElement('button');
      b.textContent = label;
      b.addEventListener('click', function (ev) {
        ev.stopPropagation();
        closePageMenu();
        fn();
      });
      el.appendChild(b);
    };
    mk('复制这一页', function () {
      IB.doc.duplicatePage(idx);
      UI.updatePageInfo();
      UI.renderPages();
      if (UI.booksInvalidate) UI.booksInvalidate();
    });
    mk('新建一页（空白）', function () {
      IB.doc.addPage(idx, { fresh: true });
      goPage(idx + 1);
      UI.updatePageInfo();
      UI.renderPages();
      UI.toast('新建了一页空白', 1400);
    });
    mk('续一张纸（同格式）', function () {
      IB.doc.addPage(idx);
      goPage(idx + 1);
      UI.updatePageInfo();
      UI.renderPages();
      UI.toast('续了一张纸，格式跟这一页一样', 1500);
    });
    mk('往前挪一页', function () {
      if (idx <= 0) { UI.toast('已经是第一页了', 1400); return; }
      IB.doc.movePage(idx, idx - 1);
      goPage(idx - 1);
      UI.updatePageInfo();
      UI.renderPages();
    });
    mk('往后挪一页', function () {
      if (idx >= IB.doc.doc.pages.length - 1) { UI.toast('已经是最后一页了', 1400); return; }
      IB.doc.movePage(idx, idx + 1);
      goPage(idx + 1);
      UI.updatePageInfo();
      UI.renderPages();
    });
    el.appendChild(document.createElement('div')).className = 'sep';
    mk('清空这一页（保留模板）', function () {
      IB.doc.clearPage(idx);
      IB.tools && IB.tools.clearSelection && IB.tools.clearSelection();
      UI.updatePageInfo();
      UI.renderPages();
      UI.toast('这一页清空了，模板和纸张还留着 · ⌘Z 能撤回');
    });
    mk('删除这一页', function () {
      if (IB.doc.doc.pages.length <= 1) { UI.toast('至少保留一页'); return; }
      IB.doc.removePage(idx);
      UI.updatePageInfo();
      UI.renderPages();
    });
    document.body.appendChild(el);
    const w = el.offsetWidth, h = el.offsetHeight;
    el.style.left = Math.min(x, window.innerWidth - w - 8) + 'px';
    el.style.top = Math.min(y, window.innerHeight - h - 8) + 'px';
    pageMenuEl = el;
    setTimeout(function () {
      document.addEventListener('pointerdown', onPageMenuAway, true);
    }, 0);
  }
  function onPageMenuAway(e) {
    if (pageMenuEl && e.target.closest && e.target.closest('.page-menu')) return;
    document.removeEventListener('pointerdown', onPageMenuAway, true);
    closePageMenu();
  }
  UI.closePageMenu = closePageMenu;

  /* 缩略图大小：小/中/大。中就是原来那一档，改的只是长边像素和 CSS 尺寸 */
  const THUMB_KEY = 'inkboard.thumb';
  const THUMB_SCALE = { s: 0.76, m: 1, l: 1.34 };
  function thumbSize() {
    const v = localStorage.getItem(THUMB_KEY);
    return (v === 's' || v === 'l') ? v : 'm';
  }
  function thumbWidth() {
    const base = document.body.classList.contains('layout-xo') ? 196 : 132;
    return Math.round(base * THUMB_SCALE[thumbSize()]);
  }
  function applyThumbSize() {
    const v = thumbSize();
    document.body.classList.remove('thumb-s', 'thumb-m', 'thumb-l');
    document.body.classList.add('thumb-' + v);
    const seg = $('#thumbSize');
    if (seg) Array.prototype.forEach.call(seg.querySelectorAll('button'), function (b) {
      b.classList.toggle('active', b.dataset.thumb === v);
    });
    UI.renderPages();
  }
  UI.applyThumbSize = applyThumbSize;
  function initThumbSize() {
    document.body.classList.add('thumb-' + thumbSize());
    const seg = $('#thumbSize');
    if (seg) Array.prototype.forEach.call(seg.querySelectorAll('button'), function (b) {
      b.classList.toggle('active', b.dataset.thumb === thumbSize());
      b.addEventListener('click', function () {
        localStorage.setItem(THUMB_KEY, b.dataset.thumb);
        applyThumbSize();
      });
    });
  }

  /* 资料栏那条笔记统计：多少页、多少笔、多少段文字 */
  function docStats() {
    const doc = IB.doc.doc;
    let strokes = 0, texts = 0, chars = 0;
    (doc.pages || []).forEach(function (p) {
      Object.keys(p.ink || {}).forEach(function (lid) { strokes += (p.ink[lid] || []).length; });
      Object.keys(p.texts || {}).forEach(function (lid) {
        (p.texts[lid] || []).forEach(function (t) {
          if (!t || !t.text) return;
          texts++; chars += String(t.text).replace(/\s/g, '').length;
        });
      });
      (p.shapes || []).forEach(function (sh) {
        if (sh.kind === 'note' && sh.text) { texts++; chars += String(sh.text).replace(/\s/g, '').length; }
      });
    });
    return { pages: (doc.pages || []).length, strokes: strokes, texts: texts, chars: chars };
  }
  function renderDocStats() {
    const el = $('#docStat');
    if (!el || !IB.doc.doc) return;
    const st = docStats();
    el.innerHTML = '<b>' + st.pages + '</b> 页' +
      '<i>·</i><b>' + st.strokes + '</b> 笔' +
      '<i>·</i><b>' + st.texts + '</b> 段文字' +
      '<i>·</i><b>' + (st.chars >= 1000 ? (st.chars / 1000).toFixed(1) + 'k' : st.chars) + '</b> 字';
  }
  UI.renderDocStats = renderDocStats;

  function thumbKeyOf(p, tw) {
    return p.id + '@' + inkCount(p) + '@' + (p.template || '') + '@' + (p.bg ? 1 : 0) + '@' + tw;
  }

  /* 真正画一张缩略图 */
  function paintCard(card) {
    const doc = IB.doc.doc;
    if (!doc) return;
    const idx = Number(card.dataset.idx);
    const p = doc.pages[idx];
    if (!p) return;
    const tw = thumbWidth();
    const key = thumbKeyOf(p, tw);
    if (card.dataset.tkey === key) return;
    /* PDF 页的位图是按需渲染的：还没渲染就先排一个低清档，
       并且绝不把「空白缩略图」写进缓存——否则它会被永久记住，
       底图渲染好了缩略图也一直是白的。 */
    if (p.bg && p.bg.type === 'pdfpage' && IB.pdf) {
      if (!IB.pdf.peek(p.bg.pdf, p.bg.n)) {
        IB.pdf.prefetch(p.bg.pdf, p.bg.n, Math.max(240, tw * 1.4));
        return;
      }
    }
    if (thumbCache.size > 260) thumbCache.clear();
    const img = card.querySelector('img');
    const hit = thumbCache.get(key);
    if (hit) { img.src = hit; card.dataset.tkey = key; return; }
    try {
      const url = IB.exporter ? IB.exporter.thumb(idx, tw) : '';
      if (url) { thumbCache.set(key, url); img.src = url; card.dataset.tkey = key; }
    } catch (_) { }
  }

  /* 每帧最多花 8ms 画缩略图，滚动的时候不会一顿一顿 */
  /* PDF 页渲染完成后回填页面条：一次渲染会触发很多页，合并成一次重绘 */
  let stripRefreshTimer = 0;
  function onPdfArrived() {
    if (stripRefreshTimer) return;
    stripRefreshTimer = setTimeout(function () {
      stripRefreshTimer = 0;
      try { if (UI.stripMode !== 'books') UI.renderPages(); } catch (_) { }
    }, 160);
  }
  if (IB.pdf && IB.pdf.onArrive) IB.pdf.onArrive(onPdfArrived);

  function flushPaint() {
    const t0 = performance.now();
    while (paintQueue.length && performance.now() - t0 < 8) {
      const card = paintQueue.shift();
      if (card && card.isConnected) paintCard(card);
    }
    if (paintQueue.length) requestAnimationFrame(flushPaint);
    else painting = false;
  }
  function queuePaint(card, first) {
    if (!card || paintQueue.indexOf(card) >= 0) return;
    if (first) paintQueue.unshift(card); else paintQueue.push(card);
    if (!painting) { painting = true; requestAnimationFrame(flushPaint); }
  }

  /* 卡片是否在页面条的可视范围里（多留 200px 余量，滚起来不出现空白） */
  function cardInView(card, box) {
    const b = box.getBoundingClientRect();
    if (!b.width || !b.height) return false;
    const a = card.getBoundingClientRect();
    const pad = 130;
    return a.bottom > b.top - pad && a.top < b.bottom + pad &&
      a.right > b.left - pad && a.left < b.right + pad;
  }

  function queueVisible(box) {
    const cards = box.querySelectorAll('.page-card');
    let curCard = null;
    for (let i = 0; i < cards.length; i++) {
      const c = cards[i];
      if (c.dataset.book) continue;
      if (c.classList.contains('active')) { curCard = c; continue; }
      if (cardInView(c, box)) queuePaint(c);
    }
    if (curCard) queuePaint(curCard, true);   // 当前页永远先画
  }

  function makePageCard(p, i, doc) {
    const card = document.createElement('button');
    card.className = 'page-card';
    card.dataset.pid = p.id;
    /* 必须显式关掉：<button> 一旦 draggable，鼠标按住一拖就会被浏览器的
       HTML5 原生拖拽接管，紧接着一个 pointercancel 把我们的排序手势掐断
       （手指没这问题，所以以前只在鼠标上坏）。排序全靠下面 makeSortable。 */
    card.draggable = false;
    card.innerHTML = '<img alt="">' +
      '<span class="pc-mark" title="这一页有书签"></span>' +
      '<span class="pc-title"></span>' +
      '<span class="pc-num"></span>' +
      '<span class="pc-del" title="删除本页">×</span>';
    syncPageCard(card, p, i, doc);
    return card;
  }

  function syncPageCard(card, p, i, doc) {
    card.dataset.idx = i;
    const im = card.querySelector('img');
    if (im) im.draggable = false;
    card.classList.toggle('active', i === IB.doc.pageIndex);
    card.title = (p.title || '第 ' + (i + 1) + ' 页') + '（双击改名）';
    const mark = card.querySelector('.pc-mark');
    mark.style.display = p.bookmark ? '' : 'none';
    const tt = card.querySelector('.pc-title');
    tt.textContent = p.title || '';
    tt.style.display = p.title ? '' : 'none';
    card.querySelector('.pc-num').textContent = i + 1;
    card.querySelector('.pc-del').style.display = doc.pages.length > 1 ? '' : 'none';
  }

  /* 「新页」永远在；「续纸」只在当前页确实有模板时才出现。
     一张空白纸的页，续纸和新页产出的东西一模一样——并排摆两个按钮，
     只会让人对着它猜"到底差在哪"。有模板时按钮直接写"续方格""续单行本"，
     一眼就知道续的是什么。 */
  const TPL_NAME = {
    line: '单行本', grid: '方格', dot: '点阵', axis: '坐标系',
    cornell: '康奈尔', exam: '错题本', vocab: '单词本', music: '五线谱', schedule: '周课表'
  };

  function updateAddButtons(doc) {
    const box = $('#pageList');
    if (!doc || !box) return;
    const cur = doc.pages[IB.doc.pageIndex];
    const tpl = cur && cur.template && cur.template !== 'blank' ? cur.template : '';
    let cont = box.querySelector('.page-add.cont');
    if (!tpl) {
      if (cont) cont.remove();
      return;
    }
    if (!cont) {
      cont = document.createElement('button');
      cont.className = 'page-add cont';
      cont.innerHTML = '<svg viewBox="0 0 24 24"><rect x="8" y="6" width="10" height="13" rx="1.6"/><path d="M6 9v11a1.6 1.6 0 0 0 1.6 1.6H15"/><path d="M11 10.5h4M11 13.5h4"/></svg><span class="pa-label"></span>';
      cont.addEventListener('click', addSheetAfterCurrent);
      box.appendChild(cont);
    }
    const name = TPL_NAME[tpl] || '同款';
    cont.querySelector('.pa-label').textContent = '续' + name;
    cont.title = '再来一张' + name + '：模板跟这一页一样，接着往下写';
  }
  UI.updateAddButtons = updateAddButtons;

  /* ---------------- 学习卡面板 ---------------- */
  UI.renderStudyPane = function () {
    const box = $('#studyDecks');
    if (!box || !IB.study) return;
    const decks = IB.study.decks();
    box.innerHTML = '';
    if (!decks.length) {
      const p = document.createElement('p');
      p.className = 'hint';
      p.textContent = '还没有卡组。先点下面的「新建卡组」，比如「历史·东汉末年」。';
      box.appendChild(p);
    }
    decks.forEach(function (d) {
      const due = IB.study.dueCount(d);
      const row = document.createElement('div');
      row.className = 'study-row';

      const main = document.createElement('div');
      main.className = 'study-row-main';
      const nm = document.createElement('b');
      nm.textContent = d.name;
      const meta = document.createElement('span');
      meta.className = 'study-row-meta';
      meta.textContent = d.cards.length + ' 张' + (due ? ' · 今天 ' + due + ' 张到期' : (d.cards.length ? ' · 今天没有到期的' : ''));
      main.appendChild(nm);
      main.appendChild(meta);
      row.appendChild(main);

      const acts = document.createElement('div');
      acts.className = 'study-row-acts';
      const bGo = document.createElement('button');
      bGo.className = 'ghost-btn sm' + (due ? ' hot' : '');
      bGo.textContent = due ? '复习 ' + due : '复习';
      bGo.disabled = !d.cards.length;
      bGo.addEventListener('click', function () { IB.study.startReview(d.id, 'smart'); });
      acts.appendChild(bGo);

      const bDel = document.createElement('button');
      bDel.className = 'mini-btn';
      bDel.textContent = '×';
      bDel.title = '删掉这个卡组';
      bDel.addEventListener('click', function () {
        IB.ui.promptModal ? null : null;
        if (!window.confirm('删掉「' + d.name + '」？里面 ' + d.cards.length + ' 张卡都没了。')) return;
        IB.study.delDeck(d.id);
        UI.renderStudyPane();
      });
      acts.appendChild(bDel);
      row.appendChild(acts);
      box.appendChild(row);

      if (d.cards.length) {
        const det = document.createElement('details');
        det.className = 'study-cards';
        const sum = document.createElement('summary');
        sum.textContent = '看看这 ' + d.cards.length + ' 张卡';
        det.appendChild(sum);
        const allRow = document.createElement('div');
        allRow.className = 'study-all-row';
        const bAll = document.createElement('button');
        bAll.className = 'ghost-btn sm';
        bAll.textContent = '不看排期，全部过一遍（' + d.cards.length + ' 张）';
        bAll.addEventListener('click', function () { IB.study.startReview(d.id, 'all'); });
        allRow.appendChild(bAll);
        det.appendChild(allRow);
        d.cards.forEach(function (c, i) {
          const it = document.createElement('div');
          it.className = 'study-item';
          const thumb = document.createElement('div');
          thumb.className = 'study-item-thumb';
          if (c.ai) { const im = document.createElement('img'); im.src = c.ai; thumb.appendChild(im); }
          else thumb.textContent = '字';
          it.appendChild(thumb);
          const tx = document.createElement('div');
          tx.className = 'study-item-text';
          const qq = document.createElement('b');
          qq.textContent = c.q || '(没有正面，看图回忆)';
          const sub = document.createElement('span');
          sub.textContent = '下次：' + IB.study.humanDue(c) + (c.lapses ? ' · 忘过 ' + c.lapses + ' 次' : '');
          tx.appendChild(qq);
          tx.appendChild(sub);
          it.appendChild(tx);
          const del = document.createElement('button');
          del.className = 'mini-btn';
          del.textContent = '×';
          del.title = '删掉这张';
          del.addEventListener('click', function () {
            IB.study.delCard(d.id, c.id);
            UI.renderStudyPane();
          });
          it.appendChild(del);
          det.appendChild(it);
        });
        box.appendChild(det);
      }
    });

    const hint = $('#studyHint');
    if (hint) {
      let total = 0, dueAll = 0;
      decks.forEach(function (d) { total += d.cards.length; dueAll += IB.study.dueCount(d); });
      hint.textContent = decks.length
        ? ('一共 ' + total + ' 张卡，今天到期 ' + dueAll + ' 张')
        : '';
    }
  };

  /* ---------------- PDF 目录（大纲） ---------------- */
  UI.showOutline = function () {
    const d = IB.doc.doc;
    const ol = d && d.outline;
    if (!ol || !ol.length) {
      UI.toast('这份 PDF 没有自带目录（扫描版常见）；有文字层、做过书签的 PDF 才有', 4200);
      return;
    }
    const body = document.createElement('div');
    body.className = 'outline-list';
    ol.forEach(function (o) {
      const b = document.createElement('button');
      b.className = 'outline-item lv' + (o.lv || 0);
      const tt = document.createElement('span');
      tt.className = 'outline-t';
      tt.textContent = o.t || '(无标题)';
      b.appendChild(tt);
      if (o.p != null) {
        const pg = document.createElement('span');
        pg.className = 'outline-p';
        pg.textContent = 'P' + (o.p + 1);
        b.appendChild(pg);
      }
      b.style.paddingLeft = (12 + (o.lv || 0) * 14) + 'px';
      if (o.p == null) b.disabled = true;
      b.addEventListener('click', function () {
        closeModal();
        goPage(o.p);
      });
      body.appendChild(b);
    });
    openModal('目录', '');
    const mb = $('#modalBody');
    mb.innerHTML = '';
    mb.appendChild(body);
    $('#modal').classList.add('wide');
  };

  UI.renderPages = function () {
    const box = $('#pageList');
    if (!box) return;
    if (UI.stripMode === 'books') { bindStripOnce(box); renderBookStrip(); return; }
    const doc = IB.doc.doc;
    if (!doc) return;
    bindStripOnce(box);
    const canvasMode = IB.doc.isCanvas && IB.doc.isCanvas();
    const ttl = $('.ps-title');
    if (ttl) ttl.textContent = canvasMode ? '画布' : (doc.pages.length > 1 ? doc.pages.length + ' 页' : '页面');
    if (canvasMode) {
      /* 无限画布没有「第几页」：一张卡都不重排，只把当前这张同步一下 */
      const cards0 = box.querySelectorAll('.page-card');
      if (cards0.length === 1 && cards0[0].dataset.pid === doc.pages[0].id) {
        syncPageCard(cards0[0], doc.pages[0], 0, doc);
        const adds = box.querySelectorAll('.page-add');
        for (let i = 0; i < adds.length; i++) adds[i].remove();
        const cur0 = box.querySelector('.page-card.active');
        if (cur0 && cur0.scrollIntoView) {
          try { cur0.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (_) { }
        }
        if (!document.body.classList.contains('no-strip')) queueVisible(box);
        return;
      }
      box.innerHTML = '';
      box.appendChild(makePageCard(doc.pages[0], 0, doc));
      if (!document.body.classList.contains('no-strip')) queueVisible(box);
      return;
    }

    /* 结构没变就只改状态：切页、改名、加书签都走这条，不再整条重建 */
    const old = box.querySelectorAll('.page-card');
    let same = old.length === doc.pages.length && box.querySelector('.page-add');
    if (same) {
      for (let i = 0; i < old.length; i++) {
        if (old[i].dataset.pid !== doc.pages[i].id) { same = false; break; }
      }
    }
    let cards;
    if (same) {
      for (let i = 0; i < old.length; i++) syncPageCard(old[i], doc.pages[i], i, doc);
      cards = Array.prototype.slice.call(old);
    } else {
      box.innerHTML = '';
      for (let i = 0; i < doc.pages.length; i++) box.appendChild(makePageCard(doc.pages[i], i, doc));
      const add = document.createElement('button');
      add.className = 'page-add';
      add.innerHTML = '<svg viewBox="0 0 24 24"><path d="M13 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9z"/><path d="M13 3v6h6"/><path d="M12 12v6M9 15h6"/></svg>' +
        '<span class="pa-label">新页</span>';
      add.title = '新建一页空白纸（不沿用这一页的格式）';
      add.addEventListener('click', addPageAfterCurrent);
      box.appendChild(add);
      cards = Array.prototype.slice.call(box.querySelectorAll('.page-card'));
    }
    updateAddButtons(doc);

    const cur = box.querySelector('.page-card.active');
    if (cur && cur.scrollIntoView) {
      try { cur.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (_) { }
    }

    /* 页面条收起来时整段跳过——省下的时间全给书写 */
    if (document.body.classList.contains('no-strip')) return;

    /* 只画看得见的那几张：一百页也不会因为滚一次列表就把主线程拖死 */
    queueVisible(box);
  };

  /* 「新建一页」= 一张全新的白纸：不继承当前页的模板，也不带书签/标题。
     「续一张纸」= 沿用当前页的格式接着写（原来那个 + 的行为）。 */
  function addPageAfterCurrent() {
    IB.doc.addPage(IB.doc.pageIndex, { fresh: true });
    goPage(IB.doc.pageIndex + 1);
    UI.renderPages();
    UI.toast('新建了一页空白', 1400);
  }
  UI.addPageAfterCurrent = addPageAfterCurrent;

  function addSheetAfterCurrent() {
    IB.doc.addPage(IB.doc.pageIndex);
    goPage(IB.doc.pageIndex + 1);
    UI.renderPages();
    UI.toast('续了一张纸，格式跟这一页一样', 1500);
  }
  UI.addSheetAfterCurrent = addSheetAfterCurrent;

  /* ---------------- 导出 ---------------- */
  function showExport() {
    const doc = IB.doc.doc;
    const mobile = !!(IB.storage && IB.storage.isMobileNative && IB.storage.isMobileNative());
    const cur = doc.pages[IB.doc.pageIndex];
    const pageName = cur.title || ('第 ' + (IB.doc.pageIndex + 1) + ' 页');
    let tileNote = '';
    if (IB.doc.isCanvas && IB.doc.isCanvas()) {
      const segs = IB.exporter.segmentsOf(IB.doc.pageIndex).length;
      tileNote = '<p class="hint" style="margin-top:-4px">这份笔记是<b>无限画布</b>：纸没有边界。' +
        '导出时会按你实际写到的范围切成 ' + segs + ' 张纸，空白的地方不会被导出来。</p>';
    }
    openModal('导出', 
      '<p class="hint">当前笔记本「' + escapeHtml(doc.title) + '」共 ' + doc.pages.length + ' 页。PDF 会把笔迹按 2 倍分辨率栅格化，任何设备都能打开。</p>' + tileNote +
      '<div class="export-grid">' +
      (mobile
        ? '<button class="export-card" data-x="pdf-all"><b>整本 · 一个 PDF</b><small>存到「文件」或直接发出去</small></button>'
        : '<button class="export-card" data-x="book-folder"><b>整本 · 一个文件夹</b><small>每页一张图 ＋ 目录页，整包丢网盘</small></button>' +
          '<button class="export-card" data-x="pdf-all"><b>整本 · 一个 PDF</b><small>自动分页，切线躲开笔迹</small></button>') +
      '<button class="export-card" data-x="book-archive"><b>整本 · 单个文件</b><small>.inkboard 归档，换设备/备份用</small></button>' +
      (mobile ? '' : '<button class="export-card" data-x="png-all"><b>PNG · 全部页</b><small>选一个文件夹，逐页写出</small></button>') +
      '<button class="export-card" data-x="png-one"><b>PNG · 当前页</b><small>' + escapeHtml(pageName) + '</small></button>' +
      '<button class="export-card" data-x="pdf-one"><b>PDF · 当前页</b><small>单页 PDF</small></button>' +
      '<button class="export-card" data-x="pptx-all"><b>PPTX · 全部页</b><small>每页一张幻灯片，按纸张比例铺满</small></button>' +
      '<button class="export-card" data-x="pptx169-all"><b>PPTX · 16:9 放映</b><small>整本转成宽屏，页面居中不拉伸</small></button>' +
      '<button class="export-card" data-x="docx-pages"><b>Word · 页面版</b><small>每页整页图片，手写笔迹原样保留</small></button>' +
      '<button class="export-card" data-x="docx-text"><b>Word · 文字版</b><small>只导文字，在 Word 里继续编辑</small></button>' +
      '<button class="export-card" data-x="md-all"><b>Markdown · 整本</b><small>按页分标题的纯文字，直接丢进 Obsidian</small></button>' +
      '<button class="export-card" data-x="txt-all"><b>纯文本 · 整本</b><small>最简单的 .txt，什么都不用记</small></button>' +
      '</div>');
    $$('#modalBody [data-x]').forEach(function (b) {
      b.addEventListener('click', function () { closeModal(); runExport(b.dataset.x); });
    });
  }
  UI.showExport = showExport;

  /* ---------------- 手机端：长按保存图片 ----------------
     手机没有「另存为」对话框，也没有稳定的文件下载。把图整张摆出来，
     系统自带的「长按 → 保存图片」是最不该出错的一条路。 */
  UI.mobileSaveImage = function (dataUrl, name) {
    openModal('保存到相册',
      '<p class="hint">长按下面的图片，选「保存图片」就会进相册／文件。' +
      '这是手机自带的保存方式，不依赖任何插件。</p>' +
      '<div class="m-save-wrap"><img class="m-save-img" alt="导出图片" src="' + dataUrl + '"></div>' +
      '<p class="hint" style="margin-top:6px">文件名：' + escapeHtml(name || '') + '</p>');
  };
  if (IB.storage) IB.storage.onMobileImage = function (dataUrl, name) { UI.mobileSaveImage(dataUrl, name); };

  /* 文本 → base64（中文不能直接 btoa，先转 UTF-8 字节） */
  function b64OfText(text) {
    return btoa(unescape(encodeURIComponent(text)));
  }

  /* 整本 · 单文件：和「导出 .inkboard」同一份格式，换设备时用「打开文件」吃回来 */
  /* 整本 · 一个 PDF：先问纸张和页码，再按页渲染拼装。
     无限画布下可以「自动分页」——切线会在 ±90 像素内找墨最少的那一条，不从字中间切过去。 */
  function askPdfBookOptions(isCanvas) {
    return new Promise(function (resolve) {
      const rows = '<div class="field"><label>纸张</label><div class="segmented" id="pbPaper">' +
        '<button data-paper="a4" class="active">A4</button><button data-paper="a5">A5</button></div></div>' +
        '<div class="field"><label>页码</label><div class="segmented" id="pbNum">' +
        '<button data-num="1" class="active">每页右下角</button><button data-num="0">不印</button></div></div>' +
        (isCanvas ? '<div class="field"><label>分页方式</label><div class="segmented" id="pbSplit">' +
          '<button data-split="1" class="active">自动（躲开笔迹）</button><button data-split="0">固定网格</button></div></div>' : '');
      openModal('整本导出 PDF',
        '<p class="hint">共 ' + IB.doc.doc.pages.length + ' 页，全部合成一个 PDF。' +
        (isCanvas ? '这份笔记是无限画布，会按纸大小自动切成多页。' : '') + '</p>' + rows +
        '<div class="row-btns"><button class="ghost-btn" id="pbCancel">取消</button>' +
        '<button class="ghost-btn primary" id="pbGo">开始导出</button></div>');
      const pick = function (sel, key, def) {
        const box = $(sel);
        if (!box) return function () { return def; };
        let v = def;
        box.addEventListener('click', function (e) {
          const b = e.target.closest('button');
          if (!b) return;
          box.querySelectorAll('button').forEach(function (x) { x.classList.remove('active'); });
          b.classList.add('active');
          v = b.dataset[key];
        });
        return function () { return v; };
      };
      const paper = pick('#pbPaper', 'paper', 'a4');
      const num = pick('#pbNum', 'num', '1');
      const split = pick('#pbSplit', 'split', '1');
      $('#pbCancel').onclick = function () { closeModal(); resolve(null); };
      $('#pbGo').onclick = function () {
        const out = { paper: paper(), numbers: num() === '1', smart: split() === '1' };
        closeModal();
        resolve(out);
      };
    });
  }

  async function exportPdfBook(base) {
    const doc = IB.doc.doc;
    const isCanvas = !!(IB.doc.isCanvas && IB.doc.isCanvas());
    const opt = await askPdfBookOptions(isCanvas);
    if (!opt) { UI.toast('已取消'); return; }
    const indices = doc.pages.map(function (_, i) { return i; });
    const segs = IB.exporter.planSegments(indices, { smart: isCanvas && opt.smart });
    /* 600 页课本整本导出是个几十秒、几百 MB 的长活。
       两个改动：档位从 2 降到 1.7（分辨率的平方关系，像素少 28%，A4 上仍是印刷级），
       并且逐页转成 JPEG 字节就立刻放掉那张离屏画布，不再全部攒着走 base64。 */
    const nPdfPages = segs.filter(function (sg) {
      const pg = doc.pages[sg.idx];
      return pg && pg.bg && pg.bg.type === 'pdfpage';
    }).length;
    const exScale = nPdfPages > 0 ? 1.7 : 2;
    const exQ = nPdfPages > 0 ? 0.86 : 0.92;
    /* 页数一多就是分钟级的长活，先把大概时间说清楚，比转到一半才发现强 */
    const estMin = Math.max(1, Math.round(segs.length * 0.25 / 60));
    const prog = UI.progress('导出整本 PDF',
      segs.length + ' 页' + (segs.length > 120 ? ' · 约 ' + estMin + ' 分钟，可随时取消' : ''),
      { cancelable: true });
    await UI.tick();
    let bytes;
    try {
      const jpegs = [];
      for (let i = 0; i < segs.length; i++) {
        if (prog.cancelled) { prog.close(); UI.toast('已取消导出', 2400); return; }
        const seg = segs[i];
        await IB.pdf.ensurePage(doc.pages[seg.idx], exScale);
        const cv = IB.render.renderRegionCanvas(seg.idx, seg.x0, seg.w, exScale, seg.y0 || 0, seg.h);
        if (opt.numbers) {
          /* 页码直接画进图里：PDF 结构里不用再嵌字体，任何阅读器都不会缺字 */
          const ctx = cv.getContext('2d');
          const fs = Math.max(18, Math.round(cv.width * 0.014));
          ctx.save();
          /* 离屏画布带 2 倍缩放变换，画页码前先抹平，否则坐标被放大到画布外 */
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.font = '600 ' + fs + 'px system-ui,"PingFang SC","Noto Sans SC",sans-serif';
          ctx.fillStyle = 'rgba(92,82,70,.66)';
          ctx.textAlign = 'right';
          ctx.textBaseline = 'bottom';
          ctx.fillText((i + 1) + ' / ' + segs.length, cv.width - fs * 1.2, cv.height - fs);
          ctx.restore();
        }
        const blob = await new Promise(function (r) { cv.toBlob(r, 'image/jpeg', exQ); });
        const buf = new Uint8Array(await blob.arrayBuffer());
        const cw = cv.width, ch = cv.height;
        cv.width = 0; cv.height = 0;          // 立刻还回这张大画布的内存
        jpegs.push({ bytes: buf, w: cw, h: ch });
        prog.set((i + 1) / (segs.length + 0.4), '渲染第 ' + (i + 1) + ' / ' + segs.length + ' 页');
        await UI.tick();
      }
      prog.set(0.96, '拼装 PDF…');
      await UI.tick();
      prog.set(0.96, '拼装 ' + segs.length + ' 页…');
      await UI.tick();
      bytes = IB.exporter.buildPdfFromSegs(segs, {
        scale: exScale, quality: exQ,
        paperScale: opt.paper === 'a5' ? 0.7071 : 1
      }, jpegs);
    } catch (e) {
      console.error(e);
      prog.close();
      UI.toast('PDF 生成失败：' + (e.message || e), 4500);
      return;
    }
    prog.set(1, '完成');
    prog.close();
    let res;
    try {
      res = await IB.storage.saveBytes({
        b64: IB.exporter.bytesToB64(bytes),
        name: base + '.pdf',
        filters: [{ name: 'PDF 文档', extensions: ['pdf'] }]
      });
    } catch (e) {
      const m = String((e && e.message) || e);
      if (m === 'mobile-no-share') {
        UI.toast('手机端这一版还不能直接存 PDF：先用「PNG · 当前页」长按存图，PDF 到电脑上导', 5200);
      } else {
        UI.toast('保存失败：' + m, 4600);
      }
      return;
    }
    if (res && res.canceled) { UI.toast('已取消'); return; }
    UI.toast('整本已合成 PDF：' + segs.length + ' 页 · ' + Math.round(bytes.length / 1024) + ' KB', 4500);
  }
  UI.exportPdfBook = exportPdfBook;

  async function exportBookArchive(base) {
    const doc = IB.doc.doc;
    const text = JSON.stringify(IB.doc.serialize());
    const size = U.fmtBytes(text.length);
    const res = await IB.storage.exportFile(text, base + '.inkboard');
    if (res && !res.canceled) UI.toast('已导出整本：' + doc.pages.length + ' 页 · ' + size, 4000);
  }

  /* 整本 · 一个文件夹：以笔记本名建子目录，逐页 PNG ＋ 一份 .inkboard ＋ 一个 index.html 目录页。
     这样丢进网盘之后，手机上点开 index.html 就能翻，不用装任何东西；要接着写就把 .inkboard 拖回来。 */
  async function exportBookFolder(base) {
    const doc = IB.doc.doc;
    const pick = await IB.storage.chooseDir();
    if (!pick || pick.canceled) {
      if (pick && pick.mobile) {
        UI.toast('手机上没有文件夹可选，改成导出整本 PDF', 3400);
        await exportPdfBook(base);
        return;
      }
      UI.toast('已取消');
      return;
    }
    const dir = pick.dir + '/' + base;
    const segs = IB.exporter.planSegments(doc.pages.map(function (_, i) { return i; }));
    const perPage = {};
    segs.forEach(function (g) { perPage[g.idx] = (perPage[g.idx] || 0) + 1; });
    const prog = UI.progress('导出整本', (segs.length + 2) + ' 个文件 · 逐张写出');
    const segNo = {};
    const made = [];
    try {
      for (let i = 0; i < segs.length; i++) {
        const seg = segs[i];
        await IB.pdf.ensurePage(doc.pages[seg.idx], 2);
        const cv = IB.render.renderRegionCanvas(seg.idx, seg.x0, seg.w, 2, seg.y0 || 0, seg.h);
        const b64 = String(cv.toDataURL('image/png')).split(',')[1] || '';
        segNo[seg.idx] = (segNo[seg.idx] || 0) + 1;
        let nm = '第' + String(seg.idx + 1).padStart(2, '0') + '页';
        if (perPage[seg.idx] > 1) nm += '-' + segNo[seg.idx];
        nm += '.png';
        await IB.storage.writeInto({ dir: dir, name: nm, b64: b64 });
        made.push({ name: nm, no: seg.idx + 1 });
        prog.set((i + 1) / (segs.length + 2), '第 ' + (i + 1) + ' / ' + segs.length + ' 张');
        await UI.tick();
      }
      /* 备份文件：以后想接着写，把它拖回 InkBoard 就行 */
      await IB.storage.writeInto({ dir: dir, name: base + '.inkboard', b64: b64OfText(JSON.stringify(IB.doc.serialize())) });
      prog.set((segs.length + 1) / (segs.length + 2), '写备份文件…');
      await UI.tick();
      const cells = made.map(function (m) {
        return '<figure><img src="' + encodeURI(m.name) + '" alt="第 ' + m.no + ' 页" loading="lazy">' +
          '<figcaption>第 ' + m.no + ' 页</figcaption></figure>';
      }).join('');
      const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<title>' + escapeHtml(doc.title || '未命名笔记') + '</title>' +
        '<style>body{margin:0;background:#F3EDE2;color:#2A2521;font:15px/1.6 -apple-system,"PingFang SC","Noto Sans SC",sans-serif}' +
        'header{padding:22px 18px 6px}h1{margin:0;font-size:19px;letter-spacing:.3px}' +
        'p.sub{margin:6px 0 18px;color:#7C7268;font-size:12.5px}' +
        'main{display:grid;gap:18px;padding:0 18px 40px;max-width:900px;margin:0 auto}' +
        'figure{margin:0;background:#fff;border-radius:12px;box-shadow:0 2px 10px rgba(80,60,40,.10);overflow:hidden}' +
        'img{display:block;width:100%;height:auto}figcaption{padding:8px 12px;font-size:12px;color:#8B8177}' +
        '</style><header><h1>' + escapeHtml(doc.title || '未命名笔记') + '</h1>' +
        '<p class="sub">共 ' + doc.pages.length + ' 页 · 导出于 ' + new Date().toLocaleString('zh-CN') +
        ' · 同目录下的 ' + base + '.inkboard 是可继续编辑的备份</p></header><main>' + cells + '</main></html>';
      await IB.storage.writeInto({ dir: dir, name: 'index.html', b64: b64OfText(html) });
      prog.set(1, '完成');
      prog.close();
      UI.toast('整本已导出到「' + base + '」文件夹：' + made.length + ' 张图 ＋ 备份 ＋ 目录页', 5000);
    } catch (e) {
      console.error(e);
      prog.close();
      UI.toast('导出整本失败：' + (e.message || e), 5000);
    }
  }

  async function runExport(kind) {
    const doc = IB.doc.doc;
    // Word 导出永远整本：一本笔记对应一份文档
    const all = kind.endsWith('-all') || kind.indexOf('docx') === 0;
    const indices = all ? doc.pages.map(function (_, i) { return i; }) : [IB.doc.pageIndex];
    const base = (doc.title || 'InkBoard笔记').replace(/[\\/:*?"<>|]/g, '_');

    if (kind === 'book-folder') { await exportBookFolder(base); return; }
    if (kind === 'book-archive') { await exportBookArchive(base); return; }
    if (kind === 'pdf-all') { await exportPdfBook(base); return; }
    if (kind === 'md-all') { await exportMarkdown(base); return; }
    if (kind === 'txt-all') { await exportPlain(base); return; }

    if (kind.startsWith('png')) {
      if (!all) {
        await exportPng();
        return;
      }
      const dir = await IB.storage.chooseDir();
      if (!dir || dir.canceled) {
        if (dir && dir.mobile) {
          /* 手机上不能「选一个文件夹逐页写」，但用户要的就是把整本拿走——
             直接给一份整本 PDF，走系统分享面板。 */
          UI.toast('手机上没有文件夹可选，改成导出整本 PDF', 3400);
          await exportPdfBook(base);
          return;
        }
        UI.toast('已取消');
        return;
      }
      /* 平铺（长卷）的一页可能是好几屏宽。整条塞进一张 PNG 会被压成一条细带，
         所以这里按"段"导出：分页笔记每页一张，长卷按纸宽切成若干张连续的图。 */
      const segs = IB.exporter.planSegments(indices);
      const perPage = {};
      segs.forEach(function (g) { perPage[g.idx] = (perPage[g.idx] || 0) + 1; });
      const prog = UI.progress('导出 PNG', segs.length + ' 张 · 逐张写出');
      let done = 0;
      const segNo = {};
      try {
        for (let i = 0; i < segs.length; i++) {
          const seg = segs[i];
          await IB.pdf.ensurePage(IB.doc.doc.pages[seg.idx], 2);
          const cv = IB.render.renderRegionCanvas(seg.idx, seg.x0, seg.w, 2, seg.y0 || 0, seg.h);
          const b64 = String(cv.toDataURL('image/png')).split(',')[1] || '';
          segNo[seg.idx] = (segNo[seg.idx] || 0) + 1;
          let nm = base + '-' + String(seg.idx + 1).padStart(2, '0');
          if (perPage[seg.idx] > 1) nm += '-' + segNo[seg.idx];
          nm += '.png';
          await IB.storage.writeInto({ dir: dir.dir, name: nm, b64: b64 });
          done++;
          prog.set((i + 1) / (segs.length + 0.5), '第 ' + (i + 1) + ' / ' + segs.length + ' 张');
          await UI.tick();
        }
        prog.set(1, '完成');
      } catch (e) {
        console.error(e);
        prog.close();
        UI.toast('PNG 导出失败：' + e.message, 5000);
        return;
      }
      prog.close();
      UI.toast('已导出 ' + done + ' 张 PNG 到所选文件夹', 4000);
      return;
    }

    if (kind.startsWith('pptx')) {
      const prog = UI.progress('生成 PPTX', indices.length + ' 页');
      await UI.tick();
      let out;
      try {
        out = await IB.pptx.buildPptx(indices, {
          scale: 1.6,
          aspect: kind.indexOf('pptx169') === 0 ? '16:9' : 'fit',
          onStep: function (i, n) { prog.set(i / n * 0.92, '渲染第 ' + i + ' / ' + n + ' 页'); }
        });
        prog.set(0.96, '打包 .pptx…');
        await UI.tick();
      } catch (e) {
        console.error(e);
        prog.close();
        UI.toast('PPTX 生成失败：' + e.message, 5000);
        return;
      }
      prog.set(1, '完成');
      prog.close();
      const b64x = IB.exporter.bytesToB64(out.bytes);
      const resx = await IB.storage.saveBytes({
        b64: b64x,
        name: (all ? base : base + '-' + (IB.doc.pageIndex + 1)) + (kind.indexOf('pptx169') === 0 ? '-16x9' : '') + '.pptx',
        filters: [{ name: 'PowerPoint 演示文稿', extensions: ['pptx'] }]
      });
      if (resx && resx.canceled) { UI.toast('已取消'); return; }
      const mb = (out.bytes.length / 1048576).toFixed(1);
      UI.toast('已导出 PPTX（' + out.count + ' 张幻灯片 · ' + mb + ' MB）', 4500);
      return;
    }

    if (kind.indexOf('docx') === 0) {
      const textOnly = kind === 'docx-text';
      const prog = UI.progress('导出 Word', indices.length + ' 页 · ' + (textOnly ? '文字可编辑' : '整页图片'));
      await UI.tick();
      let out;
      try {
        out = await IB.docx.buildDocx(indices, {
          mode: textOnly ? 'text' : 'pages',
          scale: 1.7
        }, function (i, n) {
          prog.set(i / n * 0.94, '第 ' + i + ' / ' + n + ' 页' + (textOnly ? '' : ' 正在压图'));
        });
        prog.set(0.97, '打包 .docx…');
        await UI.tick();
      } catch (e) {
        console.error(e);
        prog.close();
        UI.toast('Word 生成失败：' + e.message, 5000);
        return;
      }
      prog.close();
      const b64d = IB.exporter.bytesToB64(out.bytes);
      const resd = await IB.storage.saveBytes({
        b64: b64d,
        name: (base || 'InkBoard') + (textOnly ? '-文字' : '') + '.docx',
        filters: [{ name: 'Word 文档', extensions: ['docx'] }]
      });
      if (resd && resd.canceled) { UI.toast('已取消'); return; }
      const kb2 = Math.round(out.bytes.length / 1024);
      UI.toast('已导出 Word（' + out.pages + ' 页 · ' + (out.images ? out.images + ' 张图 · ' : '') + kb2 + ' KB）', 4500);
      return;
    }

    // PDF
    const prog = UI.progress('导出 PDF', indices.length + ' 页');
    await UI.tick();
    let bytes;
    try {
      const segs = IB.exporter.planSegments(indices);
      const jpegs = await IB.exporter.renderSegJpegs(segs, { scale: 2, quality: 0.92 }, function (i, n) {
        prog.set(i / (n + 1) * 0.94, '渲染第 ' + i + ' / ' + n + ' 段');
      });
      prog.set(0.96, '拼装 PDF…');
      await UI.tick();
      bytes = IB.exporter.buildPdf(indices, { scale: 2, quality: 0.92 }, jpegs);
    } catch (e) {
      console.error(e);
      prog.close();
      UI.toast('PDF 生成失败：' + e.message, 4000);
      return;
    }
    prog.set(1, '完成');
    prog.close();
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

  /* ---------------- 文字工具 ---------------- */
  let editing = null;          // { text, pageIdx, layerId, isNew, before }
  UI.editingTextId = null;

  function snapText(t) {
    return {
      text: t.text, size: t.size, color: t.color, font: t.font,
      bold: !!t.bold, italic: !!t.italic, align: t.align || 'left', w: t.w
    };
  }

  function bindTextEditor() {
    const ta = $('#textEditor');
    if (!ta) return;
    /* 编辑的时候缩一下画布、或者不小心滚了一下，输入框得跟着纸一起动，
       否则光标框会停在原地、和纸上那行字分家。 */
    IB.doc.on('view', function () { if (editing) syncEditorBox(); });
    ta.addEventListener('input', function () {
      if (!editing) return;
      editing.text.text = ta.value;
      autoGrow(ta);
    });
    ta.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (IB.shapes && IB.shapes.isCropping && IB.shapes.isCropping()) {
          IB.shapes.endCrop();
          UI.toast('裁剪结束', 1400);
          return;
        }
        UI.commitTextEditor();
        return;
      }
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); UI.commitTextEditor(); return; }
      e.stopPropagation();     // 打字时不要把 B / E / T 当快捷键
    });
    ta.addEventListener('blur', function () {
      // 点格式条不算离开
      setTimeout(function () {
        if (!editing) return;
        const active = document.activeElement;
        if (active && (active.closest && (active.closest('#textBar') || active.closest('#textEditWrap')))) return;
        UI.commitTextEditor();
      }, 0);
    });

    $('#textBar').addEventListener('pointerdown', function (e) {
      if (e.target.closest('select') || e.target.closest('input')) return;
      e.preventDefault();      // 别让格式条抢焦点 / 触发输入框 blur
    });
    $('#textFont').addEventListener('change', function (e) { setTextStyle({ font: e.target.value }); });
    $('#textSizeUp').addEventListener('click', function () { bumpSize(2); });
    $('#textSizeDown').addEventListener('click', function () { bumpSize(-2); });
    const szr = $('#textSizeSlider');
    if (szr) szr.addEventListener('input', function () { setSize(Number(szr.value)); });

    /* 拖右下角改折行宽度 */
    const grip = $('#textResize');
    if (grip) {
      let dragW = null;
      const onGripMove = function (e) {
        if (!dragW || !editing) return;
        e.preventDefault();
        const v = IB.render.view;
        const w = Math.max(60, Math.round(dragW.w0 + (e.clientX - dragW.x) / Math.max(0.05, v.scale)));
        editing.text.w = w;
        syncEditorBox();
      };
      const endGrip = function () {
        if (!dragW) return;
        dragW = null;
        document.removeEventListener('pointermove', onGripMove, true);
        document.removeEventListener('pointerup', endGrip, true);
        document.removeEventListener('pointercancel', endGrip, true);
        syncTextBar && syncTextBar();
      };
      grip.addEventListener('pointerdown', function (e) {
        if (!editing) return;
        e.preventDefault(); e.stopPropagation();
        dragW = { x: e.clientX, w0: editing.text.w || 420 };
        /* 挂到 document 上：鼠标/笔滑出手柄那一小块也继续跟手 */
        document.addEventListener('pointermove', onGripMove, true);
        document.addEventListener('pointerup', endGrip, true);
        document.addEventListener('pointercancel', endGrip, true);
        try { grip.setPointerCapture && grip.setPointerCapture(e.pointerId); } catch (_) {}
      });
    }
    $('#textBold').addEventListener('click', function () { setTextStyle({ bold: !editing.text.bold }); });
    $('#textItalic').addEventListener('click', function () { setTextStyle({ italic: !editing.text.italic }); });
    $('#textAlign').addEventListener('click', function (e) {
      const b = e.target.closest('button[data-align]');
      if (b) setTextStyle({ align: b.dataset.align });
    });
    $('#textDelete').addEventListener('click', function () { deleteEditing(); });
    $('#textDone').addEventListener('click', function () { UI.commitTextEditor(); });

    /* 双击一段文字就进编辑——不管当前拿的是笔还是套索。
       以前只有切到文字工具、点一下才能改字，想改个错字得先换工具。 */
    let lastTap = { t: 0, x: 0, y: 0 };
    const stageEl = $('#stage') || $('#board');
    stageEl.addEventListener('pointerdown', function (e) {
      if (editing) { lastTap = { t: 0, x: 0, y: 0 }; return; }
      if (e.button !== 0) return;
      /* 长按抓手、拖选区、拖图形的起手都不算「点」 */
      if (e.pointerType === 'pen' && e.pressure > 0 && e.isPrimary === false) return;
      const now = Date.now();
      const near = Math.abs(e.clientX - lastTap.x) < 10 && Math.abs(e.clientY - lastTap.y) < 10;
      if (now - lastTap.t < 340 && near) {
        lastTap = { t: 0, x: 0, y: 0 };
        const tt = IB.tools.textAtClient ? IB.tools.textAtClient(e.clientX, e.clientY) : null;
        if (tt) {
          e.preventDefault();
          e.stopPropagation();
          UI.openTextEditor(tt);
        }
        return;
      }
      lastTap = { t: now, x: e.clientX, y: e.clientY };
    }, true);

    // 点画布别处 = 结束编辑
    const board = $('#board');
    board.addEventListener('pointerdown', function (e) {
      if (!editing) return;
      if (e.target.closest('#textEditWrap') || e.target.closest('#textBar')) return;
      UI.commitTextEditor();
    }, true);
  }

  function autoGrow(ta) {
    ta.style.height = 'auto';
    const lh = editing ? IB.text.lineHeight(editing.text) : 40;
    ta.style.height = Math.max(lh + 10, ta.scrollHeight) + 'px';
  }

  function syncEditorBox() {
    if (!editing) return;
    const t = editing.text;
    const wrap = $('#textEditWrap');
    const ta = $('#textEditor');
    const v = IB.render.view;
    wrap.style.left = ((t.x + IB.render.pageOriginX(IB.doc.pageIndex)) * v.scale + v.x) + 'px';
    wrap.style.top = ((t.y + IB.render.pageOriginY(IB.doc.pageIndex)) * v.scale + v.y) + 'px';
    wrap.style.transform = 'scale(' + v.scale + ')';
    wrap.style.transformOrigin = '0 0';
    ta.style.width = (t.w || 420) + 'px';
    ta.style.font = IB.text.fontCss(t);
    ta.style.lineHeight = IB.text.lineHeight(t) + 'px';
    ta.style.color = t.color || '#22252C';
    ta.style.textAlign = t.align || 'left';
    autoGrow(ta);
  }

  function syncTextBar() {
    if (!editing) return;
    const t = editing.text;
    $('#textFont').value = t.font || 'system';
    $('#textSizeVal').textContent = Math.round(t.size || 34);
    const szr2 = $('#textSizeSlider');
    if (szr2) { szr2.value = Math.round(t.size || 34); if (IB.ui.paintRange) IB.ui.paintRange(szr2); }
    $('#textBold').classList.toggle('active', !!t.bold);
    $('#textItalic').classList.toggle('active', !!t.italic);
    $$('#textAlign button').forEach(function (b) {
      b.classList.toggle('active', (b.dataset.align || 'left') === (t.align || 'left'));
    });
    $$('#textColors .mini-swatch').forEach(function (b) {
      b.classList.toggle('active', String(b.dataset.color || '').toLowerCase() === String(t.color || '').toLowerCase());
    });
    const ci = $('#textColorInput');
    if (ci && /^#[0-9a-f]{6}$/i.test(t.color || '')) ci.value = t.color;
  }

  function showEditor(t) {
    UI.editingTextId = t.id;
    const wrap = $('#textEditWrap');
    const ta = $('#textEditor');
    wrap.hidden = false;
    $('#textBar').hidden = false;
    ta.value = t.text || '';
    syncEditorBox();
    syncTextBar();
    IB.render.invalidate();
    setTimeout(function () {
      ta.focus();
      const len = ta.value.length;
      try { ta.setSelectionRange(len, len); } catch (_) { }
    }, 20);
  }

  function hideEditor() {
    UI.editingTextId = null;
    const wrap = $('#textEditWrap');
    if (wrap) wrap.hidden = true;
    const bar = $('#textBar');
    if (bar) bar.hidden = true;
    IB.render.invalidate();
  }

  /* 在画布上点一下 = 新建一段文字 */
  UI.createTextAt = function (d) {
    UI.commitTextEditor();
    const layer = IB.doc.activeLayer();
    if (!layer) { UI.toast('先建一个图层'); return; }
    if (layer.locked) { UI.toast('当前图层已锁定，先解锁再写'); return; }
    const s = IB.doc.doc.settings;
    const page = IB.doc.page();
    const size = s.sizes.text || 34;
    const maxW = Math.max(200, page.w - d.x - 48);
    const t = IB.text.create({
      x: Math.round(d.x),
      y: Math.round(d.y - size * 0.5),
      w: Math.min(460, maxW),
      text: '',
      size: size,
      color: s.color || '#22252C'
    });
    /* 录音期间插入的文字也挂到时间轴上：讲到哪里写的标题，回听时也能点回去 */
    if (IB.audio) IB.audio.bind(t);
    editing = { text: t, pageIdx: IB.doc.pageIndex, layerId: IB.doc.activeLayerId, isNew: true, before: snapText(t) };
    showEditor(t);
  };

  UI.openTextEditor = function (t) {
    UI.commitTextEditor();
    const layer = IB.doc.activeLayer();
    if (layer && layer.locked) { UI.toast('当前图层已锁定，先解锁再改'); return; }
    editing = {
      text: t, pageIdx: IB.doc.pageIndex, layerId: IB.doc.activeLayerId,
      isNew: false, before: snapText(t)
    };
    showEditor(t);
  };

  function setTextStyle(patch) {
    if (!editing) return;
    Object.assign(editing.text, patch);
    syncEditorBox();
    syncTextBar();
    IB.render.invalidate();
  }

  function setSize(next) {
    if (!editing) return;
    const t = editing.text;
    next = Math.max(10, Math.min(160, Math.round(next || 34)));
    if (next === Math.round(t.size || 34)) { syncTextBar(); return; }
    t.size = next;
    IB.doc.doc.settings.sizes.text = next;
    syncEditorBox();
    syncTextBar();
    IB.render.invalidate();
  }

  function bumpSize(delta) {
    if (!editing) return;
    setSize((editing.text.size || 34) + delta);
  }

  function deleteEditing() {
    if (!editing) return;
    const ed = editing;
    editing = null;
    hideEditor();
    if (!ed.isNew) IB.doc.removeText(ed.pageIdx, ed.layerId, ed.text, '删除文字');
    UI.toast('已删除这段文字');
  }

  /* 结束编辑：新文字入库、旧文字生成一条撤销记录 */
  UI.commitTextEditor = function () {
    if (!editing) return false;
    const ed = editing;
    editing = null;
    const t = ed.text;
    const ta = $('#textEditor');
    if (ta) t.text = ta.value;
    hideEditor();

    if (ed.isNew) {
      if (!String(t.text || '').trim()) { IB.render.invalidate(); return false; }
      /* 框子收到文字实际的宽度上（留半个字余量）：
         不然写三个字也占着 460 宽的透明框，想点它旁边那段空白就会进编辑。 */
      const mw = IB.text.measure({ size: t.size, font: t.font, bold: t.bold, italic: t.italic, lh: t.lh, w: 0, text: t.text }).w;
      const fit = Math.ceil(mw + (t.size || 34) * 0.8 + 12);
      const page = IB.doc.doc.pages[ed.pageIdx];
      const limit = page ? page.w - t.x - 24 : 460;
      t.w = Math.max(60, Math.min(t.w || 460, fit, Math.max(60, limit)));
      IB.doc.addText(ed.pageIdx, ed.layerId, t, '插入文字');
    } else {
      const before = ed.before;
      const after = snapText(t);
      const changed = Object.keys(after).some(function (k) {
        return String(before[k]) !== String(after[k]) || (before[k] && typeof before[k] === 'boolean' ? before[k] !== after[k] : false);
      });
      if (!changed) { IB.render.invalidate(); return false; }
      if (!String(t.text || '').trim()) {
        IB.doc.removeText(ed.pageIdx, ed.layerId, t, '删除文字');
      } else {
        IB.doc.history.push({
          label: '编辑文字',
          undo: function () { Object.assign(t, before); IB.render.invalidate(); },
          redo: function () { Object.assign(t, after); IB.render.invalidate(); }
        });
        IB.doc.touch();
        IB.doc.scheduleSave();
        IB.doc.emit('change', { reason: 'text-edit' });
      }
    }
    IB.render.invalidate();
    return true;
  };
  UI.isEditingText = function () { return !!editing; };

  /* ---------------- 快捷键 ---------------- */
  function bindKeys() {
    document.addEventListener('keydown', function (e) {
      const tag = (e.target.tagName || '').toUpperCase();
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || e.target.isContentEditable;
      const mod = e.metaKey || e.ctrlKey;

      // 全屏：F11 或 ⌃⌘F（mac 习惯）
      if (e.key === 'F11' || (mod && e.ctrlKey && e.key.toLowerCase() === 'f')) {
        e.preventDefault();
        UI.toggleFullscreen();
        return;
      }
      if (typing) {
        if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); IB.doc.saveNow('manual'); }
        return;
      }

      /* ⌥R：开始 / 停止录音。不用单键 R，是因为它离 E（橡皮）太近，
         而且真的有人会在想「擦掉」的时候手滑 */
      if (e.altKey && !mod && e.key.toLowerCase() === 'r') {
        e.preventDefault();
        if (IB.audio) IB.audio.toggleRec();
        return;
      }
      /* 空格：播放条开着的时候是「播放 / 暂停」，和所有播放器一个手感。
         按住空格当抓手那条路（写在 tools.js 里）走的是 keydown 的另一处判断，
         这里只处理「有录音在放、且没按着别的修饰键」。 */
      if (e.key === ' ' && IB.audio && IB.audio.isOpen() && !e.repeat && !e.altKey) {
        /* 只在播放中有响应：否则空格还是抓手，画图的人会在半路被暂停打断 */
        e.preventDefault();
        IB.audio.toggle();
        return;
      }

      if (mod && e.key === ',') { e.preventDefault(); togglePanel(); return; }
      /* ⌘⇧H：性能 HUD 开关（H 本身是荧光笔，所以带上 shift 和修饰键） */
      if (mod && e.shiftKey && e.key.toLowerCase() === 'h') {
        e.preventDefault();
        UI.toggleHud();
        return;
      }
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) IB.doc.history.redo(); else IB.doc.history.undo();
        UI.renderLayers();
        return;
      }
      if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); IB.doc.history.redo(); return; }
      /* 复制 / 粘贴：只能复制"选中的东西"——点中的图形、图片，或者套索圈住的笔迹 */
      if (mod && e.key.toLowerCase() === 'c') {
        const r = IB.tools.copySelection();
        if (r) {
          e.preventDefault();
          UI.toast(r.kind === 'stroke' ? ('已复制 ' + r.n + ' 笔') : '已复制，⌘V 贴一份', 1500);
        }
        return;
      }
      if (mod && e.key.toLowerCase() === 'v') {
        if (IB.tools.paste()) { e.preventDefault(); return; }
        /* 内部剪贴板是空的：交给 paste 事件去接图片，但别掉到下面的 'v'（平移工具） */
        return;
      }
      if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); IB.doc.saveNow('manual').then(function () { UI.toast('已保存'); }); return; }
      if (mod && e.key.toLowerCase() === 'b') { e.preventDefault(); $('#bookDrawer').classList.toggle('open'); UI.refreshBooks(); return; }
      if (mod && e.key.toLowerCase() === 'e') { e.preventDefault(); showExport(); return; }
      /* ⌥2：单页 / 双页并排来回切（⌥1 回单页） */
      if (e.altKey && (e.key === '2' || e.key === '1')) {
        e.preventDefault();
        if (IB.doc.isCanvas && IB.doc.isCanvas()) { UI.toast('无限画布里没有「页」，先切回分页', 2600); return; }
        const two = e.key === '2';
        IB.render.setCols(two ? 2 : 1);
        UI.syncSettings();
        UI.renderPages();
        UI.toast(two ? '双页并排' : '单页竖排', 1500);
        return;
      }
      /* ⌘⇧D：把当前页连内容复制一份，排在这一页后面 */
      if (mod && e.shiftKey && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        IB.doc.duplicatePage(IB.doc.pageIndex);
        UI.updatePageInfo();
        UI.renderPages();
        if (UI.booksInvalidate) UI.booksInvalidate();
        UI.toast('复制了一份，就在这一页后面', 1500);
        return;
      }
      /* ⌘⌥↑ / ⌘⌥↓：把当前页往前挪一格 / 往后挪一格（拖页面卡的键盘版） */
      if (mod && e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault();
        const from = IB.doc.pageIndex;
        const to = e.key === 'ArrowUp' ? from - 1 : from + 1;
        if (to < 0 || to >= IB.doc.doc.pages.length) { UI.toast('到头了'); return; }
        if (IB.doc.movePage(from, to)) {
          UI.updatePageInfo();
          UI.renderPages();
          UI.toast('这一页挪到第 ' + (to + 1) + ' 位');
        }
        return;
      }
      if (mod && e.key === '0') { e.preventDefault(); IB.render.fitPage(IB.doc.pageIndex); return; }
      if (mod && (e.key === '=' || e.key === '+')) { e.preventDefault(); IB.render.zoomAt(IB.render.cssW / 2, IB.render.cssH / 2, 1.25, true); return; }
      if (mod && e.key === '-') { e.preventDefault(); IB.render.zoomAt(IB.render.cssW / 2, IB.render.cssH / 2, 0.8, true); return; }

      /* 快捷键说明：Shift+/ 就是 ?，另配一个 ⌘/ 给不习惯按 Shift 的人 */
      if (e.key === '?' || (mod && e.key === '/')) {
        e.preventDefault();
        UI.showShortcuts();
        return;
      }

      const k = e.key.toLowerCase();
      if (k === 'b') { IB.tools.setTool('pen'); }
      else if (k === 'm') { IB.tools.setTool('marker'); }
      else if (k === 'h') { IB.tools.setTool('highlighter'); }
      else if (k === 'e') { IB.tools.setTool('eraser'); }
      else if (k === 'l') { IB.tools.setTool('lasso'); }
      else if (k === 'u') { IB.tools.setTool('hand'); }
      else if (k === 'v') { IB.tools.setTool('pan'); }
      else if (k === 't') { IB.tools.setTool('text'); }
      else if (k === 'g') { IB.tools.setTool('tape'); }
      else if (k === 's') { IB.tools.setTool('shape'); }
      else if (k === 'n') { IB.tools.setTool('mind'); }
      else if (k === 'p') { IB.tools.setTool('play'); }
      else if (k === 'x') {
        const list = IB.tools.INK_TOOLS;
        const cur = list.indexOf(IB.tools.isInkTool(IB.tools.effectiveTool()) ? IB.tools.effectiveTool() : 'pen');
        IB.tools.setTool(list[(cur + 1) % list.length]);
        UI.toast('笔刷：' + IB.ink.BRUSH_NAME[IB.tools.tool]);
      }
      else if (k === '[' || k === ']') {
        const st = IB.doc.doc.settings;
        const tool = IB.tools.effectiveTool();
        if (st.sizes[tool]) {
          st.sizes[tool] = Math.max(0.6, st.sizes[tool] + (k === ']' ? 1 : -1));
          UI.syncToolUI(); IB.render.invalidateLive(); IB.doc.scheduleSave();
        }
      }
      else if ((e.key === 'Tab' || e.key === 'Enter') && IB.shapes && IB.shapes.selection() &&
        IB.shapes.selection().type === 'node') {
        const sel = IB.shapes.selection();
        e.preventDefault();
        if (e.key === 'Tab') IB.shapes.addChild(sel.mind, sel.node);
        else IB.shapes.addSibling(sel.mind, sel.node);
        return;
      }
      else if (e.key === 'Escape') {
        if ($('#modalMask').classList.contains('show')) { closeModal(); return; }
        if (ring) { closeRing(); return; }
        if (IB.shapes && IB.shapes.isEditing()) { IB.shapes.commitEdit(); return; }
        if (IB.shapes && IB.shapes.selection()) { IB.shapes.clear(); return; }
        if (UI.commitTextEditor()) { }
        else if (document.querySelector('.popover.show')) closePops();
        else if (!$('#panel').classList.contains('hidden')) closePanel();
        else if (UI.isZen) UI.toggleFullscreen(false);
        else IB.tools.clearSelection();
      }
      else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (IB.shapes && IB.shapes.selection() && IB.shapes.removeSelected()) {
          e.preventDefault();
          UI.toast('已删除', 1400);
        } else if (IB.tools.deleteSelection()) { UI.renderLayers(); e.preventDefault(); }
      }
      else if (e.key === 'PageUp') { goScreen(-1); e.preventDefault(); }
      else if (e.key === 'PageDown') { goScreen(1); e.preventDefault(); }
      else if (e.key.startsWith('Arrow') && (IB.tools.getSelection() || (IB.shapes && IB.shapes.selection()))) {
        const d = e.shiftKey ? 10 : 1;
        const dx = e.key === 'ArrowLeft' ? -d : e.key === 'ArrowRight' ? d : 0;
        const dy = e.key === 'ArrowUp' ? -d : e.key === 'ArrowDown' ? d : 0;
        if (IB.shapes && IB.shapes.selection()) IB.shapes.nudge(dx, dy);
        else IB.tools.nudgeSelection(dx, dy);
        e.preventDefault();
      }
      else if (['1', '2', '3', '4', '5'].indexOf(e.key) >= 0) {
        const tpl = ['blank', 'line', 'grid', 'dot', 'axis'][parseInt(e.key, 10) - 1];
        IB.doc.setPageTemplate(IB.doc.pageIndex, tpl);
        UI.renderTemplates();
      }
      else if (k === '\\') { togglePanel(); }
    });
  }

  /* ---------------- 文档事件 ---------------- */
  function bindDocEvents() {
    IB.doc.on('invalidate', function () { IB.render.invalidate(); });
    IB.doc.on('view', function () {
      UI.updateZoom();
      if (editing) syncEditorBox();
    });
    IB.doc.on('layers', function () { UI.renderLayers(); });
    IB.doc.on('pages', function () { UI.updatePageInfo(); UI.renderPages(); });
    IB.doc.on('settings', function () {
      UI.syncSettings();
      syncBgRow();
      const st = document.getElementById('stage');
      if (st && IB.doc.doc) applyStageBg();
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
      UI.booksInvalidate();
      if (IB.cloud) IB.cloud.autoKick();
    });
    IB.doc.on('save-error', function () {
      const el = $('#saveState');
      el.classList.add('error');
      el.querySelector('span').textContent = '保存失败';
    });
    IB.doc.on('change', function (ev) {
      UI.updatePageInfo();
      if (ev && (ev.reason === 'page' || ev.reason === 'page-add' || ev.reason === 'page-remove')) UI.renderPages();
      if (ev && ev.reason === 'template' && UI.updateAddButtons) UI.updateAddButtons(IB.doc.doc);
    });
  }

  UI.refreshAll = function () {
    UI.renderLayers();
    UI.syncSettings();
    UI.updatePageInfo();
    UI.updateZoom();
    syncBgRow();
    const st = document.getElementById('stage');
    if (st && IB.doc.doc) st.style.background = IB.doc.doc.settings.bgColor || '#1B1713';
    UI.renderPages();
    UI.refreshBooks();
    $('#btnUndo').disabled = !IB.doc.history.canUndo();
    $('#btnRedo').disabled = !IB.doc.history.canRedo();
  };


  /* ================= 图形：长按笔 / 形状工具 ================= */
  /* 环形菜单：笔尖周围一圈形状，继续朝某个方向甩一下松手就选它。
     这样用笔的人不用把笔抬起来去点工具栏。 */
  let ring = null;

  const RING_GLYPH = {
    rect: '<svg viewBox="0 0 24 24"><rect x="4" y="6" width="16" height="12" rx="1.5"/></svg>',
    round: '<svg viewBox="0 0 24 24"><rect x="4" y="6" width="16" height="12" rx="4"/></svg>',
    ellipse: '<svg viewBox="0 0 24 24"><ellipse cx="12" cy="12" rx="8" ry="6"/></svg>',
    triangle: '<svg viewBox="0 0 24 24"><path d="M12 5l8 14H4z"/></svg>',
    diamond: '<svg viewBox="0 0 24 24"><path d="M12 4l8 8-8 8-8-8z"/></svg>',
    arrow: '<svg viewBox="0 0 24 24"><path d="M4 19L19 5"/><path d="M12 5h7v7"/></svg>',
    line: '<svg viewBox="0 0 24 24"><path d="M4 19L20 5"/></svg>',
    note: '<svg viewBox="0 0 24 24"><path d="M5 5h14v10l-4 4H5z"/><path d="M15 19v-4h4"/></svg>'
  };

  function ringItemAt(deg) { return deg; }

  UI.openShapeRing = function (clientX, clientY) {
    const el = $('#shapeRing');
    const stage = $('#stage');
    if (!el || !stage) return;
    const sr = stage.getBoundingClientRect();
    const v = IB.render.view;
    const doc = IB.render.screenToDoc(clientX - sr.left, clientY - sr.top);
    const pr0 = IB.render.pageRectAtPoint(doc.x, doc.y);
    const pageIdx = pr0 ? pr0.index : IB.doc.pageIndex;
    const ox = pr0 ? pr0.x : IB.render.pageOriginX(pageIdx);
    const oy = pr0 ? pr0.y : IB.render.pageOriginY(pageIdx);
    ring = { x: clientX, y: clientY, px: doc.x - ox, py: doc.y - oy, pageIdx: pageIdx, active: null };

    const n = IB.shapes.KINDS.length;
    const R = 90;
    el.innerHTML = '';
    IB.shapes.KINDS.forEach(function (k, i) {
      const ang = -Math.PI / 2 + i * (Math.PI * 2 / n);
      const btn = document.createElement('button');
      btn.className = 'ring-item';
      btn.dataset.kind = k.id;
      btn.style.left = Math.round(Math.cos(ang) * R) + 'px';
      btn.style.top = Math.round(Math.sin(ang) * R) + 'px';
      btn.innerHTML = '<span class="ri-glyph">' + (RING_GLYPH[k.id] || '') + '</span>' +
        '<span class="ri-name">' + k.name + '</span>';
      btn.addEventListener('pointerdown', function (ev) { ev.stopPropagation(); });
      btn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        pickShape(k.id);
      });
      el.appendChild(btn);
    });
    el.style.left = (clientX - sr.left) + 'px';
    el.style.top = (clientY - sr.top) + 'px';
    el.hidden = false;
    el.classList.remove('show');
    void el.offsetWidth;
    el.classList.add('show');
    void v; void ringItemAt;
  };

  UI.shapeRingMove = function (clientX, clientY) {
    if (!ring) return;
    const dx = clientX - ring.x, dy = clientY - ring.y;
    const dist = Math.hypot(dx, dy);
    const el = $('#shapeRing');
    if (!el) return;
    if (dist < 34) {
      if (ring.active != null) {
        ring.active = null;
        $$('#shapeRing .ring-item').forEach(function (b) { b.classList.remove('hot'); });
      }
      return;
    }
    /* 离正上方最近的那个槽 */
    const n = IB.shapes.KINDS.length;
    let ang = Math.atan2(dy, dx) + Math.PI / 2;
    while (ang < 0) ang += Math.PI * 2;
    const k = Math.round(ang / (Math.PI * 2 / n)) % n;
    if (ring.active !== k) {
      ring.active = k;
      $$('#shapeRing .ring-item').forEach(function (b, i) { b.classList.toggle('hot', i === k); });
    }
  };

  UI.shapeRingRelease = function () {
    if (!ring) return;
    const dx = 0, dy = 0;
    void dx; void dy;
    const el = $('#shapeRing');
    const distTo = ring.lastDist || 0;
    void distTo;
    /* 甩出去松手：用最后高亮的那一格 */
    if (ring.active != null) {
      const kind = IB.shapes.KINDS[ring.active].id;
      pickShape(kind);
      return;
    }
    /* 没甩也没点：等用户点按钮；点别的地方由 document 上的监听关闭 */
    if (el) {
      setTimeout(function () {
        if (ring && !$('#shapeRing').matches(':hover')) closeRing();
      }, 2600);
    }
  };

  function pickShape(kind) {
    if (!ring) return;
    const pos = { x: ring.px, y: ring.py };
    const idx = ring.pageIdx;
    closeRing();
    const sh = IB.shapes.addShape(idx, kind, pos.x, pos.y);
    const name = (IB.shapes.KINDS.filter(function (k) { return k.id === kind; })[0] || {}).name || '图形';
    UI.toast('插了一个' + name + '：拖角点改大小，拖里面换位置，按 Delete 删掉', 3000);
    void sh;
  }

  function closeRing() {
    const el = $('#shapeRing');
    if (el) { el.classList.remove('show'); el.hidden = true; }
    ring = null;
  }
  UI.closeShapeRing = closeRing;
  UI.shapeRingOpen = function () { return !!ring; };

  /* 形状里写字：双击图形 */
  let shapeEdit = null;
  UI.editShapeText = function (sh, pageIdx) {
    if (!sh) return;
    const v = IB.render.view;
    const b = IB.shapes.box(sh);
    const wrap = document.createElement('div');
    wrap.className = 'mind-edit shape-edit';
    const ta = document.createElement('textarea');
    ta.value = sh.text || '';
    ta.spellcheck = false;
    ta.placeholder = '写点什么…';
    const size = sh.size || 28;
    wrap.style.left = ((b.x + IB.render.pageOriginX(pageIdx)) * v.scale + v.x) + 'px';
    wrap.style.top = ((b.y + IB.render.pageOriginY(pageIdx)) * v.scale + v.y) + 'px';
    wrap.style.width = b.w + 'px';
    wrap.style.height = b.h + 'px';
    ta.style.font = '400 ' + size + 'px ' + IB.text.familyCss('system');
    ta.style.lineHeight = Math.round(size * 1.4) + 'px';
    ta.style.padding = '10px 12px';
    ta.style.background = 'transparent';
    ta.style.color = sh.color || '#2B2A26';
    ta.style.textAlign = 'center';
    wrap.style.transform = 'scale(' + v.scale + ')';
    wrap.style.transformOrigin = '0 0';
    wrap.appendChild(ta);
    $('#board').appendChild(wrap);
    shapeEdit = { wrap: wrap, ta: ta, sh: sh };
    setTimeout(function () { ta.focus(); const len = ta.value.length; try { ta.setSelectionRange(len, len); } catch (_) { } }, 20);
    const done = function () {
      if (!shapeEdit) return;
      const val = ta.value.replace(/\s+$/, '');
      const target = shapeEdit.sh;
      shapeEdit = null;
      wrap.remove();
      target.text = val;
      IB.doc.touch(); IB.doc.scheduleSave(); IB.render.invalidate();
    };
    ta.addEventListener('input', function () { sh.text = ta.value; IB.render.invalidate(); });
    ta.addEventListener('keydown', function (ev) {
      ev.stopPropagation();
      if (ev.key === 'Escape') { ev.preventDefault(); done(); }
      if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) { ev.preventDefault(); done(); }
    });
    ta.addEventListener('blur', function () { setTimeout(done, 0); });
  };

  /* 双击画布 = 编辑命中的图形文字 */
  function bindShapeDblClick() {
    const stage = $('#stage');
    if (!stage) return;
    stage.addEventListener('dblclick', function (e) {
      if (e.target.closest && e.target.closest(UI_SEL_TXT)) return;
      const r = stage.getBoundingClientRect();
      const d = IB.render.screenToDoc(e.clientX - r.left, e.clientY - r.top);
      const pr = IB.render.pageRectAtPoint(d.x, d.y);
      if (!pr) return;
      const local = { x: d.x - pr.x, y: d.y - pr.y };
      const hit = IB.shapes.hitAt(pr.page, local);
      if (hit && hit.type === 'shape') {
        IB.shapes.select(pr.index, hit);
        /* 图片没有文字可编辑，双击只当选中，避免弹出一个空输入框；
           视频双击是「播」，这是所有人对一块视频的第一反应。 */
        if (hit.shape.kind === 'video') { if (IB.media) IB.media.play(hit.shape, pr.index); }
        else if (hit.shape.kind !== 'image') UI.editShapeText(hit.shape, pr.index);
        e.preventDefault();
      } else if (hit && hit.type === 'node') {
        IB.shapes.select(pr.index, hit);
        IB.shapes.editNode(hit.mind, hit.node);
        e.preventDefault();
      }
    });
  }
  const UI_SEL_TXT = '.toolbar, .hud, .titlebar, #panel, #pageStrip, .popover, .bookdrawer, .modal-mask, .textbar, .textedit, .mind-edit';

  /* 点菜单外面关掉环形菜单 */
  document.addEventListener('pointerdown', function (e) {
    if (!ring) return;
    if (e.target.closest && (e.target.closest('#shapeRing') || e.target.closest('#toolbar'))) return;
    closeRing();
  }, true);

  /* ---------------- 右键菜单：图形 / 导图节点 ----------------
     导图的「加子节点 / 加同级 / 折叠 / 换配色 / 删除」都是高频操作，
     全塞进快捷键记不住，右键一下全在这儿。 */
  let ctx = null;

  function closeCtxMenu() {
    const el = $('#ctxMenu');
    if (el) { el.hidden = true; el.innerHTML = ''; }
    ctx = null;
    /* 收起来同样会让舞台重新合成一次，顺手把画布再补一帧 */
    if (IB.render && IB.render.invalidate) {
      window.requestAnimationFrame(function () { if (IB.render) IB.render.invalidate(); });
    }
  }
  UI.closeCtxMenu = closeCtxMenu;

  function ctxItem(label, key, fn, danger) {
    const d = document.createElement('div');
    d.className = 'ctx-item' + (danger ? ' danger' : '');
    d.innerHTML = '<span>' + label + '</span>' + (key ? '<span class="ctx-key">' + key + '</span>' : '');
    d.addEventListener('click', function (ev) {
      ev.stopPropagation();
      closeCtxMenu();
      fn();
    });
    return d;
  }

  UI.openCtxMenu = function (clientX, clientY, kind, hit) {
    const el = $('#ctxMenu');
    const stage = $('#stage');
    if (!el || !stage) return;
    const sr = stage.getBoundingClientRect();
    el.innerHTML = '';
    ctx = { kind: kind, hit: hit };

    if (kind === 'mind' && hit.node) {
      const mind = hit.mind, node = hit.node;
      const pi = IB.shapes.pageIndexOf(mind);
      IB.shapes.select(pi, { type: 'node', mind: mind, node: node });
      el.appendChild(ctxItem('加子节点', 'Tab', function () { IB.shapes.addChild(mind, node); }));
      el.appendChild(ctxItem('加同级', 'Enter', function () { IB.shapes.addSibling(mind, node); }));
      if (IB.shapes.childrenOf(mind, node.id).length) {
        el.appendChild(ctxItem(node.collapsed ? '展开分支' : '折叠分支', '', function () {
          node.collapsed = !node.collapsed;
          mind._lk = '';
          IB.doc.touch(); IB.doc.scheduleSave();
          IB.render.invalidate(); IB.render.invalidateLive();
        }));
      }
      const sep = document.createElement('div');
      sep.className = 'ctx-sep';
      el.appendChild(sep);
      const lab = document.createElement('div');
      lab.className = 'ctx-label';
      lab.textContent = '换配色';
      el.appendChild(lab);
      const dots = document.createElement('div');
      dots.className = 'ctx-dots';
      const keys = Object.keys(IB.shapes.THEMES);
      keys.forEach(function (k) {
        const d = document.createElement('div');
        d.className = 'ctx-dot' + ((mind.theme || 'copper') === k ? ' on' : '');
        d.style.background = IB.shapes.THEMES[k].main;
        d.title = IB.shapes.THEMES[k].name;
        d.addEventListener('click', function (ev) {
          ev.stopPropagation();
          IB.shapes.setTheme(mind, k);
          closeCtxMenu();
        });
        dots.appendChild(d);
      });
      el.appendChild(dots);
      const sep2 = document.createElement('div');
      sep2.className = 'ctx-sep';
      el.appendChild(sep2);
      el.appendChild(ctxItem('删除节点', 'Del', function () { IB.shapes.removeSelected(); }, true));
    } else if (kind === 'book' && hit.book) {
      const b = hit.book;
      el.appendChild(ctxItem('重命名', '', function () { renameBook(b); }));
      el.appendChild(ctxItem('在文件夹里显示', '', function () { IB.storage.reveal(b.id); }));
      const sep = document.createElement('div');
      sep.className = 'ctx-sep';
      el.appendChild(sep);
      el.appendChild(ctxItem('删除笔记本', '', function () { deleteBook(b); }, true));
    } else if (kind === 'shape' && hit.shape) {
      const sh = hit.shape;
      const pi = IB.doc.pageIndex;
      IB.shapes.select(pi, { type: 'shape', shape: sh });
      el.appendChild(ctxItem('编辑文字', '双击', function () { UI.editShapeText(sh, pi); }));
      el.appendChild(ctxItem('置顶', '', function () { IB.shapes.bringToFront(pi, sh); }));
      const sep = document.createElement('div');
      sep.className = 'ctx-sep';
      el.appendChild(sep);
      el.appendChild(ctxItem('删除图形', 'Del', function () { IB.shapes.removeSelected(); }, true));
    } else if (kind === 'video' && hit.shape) {
      const sh = hit.shape;
      const at = IB.shapes.pageOfShape(IB.doc.pageIndex, sh);
      const pi = at ? at.idx : IB.doc.pageIndex;
      IB.shapes.select(pi, { type: 'shape', shape: sh });
      const playing = IB.media && IB.media.current() === sh;

      el.appendChild(ctxItem(playing ? '暂停' : '播放', '双击', function () {
        if (IB.media) IB.media.play(sh, pi);
      }));
      el.appendChild(ctxItem('从开头重播', '', function () {
        sh.t = 0;
        if (IB.media) IB.media.play(sh, pi);
      }));
      el.appendChild(ctxItem('全屏播放', 'F', function () {
        if (!IB.media) return;
        IB.media.play(sh, pi);
        setTimeout(function () { IB.media.fullscreen(); }, 260);
      }));

      /* 倍速：直接摊成一行小胶囊，比套一层二级菜单快得多 */
      const spr = document.createElement('div');
      spr.className = 'ctx-chips';
      [0.5, 0.75, 1, 1.25, 1.5, 2].forEach(function (r) {
        const b = document.createElement('button');
        b.className = 'ctx-chip' + (Math.abs((sh.speed || 1) - r) < 0.001 ? ' on' : '');
        b.textContent = r === 1 ? '1×' : (r + '×');
        b.title = r === 1 ? '正常速度' : ('用 ' + r + ' 倍速播放');
        b.addEventListener('click', function (ev) {
          ev.stopPropagation();
          sh.speed = r;
          if (IB.media) {
            if (playing) IB.media.setRate(r);
            else { IB.doc.touch(); IB.doc.scheduleSave(600); }
          }
          spr.querySelectorAll('.ctx-chip').forEach(function (x) { x.classList.remove('on'); });
          b.classList.add('on');
        });
        spr.appendChild(b);
      });
      el.appendChild(spr);

      el.appendChild(ctxItem(sh.mute ? '取消静音' : '静音播放', '', function () {
        sh.mute = !sh.mute;
        const cur = IB.media && IB.media.current();
        if (playing && cur === sh) {
          /* 正在播就立刻生效，不用重开一次 */
          IB.media.setMute(sh.mute);
        } else {
          IB.doc.touch(); IB.doc.scheduleSave(600);
        }
      }));
      el.appendChild(ctxItem(sh.loop ? '关闭循环' : '循环播放', '', function () {
        sh.loop = !sh.loop;
        if (playing) IB.media.setLoop(sh.loop);
        else { IB.doc.touch(); IB.doc.scheduleSave(600); }
      }));

      const sp2 = document.createElement('div'); sp2.className = 'ctx-sep'; el.appendChild(sp2);
      el.appendChild(ctxItem('铺满纸宽', '', function () { IB.shapes.imageFitWidth(pi, sh); }));
      el.appendChild(ctxItem('原始大小', '', function () { IB.shapes.imageActualSize(pi, sh); }));
      const pgv = IB.doc.doc.pages[pi];
      if (pgv && (sh.x < 0 || sh.y < 0 || sh.x + sh.w > pgv.w || sh.y + sh.h > pgv.h)) {
        el.appendChild(ctxItem('移回纸内', '', function () { IB.shapes.moveIntoPage(pi, sh); }));
      }
      el.appendChild(ctxItem('居中到纸面', '', function () {
        const p = IB.doc.doc.pages[pi];
        if (!p) return;
        sh.x = Math.round((p.w - sh.w) / 2);
        sh.y = Math.round(Math.max(80, sh.y));
        IB.doc.touch(); IB.doc.scheduleSave(500);
        IB.render.invalidate();
      }));

      let spv = document.createElement('div'); spv.className = 'ctx-sep'; el.appendChild(spv);
      el.appendChild(ctxItem('置顶', '', function () { IB.shapes.bringToFront(pi, sh); }));
      el.appendChild(ctxItem('置底', '', function () { IB.shapes.bringToBack(pi, sh); }));
      el.appendChild(ctxItem('复制一份', 'Ctrl D', function () { IB.shapes.duplicateShape(pi, sh); }));
      spv = document.createElement('div'); spv.className = 'ctx-sep'; el.appendChild(spv);
      el.appendChild(ctxItem('删除视频', 'Del', function () {
        if (IB.media) IB.media.stop(false);
        IB.shapes.removeSelected();
      }, true));
    } else if (kind === 'image' && hit.shape) {
      const sh = hit.shape;
      const at = IB.shapes.pageOfShape(IB.doc.pageIndex, sh);
      const pi = at ? at.idx : IB.doc.pageIndex;
      IB.shapes.select(pi, { type: 'shape', shape: sh });
      el.appendChild(ctxItem('替换图片…', '', function () {
        pickImageFile(function (f) {
          readImageFile(f, function (src) { IB.shapes.setImageSrc(pi, sh, src); });
        });
      }));
      el.appendChild(ctxItem('铺满纸宽', '', function () { IB.shapes.imageFitWidth(pi, sh); }));
      el.appendChild(ctxItem('原始大小', '', function () { IB.shapes.imageActualSize(pi, sh); }));
      el.appendChild(ctxItem('裁剪图片…', '', function () {
        IB.shapes.select(pi, { type: 'shape', shape: sh });
        if (IB.shapes.startCrop()) UI.toast('拖四边裁掉不要的部分 · 点空白或按 Esc 收工', 4200);
      }));
      const pg = IB.doc.doc.pages[pi];
      if (pg && (sh.x < 0 || sh.y < 0 || sh.x + sh.w > pg.w || sh.y + sh.h > pg.h)) {
        el.appendChild(ctxItem('移回纸内', '', function () { IB.shapes.moveIntoPage(pi, sh); }));
      }
      let sp = document.createElement('div'); sp.className = 'ctx-sep'; el.appendChild(sp);
      el.appendChild(ctxItem('置顶', '', function () { IB.shapes.bringToFront(pi, sh); }));
      el.appendChild(ctxItem('置底', '', function () { IB.shapes.bringToBack(pi, sh); }));
      el.appendChild(ctxItem('复制一份', 'Ctrl D', function () { IB.shapes.duplicateShape(pi, sh); }));
      sp = document.createElement('div'); sp.className = 'ctx-sep'; el.appendChild(sp);
      el.appendChild(ctxItem('删除图片', 'Del', function () { IB.shapes.removeSelected(); }, true));
    } else if (kind === 'blank') {
      const cx = clientX, cy = clientY;
      el.appendChild(ctxItem('插入图片…', '', function () {
        pickImageFile(function (f) { UI.insertImageBlob(f, cx, cy); });
      }));
      el.appendChild(ctxItem('插入视频…', '', function () {
        const inp = document.createElement('input');
        inp.type = 'file';
        inp.accept = 'video/*';
        inp.style.display = 'none';
        document.body.appendChild(inp);
        inp.addEventListener('change', function () {
          const f = inp.files && inp.files[0];
          document.body.removeChild(inp);
          if (f && IB.media) {
            /* 右键那一刻的落点要换算成屏幕坐标，视频才落在鼠标处 */
            const r = document.getElementById('board').getBoundingClientRect();
            const v = IB.render.view;
            const oy = IB.render.pageOriginY(IB.doc.pageIndex);
            const ox = IB.render.pageOriginX(IB.doc.pageIndex);
            IB.media.insert(f, (cx - r.left - v.x) / v.scale - ox,
              (cy - r.top - v.y) / v.scale - oy);
          }
        });
        inp.click();
      }));
      el.appendChild(ctxItem('粘贴', 'Ctrl V', function () { UI.pasteSmart(cx, cy); }));
      const sp1 = document.createElement('div'); sp1.className = 'ctx-sep'; el.appendChild(sp1);
      el.appendChild(ctxItem('撤销', 'Ctrl Z', function () { IB.doc.history.undo(); }));
      el.appendChild(ctxItem('重做', 'Ctrl Y', function () { IB.doc.history.redo(); }));
      const sp2 = document.createElement('div'); sp2.className = 'ctx-sep'; el.appendChild(sp2);
      el.appendChild(ctxItem('在这一页下面加一页', '', function () { addPageAfterCurrent(); }));
      el.appendChild(ctxItem('导出这一页 PNG', '', function () { runExport('png-page'); }));
      el.appendChild(ctxItem(document.body.classList.contains('zen') ? '退出全屏' : '全屏', 'F11', function () { UI.toggleFullscreen(); }));
    }

    el.hidden = false;
    el.style.left = '0px';
    el.style.top = '0px';
    const w = el.offsetWidth, h = el.offsetHeight;
    let x = clientX - sr.left, y = clientY - sr.top;
    if (x + w > sr.width - 8) x = Math.max(8, sr.width - w - 8);
    if (y + h > sr.height - 8) y = Math.max(8, y - h);
    el.style.left = Math.round(x) + 'px';
    el.style.top = Math.round(y) + 'px';
    /* 菜单是磨砂玻璃层，弹出来的这一下浏览器会重新合成整个舞台；
       少数显卡驱动在这时候会把画布的可视缓存丢掉——数据还在，屏幕上却白了一片，
       看起来就像「右键之后刚写的字消失了」。下一帧补一次整屏重绘，把它画回来。 */
    if (IB.render && IB.render.invalidate) {
      window.requestAnimationFrame(function () { IB.render.invalidate(); });
    }
  };

  document.addEventListener('pointerdown', function (e) {
    if (!ctx) return;
    if (e.target.closest && e.target.closest('#ctxMenu')) return;
    closeCtxMenu();
  }, true);

  /* 供菜单事件调用 */
  UI.handleMenu = function (action) {
    switch (action) {
      case 'new': IB.app.newDoc(); break;
      case 'open': openDoc(); break;
      case 'save': IB.doc.saveNow('menu').then(function () { UI.toast('已保存'); }); break;
      case 'import-pdf': importPdf(); break;
      case 'import-docx': importDocx(); break;
      case 'import-office': UI.openOfficeSheet(); break;
      case 'export-png': exportPng(); break;
      case 'backups': showBackups(); break;
      case 'undo': IB.doc.history.undo(); break;
      case 'redo': IB.doc.history.redo(); break;
      case 'delete': if (IB.tools.deleteSelection()) UI.renderLayers(); break;
      case 'zoom-in': IB.render.zoomAt(IB.render.cssW / 2, IB.render.cssH / 2, 1.25, true); break;
      case 'zoom-out': IB.render.zoomAt(IB.render.cssW / 2, IB.render.cssH / 2, 0.8, true); break;
      case 'zoom-fit': IB.render.fitPage(IB.doc.pageIndex); break;
      case 'prev-page': goPage(IB.doc.pageIndex - 1); break;
      case 'next-page': goPage(IB.doc.pageIndex + 1); break;
      case 'settings': openPanel(); break;
      case 'fullscreen': UI.toggleFullscreen(); break;
      case 'export': showExport(); break;
      case 'export-pdf': runExport('pdf-all'); break;
      case 'export-pptx': runExport('pptx-all'); break;
      case 'notebooks': $('#bookDrawer').classList.toggle('open'); UI.refreshBooks(); break;
      case 'new-page': addPageAfterCurrent(); break;
      case 'toggle-strip': UI.toggleStrip(); break;
    }
  };
  /* ================= 软件更新：界面层热更新 ================= */
  const UPD_KEY = 'inkboard.update';
  let updPlan = null;
  let updReady = false;   // 已经下载完，等重启

  function updPref() {
    try { return Object.assign({ auto: true }, JSON.parse(localStorage.getItem(UPD_KEY) || '{}')); }
    catch (_) { return { auto: true }; }
  }
  function updSavePref(p) {
    try { localStorage.setItem(UPD_KEY, JSON.stringify(p)); } catch (_) { }
  }
  function updBadge(on, tip) {
    const el = $('#btnUpdBadge');
    if (!el) return;
    el.classList.toggle('show', !!on);
    if (tip) el.title = tip;
  }
  /* 同一版本只吵一次：记在 localStorage 里，别每次开机都弹 */
  function updNotified(v) {
    try { return localStorage.getItem(UPD_KEY + '.seen') === String(v); } catch (_) { return false; }
  }
  function updMarkNotified(v) {
    try { localStorage.setItem(UPD_KEY + '.seen', String(v)); } catch (_) { }
  }
  function updSay(msg, cls) {
    const el = $('#updStatus');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('ok', 'bad');
    if (cls) el.classList.add(cls);
  }
  function fmtSize(n) {
    n = Number(n) || 0;
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
    return Math.max(1, Math.round(n / 1024)) + ' KB';
  }
  function cmpVer(a, b) {
    const pa = String(a || '0').split('.').map(Number);
    const pb = String(b || '0').split('.').map(Number);
    for (let i = 0; i < 3; i++) {
      const x = pa[i] || 0, y = pb[i] || 0;
      if (x !== y) return x > y ? 1 : -1;
    }
    return 0;
  }

  UI.paintUpdate = async function () {
    const b = window.inkboard;
    if (!b || !b.updateState) { updSay('浏览器模式没有安装包，热更新用不上', ''); return null; }
    let s = null;
    try { s = await b.updateState(); } catch (_) { }
    if (!s) return null;
    const elShell = $('#updShell');
    const elCode = $('#updCode');
    if (elShell) elShell.textContent = 'v' + s.shell;
    if (elCode) {
      elCode.textContent = s.code ? 'v' + s.code : '跟随安装包';
      elCode.classList.toggle('newer', !!s.code && cmpVer(s.code, s.shell) !== 0);
    }
    const cb = $('#updAuto');
    if (cb) cb.checked = !!updPref().auto;
    return s;
  };

  UI.checkUpdate = async function (quiet) {
    const b = window.inkboard;
    if (!b || !b.updateCheck) return null;
    if (!quiet) updSay('正在检查…', '');
    let r = null;
    try { r = await b.updateCheck({}); } catch (e) { r = { ok: false, msg: String(e.message || e) }; }
    if (!r || !r.ok) { updSay('检查失败：' + ((r && r.msg) || '原因不明'), 'bad'); return null; }
    updPlan = r;
    const st = await UI.paintUpdate();
    const shellNewer = !!(st && r.shell && cmpVer(r.shell, st.shell) > 0);
    if (!r.changed.length) {
      updSay('已是最新界面代码' + (r.applied ? '（v' + r.applied + '）' : ''), 'ok');
      updBadge(false);
      if (updReady) updReady = false;
      const btn = $('#btnUpdApply'); if (btn) btn.textContent = '下载并更新';
      return r;
    }
    updSay('有 ' + r.changed.length + ' 个文件可更新，约 ' + fmtSize(r.bytes) +
      (shellNewer ? '。这一版还动了主程序（存盘和云同步那些跑在后台的部分），热更只能换掉界面层，' +
        '剩下那半要装 v' + r.shell + ' 的整包才生效。' : ''), shellNewer ? 'bad' : '');
    updBadge(true, '有界面更新 · ' + fmtSize(r.bytes));
    if (!updNotified(r.version)) {
      updMarkNotified(r.version);
      UI.toast('有界面更新（' + r.changed.length + ' 个文件 · ' + fmtSize(r.bytes) + '），点右上角箭头更新', 4200);
    }
    return r;
  };

  UI.applyUpdate = async function () {
    const b = window.inkboard;
    if (!b || !b.updateApply) return;
    if (updReady) { b.updateRestart(); return; }
    const btn = $('#btnUpdApply');
    if (btn) btn.disabled = true;
    updSay('正在下载改动过的文件…', '');
    let r = null;
    try { r = await b.updateApply({}); } catch (e) { r = { ok: false, msg: String(e.message || e) }; }
    if (btn) btn.disabled = false;
    if (!r || !r.ok) { updSay('更新失败：' + ((r && r.msg) || '原因不明'), 'bad'); return; }
    await UI.paintUpdate();
    if (!r.written) { updSay('已经是最新界面代码了', 'ok'); return; }
    updReady = true;
    updBadge(false);
    if (btn) btn.textContent = '重启并生效';
    updSay('已写入 ' + r.written + ' 个文件（' + fmtSize(r.bytes) + '），点「重启并生效」', 'ok');
  };

  UI.resetUpdate = async function () {
    const b = window.inkboard;
    if (!b || !b.updateReset) return;
    await b.updateReset();
    await UI.paintUpdate();
    updSay('已清掉热更新的文件，重启后回到安装包自带的版本', 'ok');
  };

  function initUpdateUI() {
    const b = window.inkboard;
    if (!b || !b.updateState) return;
    UI.paintUpdate();
    const p = updPref();
    if (p.auto) setTimeout(function () { UI.checkUpdate(true); }, 3500);

    const onCheck = $('#btnUpdCheck');
    if (onCheck) onCheck.addEventListener('click', function () { UI.checkUpdate(false); });
    const onApply = $('#btnUpdApply');
    if (onApply) onApply.addEventListener('click', function () { UI.applyUpdate(); });
    const onReset = $('#btnUpdReset');
    if (onReset) {
      onReset.addEventListener('click', function () {
        if (!confirm('清掉已下载的界面代码，回到安装包自带的那一版？')) return;
        UI.resetUpdate();
      });
    }
    const onBadge = $('#btnUpdBadge');
    if (onBadge) {
      onBadge.addEventListener('click', async function () {
        UI.openPanel('more');
        const body = $('#panel .panel-body');
        if (body) body.scrollTop = body.scrollHeight;
        await UI.checkUpdate(false);
        if (body) body.scrollTop = body.scrollHeight;
      });
    }
    const onAuto = $('#updAuto');
    if (onAuto) {
      onAuto.addEventListener('change', function () {
        const next = updPref();
        next.auto = !!onAuto.checked;
        updSavePref(next);
      });
    }
  }

  /* ---------------- 贴图：粘贴 / 拖入 / 选文件 ----------------
     做题最常干的事就是把题目截图挪到纸上。图片走图形那一套对象：能拖、能缩放、
     能置顶、能删、能撤销，导出 PDF 时也一起画出去。 */
  const IMG_MAX_EDGE = 1800;

  function imgTargetSize(pxW, pxH) {
    const paper = (IB.doc.doc && IB.doc.doc.paper) || { w: 1240, h: 1754 };
    const maxW = paper.w * 0.62;
    let w = pxW, h = pxH;
    const k = Math.min(1, maxW / w);
    w = Math.round(w * k); h = Math.round(h * k);
    return { w: Math.max(40, w), h: Math.max(24, h) };
  }

  function insertImageAt(src, pxW, pxH, clientX, clientY) {
    const idx = IB.doc.pageIndex;
    /* 落点：优先用鼠标位置，没有就用视口中心 */
    const stage = document.getElementById('board');
    const r = stage ? stage.getBoundingClientRect() : { left: 0, top: 0, width: 1200, height: 800 };
    const cx0 = clientX == null ? r.left + r.width / 2 : clientX;
    const cy0 = clientY == null ? r.top + r.height / 2 : clientY;
    const d = IB.render.screenToDoc(cx0 - r.left, cy0 - r.top);
    const rect = IB.render.pageRectAtPoint(d.x, d.y);
    const pageIdx = rect ? rect.index : idx;
    const originY = rect ? rect.y : IB.render.pageOriginY(pageIdx);
    const originX = rect ? rect.x : IB.render.pageOriginX(pageIdx);
    const local = { x: d.x - originX, y: d.y - originY };
    const sz = imgTargetSize(pxW, pxH);
    const sh = IB.shapes.addImage(pageIdx, local.x, local.y, src, sz.w, sz.h);
    if (sh) {
      if (IB.ui && IB.ui.toast) IB.ui.toast('图片已放上去了：拖动移动，四角缩放', 1800);
      IB.render.invalidate();
    }
    return sh;
  }

  /* 压一下体积：长边超 1800 就缩。
     带透明的存 WebP（体积一般是 PNG 的 1/8，还保留 alpha），其余存 JPEG。
     以前 PNG 是原封不动塞进存档的，一张手机截图 6~8MB，
     塞几张存档就二三十兆 —— 每次自动保存都要写这么多，久了必然卡，
     网页版还会直接顶爆 localStorage 配额（表现就是「图片重开就没了」）。 */
  function blobToImageSrc(blob) {
    return new Promise(function (resolve, reject) {
      const fr = new FileReader();
      fr.onerror = reject;
      fr.onload = function () {
        const img = new Image();
        img.onerror = reject;
        img.onload = function () {
          const w0 = img.naturalWidth || img.width, h0 = img.naturalHeight || img.height;
          const k = Math.min(1, IMG_MAX_EDGE / Math.max(w0, h0));
          const w = Math.max(1, Math.round(w0 * k)), h = Math.max(1, Math.round(h0 * k));
          const cv = document.createElement('canvas');
          cv.width = w; cv.height = h;
          const ctx = cv.getContext('2d');
          ctx.drawImage(img, 0, 0, w, h);
          let src;
          try {
            const webp = cv.toDataURL('image/webp', 0.92);
            src = (webp && webp.indexOf('data:image/webp') === 0) ? webp : cv.toDataURL('image/png');
          } catch (_) {
            src = cv.toDataURL('image/png');
          }
          const raw = String(fr.result);
          resolve({ src: src, w: w, h: h, raw: (raw.length < src.length ? raw : src) });
        };
        img.src = String(fr.result);
      };
      fr.readAsDataURL(blob);
    });
  }

  function hasAlphaHint(type) {
    return /png|webp|gif|svg/i.test(String(type || ''));
  }

  /* 选一张本地图（右键菜单、空白处插图的入口） */
  function pickImageFile(cb) {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = 'image/*';
    inp.style.display = 'none';
    inp.addEventListener('change', function () {
      const f = inp.files && inp.files[0];
      document.body.removeChild(inp);
      if (f) cb(f);
    });
    document.body.appendChild(inp);
    inp.click();
  }
  /* 读成 dataURL（带透明的保 PNG，其余压 JPEG） */
  function readImageFile(file, cb) {
    blobToImageSrc(file).then(function (rec) {
      cb(hasAlphaHint(file.type) ? rec.raw : rec.src);
    }).catch(function () { UI.toast('这张图读不出来，换一张试试'); });
  }

  UI.insertImageBlob = async function (blob, clientX, clientY) {
    if (!blob) return null;
    try {
      const rec = await blobToImageSrc(blob);
      /* 带透明通道的图，JPEG 会把透明压成黑底，这种情况用原图（PNG） */
      const src = hasAlphaHint(blob.type) ? rec.raw : rec.src;
      return insertImageAt(src, rec.w, rec.h, clientX, clientY);
    } catch (e) {
      if (UI.toast) UI.toast('这张图读不出来，换一张试试');
      return null;
    }
  };

  function blobToDataURL(blob) {
    return new Promise(function (resolve, reject) {
      const fr = new FileReader();
      fr.onerror = reject;
      fr.onload = function () { resolve(String(fr.result || '')); };
      fr.readAsDataURL(blob);
    });
  }

  /* 从系统剪贴板里捞一张图，按「最可能成功」的顺序挨个试：
     ① 主进程 clipboard.readImage —— 截图工具、微信、系统截图都走这条
     ② 浏览器剪贴板 API —— 网页版 / 老安装包没有上面那个通道时用
     ③ 剪贴板里的纯文本 —— 可能是 data:image 串，或者一条图片网址
     都拿不到才返回空串。 */
  async function readClipboardImage() {
    try {
      if (window.inkboard && window.inkboard.clipImage) {
        const u = await window.inkboard.clipImage();
        if (u) return u;
      }
    } catch (_) { }
    try {
      if (navigator.clipboard && navigator.clipboard.read) {
        const items = await navigator.clipboard.read();
        for (let i = 0; i < items.length; i++) {
          const types = items[i].types || [];
          for (let j = 0; j < types.length; j++) {
            if (/^image\//.test(types[j])) {
              const blob = await items[i].getType(types[j]);
              if (blob) return await blobToDataURL(blob);
            }
          }
        }
      }
    } catch (_) { }
    /* ③ 有些来源只把图当成一段文本：「复制图片地址」、dataURL、贴进来的 base64 */
    try {
      if (navigator.clipboard && navigator.clipboard.readText) {
        const txt = String(await navigator.clipboard.readText() || '').trim();
        if (/^data:image\//i.test(txt)) return txt;
        if (/^https?:\/\/\S+\.(png|jpe?g|webp|gif|bmp|avif)(\?\S*)?$/i.test(txt)) {
          const r = await fetch(txt);
          if (r.ok) {
            const b = await r.blob();
            if (/^image\//.test(b.type)) return await blobToDataURL(b);
          }
        }
      }
    } catch (_) { }
    return '';
  }
  UI.readClipboardImage = readClipboardImage;

  /* 一个「粘贴」按钮该有的全部行为：
     先贴内部复制的图形/笔迹，没有就看系统剪贴板里有没有图。 */
  UI.pasteSmart = async function (clientX, clientY) {
    if (IB.tools && IB.tools.paste && IB.tools.paste()) return true;
    const url = await readClipboardImage();
    if (!url) {
      /* 说得具体一点：从「访达 / 资源管理器」复制的是文件本身，
         不是位图，读不到很正常——直接拖文件进来最快。 */
      UI.toast('剪贴板里没读到图片：如果复制的是图片文件，直接把它拖进页面，或右键「插入图片…」');
      return false;
    }
    try {
      const blob = await (await fetch(url)).blob();
      const sh = await UI.insertImageBlob(blob, clientX, clientY);
      return !!sh;
    } catch (_) {
      UI.toast('这张图读不出来，换一张试试');
      return false;
    }
  };

  function typingNow() {
    const ae = document.activeElement;
    if (!ae) return false;
    const tag = (ae.tagName || '').toLowerCase();
    return tag === 'textarea' || tag === 'input' || ae.isContentEditable;
  }

  document.addEventListener('paste', function (e) {
    const cd = e.clipboardData;
    if (!cd) return;
    const items = cd.items || [];
    let imgFile = null;
    for (let i = 0; i < items.length; i++) {
      if (items[i].kind === 'file' && /^image\//.test(items[i].type)) { imgFile = items[i].getAsFile(); break; }
    }
    /* 在标题框里贴图也是「想贴一张图」，别因为焦点在输入框就整条吞掉；
       文字粘贴照旧交给输入框自己处理。 */
    const ae = document.activeElement;
    const inTitle = !!(ae && ae.id === 'docTitle');
    if (typingNow() && !(imgFile && inTitle)) return;

    if (imgFile) {
      e.preventDefault();
      UI.insertImageBlob(imgFile);
      return;
    }

    /* 从网页上「复制图片」有时只给 text/html，图片是一段 dataURL */
    let html = '';
    try { html = cd.getData('text/html') || ''; } catch (_) { }
    if (/<img[^>]+src=/i.test(html)) {
      const m = html.match(/<img[^>]+src=["']([^"']+)["']/i);
      if (m && /^data:image\//i.test(m[1])) {
        e.preventDefault();
        fetch(m[1]).then(function (r) { return r.blob(); })
          .then(function (b) { UI.insertImageBlob(b); })
          .catch(function () { UI.toast('这张图读不出来，换一张试试'); });
        return;
      }
    }

    /* 最后兜底：有的来源（截图工具、微信）什么都不给，直接问系统剪贴板 */
    if (typingNow()) return;
    if (e.defaultPrevented) return;
    readClipboardImage().then(function (url) {
      if (!url) return;
      fetch(url).then(function (r) { return r.blob(); })
        .then(function (b) { UI.insertImageBlob(b); })
        .catch(function () { });
    });
  });

  let dropHot = false;
  window.addEventListener('dragover', function (e) {
    if (!e.dataTransfer) return;
    const types = e.dataTransfer.types || [];
    if (types.indexOf('Files') < 0) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    dropHot = true;
  });
  window.addEventListener('dragleave', function () { dropHot = false; });
  window.addEventListener('drop', function (e) {
    if (!e.dataTransfer) return;
    const files = e.dataTransfer.files || [];
    if (!files.length) return;
    e.preventDefault();
    dropHot = false;
    let n = 0;
    let office = null;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      if (/^image\//.test(f.type)) { UI.insertImageBlob(f, e.clientX, e.clientY); n++; }
      else if (/^video\//.test(f.type)) {
        /* 视频直接拖进来就落在这里，不用先点按钮 */
        if (IB.media) { IB.media.insert(f, e.clientX, e.clientY); n++; }
      }
      else if (IB.office && IB.office.isOfficeFile(f.name) && !office) office = f;
    }
    if (office) {
      /* 拖一份 Word / PPT / Excel 进来，是最自然的入口，不该让它掉到「只认图片」的提示里 */
      fileToB64(office).then(function (b64) { UI.officeImportFile(office.name, b64); });
      n++;
    }
    if (!n && UI.toast) UI.toast('只认图片、视频和 Office 文档（docx / pptx / xlsx）');
  });

  (function initImageButton() {
    const btn = document.getElementById('btnImage');
    if (!btn) return;
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.style.display = 'none';
    document.body.appendChild(input);
    btn.addEventListener('click', function () { input.click(); });
    input.addEventListener('change', function () {
      const f = input.files && input.files[0];
      if (f) UI.insertImageBlob(f);
      input.value = '';
    });
  })();

  /* 录音：按钮本身是开关（不是工具）。点了就开始录，再点停止并弹出播放条。 */
  (function initRecButton() {
    const btn = document.getElementById('btnRec');
    if (!btn || !IB.audio) return;
    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      IB.audio.toggleRec();
    });
  })();

  /* 插入视频：走同一个思路，但文件不进存档——IB.media 会把它收进本地文件仓，
     只把「钥匙 + 首帧海报」写进笔记本。 */
  (function initVideoButton() {
    const btn = document.getElementById('btnVideo');
    if (!btn) return;
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'video/*';
    input.style.display = 'none';
    document.body.appendChild(input);
    btn.addEventListener('click', function () { input.click(); });
    input.addEventListener('change', function () {
      const f = input.files && input.files[0];
      if (f && IB.media) IB.media.insert(f);
      input.value = '';
    });
  })();

  /* 整页手写识别：这个函数本来只给手机用（手机没有套索），桌面一直没接按钮，
     想整页转文字只能一段段圈。工具栏给一个固定入口，套索那条路照样留着。 */
  (function initHwrPageButton() {
    const btn = document.getElementById('btnHwrPage');
    if (!btn) return;
    btn.addEventListener('click', function () {
      if (!IB.hwr) { UI.toast('这个版本没有识别模块'); return; }
      if (IB.hwr.cfg && IB.hwr.cfg.enabled === false) {
        UI.toast('手写识别在设置里被关掉了（设置 → 工具 → 手写识别）');
        return;
      }
      if (IB.hwr.init) IB.hwr.init();
      IB.hwr.fromPage();
    });
  })();

  /* ---------------- InkBoard Pro：会员中心 ---------------- */
  const PRO_KEY = 'inkboard.pro';
  /* 开通只走兑换码，没有任何在线支付。
     源码里存的是码的 SHA-256，反推不出原文：月度/年度是发给朋友的体验码，
     终身那一个只属于这台机器的主人，别人翻仓库也拿不到。 */
  const PRO_CODES = [
    { sha: '46850e92c98160906f41191f5c496dc346fcb4836337960516f78bb553dd11a1', plan: 'month' },
    { sha: 'a5367fc1454e995b44ca4c693606474232a69a1f3afbe21267ef7431237c2da7', plan: 'year' },
    { sha: '38e511fce563b1713a387cc3a984063f09ae1a650996dddc6f03aa8459054078', plan: 'life' }
  ];
  const PRO_PLANS = [
    { id: 'month', title: '月度 Pro', price: 18, unit: '/ 月', desc: '先试一个月，随时停', tag: '' },
    { id: 'year', title: '年度 Pro', price: 128, unit: '/ 年', desc: '折合每月 10.6 元', tag: '省 41%' },
    { id: 'life', title: '终身 Pro', price: 398, unit: '一次买断', desc: '此后大版本都在内', tag: '推荐' }
  ];
  const PLAN_NAME = { month: '月度 Pro', year: '年度 Pro', life: '终身 Pro' };

  function proLoad() {
    try { return JSON.parse(localStorage.getItem(PRO_KEY) || 'null') || {}; } catch (_) { return {}; }
  }
  function proSave(st) {
    try { localStorage.setItem(PRO_KEY, JSON.stringify(st)); } catch (_) { }
    UI.syncPro();
  }
  UI.setPro = function (st) { proSave(st || {}); };
  UI.syncPro = function () {
    const st = proLoad();
    const on = !!st.plan;
    const badge = $('#proBadge');
    if (badge) badge.hidden = !on;
    if ($('#proPlanName')) $('#proPlanName').textContent = on ? (PLAN_NAME[st.plan] || 'Pro') : '免费版';
    if ($('#proPlanNote')) {
      $('#proPlanNote').textContent = on
        ? '兑换码激活 · ' + (st.plan === 'life' ? '永久' : (st.plan === 'year' ? '365 天' : '30 天'))
        : '凭兑换码开通最高档';
    }
    if ($('#proMark')) $('#proMark').textContent = st.plan === 'life' ? 'Life' : 'Pro';
    if ($('#proHint')) {
      $('#proHint').textContent = on
        ? '已经开通了，谢谢支持。换了机器重输同一个码就行。'
        : '会员只凭兑换码开通：输一次就生效，不绑卡、不自动续费、不会扣款。';
    }
  };

  /* 纯 JS 的 SHA-256：不依赖 crypto.subtle，打包成 app:// 之后也能用 */
  function sha256Hex(str) {
    const K = [0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2];
    const bytes = [];
    for (let i = 0; i < str.length; i++) {
      let c = str.charCodeAt(i);
      if (c < 0x80) bytes.push(c);
      else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    const bitLen = bytes.length * 8;
    bytes.push(0x80);
    while (bytes.length % 64 !== 56) bytes.push(0);
    for (let i = 7; i >= 0; i--) bytes.push((i >= 4 ? 0 : (bitLen >>> (i * 8)) & 0xff));
    const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    const w = new Array(64);
    for (let off = 0; off < bytes.length; off += 64) {
      for (let i = 0; i < 16; i++) {
        w[i] = (bytes[off + i * 4] << 24) | (bytes[off + i * 4 + 1] << 16) | (bytes[off + i * 4 + 2] << 8) | bytes[off + i * 4 + 3];
      }
      for (let i = 16; i < 64; i++) {
        const s0 = (w[i - 15] >>> 7 | w[i - 15] << 25) ^ (w[i - 15] >>> 18 | w[i - 15] << 14) ^ (w[i - 15] >>> 3);
        const s1 = (w[i - 2] >>> 17 | w[i - 2] << 15) ^ (w[i - 2] >>> 19 | w[i - 2] << 13) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
      }
      let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      for (let i = 0; i < 64; i++) {
        const S1 = (e >>> 6 | e << 26) ^ (e >>> 11 | e << 21) ^ (e >>> 25 | e << 7);
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + K[i] + w[i]) | 0;
        const S0 = (a >>> 2 | a << 30) ^ (a >>> 13 | a << 19) ^ (a >>> 22 | a << 10);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0;
        d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
      H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
    }
    return H.map(function (x) { return ('00000000' + (x >>> 0).toString(16)).slice(-8); }).join('');
  }
  UI._sha256 = sha256Hex;

  function planCardsHtml(cur) {
    return PRO_PLANS.map(function (pl) {
      return '<div class="plan-card' + (pl.id === 'life' ? ' recommend' : '') + '" data-plan="' + pl.id + '">' +
        (pl.tag ? '<span class="plan-tag">' + pl.tag + '</span>' : '') +
        '<b>' + pl.title + (cur === pl.id ? ' · 在用' : '') + '</b>' +
        '<span class="plan-price"><em>¥' + pl.price + '</em><span>' + pl.unit + '</span></span>' +
        '<span class="plan-desc">' + pl.desc + '</span>' +
        '</div>';
    }).join('');
  }

  /* 输码 → 返回对应档位 id，认不出来返回 null */
  function matchCode(v) {
    const code = String(v || '').trim().toUpperCase();
    if (!code) return null;
    const h = sha256Hex(code);
    for (let i = 0; i < PRO_CODES.length; i++) if (PRO_CODES[i].sha === h) return PRO_CODES[i].plan;
    return null;
  }
  UI._matchCode = matchCode;

  function codeBoxHtml(msg) {
    return '<div class="field" style="margin-top:14px"><label>兑换码</label>' +
      '<div class="code-box"><input id="codeInput" placeholder="INKBOARD-XXXX-XXXX" spellcheck="false" />' +
      '<button class="ghost-btn primary sm" id="codeGo">兑换</button></div>' +
      '<p class="hint" id="codeMsg" style="min-height:16px">' + (msg || '会员只通过兑换码开通，没有在线支付、也不会扣任何钱。') + '</p></div>';
  }

  function wireCodeBox(afterOk) {
    const go = function () {
      const el = $('#codeInput');
      const v = el ? el.value : '';
      const plan = matchCode(v);
      if (!plan) {
        $('#codeMsg').textContent = '这个兑换码用不了：拼错了，或者已经被别人激活过';
        return;
      }
      proSave({ plan: plan, via: 'code', since: Date.now() });
      if (afterOk) afterOk(plan);
    };
    if ($('#codeGo')) $('#codeGo').onclick = go;
    if ($('#codeInput')) $('#codeInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') go(); });
    setTimeout(function () { const i = $('#codeInput'); if (i) i.focus(); }, 80);
  }

  UI.openProCenter = function () {
    const st = proLoad();
    openModal('会员中心',
      '<div class="pro-hero"><i></i><div><b>' + (st.plan ? (PLAN_NAME[st.plan] || 'Pro') + ' 已开通' : '你现在是免费版') + '</b>' +
      '<span>' + (st.plan ? '全部功能都在最高档，新版本自动包含' : '开通后云同步、全部纸张模板、整本导出都在最高档') + '</span></div></div>' +
      '<div class="pro-plans">' + planCardsHtml(st.plan) + '</div>' +
      '<p class="pro-foot">三档包含的东西完全一样：云同步、全部纸张模板、整本导出高分辨率、后续新功能。<br>' +
      '区别只在时长——月度 30 天、年度 365 天、终身永久。</p>' +
      codeBoxHtml() +
      '<div class="row-btns" style="margin-top:2px"><button class="ghost-btn primary" id="proDoneBtn">完成</button></div>');
    wireCodeBox(function (plan) {
      openModal('兑换成功',
        '<div class="pro-done"><div class="ring">✓</div><b>' + (PLAN_NAME[plan] || 'Pro') + ' 已激活</b>' +
        '<p>' + (plan === 'life' ? '这个码对应你这一份终身授权，别外传；换了机器重新输入同一个码就能再激活。'
          : '有效期内同步、导出、模板都是最高档，到期后自动回到免费版，不会扣款。') + '</p></div>' +
        '<div class="row-btns" style="justify-content:center"><button class="ghost-btn primary" id="okBtn">好</button></div>');
      $('#okBtn').onclick = function () { closeModal(); };
      UI.toast((PLAN_NAME[plan] || 'Pro') + ' 已激活', 2800);
    });
    $('#proDoneBtn').onclick = function () { closeModal(); };
  };

  UI.openCodeRedeem = function () {
    const st = proLoad();
    openModal('兑换码',
      '<p class="hint" style="margin-top:0">把兑换码粘贴进来，兑换码不区分大小写。' +
      (st.plan ? '<br>当前已经是 ' + (PLAN_NAME[st.plan] || 'Pro') + '，再兑换会换成新的档位。' : '') + '</p>' +
      codeBoxHtml() +
      '<div class="row-btns" style="margin-top:2px"><button class="ghost-btn" id="codeCancel">关闭</button></div>');
    wireCodeBox(function (plan) {
      openModal('兑换成功',
        '<div class="pro-done"><div class="ring">✓</div><b>' + (PLAN_NAME[plan] || 'Pro') + ' 已激活</b>' +
        '<p>' + (plan === 'life' ? '这个码对应你这一份终身授权，别外传；换了机器重新输入同一个码就能再激活。'
          : '有效期内同步、导出、模板都是最高档，到期后自动回到免费版，不会扣款。') + '</p></div>' +
        '<div class="row-btns" style="justify-content:center"><button class="ghost-btn primary" id="okBtn2">好</button></div>');
      $('#okBtn2').onclick = function () { closeModal(); };
      UI.toast((PLAN_NAME[plan] || 'Pro') + ' 已激活', 2800);
    });
    $('#codeCancel').onclick = function () { closeModal(); };
  };

  /* ---------------- 专注计时 ---------------- */
  const FOCUS_KEY = 'inkboard.focus';
  const focus = { min: 25, total: 25 * 60, left: 25 * 60, running: false, active: false, timer: null };

  function dayKey(d) {
    d = d || new Date();
    return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
  }
  function focusLoad() {
    let st = null;
    try { st = JSON.parse(localStorage.getItem(FOCUS_KEY) || 'null'); } catch (_) { st = null; }
    if (!st || st.day !== dayKey()) st = { day: dayKey(), minutes: 0, rounds: 0 };
    return st;
  }
  function focusSave(st) {
    try { localStorage.setItem(FOCUS_KEY, JSON.stringify(st)); } catch (_) { }
    renderFocusStat();
  }
  function renderFocusStat() {
    const el = $('#focusStat');
    if (!el) return;
    const st = focusLoad();
    el.textContent = st.minutes ? ('今天专注 ' + st.minutes + ' 分钟 · ' + st.rounds + ' 轮') : '今天还没开始，专注时长会记在这里';
  }
  function fmtTime(sec) {
    const m = Math.floor(sec / 60), s = sec % 60;
    return ('0' + m).slice(-2) + ':' + ('0' + s).slice(-2);
  }
  function focusRender() {
    const pill = $('#focusPill');
    if (!pill) return;
    const on = focus.active && focus.left > 0;
    pill.hidden = !on;
    pill.classList.toggle('paused', !focus.running);
    const t = $('#focusTime');
    if (t) t.textContent = fmtTime(focus.left);
    const s = $('#focusState');
    if (s) s.textContent = focus.running ? '专注中' : '已暂停';
    const ring = $('#fpRing');
    if (ring) ring.style.setProperty('--p', (100 - (focus.left / focus.total) * 100).toFixed(1) + '%');
    const go = $('#btnFocusGo');
    if (go) go.textContent = focus.running ? '暂停' : (focus.left < focus.total && focus.left > 0 ? '继续' : '开始专注');
  }
  function focusTick() {
    if (!focus.running) return;
    focus.left -= 1;
    if (focus.left <= 0) { focus.left = 0; focusFinish(); }
    focusRender();
  }
  function focusStart() {
    if (focus.running) { focus.running = false; clearInterval(focus.timer); focus.timer = null; UI.toast('先停一下，回来接着计时', 1800); focusRender(); return; }
    if (focus.left <= 0) focus.left = focus.total;
    focus.running = true;
    focus.active = true;
    clearInterval(focus.timer);
    focus.timer = setInterval(focusTick, 1000);
    focusRender();
    UI.toast('开始专注 ' + focus.min + ' 分钟 · 这段时间别碰手机', 2600);
  }
  function focusReset() {
    focus.running = false;
    focus.active = false;
    clearInterval(focus.timer);
    focus.timer = null;
    focus.left = focus.total;
    focusRender();
  }
  function chime() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      const ac = new AC();
      [880, 1108.73, 1318.51].forEach(function (hz, i) {
        const o = ac.createOscillator(), g = ac.createGain();
        const at = ac.currentTime + i * 0.17;
        o.type = 'sine';
        o.frequency.value = hz;
        g.gain.setValueAtTime(0.0001, at);
        g.gain.exponentialRampToValueAtTime(0.16, at + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, at + 0.42);
        o.connect(g); g.connect(ac.destination);
        o.start(at); o.stop(at + 0.46);
      });
      setTimeout(function () { try { ac.close(); } catch (_) { } }, 1600);
    } catch (_) { }
  }
  function focusFinish() {
    focus.running = false;
    focus.active = false;
    clearInterval(focus.timer);
    focus.timer = null;
    const st = focusLoad();
    st.minutes += focus.min;
    st.rounds += 1;
    focusSave(st);
    chime();
    UI.toast('专注完成：' + focus.min + ' 分钟。起来走两步，喝水', 4200);
    focus.left = focus.total;
    focusRender();
  }
  UI._focus = focus;

  /* ---------------- 图章 ---------------- */
  const STAMPS = ['✓', '✎', '！', '？', '①', '②', '③', '💡', '🔥', '❤', '📌', '🎯',
    '✅', '❌', '🔖', '📚', '🧠', '⏱', '🎵', '⭐', '✂', '☑', '★', '☆'];

  function stampImage(ch) {
    const cv = document.createElement('canvas');
    cv.width = cv.height = 128;
    const c = cv.getContext('2d');
    c.clearRect(0, 0, 128, 128);
    c.font = '96px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",system-ui,sans-serif';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillStyle = '#20242C';
    c.fillText(ch, 64, 68);
    return cv.toDataURL('image/png');
  }
  function insertStamp(ch) {
    if (!IB.shapes || !IB.shapes.addImage) return;
    const R = IB.render;
    const pt = R.screenToDoc(R.cssW / 2, R.cssH / 2);
    IB.shapes.addImage(IB.doc.pageIndex, pt.x, pt.y, stampImage(ch), 120, 120);
    UI.toast('盖章了，拖着就能挪位置', 1800);
  }
  UI._insertStamp = insertStamp;

  function initStamps() {
    const box = $('#stampGrid');
    if (!box) return;
    box.innerHTML = '';
    STAMPS.forEach(function (ch) {
      const b = document.createElement('button');
      b.className = 'stamp';
      b.textContent = ch;
      b.title = '盖一个「' + ch + '」';
      b.addEventListener('click', function () { insertStamp(ch); });
      box.appendChild(b);
    });
  }

  /* ---------------- 我的颜色 ---------------- */
  const COLORS_KEY = 'inkboard.colors';
  function colorsLoad() {
    try { const a = JSON.parse(localStorage.getItem(COLORS_KEY) || '[]'); return Array.isArray(a) ? a : []; } catch (_) { return []; }
  }
  function colorsSave(a) {
    try { localStorage.setItem(COLORS_KEY, JSON.stringify(a.slice(0, 18))); } catch (_) { }
  }
  function currentColor() {
    return paletteFor(IB.tools.effectiveTool());
  }
  function renderMyColors() {
    const box = $('#myColors');
    if (!box) return;
    if (!IB.doc.doc) return;   /* 还没建好笔记就先不渲染，别把后面的初始化全带崩 */
    const arr = colorsLoad();
    box.innerHTML = '';
    const cur = String(currentColor() || '').toUpperCase();
    arr.forEach(function (c) {
      const b = document.createElement('button');
      b.className = 'my-color' + (String(c).toUpperCase() === cur ? ' on' : '');
      b.style.background = c;
      b.title = c + '（右键删除）';
      b.addEventListener('click', function () { setColor(c); renderMyColors(); });
      b.addEventListener('contextmenu', function (e) {
        e.preventDefault();
        colorsSave(colorsLoad().filter(function (x) { return x !== c; }));
        renderMyColors();
        UI.toast('删掉了这个颜色', 1500);
      });
      box.appendChild(b);
    });
    const hint = $('#myColorsHint');
    if (hint) hint.style.display = arr.length ? 'none' : '';
  }
  function addMyColor() {
    const c = String(currentColor() || '').trim();
    if (!c) return;
    const arr = colorsLoad();
    if (arr.some(function (x) { return String(x).toUpperCase() === c.toUpperCase(); })) {
      UI.toast('这个颜色已经在里面了', 1600);
      return;
    }
    arr.unshift(c);
    colorsSave(arr);
    renderMyColors();
    UI.toast('收好了：' + c, 1600);
  }
  UI._addMyColor = addMyColor;

  function initProUI() {
    if ($('#btnProOpen')) $('#btnProOpen').addEventListener('click', function () { UI.openProCenter(); });
    if ($('#btnProCode')) $('#btnProCode').addEventListener('click', function () { UI.openCodeRedeem(); });
    if ($('#btnSaveColor')) $('#btnSaveColor').addEventListener('click', addMyColor);
    if ($('#btnFocusGo')) $('#btnFocusGo').addEventListener('click', focusStart);
    if ($('#btnFocusReset')) $('#btnFocusReset').addEventListener('click', focusReset);
    if ($('#focusLen')) {
      $('#focusLen').addEventListener('click', function (e) {
        const b = e.target.closest('button');
        if (!b) return;
        $$('#focusLen button').forEach(function (x) { x.classList.toggle('active', x === b); });
        focus.min = Number(b.dataset.min) || 25;
        focus.total = focus.min * 60;
        focusReset();
      });
    }
    if ($('#focusPill')) $('#focusPill').addEventListener('click', function () { focusStart(); });
    /* 换颜色 / 换笔之后，把「我的颜色」里那颗选中态刷新一下 */
    const oldSetColor = setColor;
    void oldSetColor;
    document.addEventListener('click', function (e) {
      if (e.target.closest && (e.target.closest('#swatches') || e.target.closest('#myColors'))) renderMyColors();
    }, true);
    UI.syncPro();
    initStamps();
    renderMyColors();
    renderFocusStat();
    focusRender();
  }
  UI.initPro = initProUI;

  /* ---------------- 试笔板：当场看笔刷在这个压感下多粗多细 ---------------- */
  UI.openPenTest = function () {
    const st = IB.doc.doc.settings;
    openModal('试笔板',
      '<p class="hint" style="margin-top:0">用你平时那支笔在下面写，粗细就是真的粗细——这里走的是和笔记完全同一套笔迹算法。下方数字只作参考：抬笔就看得到这次的最细、最粗和最快。</p>' +
      '<div class="pentest-wrap"><canvas id="penTestCv"></canvas></div>' +
      '<div class="pentest-stats">' +
      '<span>当前笔刷 <b id="ptBrush">—</b></span>' +
      '<span>压感 <b id="ptP">—</b></span>' +
      '<span>设备 <b id="ptDev">—</b></span>' +
      '<span>最细 / 最粗 <b id="ptW">—</b></span>' +
      '<span>笔速峰值 <b id="ptV">—</b></span>' +
      '</div>' +
      '<div class="row-btns"><button class="ghost-btn" id="ptClear">擦掉重写</button>' +
      '<button class="ghost-btn primary" id="ptDone">完成</button></div>');

    const cv = $('#penTestCv');
    if (!cv) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const boxW = cv.parentNode.clientWidth || 560;
    const boxH = 260;
    cv.width = Math.round(boxW * dpr);
    cv.height = Math.round(boxH * dpr);
    cv.style.width = boxW + 'px';
    cv.style.height = boxH + 'px';
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const bm = BRUSH_META.filter(function (m) { return m.id === st.brush; })[0];
    const brushName = (bm && (bm.name || bm.title || bm.label)) || st.brush;
    if ($('#ptBrush')) $('#ptBrush').textContent = brushName;

    const done = [];          // 已完成的笔划
    let cur = null, raf = 0, peakV = 0, pMin = 1, pMax = 0, devType = '—';

    function paintBase() {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, boxW, boxH);
      ctx.fillStyle = '#FFFDF7';
      ctx.fillRect(0, 0, boxW, boxH);
      ctx.strokeStyle = '#E9E2D4';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let y = 46; y < boxH; y += 46) { ctx.moveTo(0, y + 0.5); ctx.lineTo(boxW, y + 0.5); }
      ctx.stroke();
    }
    function drawStroke(sh) {
      if (!sh.points.length) return;
      ctx.save();
      ctx.globalAlpha = sh.brush === 'highlighter' ? 0.32 : 1;
      ctx.fillStyle = sh.color || '#20242C';
      try { ctx.fill(IB.ink.getPath(sh)); } catch (_) { }
      ctx.restore();
    }
    function repaint() {
      paintBase();
      done.forEach(drawStroke);
      if (cur) drawStroke(cur);
    }
    function schedule() {
      if (raf) return;
      raf = requestAnimationFrame(function () { raf = 0; repaint(); });
    }
    function stats() {
      if ($('#ptP')) $('#ptP').textContent = pMax ? (pMin.toFixed(2) + ' – ' + pMax.toFixed(2)) : '—';
      if ($('#ptDev')) {
        /* 设备类型是压感问题的第一现场：报 mouse 却带 0~1 压力，
           说明驱动把笔伪装成鼠标了——以前这种情况整条笔迹会被抹成等宽。 */
        $('#ptDev').textContent = devType + (cur && cur.pen === false ? '（压力不参与）' : '');
      }
      if ($('#ptV')) $('#ptV').textContent = peakV ? Math.round(peakV) + ' px/s' : '—';
      if ($('#ptW')) {
        const ws = [];
        done.concat(cur ? [cur] : []).forEach(function (sh) {
          for (let i = 0; i < sh.points.length; i += 3) ws.push(IB.ink.widthAt(sh, sh.points[i].p, i, sh.points));
        });
        $('#ptW').textContent = ws.length ? (Math.min.apply(null, ws).toFixed(1) + ' / ' + Math.max.apply(null, ws).toFixed(1) + ' px') : '—';
      }
    }
    const local = function (e) {
      const r = cv.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    let last = null;
    cv.addEventListener('pointerdown', function (e) {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      e.preventDefault();
      cv.setPointerCapture && cv.setPointerCapture(e.pointerId);
      const p = local(e);
      last = { x: p.x, y: p.y, t: performance.now() };
      cur = {
        brush: st.brush, color: st.color, size: (st.sizes && st.sizes[st.brush]) || 5,
        /* 试笔板上也要打这个标记：它和笔记走同一套宽度算法，
           不打标记就永远是「等粗」，看起来像压感没生效。 */
        pen: !!(IB.tools.hasRealPressure && IB.tools.hasRealPressure(e)),
        points: [{ x: p.x, y: p.y, p: e.pressure || 0.5, t: 0 }]
      };
      devType = String(e.pointerType || '未知');
      peakV = 0; pMin = 1; pMax = 0;
      schedule();
    });
    cv.addEventListener('pointermove', function (e) {
      if (!cur) return;
      e.preventDefault();
      const p = local(e);
      const now = performance.now();
      const dt = Math.max(1, now - (last ? last.t : now));
      const dist = last ? Math.hypot(p.x - last.x, p.y - last.y) : 0;
      const v = dist / dt * 1000;
      if (v > peakV) peakV = v;
      const pr = e.pressure || 0.5;
      if (pr < pMin) pMin = pr;
      if (pr > pMax) pMax = pr;
      last = { x: p.x, y: p.y, t: now };
      cur.points.push({ x: p.x, y: p.y, p: pr, t: Math.round(now) });
      IB.ink.invalidate(cur);
      schedule();
      stats();
    });
    const end = function () {
      if (!cur) return;
      if (cur.points.length > 1) done.push(cur);
      cur = null;
      last = null;
      repaint();
      stats();
    };
    cv.addEventListener('pointerup', end);
    cv.addEventListener('pointercancel', end);
    cv.addEventListener('pointerleave', function () { if (cur) end(); });
    if ($('#ptClear')) $('#ptClear').onclick = function () { done.length = 0; cur = null; peakV = 0; pMin = 1; pMax = 0; repaint(); stats(); };
    if ($('#ptDone')) $('#ptDone').onclick = function () { closeModal(); };
    paintBase();
    stats();
  };

  /* ---------------- 导出 Markdown（只导文字，方便丢进 Obsidian） ---------------- */
  function docMarkdown() {
    const doc = IB.doc.doc;
    const out = ['# ' + doc.title, '', '_' + doc.pages.length + ' 页 · 导出于 ' + new Date().toLocaleDateString('zh-CN') + '_', ''];
    doc.pages.forEach(function (p, i) {
      out.push('## 第 ' + (i + 1) + ' 页' + (p.title ? ' · ' + p.title : ''));
      out.push('');
      const items = [];
      Object.keys(p.texts || {}).forEach(function (k) {
        (p.texts[k] || []).forEach(function (t) { if (t && t.text) items.push({ y: t.y || 0, x: t.x || 0, text: String(t.text) }); });
      });
      (p.shapes || []).forEach(function (sh) {
        if (sh.kind === 'note' && sh.text) items.push({ y: sh.y || 0, x: sh.x || 0, text: '> ' + String(sh.text) });
      });
      (p.minds || []).forEach(function (md) {
        if (md.textRoot && md.textRoot.text) items.push({ y: md.y || 0, x: md.x || 0, text: '- ' + String(md.textRoot.text) });
      });
      items.sort(function (a, b) { return (a.y - b.y) || (a.x - b.x); });
      if (!items.length) out.push('_（这一页只有手写或图形）_');
      items.forEach(function (it) { out.push(it.text.trim(), ''); });
      out.push('');
    });
    return out.join('\n');
  }
  UI._docMarkdown = docMarkdown;

  async function exportMarkdown(base) {
    const text = docMarkdown();
    const res = await IB.storage.exportFile(text, base + '.md');
    if (res && res.canceled) { UI.toast('已取消'); return; }
    UI.toast('Markdown 导出好了，' + (text.length / 1024).toFixed(1) + ' KB 纯文字', 3600);
  }
  UI.exportMarkdown = exportMarkdown;

  /* 纯文本：同一份内容，只是不带 # 标记 */
  function docPlain() {
    return docMarkdown().split('\n').map(function (l) { return l.replace(/^#{1,6}\s*/, '').replace(/^_|_$/g, ''); }).join('\n');
  }
  UI._docPlain = docPlain;
  async function exportPlain(base) {
    const text = docPlain();
    const res = await IB.storage.exportFile(text, base + '.txt');
    if (res && res.canceled) { UI.toast('已取消'); return; }
    UI.toast('纯文本导出好了', 3000);
  }

  function initPenTest() {
    if ($('#btnPenTest')) $('#btnPenTest').addEventListener('click', function () { UI.openPenTest(); });
    if ($('#btnExportMd')) $('#btnExportMd').addEventListener('click', function () {
      exportMarkdown(IB.doc.doc.title || 'InkBoard 笔记');
    });
  }

  initUpdateUI();
  initProUI();
  initPenTest();
  initThumbSize();
  renderDocStats();
  setInterval(renderDocStats, 1500);

})(window.IB);