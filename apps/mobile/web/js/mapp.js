/* InkBoard Mobile - mapp.js
 * 手机端启动与界面：笔记本、页面、笔、纸张、同步、文字。
 * 复用桌面端同一套 doc/render/ink，所以笔记文件格式、渲染结果与电脑完全一致。
 */
(function (IB) {
  'use strict';
  const M = (IB.mui = {});
  let booted = false;

  const $ = function (sel) { return document.querySelector(sel); };
  const $$ = function (sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); };

  const COLORS = ['#22252C', '#C4443B', '#2563C9', '#1F8A5B', '#B4761F', '#6B4BC4'];
  const BRUSHES = [
    { id: 'pen', name: '钢笔' },
    { id: 'fineliner', name: '针管' },
    { id: 'pencil', name: '铅笔' },
    { id: 'brushpen', name: '毛笔' },
    { id: 'marker', name: '马克' },
    { id: 'highlighter', name: '荧光' }
  ];

  let toastTimer = null;
  M.toast = function (msg, ms) {
    const el = $('#toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, ms || 2000);
  };

  function openSheet(id) {
    // 「更多」里的学习卡说明行要按当前卡片数重算，不然永远停在上次启动时的数字
    if (id === 'moreSheet' && typeof syncStudyNote === 'function') syncStudyNote();
    $$('.sheet').forEach(function (s) { if (s.id !== id) s.classList.remove('open'); });
    const el = document.getElementById(id);
    if (el) el.classList.add('open');
    const mask = document.getElementById('sheetMask');
    if (mask) mask.classList.add('open');
  }
  function closeSheets() {
    $$('.sheet').forEach(function (s) { s.classList.remove('open'); });
    const mask = document.getElementById('sheetMask');
    if (mask) mask.classList.remove('open');
  }
  // 点遮罩、或者往下拖抽屉，都算关（手机上这两个动作是本能）
  const maskEl = document.getElementById('sheetMask');
  if (maskEl) maskEl.addEventListener('click', closeSheets);
  M.openSheet = openSheet;
  M.closeSheets = closeSheets;

  /* ---------------- 顶栏 ---------------- */
  function paintChrome() {
    const d = IB.doc.doc;
    if (!d) return;
    $('#docTitle').textContent = d.title || '未命名笔记';
    const state = IB.doc.dirty ? '保存中…' : '已保存';
    if (M.mode === 'note') {
      const ta = $('#noteInput');
      const n = ta ? countChars(ta.value) : 0;
      $('#docSub').textContent = '第 ' + (IB.doc.pageIndex + 1) + ' / ' + d.pages.length + ' 页 · ' + n + ' 字 · ' + state;
      paintNoteChrome();
    } else {
      $('#docSub').textContent = (IB.doc.pageIndex + 1) + ' / ' + d.pages.length + ' 页 · ' + state;
    }
    const dot = $('#syncDot');
    const c = IB.msync.cfg();
    dot.className = 'dot' + (c.enabled ? (c.lastAt ? ' ok' : '') : '');
    const s = IB.doc.doc.settings;
    $('#penDot').style.background = s.color || '#22252C';
  }
  M.paintChrome = paintChrome;

  function paintSyncNote(msg, bad) {
    const el = $('#syncNote');
    if (el && msg) el.textContent = msg;
    const s = $('#sNote');
    if (s && msg) { s.textContent = msg; s.style.color = bad ? '#FF9C9C' : '#6F7789'; }
    paintChrome();
  }

  /* 「学习卡」那一行的说明：顺手报一下今天到期多少张，不用点进去才知道 */
  function syncStudyNote() {
    const el = $('#studyNote');
    if (!el || !IB.study) return;
    let n = 0, total = 0;
    IB.study.decks().forEach(function (d) { n += IB.study.dueCount(d); total += d.cards.length; });
    el.textContent = total
      ? ('共 ' + total + ' 张卡，今天到期 ' + n + ' 张。卡片在电脑上做（套索圈住 → 「卡片」），手机上背。')
      : '卡片在电脑上做（套索圈住 → 工具条「卡片」），手机上背：只有到期的卡会出来。';
  }
  IB.mui = IB.mui || {};
  IB.mui.syncStudyNote = syncStudyNote;

  /* ---------------- 更多面板 ---------------- */
  function buildBrushRow() {
    const box = $('#brushRow');
    box.innerHTML = '';
    BRUSHES.forEach(function (b) {
      const btn = document.createElement('button');
      btn.className = 'br' + (IB.doc.doc.settings.brush === b.id ? ' on' : '');
      btn.textContent = b.name;
      btn.onclick = function () {
        IB.doc.setSetting('brush', b.id);
        IB.tools.setTool(b.id);
        syncDock();
        buildBrushRow();
        // 换了笔，粗细滑块显示这支笔的尺寸
        const size = IB.doc.doc.settings.sizes[b.id] || 4;
        $('#sizeRange').value = size;
        $('#sizeVal').textContent = size;
        IB.mui.toast('已换成' + b.name);
      };
      box.appendChild(btn);
    });
  }

  function buildSwatches() {
    const box = $('#swatchRow');
    box.innerHTML = '';
    const cur = IB.doc.doc.settings.color;
    COLORS.forEach(function (c) {
      const s = document.createElement('button');
      s.className = 'sw' + (c.toLowerCase() === String(cur).toLowerCase() ? ' on' : '');
      s.style.background = c;
      s.onclick = function () {
        IB.doc.setSetting('color', c);
        buildSwatches();
        paintChrome();
      };
      box.appendChild(s);
    });
  }

  function syncTplRow() {
    const tpl = IB.doc.doc.pages[IB.doc.pageIndex].template || 'blank';
    $$('#tplRow .tpl').forEach(function (b) { b.classList.toggle('on', b.dataset.tpl === tpl); });
  }
  M.syncTplRow = syncTplRow;

  function syncDock() {
    const t = IB.tools.tool;
    $$('.dk[data-tool]').forEach(function (b) { b.classList.toggle('on', b.dataset.tool === t); });
    $('#btnUndo').disabled = !IB.doc.history.canUndo();
  }

  /* ---------------- 笔记本 ---------------- */
  /* 本子的自定义顺序：和桌面共用同一个 key，同一台机器上两边排法一致 */
  const BKEY = 'inkboard.bookOrder.v1';
  function bOrder() {
    try { return JSON.parse(localStorage.getItem(BKEY)) || []; } catch (_) { return []; }
  }
  function bSave(list) {
    try { localStorage.setItem(BKEY, JSON.stringify(list || [])); } catch (_) { }
  }
  function bApply(list) {
    const o = bOrder();
    if (!o.length) return list;
    const at = new Map();
    o.forEach(function (id, i) { at.set(id, i); });
    return list.slice().sort(function (a, b) {
      return (at.has(a.id) ? at.get(a.id) : 1e9) - (at.has(b.id) ? at.get(b.id) : 1e9);
    });
  }

  /* 手机上的拖动排序：长按 0.38 秒才「拿起来」，
     这样上下滑列表不会误触，拿起来之后再上下挪位置。 */
  function bindBookSort(box) {
    if (box.__sorted) return;
    box.__sorted = true;
    const SEL = '.bk';
    let el = null, from = -1, timer = null, active = false, sy = 0, sx = 0, at = -1, ptr = null;

    function rows() {
      return Array.prototype.slice.call(box.querySelectorAll(SEL));
    }
    function clear() {
      rows().forEach(function (r) { r.classList.remove('drop-before', 'drop-after'); });
    }
    function stop() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (el) el.classList.remove('dragging');
      box.classList.remove('sorting');
      clear();
      el = null; from = -1; active = false; at = -1; ptr = null;
    }
    box.addEventListener('pointerdown', function (e) {
      const r = e.target.closest && e.target.closest(SEL);
      if (!r || e.target.closest('.bk-del')) return;
      const i = rows().indexOf(r);
      if (i < 0) return;
      el = r; from = i; sy = e.clientY; sx = e.clientX; ptr = e.pointerId; active = false;
      timer = setTimeout(function () {
        timer = null;
        active = true;
        el.classList.add('dragging');
        box.classList.add('sorting');
        if (navigator.vibrate) navigator.vibrate(12);
      }, 380);
    }, { passive: true });

    box.addEventListener('pointermove', function (e) {
      if (!el || (ptr != null && e.pointerId !== ptr)) return;
      if (!active) {
        /* 长按还没生效就先滑了：当作用户是在滚列表，放弃这次 */
        if (Math.abs(e.clientY - sy) > 10 || Math.abs(e.clientX - sx) > 10) {
          if (timer) { clearTimeout(timer); timer = null; }
          el = null; from = -1;
        }
        return;
      }
      if (e.cancelable) e.preventDefault();
      clear();
      const list = rows();
      at = list.length;
      for (let i = 0; i < list.length; i++) {
        const r = list[i].getBoundingClientRect();
        if (e.clientY < r.top + r.height / 2) {
          at = i;
          if (list[i] !== el) list[i].classList.add('drop-before');
          break;
        }
      }
      if (at === list.length && list.length && list[list.length - 1] !== el) {
        list[list.length - 1].classList.add('drop-after');
      }
      /* 拖到列表上下边缘自动滚 */
      const br = box.getBoundingClientRect();
      if (e.clientY < br.top + 44) box.scrollTop -= 12;
      else if (e.clientY > br.bottom - 44) box.scrollTop += 12;
    }, { passive: false });

    window.addEventListener('pointerup', function () {
      if (!el) return;
      const wasActive = active, f = from, to = at;
      const ids = rows().map(function (r) { return r.dataset.book; });
      stop();
      if (!wasActive || to < 0) return;
      let dest = to > f ? to - 1 : to;
      if (dest === f) return;
      const next = ids.slice();
      const moved = next.splice(f, 1)[0];
      if (!moved) return;
      next.splice(dest, 0, moved);
      bSave(next);
      renderBooks();
      M.toast('顺序已更新');
    });
    window.addEventListener('pointercancel', stop);
  }

  async function renderBooks() {
    const box = $('#bookList');
    bindBookSort(box);
    const list = bApply(await IB.storage.list());
    box.innerHTML = '';
    if (!list.length) {
      box.innerHTML = '<div class="note" style="padding:8px 2px">还没有笔记本，点右上「+ 新建」。</div>';
      return;
    }
    list.forEach(function (b) {
      const row = document.createElement('div');
      row.className = 'bk' + (b.id === IB.doc.doc.id ? ' on' : '');
      row.dataset.book = b.id;
      const when = b.updatedAt ? new Date(b.updatedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
      row.innerHTML = '<div class="bk-main"><div class="bk-name"></div>' +
        '<div class="bk-meta">' + (b.pages || 0) + ' 页 · ' + when + '</div></div>' +
        '<button class="bk-del" aria-label="删除"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>';
      row.querySelector('.bk-name').textContent = b.title || '未命名笔记';
      row.onclick = async function (e) {
        if (e.target.closest('.bk-del')) {
          const cur = b.id === IB.doc.doc.id;
          /* 删之前先告诉云同步「这本是删了」，否则下一轮同步会把远端那份搬回来 */
          if (IB.msync && IB.msync.tombAdd) IB.msync.tombAdd(b.id);
          /* 删的正好是眼前这本：先让它「死」掉，避免紧接着切本时 saveNow 把它写回 */
          if (cur && IB.doc.markGone) IB.doc.markGone();
          await IB.storage.remove(b.id);
          try {
            if (localStorage.getItem('inkboard.lastId') === b.id) localStorage.removeItem('inkboard.lastId');
          } catch (_) { }
          if (cur) {
            const rest = await IB.storage.list();
            if (rest && rest.length) await openBook(rest[0].id);
            else { closeSheets(); setMode('note'); IB.doc.create({ title: '未命名笔记' }); await IB.doc.saveNow('create'); loadNote(); }
          }
          renderBooks();
          M.toast('已删除');
          return;
        }
        if (b.id === IB.doc.doc.id) { closeSheets(); return; }
        await openBook(b.id);
      };
      box.appendChild(row);
    });
  }

  async function openBook(id) {
    try {
      /* 走之前把这一本「停在哪」写进它自己的存档 */
      IB.doc.rememberView();
      await IB.doc.saveNow('switch');
      const data = await IB.storage.load(id);
      if (!data || !data.pages) { M.toast('这本读不出来'); return; }
      IB.doc.hydrate(data);
      localStorage.setItem('inkboard.lastId', id);
      restoreWhereYouLeft();
      closeSheets();
      if (M.mode === 'note') {
        editing = null;
        loadNote();
        setTimeout(function () { restoreScroll(); }, 140);
      }
      paintChrome();
      syncTplRow();
      M.toast('已打开「' + (data.title || '未命名') + '」');
    } catch (e) {
      M.toast('打开失败：' + e.message, 3200);
    }
  }

  async function newBook() {
    const title = prompt('给这本笔记起个名字', '未命名笔记');
    if (title === null) return;
    if (IB.doc.dirty) await IB.doc.saveNow('new');
    const d = IB.doc.create({ title: title || '未命名笔记' });
    await IB.doc.saveNow('create');
    IB.render.layout();
    IB.render.fitPage(0);
    IB.tools.refreshPageY();
    localStorage.setItem('inkboard.lastId', d.id);
    closeSheets();
    if (M.mode === 'note') { editing = null; loadNote(); }
    paintChrome();
    M.toast('新建好了，开始写吧');
  }

  /* ---------------- 文字 ---------------- */
  let textAnchor = null;
  function openTextAt(pt) {
    textAnchor = IB.render.screenToDoc(pt.x, pt.y);
    const wrap = $('#textWrap');
    wrap.classList.add('open');
    const ta = $('#textInput');
    ta.value = '';
    setTimeout(function () { ta.focus(); }, 60);
  }
  function commitText() {
    const ta = $('#textInput');
    const v = ta.value.trim();
    $('#textWrap').classList.remove('open');
    ta.blur();
    if (!v || !textAnchor) { textAnchor = null; return; }
    const s = IB.doc.doc.settings;
    const size = Math.max(14, (s.sizes && s.sizes.text) || 30);
    const rect = IB.render.pageRects[IB.doc.pageIndex];
    const t = {
      id: IB.util.uid('tx'),
      x: textAnchor.x,
      y: textAnchor.y - (rect ? rect.y : 0) - size * 0.5,
      text: v,
      size: size,
      color: s.color || '#22252C',
      font: 'system',
      align: 'left',
      bold: false,
      italic: false
    };
    IB.doc.addText(IB.doc.pageIndex, IB.doc.activeLayerId, t, '插入文字');
    IB.tools.setTool('pen');
    syncDock();
    IB.render.invalidate();
    textAnchor = null;
    M.toast('文字放到纸上了');
  }


  /* ============================================================
     文字笔记（手机端主入口）
     手机上记东西九成是打字：打开就是一张纸，光标位置随便点，
     不用先选工具、不用先点纸面。内容落进桌面端同一套
     page.texts 结构里（一个打标记的文本块），电脑打开就是排好的文字。
     ============================================================ */
  const MODE_KEY = 'inkboard.mmode';
  const FS_KEY = 'inkboard.noteFs';
  M.mode = 'note';
  M.noteFs = 17;

  const NOTE_TAG = true;          // 文本块上的标记，认得出"这段是手机写的整页笔记"
  const NOTE_SIZE = 34;           // 纸上渲染字号（与桌面端正文一档）
  const NOTE_LH = 1.5;

  let editing = null;             // { text, layerId, pageIdx, pending }
  let flushTimer = null;
  let composing = false;

  function paperOf() { return IB.doc.doc.paper || {}; }
  function marginX() { return paperOf().margin || 96; }

  function findNoteBlock(pageIdx) {
    const d = IB.doc.doc;
    const page = d.pages[pageIdx];
    if (!page) return null;
    for (let i = 0; i < d.layers.length; i++) {
      const lid = d.layers[i].id;
      const arr = (page.texts && page.texts[lid]) || [];
      for (let k = 0; k < arr.length; k++) {
        if (arr[k].mnote) return { text: arr[k], layerId: lid, pageIdx: pageIdx, pending: false };
      }
    }
    return null;
  }

  /* 这一页已经有桌面端写的文字（可能好几段）：合并成一篇接着写，
     内容一个都不丢，笔迹和图形一律不动。 */
  function adoptTexts(pageIdx) {
    const d = IB.doc.doc;
    const page = d.pages[pageIdx];
    if (!page) return null;
    const all = [];
    d.layers.forEach(function (L) {
      const arr = (page.texts && page.texts[L.id]) || [];
      arr.forEach(function (t) { if (String(t.text || '').trim()) all.push({ t: t, lid: L.id }); });
    });
    if (!all.length) return null;
    all.sort(function (a, b) { return (a.t.y || 0) - (b.t.y || 0); });
    const first = all[0];
    if (all.length > 1) {
      first.t.text = all.map(function (x) { return String(x.t.text || '').trim(); })
        .filter(function (v) { return v; }).join('\n\n');
      for (let i = 1; i < all.length; i++) {
        try { IB.doc.removeText(pageIdx, all[i].lid, all[i].t, '合并文字'); } catch (_) { }
      }
      M.toast('这一页原有 ' + all.length + ' 段文字，已经并成一篇');
    }
    first.t.mnote = NOTE_TAG;
    first.t.x = marginX();
    first.t.y = marginX();
    first.t.w = Math.max(320, (paperOf().w || 1240) - marginX() * 2);
    first.t.size = NOTE_SIZE;
    first.t.lh = NOTE_LH;
    if (!first.t.font) first.t.font = 'system';
    IB.doc.touch();
    IB.doc.scheduleSave(800);
    try { IB.render.invalidate(); } catch (_) { }
    return { text: first.t, layerId: first.lid, pageIdx: pageIdx, pending: false };
  }

  function blankBlock(pageIdx) {
    const d = IB.doc.doc;
    const t = {
      id: IB.util.uid('tx'),
      mnote: NOTE_TAG,
      x: marginX(), y: marginX(),
      w: Math.max(320, (paperOf().w || 1240) - marginX() * 2),
      text: '',
      size: NOTE_SIZE,
      lh: NOTE_LH,
      color: (d.settings && d.settings.color) || '#22252C',
      font: 'system', align: 'left', bold: false, italic: false
    };
    return { text: t, layerId: d.layers[0].id, pageIdx: pageIdx, pending: true };
  }

  function noteTarget(pageIdx) {
    return findNoteBlock(pageIdx) || adoptTexts(pageIdx) || blankBlock(pageIdx);
  }

  function growPaper(pageIdx, t) {
    const page = IB.doc.doc.pages[pageIdx];
    if (!page) return;
    let lines = 0;
    try { lines = IB.text.lines(t).length; } catch (_) { lines = String(t.text || '').split('\n').length; }
    const lineH = (t.size || NOTE_SIZE) * (t.lh || 1.42);
    let need = Math.round(marginX() * 2 + lines * lineH + 26);
    /* 图片也是这一页的内容：纸必须把最下面那张图包住，否则电脑上会被裁掉 */
    pageImages(page).forEach(function (sh) {
      need = Math.max(need, Math.round(sh.y + sh.h + marginX()));
    });
    const h = Math.max(paperOf().h || 1754, need);
    if (h !== page.h) page.h = h;
  }

  /* ============================ 图片 ============================
     图片就存在 page.shapes 里（和桌面端同一个对象：拖动、缩放、置顶、
     撤销、导出全都自动复用），所以手机上放一张图，电脑上打开就在同一页。
     笔记模式的纸是一个 textarea，塞不进图，所以这一页的图在纸下面
     排成缩略图——只看不改；要看位置、要拖要缩，切到手写模式就是画布上的图。
     选图走 <input type="file">：相册、文件、拍照都从这个口子进来。
     ============================================================ */
  const IMG_KEY = 'inkboard.imgLong';
  const IMG_LONG = 1500;          // 长边上限，超过就缩——省体积，纸上也够看

  function pageImages(page) {
    const arr = (page && page.shapes) || [];
    return arr.filter(function (sh) { return sh && sh.kind === 'image'; });
  }
  M.pageImages = function () { return pageImages(IB.doc.doc.pages[IB.doc.pageIndex]); };

  /* 读一张图：解码 → 缩到长边 1500 → 重编码。
     带透明通道的存 PNG（JPEG 会把透明刷成黑的），其余存 JPEG 0.86。 */
  function readImageFile(file) {
    return new Promise(function (resolve, reject) {
      const fr = new FileReader();
      fr.onerror = function () { reject(new Error('read')); };
      fr.onload = function () {
        const img = new Image();
        img.onerror = function () { reject(new Error('decode')); };
        img.onload = function () {
          const w0 = img.naturalWidth || img.width, h0 = img.naturalHeight || img.height;
          if (!w0 || !h0) { reject(new Error('empty')); return; }
          const k = Math.min(1, IMG_LONG / Math.max(w0, h0));
          const w = Math.max(1, Math.round(w0 * k)), h = Math.max(1, Math.round(h0 * k));
          const cv = document.createElement('canvas');
          cv.width = w; cv.height = h;
          cv.getContext('2d').drawImage(img, 0, 0, w, h);
          const alpha = /png|webp|gif|svg/i.test(String(file.type || ''));
          let src;
          try { src = alpha ? cv.toDataURL('image/png') : cv.toDataURL('image/jpeg', 0.86); }
          catch (_) { src = String(fr.result); }
          resolve({ src: src, w: w, h: h });
        };
        img.src = String(fr.result);
      };
      fr.readAsDataURL(file);
    });
  }

  /* 文字块的下沿（按纸上排版算，不是按手机上的字号） */
  function noteBottom(pageIdx) {
    const ed = findNoteBlock(pageIdx);
    if (!ed || !String(ed.text.text || '').trim()) return marginX();
    /* 用排版出来的真实盒子（软换行、行距都算进去了），不要自己数行数 */
    let bottom = 0;
    try { const b = IB.text.bbox(ed.text); bottom = (b.y || 0) + (b.h || 0); } catch (_) { bottom = 0; }
    if (!bottom) {
      let lines = 1;
      try { lines = IB.text.lines(ed.text).length; } catch (_) { lines = 1; }
      bottom = ed.text.y + lines * (ed.text.size || NOTE_SIZE) * (ed.text.lh || NOTE_LH);
    }
    /* 页面里已有的图也要让开（新图接在最后一张图下面） */
    const page = IB.doc.doc.pages[pageIdx];
    pageImages(page).forEach(function (sh) { bottom = Math.max(bottom, sh.y + sh.h); });
    return bottom;
  }

  /* 只算文字那一块的下沿——图跟着文字走的时候要用它，不能把图算进去，否则自己推自己 */
  function textBottom(pageIdx) {
    const ed = findNoteBlock(pageIdx);
    if (!ed || !String(ed.text.text || '').trim()) return marginX();
    let bottom = 0;
    try { const b = IB.text.bbox(ed.text); bottom = (b.y || 0) + (b.h || 0); } catch (_) { bottom = 0; }
    if (!bottom) bottom = ed.text.y + (ed.text.size || NOTE_SIZE) * (ed.text.lh || NOTE_LH);
    return bottom;
  }

  function insertImages(files) {
    if (!files || !files.length) return Promise.resolve(0);
    const page = IB.doc.doc.pages[IB.doc.pageIndex];
    if (!page) return Promise.resolve(0);
    const p = paperOf();
    const maxW = (p.w || 1240) - marginX() * 2;
    let y = Math.round(noteBottom(IB.doc.pageIndex) + marginX() * 0.75);
    let n = 0;
    const list = Array.prototype.slice.call(files);

    return list.reduce(function (chain, f) {
      return chain.then(function () {
        if (!/^image\//.test(String(f.type || ''))) return null;
        return readImageFile(f).then(function (rec) {
          const k = Math.min(1, maxW / rec.w);
          const w = Math.round(rec.w * k), h = Math.round(rec.h * k);
          const sh = IB.shapes.addImage(IB.doc.pageIndex, marginX() + w / 2, y + h / 2, rec.src, w, h);
          if (sh) { y = sh.y + sh.h + 28; n++; }
        }, function () { return null; });
      });
    }, Promise.resolve()).then(function () {
      if (n) {
        growPaper(IB.doc.pageIndex, findNoteBlock(IB.doc.pageIndex) ? findNoteBlock(IB.doc.pageIndex).text : { text: '', size: NOTE_SIZE, lh: NOTE_LH });
        IB.doc.touch();
        IB.doc.scheduleSave(500);
        try { IB.render.invalidate(); } catch (_) { }
        paintNoteImgs();
        M.toast(n > 1 ? ('放上了 ' + n + ' 张图') : '图片放上去了，切手写能拖能缩', 1800);
      } else {
        M.toast('这张图读不出来，换一张试试');
      }
      return n;
    });
  }
  M.insertImages = insertImages;

  function delImage(sh) {
    const page = IB.doc.doc.pages[IB.doc.pageIndex];
    if (!page) return;
    const i = (page.shapes || []).indexOf(sh);
    if (i < 0) return;
    if (!confirm('删掉这张图？')) return;
    (page.shapes || []).splice(i, 1);
    IB.doc.touch();
    IB.doc.scheduleSave(400);
    try { IB.render.invalidate(); } catch (_) { }
    paintNoteImgs();
    M.toast('删掉了', 1200);
  }

  /* 纸下面的缩略图区：这一页有几张图就排几格，点 × 删掉 */
  /* ---------- 笔记模式里的 PDF 页预览 ----------
     桌面端导入的 PDF 在文档里只存「原始 PDF + 页号」，分页模式下挂在 page.bg，
     画布模式下挂在图片 shape 的 sh.pdf/sh.n。笔记模式是 DOM 打字界面，
     原本完全看不到这些内容——打开就是白纸。这里按需渲染当前页贴上去。
     渲染走 IB.pdf.renderNow（同一套 LRU 缓存），再缩成 JPEG 数据 URL 缓存几张，
     翻页来回不会反复光栅化。 */
  const PDFPREV = { key: '', url: '', seq: 0 };
  function curPdfRef() {
    const doc = IB.doc.doc;
    if (!doc) return null;
    const page = doc.pages[IB.doc.pageIndex];
    if (!page) return null;
    const bg = page.bg;
    if (bg && bg.type === 'pdfpage' && bg.pdf) return { pdf: bg.pdf, n: bg.n || 0 };
    /* 画布模式：一页画布上可能贴了整本 PDF，取最靠上的那一张做代表 */
    let best = null;
    (page.shapes || []).forEach(function (sh) {
      if (!sh || !sh.pdf) return;
      if (!best || (sh.y || 0) < (best.y || 0)) best = sh;
    });
    return best ? { pdf: best.pdf, n: best.n || 0 } : null;
  }

  function paintNotePdf() {
    const box = $('#notePdf'), img = $('#notePdfImg');
    if (!box || !img) return;
    if (M.mode !== 'note') { box.hidden = true; return; }
    const ref = curPdfRef();
    if (!ref || !IB.pdf) { box.hidden = true; return; }
    const paperEl = $('#notePaper');
    box.hidden = false;
    if (paperEl) paperEl.classList.add('has-pdf');
    const key = ref.pdf + ':' + ref.n;
    if (PDFPREV.key === key && PDFPREV.url) { img.src = PDFPREV.url; return; }
    /* 换页了：先上骨架，别让纸突然抽高又抽低 */
    PDFPREV.key = key;
    PDFPREV.url = '';
    img.removeAttribute('src');
    img.classList.add('np-skel');
    const seq = ++PDFPREV.seq;
    IB.pdf.renderNow(ref.pdf, ref.n, 1200).then(function (cv) {
      if (seq !== PDFPREV.seq) return;
      const url = cv.toDataURL('image/jpeg', 0.84);
      PDFPREV.url = url;
      img.src = url;
      img.classList.remove('np-skel');
      growEditor();
    }).catch(function () {
      if (seq !== PDFPREV.seq) return;
      img.classList.remove('np-skel');
      box.hidden = true;
      if (paperEl) paperEl.classList.remove('has-pdf');
    });
  }
  M.paintNotePdf = paintNotePdf;

  function paintNoteImgs() {
    const box = $('#noteImgs');
    if (!box) return;
    if (M.mode !== 'note') {
      box.hidden = true;
      const vb0 = $('#noteVids'); if (vb0) vb0.hidden = true;
      const pb0 = $('#notePdf'); if (pb0) pb0.hidden = true;
      return;
    }
    /* 视频缩略图和图片缩略图是同一块区域里的两行，一起刷才不会一前一后 */
    paintNoteVideos();
    const imgs = M.pageImages();
    const paperEl = $('#notePaper');
    const has = imgs.length > 0;
    if (paperEl) {
      paperEl.classList.toggle('has-img', has);
      paperEl.style.minHeight = has ? '0px' : '';
    }
    const taEl = $('#noteInput');
    if (taEl) {
      taEl.style.minHeight = has ? '0px' : '';
      /* 之前按视口撑出来的固定高度要重算，否则纸还是那么长 */
      growEditor();
    }
    if (!imgs.length) { box.hidden = true; box.innerHTML = ''; return; }
    box.hidden = false;
    box.className = 'note-imgs' + (imgs.length === 1 ? ' one' : '');
    box.innerHTML = '';
    imgs.forEach(function (sh, i) {
      const d = document.createElement('div');
      d.className = 'ni';
      const im = document.createElement('img');
      im.src = sh.src;
      im.alt = '第 ' + (i + 1) + ' 张图';
      im.loading = 'lazy';
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'ni-x';
      x.setAttribute('aria-label', '删掉这张图');
      x.textContent = '×';
      x.addEventListener('click', function (e) { e.stopPropagation(); delImage(sh); });
      const n = document.createElement('span');
      n.className = 'ni-n';
      n.textContent = '图 ' + (i + 1);
      d.appendChild(im); d.appendChild(n); d.appendChild(x);
      box.appendChild(d);
    });
  }
  M.paintNoteImgs = paintNoteImgs;

  /* 读一个 PDF 文件 → 建页 → 落到文档里。
     进度用 toolbar 上的「已保存」位顺手报，不额外开进度条。 */
  function importPdfFile(file) {
    if (!IB.pdf) { M.toast('这个包没带上 PDF 组件'); return Promise.resolve(); }
    const st = $('#noteState');
    function say(t) { if (st) st.textContent = t; }
    return file.arrayBuffer().then(function (buf) {
      const bytes = new Uint8Array(buf);
      say('读取 PDF…');
      return IB.pdf.open(bytes, function (done, total) { say('读取 ' + done + '/' + total + ' 页'); },
        { name: file.name || '文档.pdf', b64: '' });
    }).then(function (pages) {
      if (!pages || !pages.length) throw new Error('empty');
      IB.pdf.attach(pages.pack);
      const n0 = IB.doc.doc.pages.length;
      /* 当前页是空白页就替换掉，别让新笔记一开头多一张空纸 */
      const cur = IB.doc.doc.pages[IB.doc.pageIndex];
      const blank = cur && !(cur.shapes || []).length && !(cur.text && String(cur.text.text || '').trim()) &&
        !(cur.bg && cur.bg.type === 'pdfpage');
      IB.pdf.applyToDoc(pages, blank ? 'replace' : 'append');
      M.toast('已导入 ' + pages.length + ' 页');
      say('已保存');
      /* applyToDoc 里已经 touch + saveNow + 记了一条撤销，这里只负责把界面刷对 */
      if (M.mode === 'note') { IB.doc.pageIndex = Math.min(IB.doc.pageIndex, IB.doc.doc.pages.length - 1); loadNote(); }
      else { try { IB.render.layout(); IB.render.fitPage(IB.doc.pageIndex); IB.render.invalidate(); } catch (_) { } }
      return null;
    }).catch(function (e) {
      say('已保存');
      M.toast('这个 PDF 读不了：' + ((e && e.message) || '格式不支持'), 2600);
    });
  }
  M.importPdfFile = importPdfFile;

  function pickImages() {
    const vb = $('#btnVideoPick');
    if (vb) vb.addEventListener('click', function () { closeSheets(); pickVideo(); });

    const inp = $('#imgPick');
    if (!inp) return;
    inp.value = '';
    inp.click();
  }

  function growEditor() {
    const ta = $('#noteInput');
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.max(ta.scrollHeight, 44) + 'px';
  }

  function countChars(s) {
    return String(s || '').replace(/\s+/g, '').length;
  }

  function paintNoteChrome() {
    const ta = $('#noteInput');
    if (!ta) return;
    const n = IB.doc.doc.pages.length;
    const w = $('#noteWords'), pg = $('#notePage'), st = $('#noteState');
    if (w) w.textContent = countChars(ta.value) + ' 字';
    if (pg) pg.textContent = '第 ' + (IB.doc.pageIndex + 1) + ' / ' + n + ' 页';
    if (st) st.textContent = IB.doc.dirty ? '保存中…' : '已保存';
  }

  function flushNote() {
    if (!editing) return;
    clearTimeout(flushTimer);
    const ta = $('#noteInput');
    const v = ta ? ta.value : '';
    const ed = editing;
    const t = ed.text;
    if (t.text === v) { growPaper(ed.pageIdx, t); return; }
    if (ed.pending && !v.trim()) return;      // 还空着就先不落库，免得纸上多一个空块
    t.text = v;
    if (ed.pending) {
      IB.doc.addText(ed.pageIdx, ed.layerId, t, '写入笔记');
      ed.pending = false;
    }
    growPaper(ed.pageIdx, t);
    reflowImages(ed.pageIdx, t);
    IB.doc.touch();
    IB.doc.scheduleSave(1000);
    try { IB.render.invalidate(); } catch (_) { }
    paintNoteChrome();
  }

  /* 文字长长了，底下的图往下让——只往下推，绝不把你在手写模式摆好的图往上挪 */
  function reflowImages(pageIdx, t) {
    const page = IB.doc.doc.pages[pageIdx];
    const imgs = pageImages(page);
    if (!imgs.length) return;
    let floor = Math.round(textBottom(pageIdx) + marginX() * 0.75);
    let moved = false;
    imgs.forEach(function (sh) {
      if (sh.y < floor) { sh.y = floor; moved = true; }
      floor = sh.y + sh.h + 28;
    });
    if (moved) growPaper(pageIdx, t);
  }

  /* 「上次停在哪」：页码跟着笔记存档走（IB.doc.settings.lastView），
     页内滚动位置按 笔记+页码 存在 localStorage。手机上滑了半屏就退出，
     下次进来还是那一行，不用再往下拖一遍。 */
  const SCROLL_KEY = 'inkboard.nscroll.';
  function scrollKey() {
    return SCROLL_KEY + (IB.doc.doc ? IB.doc.doc.id : 'x') + '.' + (IB.doc.pageIndex || 0);
  }
  function rememberScroll() {
    if (M.mode !== 'note') return;
    const sc = $('#noteScroll');
    if (!sc) return;
    try { localStorage.setItem(scrollKey(), String(Math.round(sc.scrollTop) || 0)); } catch (_) { }
  }
  function restoreScroll() {
    const sc = $('#noteScroll');
    if (!sc) return;
    let v = 0;
    try { v = parseInt(localStorage.getItem(scrollKey()) || '0', 10) || 0; } catch (_) { }
    const max = Math.max(0, sc.scrollHeight - sc.clientHeight);
    sc.scrollTop = Math.max(0, Math.min(v, max));
  }
  M.rememberScroll = rememberScroll;

  /* 笔记模式记页码 + 滚动，不记画布视角（那是画布模式的东西，混进来会错配） */
  function noteRemember() {
    try {
      IB.doc.rememberView();
      const lv = IB.doc.doc && IB.doc.doc.settings && IB.doc.doc.settings.lastView;
      if (lv && M.mode === 'note') { lv.scale = null; lv.x = null; lv.y = null; }
      rememberScroll();
      IB.doc.scheduleSave(700);
    } catch (_) { }
  }
  M.noteRemember = noteRemember;

  /* 启动 / 换书：先回到上次那页的视角，参数不靠谱就整页显示 */
  function restoreWhereYouLeft() {
    const pv = IB.doc.pendingView;
    IB.doc.pendingView = null;
    IB.render.layout();
    let ok = false;
    if (pv) {
      try { ok = IB.render.restoreView(pv) && IB.render.viewIsSane(); } catch (_) { ok = false; }
    }
    if (!ok) IB.render.fitPage(IB.doc.pageIndex || 0);
    IB.tools.refreshPageY && IB.tools.refreshPageY();
  }
  M.restoreWhereYouLeft = restoreWhereYouLeft;

  function loadNote() {
    flushNote();
    const ed = noteTarget(IB.doc.pageIndex);
    editing = ed;
    const ta = $('#noteInput');
    if (ta) ta.value = String(ed.text.text || '');
    growEditor();
    paintNoteChrome();
    paintNoteImgs();
    paintNotePdf();
  }
  M.loadNote = loadNote;
  M.flushNote = flushNote;

  function keepCaretVisible() {
    const ta = $('#noteInput'), sc = $('#noteScroll');
    if (!ta || !sc) return;
    const r = ta.getBoundingClientRect();
    const kb = document.body.classList.contains('kb');
    const limit = window.innerHeight - (kb ? 10 : 96);
    if (r.bottom > limit) sc.scrollTop += (r.bottom - limit) + 28;
  }

  function setNoteFs(v, quiet) {
    M.noteFs = Math.max(14, Math.min(26, Math.round(v)));
    document.documentElement.style.setProperty('--note-fs', M.noteFs + 'px');
    try { localStorage.setItem(FS_KEY, String(M.noteFs)); } catch (_) { }
    growEditor();
    if (!quiet) M.toast('字号 ' + M.noteFs + 'px', 900);
  }

  function noteGoto(idx, focus) {
    flushNote();
    const n = IB.doc.doc.pages.length;
    if (idx < 0) { M.toast('已经是第一页'); return; }
    if (idx > n - 1) {
      IB.doc.addPage(IB.doc.pageIndex);
      idx = IB.doc.doc.pages.length - 1;
      M.toast('新的一页');
    }
    IB.doc.pageIndex = idx;
    loadNote();
    const sc = $('#noteScroll');
    if (sc) sc.scrollTop = 0;
    if (focus) { const ta = $('#noteInput'); if (ta) setTimeout(function () { ta.focus(); }, 60); }
    paintChrome();
    noteRemember();
  }
  M.noteGoto = noteGoto;

  function setMode(m) {
    if (m !== 'ink') m = 'note';
    M.mode = m;
    document.body.dataset.mode = m;
    try { localStorage.setItem(MODE_KEY, m); } catch (_) { }
    const isNote = m === 'note';
    const dn = $('#dockNote'), di = $('#dockInk');
    if (dn) dn.hidden = !isNote;
    if (di) di.hidden = isNote;
    if (isNote) {
      loadNote();
      paintNoteImgs();
      const sc = $('#noteScroll');
      if (sc) sc.scrollTop = 0;
    } else {
      flushNote();
      editing = null;
      const ta = $('#noteInput');
      if (ta) ta.blur();
      try {
        IB.render.resize();
        IB.render.layout();
        IB.render.fitPage(IB.doc.pageIndex);
        IB.tools.refreshPageY();
        syncDock();
      } catch (_) { }
    }
    paintChrome();
  }
  M.setMode = setMode;

  function bindNote() {
    const ta = $('#noteInput');
    if (!ta) return;

    ta.addEventListener('compositionstart', function () { composing = true; });
    ta.addEventListener('compositionend', function () {
      composing = false;
      growEditor();
      paintNoteChrome();
      clearTimeout(flushTimer);
      flushTimer = setTimeout(flushNote, 500);
    });
    ta.addEventListener('input', function () {
      if (!composing) {
        growEditor();
        paintNoteChrome();
        clearTimeout(flushTimer);
        flushTimer = setTimeout(flushNote, 700);
      }
      requestAnimationFrame(keepCaretVisible);
    });
    ta.addEventListener('blur', function () { flushNote(); });
    ta.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { ta.blur(); }
    });

    if (window.visualViewport) {
      const vv = window.visualViewport;
      const apply = function () {
        const h = Math.round(vv.height || 0);
        if (h > 120) document.documentElement.style.setProperty('--vvh', h + 'px');
        const kb = (window.innerHeight - h) > 140;
        if (kb !== document.body.classList.contains('kb')) {
          document.body.classList.toggle('kb', kb);
          growEditor();
        }
      };
      vv.addEventListener('resize', apply);
      vv.addEventListener('scroll', apply);
      apply();
    }

    /* 插图：三个入口（笔记工具条、手写工具条、更多面板）都走同一个文件选择器 */
    ['#btnImg', '#btnImgInk', '#btnImgPick'].forEach(function (sel) {
      const b = $(sel);
      if (b) b.addEventListener('click', function () { closeSheets(); pickImages(); });
    });
    /* ---------- 导入 PDF（手机端） ----------
       桌面端早就能导入，手机端只能「看同步过来的」，明显断层。
       这里走同一个 IB.pdf.open：整本只留原始字节，翻到哪页才渲染哪页，
       所以 600 页的课本也不会把手机撑爆。 */
    const bp = $('#btnPdfPick');
    const pin = $('#pdfPick');
    if (bp && pin) {
      bp.addEventListener('click', function () { closeSheets(); pin.value = ''; pin.click(); });
      pin.addEventListener('change', function () {
        const f = pin.files && pin.files[0];
        if (!f) return;
        importPdfFile(f).then(function () { pin.value = ''; }, function () { pin.value = ''; });
      });
    }

    const inp = $('#imgPick');
    if (inp) {
      inp.addEventListener('change', function () {
        const files = inp.files;
        if (!files || !files.length) return;
        const wasInk = M.mode === 'ink';
        insertImages(files).then(function (n) {
          inp.value = '';
          /* 在手写模式下插的，图已经在画布上；在笔记模式下插的，
             缩略图出来就够了，不硬把用户拽到别的模式去 */
          if (wasInk) { try { IB.render.layout(); IB.render.fitPage(IB.doc.pageIndex); } catch (_) { } }
          else paintNoteImgs();
        });
      });
    }
  }

  /* ============================ 视频 ============================
     和图片不一样的地方：视频文件不进笔记本。
     一段 30 秒的手机视频几十 MB，base64 之后再塞进存档，光是自动保存那一次
     stringify 就够卡半秒，笔记本也会涨到几百 MB。所以文件收进手机本地仓
     （IndexedDB），笔记本里只留「钥匙 + 首帧海报 + 时长」。
     换设备打开时只会看到一个说明它不是坏了的占位——这是明确的取舍。
     ============================================================ */
  function pageVideos(page) {
    const arr = (page && page.shapes) || [];
    return arr.filter(function (sh) { return sh && sh.kind === 'video'; });
  }
  M.pageVideos = function () { return pageVideos(IB.doc.doc.pages[IB.doc.pageIndex]); };

  function fmtDur(t) {
    t = Number(t) || 0;
    const m = Math.floor(t / 60), sec = Math.floor(t % 60);
    return m + ':' + (sec < 10 ? '0' : '') + sec;
  }

  /* 笔记模式里视频只能缩略图——笔记模式的纸是一个 textarea，塞不进画面。
     点开就是全屏看，倍速单独给一排，因为手机原生的播放器不带你自定义的倍速。 */
  function paintNoteVideos() {
    const box = $('#noteVids');
    if (!box) return;
    if (M.mode !== 'note') { box.hidden = true; return; }
    const list = M.pageVideos();
    if (!list.length) { box.hidden = true; box.innerHTML = ''; return; }
    box.hidden = false;
    box.className = 'note-vids' + (list.length === 1 ? ' one' : '');
    box.innerHTML = '';
    list.forEach(function (sh, i) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'nv';
      b.setAttribute('aria-label', '播放第 ' + (i + 1) + ' 段视频');
      if (sh.poster) {
        const im = document.createElement('img');
        im.src = sh.poster;
        im.alt = '';
        b.appendChild(im);
      }
      const pl = document.createElement('span');
      pl.className = 'nv-play';
      pl.textContent = '▶';
      const t = document.createElement('span');
      t.className = 'nv-t';
      t.textContent = fmtDur(sh.dur);
      b.appendChild(pl); b.appendChild(t);
      b.addEventListener('click', function () { openVideoModal(sh); });
      box.appendChild(b);
    });
  }

  /* 全屏看片：一个覆盖整个屏幕的层，视频 + 一排倍速 + 关闭。
     不用自绘控制条：手机上原生的那套（拖动进度、音量、锁屏画中画）比自己造的稳得多。 */
  let vModal = null, vModalVideo = null, vModalShape = null;
  async function openVideoModal(sh) {
    if (!sh) return;
    const url = await IB.media.url(sh.vid);
    if (!url) { M.toast('这段视频不在这台手机上——文件只存在插入它的那台设备'); return; }

    if (!vModal) {
      vModal = document.createElement('div');
      vModal.className = 'vmodal';
      vModal.innerHTML =
        '<video id="vModalVideo" playsinline webkit-playsinline controls></video>' +
        '<div class="vmodal-bar">' +
        '<button class="vr" data-r="0.5">0.5×</button>' +
        '<button class="vr" data-r="0.75">0.75×</button>' +
        '<button class="vr on" data-r="1">1×</button>' +
        '<button class="vr" data-r="1.5">1.5×</button>' +
        '<button class="vr" data-r="2">2×</button>' +
        '<button class="vr vclose" data-r="close">关闭</button>' +
        '</div>';
      document.body.appendChild(vModal);
      vModalVideo = vModal.querySelector('#vModalVideo');
      vModal.addEventListener('click', function (e) {
        const b = e.target.closest('.vr');
        if (!b) return;
        e.stopPropagation();
        const r = b.dataset.r;
        if (r === 'close') { closeVideoModal(); return; }
        vModalVideo.playbackRate = Number(r);
        if (vModalShape) { vModalShape.speed = Number(r); IB.doc.touch(); IB.doc.scheduleSave(700); }
        vModal.querySelectorAll('.vr').forEach(function (x) {
          if (x.dataset.r !== 'close') x.classList.toggle('on', x === b);
        });
      });
      vModal.addEventListener('click', function (e) {
        if (e.target === vModal) closeVideoModal();
      });
    }
    vModalShape = sh;
    vModal.hidden = false;
    vModalVideo.src = url;
    try { vModalVideo.currentTime = Math.max(0, sh.t || 0); } catch (_) { }
    const rate = Number(sh.speed) || 1;
    vModalVideo.playbackRate = rate;
    vModal.querySelectorAll('.vr').forEach(function (x) {
      if (x.dataset.r !== 'close') x.classList.toggle('on', Math.abs(Number(x.dataset.r) - rate) < 0.001);
    });
    try { await vModalVideo.play(); } catch (_) { }
  }

  function closeVideoModal() {
    if (!vModal) return;
    try {
      if (vModalShape && vModalVideo) {
        vModalShape.t = vModalVideo.currentTime || 0;
        IB.doc.touch(); IB.doc.scheduleSave(600);
      }
      vModalVideo.pause();
      vModalVideo.removeAttribute('src');
      vModalVideo.load();
    } catch (_) { }
    vModal.hidden = true;
    vModalShape = null;
  }
  M.closeVideoModal = closeVideoModal;

  function pickVideo() {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = 'video/*';
    inp.style.display = 'none';
    document.body.appendChild(inp);
    inp.addEventListener('change', function () {
      const f = inp.files && inp.files[0];
      document.body.removeChild(inp);
      if (!f) return;
      M.toast('正在读视频…', 1600);
      const wasInk = M.mode === 'ink';
      IB.media.insert(f).then(function (sh) {
        if (!sh) return;
        if (wasInk) {
          try { IB.render.layout(); IB.render.fitPage(IB.doc.pageIndex); } catch (_) { }
        } else {
          paintNoteImgs();
          /* 笔记模式下画布是藏起来的，插完先给个能点开的地方 */
          M.toast('视频放上去了，点缩略图就能看', 2200);
        }
      });
    });
    inp.click();
  }
  M.pickVideo = pickVideo;

  /* ---------------- 同步 ---------------- */
  async function doSync(manual) {
    const c = IB.msync.cfg();
    if (!c.enabled) { openSheet('syncSheet'); fillSyncForm(); M.toast(c.provider === 'cf' ? '先在设置里填同步地址和口令' : '先在设置里填服务器和账号'); return; }
    M.toast('正在同步…', 6000);
    paintSyncNote('正在同步…');
    const r = await IB.msync.run(c);
    paintSyncNote(r.msg, !r.ok);
    if (manual) M.toast(r.ok ? '同步完成：' + r.msg : '同步失败：' + r.msg, r.ok ? 2600 : 4200);
    // 如果拉下来的是当前这本，重新载入一次看看新内容
    if (r.stats && r.stats.down) {
      const cur = await IB.storage.load(IB.doc.doc.id);
      if (cur && cur.updatedAt > (IB.doc.doc.updatedAt || 0)) {
        IB.doc.hydrate(cur);
        IB.render.layout();
        IB.render.fitPage(IB.doc.pageIndex);
        paintChrome();
      }
    }
  }
  M.doSync = doSync;

  function paintProvider(p) {
    $$('#sProvider button').forEach(function (b) {
      b.classList.toggle('on', b.dataset.p === p);
    });
    $('#sDavFields').hidden = p !== 'webdav';
    $('#sCfFields').hidden = p !== 'cf';
  }

  function fillSyncForm() {
    const c = IB.msync.cfg();
    paintProvider(c.provider || 'webdav');
    $('#sUrl').value = c.url || '';
    $('#sDir').value = c.dir || 'InkBoard';
    $('#sUser').value = c.username || '';
    $('#sPass').value = c.password || '';
    $('#sCfUrl').value = c.cfUrl || '';
    $('#sCfToken').value = c.cfToken || '';
  }

  function saveSyncForm() {
    const p = ($('#sProvider .on') || {}).dataset ? $('#sProvider .on').dataset.p : 'webdav';
    const c = IB.msync.save({
      provider: p,
      url: $('#sUrl').value.trim(),
      dir: $('#sDir').value.trim() || 'InkBoard',
      username: $('#sUser').value.trim(),
      password: $('#sPass').value,
      cfUrl: $('#sCfUrl').value.trim(),
      cfToken: $('#sCfToken').value.trim()
    });
    const ok = '已保存，可以点「测试连接」或「立即同步」';
    paintSyncNote(c.enabled ? ok : (c.provider === 'cf' ? '还差同步地址或口令' : '还差服务器地址或账号'));
    return c;
  }

  /* ---------------- 启动 ---------------- */
  M.init = async function () {
    if (booted) return;
    booted = true;

    IB.storage.useIndexedDB();
    await IB.idb.ready();

    // 1. 载入上次的笔记本
    let data = null;
    try {
      const lastId = localStorage.getItem('inkboard.lastId');
      if (lastId) data = await IB.storage.load(lastId);
      if (!data) {
        const list = await IB.storage.list();
        if (list && list.length) data = await IB.storage.load(list[0].id);
      }
    } catch (_) { }
    if (data && data.pages && data.pages.length) IB.doc.hydrate(data);
    else IB.doc.create({ title: '未命名笔记' });

    // 2. 渲染与输入
    IB.render.init(document.getElementById('base'), document.getElementById('live'));
    IB.tools.init(document.getElementById('stage'));
    if (IB.media) IB.media.init();
    restoreWhereYouLeft();
    IB.tools.refreshPageY();

    // 3. 事件
    IB.doc.on('change', function () {
      IB.doc.scheduleSave(1200); paintChrome();
      /* 文档结构变了（导入 PDF、套索、翻页…）预览要跟着换；
         paintNotePdf 内部按 pdfId+页号 短路，打字触发也不会重复光栅化 */
      if (M.mode === 'note') paintNotePdf();
    });
    IB.doc.on('saved', function () {
      try { localStorage.setItem('inkboard.lastId', IB.doc.doc.id); } catch (_) { }
      paintChrome();
    });
    // mtools 通过 emit(name, payload) 把「点纸面想放字」这类事件抛给界面层
    IB.tools.emit = function (name, payload) {
      if (name === 'textTap' && payload) openTextAt(payload);
      else if (name === 'commit') syncDock();
    };

    // 4. 底栏
    $$('.dk[data-tool]').forEach(function (b) {
      b.addEventListener('click', function () {
        const t = b.dataset.tool;
        if (t === 'text') {
          IB.tools.setTool('text');
          syncDock();
          M.toast('点纸面想放字的位置');
          return;
        }
        if (t === 'eraser') {
          IB.tools.setTool('eraser');
          syncDock();
          return;
        }
        IB.doc.setSetting('brush', t);
        IB.tools.setTool(t);
        syncDock();
        paintChrome();
      });
    });
    $('#btnUndo').addEventListener('click', function () {
      if (IB.doc.history.canUndo()) {
        IB.doc.history.undo();
        IB.render.invalidate();
        IB.render.invalidateLive();
        syncDock();
      }
    });
    function openMore() {
      const mt = $('#moreTitle');
      if (mt) mt.textContent = M.mode === 'note' ? '本页与纸' : '画布';
      buildBrushRow();
      buildSwatches();
      syncTplRow();
      const s = IB.doc.doc.settings;
      const size = s.sizes[s.brush || 'pen'] || 4;
      $('#sizeRange').value = size;
      $('#sizeVal').textContent = size;
      openSheet('moreSheet');
    }
    $('#btnMore').addEventListener('click', openMore);
    $('#btnMoreNote').addEventListener('click', openMore);

    /* 录音：手机是主场景（上课只带手机），所以入口就放在手写工具条里。
       录完自动弹播放条，点耳机再点纸面任意一行就能跳着听。 */
    const bRec = $('#btnRec');
    if (bRec && IB.audio) {
      bRec.addEventListener('click', function (e) {
        e.stopPropagation();
        IB.audio.toggleRec();
      });
    }

    const bStudy = $('#btnStudyStart');
    if (bStudy) bStudy.onclick = function () {
      if (!IB.study) { IB.mui.toast('这个包还没带上学习卡'); return; }
      closeSheets();
      IB.study.startAll('smart');
    };
    syncStudyNote();

    // 5. 更多面板里的控件
    $('#sizeRange').addEventListener('input', function () {
      const v = Number(this.value);
      $('#sizeVal').textContent = v;
      const key = IB.tools.tool === 'pen' || IB.tools.tool === 'eraser' ? IB.tools.tool : (IB.doc.doc.settings.brush || 'pen');
      const sizes = Object.assign({}, IB.doc.doc.settings.sizes, { [key]: v });
      IB.doc.setSetting('sizes', sizes);
    });
    $('#tplRow').addEventListener('click', function (e) {
      const b = e.target.closest('.tpl');
      if (!b) return;
      IB.doc.setPageTemplate(IB.doc.pageIndex, b.dataset.tpl);
      syncTplRow();
      IB.render.invalidate();
    });
    $('#btnAddPage').addEventListener('click', function () {
      closeSheets();
      if (M.mode === 'note') { noteGoto(IB.doc.doc.pages.length, true); return; }
      IB.doc.addPage(IB.doc.pageIndex);
      IB.doc.pageIndex = Math.min(IB.doc.pageIndex + 1, IB.doc.doc.pages.length - 1);
      IB.render.layout();
      IB.render.fitPage(IB.doc.pageIndex);
      IB.tools.refreshPageY();
      paintChrome();
      M.toast('新页好了');
    });
    $('#btnDelPage').addEventListener('click', function () {
      if (IB.doc.doc.pages.length <= 1) { M.toast('至少留一页'); return; }
      flushNote();
      IB.doc.removePage(IB.doc.pageIndex);
      IB.doc.pageIndex = Math.max(0, Math.min(IB.doc.pageIndex, IB.doc.doc.pages.length - 1));
      IB.render.layout();
      IB.render.fitPage(IB.doc.pageIndex);
      IB.tools.refreshPageY();
      if (M.mode === 'note') { editing = null; loadNote(); }
      paintChrome();
      closeSheets();
    });
    $('#btnFit').addEventListener('click', function () {
      IB.render.fitPage(IB.doc.pageIndex);
      IB.tools.refreshPageY();
      closeSheets();
    });
    /* 双页并排：手机上屏幕窄，字会小一点，但对答案、看左右页很省事 */
    $('#btnSpread').addEventListener('click', function () {
      if (IB.doc.isCanvas && IB.doc.isCanvas()) { M.toast('无限画布里没有「页」，先切回分页'); return; }
      const two = !(IB.render.colsNow && IB.render.colsNow() === 2);
      IB.render.setCols(two ? 2 : 1);
      IB.render.fitPage(IB.doc.pageIndex);
      IB.tools.refreshPageY();
      this.textContent = two ? '回到单页' : '双页并排';
      M.toast(two ? '双页并排：一次看两页' : '回到单页');
      closeSheets();
    });

    /* ---- 导出：手机没有「另存为」，靠系统长按保存 ---- */
    function showSaveImg(dataUrl, title) {
      const pic = $('#saveImgPic');
      const wrap = $('#saveImgWrap');
      if (pic) pic.src = dataUrl;
      if (wrap) wrap.scrollTop = 0;
      $('#saveImgTitle').textContent = title || '保存图片';
      openSheet('saveImgSheet');
    }
    M.showSaveImg = showSaveImg;

    $('#btnExpPage').addEventListener('click', function () {
      try {
        flushNote();
        const url = IB.render.exportPagePNG(IB.doc.pageIndex, 2);
        showSaveImg(url, '第 ' + (IB.doc.pageIndex + 1) + ' 页');
      } catch (e) { M.toast('导出失败：' + (e.message || e), 3000); }
    });

    // 整本拼一张长图：发微信、发群里最顺手，也不受插件限制
    $('#btnExpLong').addEventListener('click', async function () {
      try {
        flushNote();
        const pages = IB.doc.doc.pages;
        const n = Math.min(pages.length, 6);
        M.toast('正在拼图…', 1200);
        await new Promise(function (r) { setTimeout(r, 30); });
        const sc = 1.2, gap = 28, parts = [];
        for (let i = 0; i < n; i++) {
          const pg = pages[i];
          parts.push(IB.render.renderRegionCanvas(i, 0, IB.doc.pageWidth(pg), sc, 0, pg.h));
          await new Promise(function (r) { setTimeout(r, 16); });
        }
        const W = Math.max.apply(null, parts.map(function (c) { return c.width; }));
        const H = parts.reduce(function (a, c) { return a + c.height; }, 0) + gap * (parts.length - 1);
        const out = document.createElement('canvas');
        out.width = W; out.height = H;
        const g = out.getContext('2d');
        g.fillStyle = '#ffffff'; g.fillRect(0, 0, W, H);
        let y = 0;
        parts.forEach(function (c) {
          g.drawImage(c, Math.round((W - c.width) / 2), y);
          y += c.height + gap;
        });
        showSaveImg(out.toDataURL('image/jpeg', 0.9),
          '整本 · ' + n + ' 页' + (pages.length > n ? '（只拼了前 ' + n + ' 页）' : ''));
      } catch (e) { M.toast('拼图失败：' + (e.message || e), 3200); }
    });

    $('#btnExpPdf').addEventListener('click', function () {
      M.toast('手机端还没有 PDF 合成，用「本页存图 / 整本长图」；要 PDF 到电脑上导', 4200);
    });

    /* ---- 关于 / 检查更新 ----
       手机端的代码在 APK 里，所以这里不是「热更新」，是「发现旧版 + 给新包」。 */
    (function () {
      const U = window.MUPD;
      const verEl = $('#aboutVer'), noteEl = $('#updNote'), boxEl = $('#updBox');
      if (!U) return;
      const cur = U.current || '未知';
      if (verEl) verEl.textContent = 'InkBoard ' + cur + (U.built ? ' · ' + U.built : '');

      function paint(st) {
        if (!boxEl) return;
        if (st.checking) { noteEl.textContent = '正在连接…'; return; }
        if (st.err) {
          noteEl.textContent = st.err === 'offline'
            ? '这次没连上，稍后再点一次。'
            : '检查失败：' + st.err;
          boxEl.hidden = true;
          return;
        }
        if (!st.checked) { noteEl.textContent = '手机端的代码在安装包里，换新版本要装新包。'; return; }
        if (!st.hasNew) {
          noteEl.textContent = '已经是最新的 ' + cur + '。';
          boxEl.hidden = true;
          return;
        }
        noteEl.textContent = '发现新版本 ' + st.latest + '（当前 ' + cur + '）。';
        boxEl.hidden = false;
        $('#updVer').textContent = 'InkBoard ' + st.latest +
          (st.size ? ' · ' + Math.round(st.size / 1048576 * 10) / 10 + ' MB' : '');
        $('#updNotes').textContent = st.notes || '修了些问题，建议更新。';
        $$('.dk').forEach(function (b) { b.classList.add('hasnew'); });
      }

      U.onChange(paint);

      const chk = $('#btnCheckUpd');
      if (chk) chk.addEventListener('click', async function () {
        chk.disabled = true;
        await U.check();
        chk.disabled = false;
        if (U.state.hasNew) M.toast('有新版本可以装', 2000);
        else if (!U.state.err) M.toast('已经是最新版', 1800);
      });

      const get = $('#btnUpdGet');
      if (get) get.addEventListener('click', function () {
        if (!U.openDownload()) { M.toast('没有下载地址，先检查更新', 2200); return; }
        M.toast('正在用系统浏览器打开下载…', 2600);
      });

      const cp = $('#btnUpdCopy');
      if (cp) cp.addEventListener('click', async function () {
        const ok = await U.copyDownload();
        M.toast(ok ? '地址已复制，粘到浏览器里就能下' : '复制失败，长按下面地址手动选', ok ? 2600 : 3000);
      });

      /* 启动后静默查一次：不打扰，只在小点上体现 */
      setTimeout(function () { U.check(); }, 2600);
      window.addEventListener('online', function () { if (!U.state.checked) U.check(); });
    })();

    // 6. 笔记本 / 同步
    $('#btnHwrPage').addEventListener('click', function () {
      closeSheets();
      if (!IB.hwr) { M.toast('这个版本没有识别模块'); return; }
      if (IB.hwr.init) IB.hwr.init();
      setTimeout(function () { IB.hwr.fromPage(); }, 120);
    });
    $('#btnBooks').addEventListener('click', function () { renderBooks(); openSheet('booksSheet'); });
    $('#docTitle').addEventListener('click', function () {
      const cur = IB.doc.doc.title || '未命名笔记';
      const v = prompt('这本笔记叫什么', cur);
      if (v === null) return;
      IB.doc.doc.title = (v || '').trim() || '未命名笔记';
      IB.doc.touch();
      IB.doc.scheduleSave(400);
      paintChrome();
      M.toast('改名成了「' + IB.doc.doc.title + '」', 1400);
    });
    $('#btnNewBook').addEventListener('click', newBook);
    $('#btnSync').addEventListener('click', function () { doSync(true); });
    $('#btnSyncNow').addEventListener('click', function () { closeSheets(); doSync(true); });
    $('#btnSyncCfg').addEventListener('click', function () { fillSyncForm(); openSheet('syncSheet'); });
    $$('#sProvider button').forEach(function (b) {
      b.addEventListener('click', function () {
        paintProvider(b.dataset.p);
        IB.msync.save({ provider: b.dataset.p });
      });
    });
    $('#btnTest').addEventListener('click', async function () {
      const c = saveSyncForm();
      $('#sNote').textContent = '正在连接…';
      const r = await IB.msync.test(c);
      paintSyncNote(r.msg, !r.ok);
      M.toast(r.msg, r.ok ? 2400 : 4000);
    });
    $('#btnSaveCfg').addEventListener('click', function () {
      const c = saveSyncForm();
      M.toast(c.enabled ? '设置已保存' : (c.provider === 'cf' ? '还差同步地址或口令' : '还差地址或账号'), 2400);
    });
    $$('#booksSheet [data-close], #moreSheet [data-close], #syncSheet [data-close], #saveImgSheet [data-close]').forEach(function (b) {
      b.addEventListener('click', closeSheets);
    });

    // 7. 文字
    $('#btnTextOk').addEventListener('click', commitText);
    $('#btnTextCancel').addEventListener('click', function () {
      $('#textWrap').classList.remove('open');
      $('#textInput').blur();
      textAnchor = null;
      IB.tools.setTool('pen');
      syncDock();
    });

    // 7.5 笔记模式的按钮
    $('#btnToInk').addEventListener('click', function () { flushNote(); setMode('ink'); });
    const npGo = $('#notePdfGo');
    if (npGo) npGo.addEventListener('click', function () {
      /* 预览图点一下就进画布，直接落在当前这一页，不用自己翻 */
      flushNote();
      setMode('ink');
      try { IB.render.layout(); IB.render.fitPage(IB.doc.pageIndex); IB.render.invalidate(); } catch (_) { }
    });
    $('#btnToNote').addEventListener('click', function () { setMode('note'); });
    $('#btnFontDown').addEventListener('click', function () { setNoteFs(M.noteFs - 1); });
    $('#btnFontUp').addEventListener('click', function () { setNoteFs(M.noteFs + 1); });
    $('#btnPrevPage').addEventListener('click', function () { noteGoto(IB.doc.pageIndex - 1); });
    $('#btnNextPage').addEventListener('click', function () { noteGoto(IB.doc.pageIndex + 1, true); });

    // 8. 旋转 / 改尺寸后重新排版
    window.addEventListener('orientationchange', function () {
      setTimeout(function () {
        if (M.mode === 'note') { growEditor(); return; }
        IB.render.resize();
        IB.render.fitPage(IB.doc.pageIndex);
        IB.tools.refreshPageY();
      }, 260);
    });

    // 9. 离开前强制落盘（打字中的内容也算）
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') {
        flushNote();
        try { rememberScroll(); IB.doc.rememberView(); } catch (_) { }
        if (IB.doc.dirty) IB.doc.saveNow('hide');
        else IB.doc.scheduleSave(200);
      }
    });
    window.addEventListener('pagehide', function () { flushNote(); });

    // 9.5 文字笔记：默认就是它
    M.noteFs = Number(localStorage.getItem(FS_KEY)) || 17;
    document.documentElement.style.setProperty('--note-fs', M.noteFs + 'px');
    bindNote();
    setMode(localStorage.getItem(MODE_KEY) || 'note');
    if (M.mode === 'note') setTimeout(function () { restoreScroll(); }, 160);

    // 9.2 位置记忆：页内滚动 / 画布平移缩放，都节流后再落盘
    (function () {
      const sc = $('#noteScroll');
      if (sc) {
        let t = 0;
        sc.addEventListener('scroll', function () {
          if (t) return;
          t = setTimeout(function () { t = 0; if (M.mode === 'note') { rememberScroll(); IB.doc.scheduleSave(900); } }, 600);
        }, { passive: true });
      }
      let vt = 0;
      IB.doc.on('view', function () {
        if (vt) return;
        vt = setTimeout(function () {
          vt = 0;
          try { IB.doc.rememberView(); IB.doc.scheduleSave(900); } catch (_) { }
        }, 700);
      });
    })();

    paintChrome();
    syncDock();
    setTimeout(function () {
      const h = $('#hintbar');
      if (h) h.classList.add('gone');
    }, 4200);

    // 配了同步就顺手跑一次（不阻塞界面）
    const c = IB.msync.cfg();
    if (c.enabled) setTimeout(function () { doSync(false); }, 1500);
  };

  window.addEventListener('DOMContentLoaded', function () {
    M.init().catch(function (e) {
      console.error(e);
      document.body.insertAdjacentHTML('beforeend',
        '<pre style="position:fixed;inset:0;padding:20px;background:#111;color:#f88;font:12px/1.6 monospace;z-index:999;overflow:auto">' +
        (e && e.stack || e) + '</pre>');
    });
  });
})(window.IB);