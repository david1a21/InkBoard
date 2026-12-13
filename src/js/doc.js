/* InkBoard - doc.js
 * 文档模型 + 图层 + 页面 + 撤销栈 + 自动保存调度。
 * 所有会改变文档的操作都走这里，保证「撤销 / 自动保存」只有一个入口。
 */
window.IB = window.IB || {};
(function (IB) {
  'use strict';
  const U = IB.util;
  const ink = IB.ink;

  const MAX_HISTORY = 120; // 需求 ≥80，这里留余量

  const listeners = {};
  function on(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); return fn; }
  function emit(ev, payload) {
    const arr = listeners[ev];
    if (arr) for (let i = 0; i < arr.length; i++) { try { arr[i](payload); } catch (e) { console.error('[emit]', ev, e); } }
    const all = listeners['*'];
    if (all) for (let i = 0; i < all.length; i++) { try { all[i](ev, payload); } catch (e) { } }
  }

  const DEFAULT_SETTINGS = {
    pressureCurve: 1.15,
    smoothing: 0.5,
    shapeRecognize: false,   // 默认不自动改直线/圆：写字时被悄悄改正很出戏，想要去面板里开
    touchGestures: false,      // 默认关闭触控手势，防止手掌误触
    eraserMode: 'stroke',      // stroke | pixel
    sideKeyPrimary: 'eraser',  // eraser | undo | pan | none
    sideKeySecondary: 'undo',
    brush: 'pen',             // 当前画笔（pen / fineliner / pencil / brushpen / marker / highlighter）
    sizes: {
      pen: 5.6, fineliner: 3, pencil: 4.4, brushpen: 11,
      marker: 16, highlighter: 28, eraser: 24, text: 34
    },
    color: '#22252C',
    markerColor: 'rgba(63,133,255,0.96)',
    highlighterColor: '#FFD84D',
    showHud: false,
    bgColor: '#1B1713',       // 画布底色（纸张之外的那圈背景），可自定义
    inkFlavor: 0,             // 笔锋强度 0 = 关（宽度只听压感）/ 0.45 轻 / 1 标准
    feelPreset: 'normal',     // precise | normal | smooth —— 一键手感
    touchDrawing: true,       // 关掉触控手势时，手指也不落笔（防掌托）
    flow: 'paged',            // paged = 一页一张纸 / canvas = 无限画布（整片区域都能写）
    lastView: null            // 上次停在哪儿：{page, scale, x, y}，每本笔记各记一份
  };

  const D = (IB.doc = {
    doc: null,
    view: { scale: 1, x: 0, y: 0 },
    pageIndex: 0,
    activeLayerId: null,
    dirty: false,
    lastSaved: 0,
    filePath: null,
    on: on,
    emit: emit,
    MAX_HISTORY: MAX_HISTORY
  });

  /* ---------------- 页面 / 图层 ---------------- */
  D.page = function (i) {
    const idx = i == null ? D.pageIndex : i;
    return D.doc.pages[idx];
  };
  D.layer = function (id) {
    const lid = id || D.activeLayerId;
    for (let i = 0; i < D.doc.layers.length; i++) if (D.doc.layers[i].id === lid) return D.doc.layers[i];
    return null;
  };
  D.layerIndex = function (id) {
    for (let i = 0; i < D.doc.layers.length; i++) if (D.doc.layers[i].id === id) return i;
    return -1;
  };
  D.activeLayer = function () { return D.layer(D.activeLayerId); };
  /* 切层是个高频动作，顺手记进文档设置里，重开笔记能接上 */
  D.setActiveLayer = function (id) {
    if (!D.doc || !D.layer(id)) return false;
    D.activeLayerId = id;
    D.doc.settings = D.doc.settings || {};
    D.doc.settings.activeLayerId = id;
    D.touch();
    emit('layer');
    return true;
  };
  D.isWritable = function (layerId) {
    const l = D.layer(layerId);
    return !!l && l.visible && !l.locked;
  };

  D.ink = function (page, layerId) {
    if (!page.ink) page.ink = {};
    if (!page.ink[layerId]) page.ink[layerId] = [];
    return page.ink[layerId];
  };

  D.texts = function (page, layerId) {
    if (!page.texts) page.texts = {};
    if (!page.texts[layerId]) page.texts[layerId] = [];
    return page.texts[layerId];
  };

  D.eachText = function (page, cb) {
    const layers = D.doc.layers;
    for (let i = 0; i < layers.length; i++) {
      const arr = (page.texts || {})[layers[i].id];
      if (!arr) continue;
      for (let j = 0; j < arr.length; j++) cb(arr[j], layers[i], j);
    }
  };

  D.eachStroke = function (page, cb) {
    const layers = D.doc.layers;
    for (let i = 0; i < layers.length; i++) {
      const arr = page.ink[layers[i].id];
      if (!arr) continue;
      for (let j = 0; j < arr.length; j++) cb(arr[j], layers[i], j);
    }
  };

  D.findStroke = function (page, strokeId) {
    for (let i = 0; i < D.doc.layers.length; i++) {
      const arr = page.ink[D.doc.layers[i].id];
      if (!arr) continue;
      for (let j = 0; j < arr.length; j++) if (arr[j].id === strokeId) return { stroke: arr[j], arr: arr, index: j, layerId: D.doc.layers[i].id };
    }
    return null;
  };

  /* ---------------- 撤销栈 ---------------- */
  const hist = { undo: [], redo: [] };
  D.history = {
    push: function (entry) {
      entry.at = Date.now();
      hist.undo.push(entry);
      if (hist.undo.length > MAX_HISTORY) hist.undo.shift();
      hist.redo.length = 0;
      emit('history');
    },
    undo: function () {
      const e = hist.undo.pop();
      if (!e) return false;
      try { e.undo(); } catch (err) { console.error('[undo]', err); }
      hist.redo.push(e);
      D.touch();
      emit('history');
      emit('invalidate');
      emit('change', { reason: 'undo' });
      return true;
    },
    redo: function () {
      const e = hist.redo.pop();
      if (!e) return false;
      try { e.redo(); } catch (err) { console.error('[redo]', err); }
      hist.undo.push(e);
      D.touch();
      emit('history');
      emit('invalidate');
      emit('change', { reason: 'redo' });
      return true;
    },
    /* 把一串小操作合并成一条撤销：批量导入、一次铺 8 张图这种，
       用户按一次撤销应该整体退回，而不是按八次。 */
    group: function (label, fn) {
      const start = hist.undo.length;
      let ret;
      try { ret = fn(); } finally {
        const added = hist.undo.splice(start);
        if (added.length === 1) {
          added[0].label = label || added[0].label;
          hist.undo.push(added[0]);
        } else if (added.length > 1) {
          hist.undo.push({
            label: label || '批量操作',
            undo: function () { for (let i = added.length - 1; i >= 0; i--) { try { added[i].undo(); } catch (_) { } } },
            redo: function () { for (let i = 0; i < added.length; i++) { try { added[i].redo(); } catch (_) { } } }
          });
        }
        hist.redo.length = 0;
        emit('history');
      }
      return ret;
    },
    canUndo: function () { return hist.undo.length > 0; },
    canRedo: function () { return hist.redo.length > 0; },
    size: function () { return hist.undo.length; },
    clear: function () { hist.undo.length = 0; hist.redo.length = 0; emit('history'); }
  };

  /* ---------------- 变更 / 保存 ---------------- */
  let saveTimer = null;
  D.touch = function () {
    D.doc.updatedAt = Date.now();
    D.dirty = true;
    emit('dirty', true);
  };
  D.scheduleSave = function (delay) {
    clearTimeout(saveTimer);
    // 空闲再落盘：书写高峰时先让位给渲染，别抢主线程（大文档下能明显少掉帧）
    // 文档越大越少存：一本几十页的笔记每次落盘要 100ms 上下，1.5 秒一次太密了
    let wait = delay == null ? 1500 : delay;
    if (delay == null) {
      const pages = (D.doc && D.doc.pages) ? D.doc.pages.length : 0;
      if (pages > 60) wait = 4000;
      else if (pages > 25) wait = 2600;
    }
    saveTimer = setTimeout(function () {
      if (D.doc && D.doc.__gone) return;      // 这本已经删了，别再写回磁盘
      if (typeof requestIdleCallback === 'function') {
        requestIdleCallback(function () { D.saveNow('auto'); }, { timeout: 2500 });
      } else {
        D.saveNow('auto');
      }
    }, wait);
  };
  /* 记下「当前停在哪」：页码 + 视图。只改 settings，不 emit change，
     免得每挪一下画面就触发一次自动保存 —— 由调用方决定要不要 scheduleSave。 */
  D.rememberView = function () {
    if (!D.doc || !D.doc.settings) return;
    const v = (IB.render && IB.render.view) || { scale: 1, x: 0, y: 0 };
    D.doc.settings.lastView = {
      page: D.pageIndex || 0,
      scale: Math.round((Number(v.scale) || 1) * 10000) / 10000,
      x: Math.round(Number(v.x) || 0),
      y: Math.round(Number(v.y) || 0)
    };
  };

  /* 删除笔记本时打一个「已删除」标记：
     删当前这本之后界面要切到别的本，而切本第一件事就是 saveNow——
     那一下会把刚删掉的文件原样写回去，用户看到的就是「删了还在」。
     所以删除前先 markGone()，之后任何保存（自动/切本/退出 flush）都直接跳过。 */
  D.markGone = function () {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (D.doc) D.doc.__gone = true;
  };

  D.saveNow = function (reason) {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!D.doc) return Promise.resolve(false);
    if (D.doc.__gone) return Promise.resolve(false);
    /* PDF 原件是异步写到磁盘/IndexedDB 的，保存前先等它们落地，
       否则会存下一本「有页面引用、没原件」的笔记 */
    if (IB.pdf && IB.pdf.flushPending) {
      return IB.pdf.flushPending().then(function () { return writeNow(reason); });
    }
    return writeNow(reason);
  };

  async function writeNow(reason) {
    if (!D.doc) return false;
    if (D.doc.__gone) return Promise.resolve(false);
    D.rememberView();
    /* 先把还内嵌 base64 的 PDF 搬出去，再序列化 */
    if (IB.pdf && IB.pdf.migrateAll) {
      try { await IB.pdf.migrateAll(); } catch (e) { console.warn('[save] migrateAll', e && e.message); }
    }
    let data = D.serialize();
    let payload = data;
    /* 立刻转成字符串：serialize 出来的是一整份新副本（每笔每点都是新数组），
       stringify 之后这份副本就没人要了。早点松掉引用，
       写盘那几百毫秒里就不用同时挂着「文档 + 副本 + 字符串」三份内存。 */
    if (window.inkboard && window.inkboard.saveJson) {
      const json = JSON.stringify(data);
      payload = {
        __json: json,
        id: data.id,
        title: data.title,
        updatedAt: data.updatedAt,
        pageCount: (data.pages || []).length
      };
      data = null;
    }
    emit('saving', reason);
    return IB.storage.save(payload, reason).then(function (res) {
      D.dirty = false;
      D.lastSaved = Date.now();
      emit('saved', res);
      emit('dirty', false);
      return res;
    }).catch(function (e) {
      console.error('[save]', e);
      emit('save-error', e);
      return false;
    });
  };
  D.flushSync = function () { return D.saveNow('exit'); };

  /* ---------------- 序列化 ---------------- */
  D.serialize = function () {
    const d = D.doc;
    const pages = d.pages.map(function (p) {
      const inkOut = {};
      Object.keys(p.ink || {}).forEach(function (lid) {
        if (!p.ink[lid] || !p.ink[lid].length) return;
        inkOut[lid] = p.ink[lid].map(ink.clean);
      });
      const textOut = {};
      Object.keys(p.texts || {}).forEach(function (lid) {
        if (!p.texts[lid] || !p.texts[lid].length) return;
        textOut[lid] = p.texts[lid].map(IB.text.clean);
      });
      const out = { id: p.id, w: p.w, h: p.h, template: p.template, bg: p.bg || null, ink: inkOut, texts: textOut };
      if (p.tileW) out.tileW = Math.round(p.tileW);
      if (p.tapes && p.tapes.length) {
        out.tapes = p.tapes.map(function (t) {
          return { id: t.id, x: Math.round(t.x * 10) / 10, y: Math.round(t.y * 10) / 10, w: Math.round(t.w * 10) / 10, h: Math.round(t.h * 10) / 10, hidden: t.hidden ? 1 : 0 };
        });
      }
      if (p.shapes && p.shapes.length) out.shapes = p.shapes.map(IB.shapes.cleanShapeForSave);
      if (p.minds && p.minds.length) out.minds = p.minds.map(IB.shapes.cleanMind);
      if (p.bookmark) out.bookmark = 1;
      if (p.title) out.title = p.title;
      return out;
    });
    const out2 = {
      v: 20,
      app: 'InkBoard',
      id: d.id,
      title: d.title,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
      paper: d.paper,
      layers: d.layers.map(function (l) { return { id: l.id, name: l.name, visible: l.visible, locked: l.locked, opacity: l.opacity }; }),
      pages: pages,
      settings: d.settings
    };
    if (d.study && d.study.decks && d.study.decks.length) out2.study = JSON.parse(JSON.stringify(d.study));
    /* 录音清单：文件本身在本地文件仓（media.js 的 IndexedDB），
       这里只有「有哪几段、多长、哪一页、什么时候录的」。
       笔迹那一头各自带着 a = [录音 id, 毫秒]，两边对上就能点哪听哪。 */
    if (d.audio && Object.keys(d.audio).length) out2.audio = JSON.parse(JSON.stringify(d.audio));
    if (d.outline && d.outline.length) out2.outline = d.outline;
    /* 导入的 PDF 原件：桌面端已经把原始字节搬去单独的 pdfs/*.pdf 文件，
       笔记里只留 { name, file, size, pages }，序列化时不再背着整本 base64。
       只有浏览器端（没有文件仓）才仍然内嵌 data。 */
    if (d.pdfs) {
      const ids = Object.keys(d.pdfs);
      if (ids.length) {
        out2.pdfs = {};
        ids.forEach(function (k) {
          const r = d.pdfs[k];
          const o = { name: r.name, pages: r.pages };
          if (r.file) { o.file = r.file; o.size = r.size || 0; }
          else if (r.blob) { o.blob = r.blob; o.size = r.size || 0; }
          /* 老格式还内嵌着 base64 的，这一份别写进 JSON：
             57MB 的 PDF 变成 79MB 字符串，主进程读回来在 2MB 处被截断，
             整本笔记就永久打不开了。宁可让这份原件标成 missing
             （保存前 migrateAll 会尽量先搬走，搬不走才会剩到这里）。 */
          else if (r.data) { o.missing = 1; o.size = r.size || 0; }
          out2.pdfs[k] = o;
        });
      }
    }
    return out2;
  };

  D.hydrate = function (data) {
    /* 换笔记：上一份的 PDF 位图缓存和 pdf.js 实例全部丢掉，
       不然翻了几十页之后再换一本，内存里还压着上一本的几十兆位图。 */
    try { if (IB.pdf && IB.pdf.reset) IB.pdf.reset(); } catch (_) { }
    const d = {
      v: data.v || 1,
      id: data.id || U.uid('doc'),
      title: data.title || '未命名笔记',
      createdAt: data.createdAt || Date.now(),
      updatedAt: data.updatedAt || Date.now(),
      paper: Object.assign({ w: 1240, h: 1754, color: '#FFFDF7', template: 'blank', spacing: 46, lineColor: '#D8D2C4', margin: 96, showMargin: false }, data.paper || {}),
      layers: (data.layers || []).map(function (l) {
        return { id: l.id, name: l.name || '图层', visible: l.visible !== false, locked: !!l.locked, opacity: l.opacity == null ? 1 : l.opacity };
      }),
      pages: [],
      /* 学习卡（自己做的背诵卡组）与 PDF 目录，都跟着这份笔记走，
         换设备/云同步时一起带走 */
      study: (data.study && data.study.decks) ? data.study : { decks: [] },
      pdfs: (data.pdfs && Object.keys(data.pdfs).length) ? data.pdfs : null,
      /* 录音清单（文件在本地文件仓里）。云同步会把它带过去，
         但录音本体不会——换设备打开时播放条会说「不在这台设备上」，
         这是明确的取舍，不是 bug。 */
      audio: (data.audio && Object.keys(data.audio).length) ? data.audio : {},
      outline: Array.isArray(data.outline) ? data.outline : null,
      settings: Object.assign({}, DEFAULT_SETTINGS, data.settings || {})
    };
    d.settings.sizes = Object.assign({}, DEFAULT_SETTINGS.sizes, (data.settings && data.settings.sizes) || {});
    /* 1.10.x 的「平铺/长卷」已经被无限画布取代：纸不能再往右拉长了，
       直接换模式，内容坐标一个不动。 */
    if (d.settings.flow === 'tile') d.settings.flow = 'canvas';
    /* v1.6 把默认笔宽整体调粗了一档（默认值在缩小视图下太细，粗细变化全被抗锯齿吃掉）。
       只升级「三项都还停在旧默认值」的文档，也就是用户从没手动调过笔宽的那些，
       调过的保持原样。 */
    if (d.v < 16) {
      const s = d.settings.sizes;
      if (s.pen === 4.2 && s.pencil === 3.4 && s.fineliner === 2.4) {
        s.pen = DEFAULT_SETTINGS.sizes.pen;
        s.pencil = DEFAULT_SETTINGS.sizes.pencil;
        s.fineliner = DEFAULT_SETTINGS.sizes.fineliner;
        if (s.brushpen === 9) s.brushpen = DEFAULT_SETTINGS.sizes.brushpen;
      }
      d.v = 16;
    }
    if (d.v < 17) { d.v = 17; }
    if (d.v < 18) { d.v = 18; }
    if (d.v < 19) { d.v = 19; }   // 19：加了学习卡 / PDF 目录
    if (d.v < 20) { d.v = 20; }   // 20：PDF 改成「存原件 + 按需渲染」
    if (!d.layers.length) d.layers = defaultLayers();
    d.pages = (data.pages || []).map(function (p) {
      const page = {
        id: p.id || U.uid('pg'),
        w: p.w || d.paper.w,
        h: p.h || d.paper.h,
        title: p.title || '',
        template: p.template || d.paper.template || 'blank',
        bg: p.bg || null,
        ink: {},
        texts: {},
        tapes: (p.tapes || []).map(function (t) {
          return { id: t.id || U.uid('tp'), x: t.x, y: t.y, w: t.w, h: t.h, hidden: !!t.hidden };
        }),
        shapes: (p.shapes || []).map(IB.shapes.fromCleanShape),
        minds: (p.minds || []).map(IB.shapes.fromCleanMind),
        bookmark: !!p.bookmark,
        tileW: p.tileW || 0
      };
      Object.keys(p.ink || {}).forEach(function (lid) {
        page.ink[lid] = (p.ink[lid] || []).map(ink.fromClean);
      });
      Object.keys(p.texts || {}).forEach(function (lid) {
        page.texts[lid] = (p.texts[lid] || []).map(IB.text.fromClean);
      });
      d.layers.forEach(function (l) {
        if (!page.ink[l.id]) page.ink[l.id] = [];
        if (!page.texts[l.id]) page.texts[l.id] = [];
      });
      return page;
    });
    if (!d.pages.length) d.pages.push(newPage(d));
    delete d.__gone;          // 新落地的一本永远是「活着」的
    D.doc = d;
    /* 回到上次停的那一页。视图（缩放/平移）留到 layout 之后由 app 应用，
       这里的 viewIsSane 会兜住「换了分辨率、纸全跑出屏幕」的情况。 */
    const lv = d.settings && d.settings.lastView;
    let pi = 0;
    if (lv && Number.isFinite(Number(lv.page))) pi = Math.round(Number(lv.page));
    D.pageIndex = Math.max(0, Math.min(pi, d.pages.length - 1));
    D.pendingView = (lv && (Number.isFinite(Number(lv.scale)) || Number.isFinite(Number(lv.x)))) ? lv : null;
    /* 打开时落到「真正能写」的那层。以前固定取第 2 层：多层笔记里那层要是锁着或
       藏起来了，一进来怎么画都没笔迹，看着像坏了。优先接着上次用的层。 */
    const wantId = d.settings && d.settings.activeLayerId;
    const remembered = d.layers.filter(function (l) { return l.id === wantId; })[0];
    const usable = (remembered && remembered.visible && !remembered.locked)
      ? remembered
      : (d.layers.filter(function (l) { return l.visible && !l.locked; })[0] || d.layers[0]);
    D.activeLayerId = usable ? usable.id : null;
    D.history.clear();
    D.dirty = false;
    emit('loaded');
    emit('invalidate');
    emit('change', { reason: 'load' });
    return d;
  };

  function defaultLayers() {
    // 新文档只有一层：写字不需要先想"我该写在哪层"。
    // 图层模型本身保留（PDF 隔离合成、进阶里手动加层都还用它）。
    return [{ id: U.uid('ly'), name: '笔记', visible: true, locked: false, opacity: 1 }];
  }

  function newPage(d) {
    const page = { id: U.uid('pg'), title: '', w: d.paper.w, h: d.paper.h, template: d.paper.template || 'blank', bg: null, ink: {}, texts: {}, tapes: [], shapes: [], minds: [], bookmark: false, tileW: 0 };
    d.layers.forEach(function (l) { page.ink[l.id] = []; page.texts[l.id] = []; });
    return page;
  }
  D.newPage = newPage;

  D.create = function (opts) {
    opts = opts || {};
    const d = {
      v: 18,
      id: U.uid('doc'),
      title: opts.title || '未命名笔记',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      paper: Object.assign({ w: 1240, h: 1754, color: '#FFFDF7', template: 'blank', spacing: 46, lineColor: '#D8D2C4', margin: 96, showMargin: false }, opts.paper || {}),
      layers: defaultLayers(),
      pages: [],
      audio: {},
      settings: JSON.parse(JSON.stringify(DEFAULT_SETTINGS))
    };
    d.pages.push(newPage(d));
    D.doc = d;
    delete d.__gone;
    D.pageIndex = 0;
    D.activeLayerId = d.layers[0].id;
    D.history.clear();
    D.dirty = false;
    emit('loaded');
    emit('invalidate');
    emit('change', { reason: 'new' });
    return d;
  };

  /* ---------------- 常用写操作（带撤销） ---------------- */
  D.addStrokes = function (pageIdx, layerId, strokes, opts) {
    const page = D.page(pageIdx);
    const arr = D.ink(page, layerId);
    const ids = strokes.map(function (s) { return s.id; });
    const apply = function () {
      const target = D.ink(D.page(pageIdx), layerId);
      for (let i = 0; i < strokes.length; i++) target.push(strokes[i]);
    };
    const revert = function () {
      const target = D.ink(D.page(pageIdx), layerId);
      for (let i = target.length - 1; i >= 0; i--) if (ids.indexOf(target[i].id) >= 0) target.splice(i, 1);
    };
    apply();
    D.history.push({ label: '书写', undo: revert, redo: apply });
    D.touch();
    // 书写是最高频的操作：调用方（tools）会自己做增量上屏，
    // 这里再整页重绘一次会让「写得越久越卡」，所以允许跳过。
    if (!(opts && opts.incremental)) emit('invalidate');
    emit('change', { reason: 'add', pageIdx: pageIdx, layerId: layerId, count: strokes.length });
  };

  D.removeStrokes = function (pageIdx, layerId, strokes, label) {
    const page = D.page(pageIdx);
    const arr = D.ink(page, layerId);
    const removed = [];
    strokes.forEach(function (s) {
      const i = arr.indexOf(s);
      if (i >= 0) { arr.splice(i, 1); removed.push({ s: s, i: i }); }
    });
    if (!removed.length) return;
    const apply = function () {
      const target = D.ink(D.page(pageIdx), layerId);
      removed.forEach(function (r) {
        const i = target.indexOf(r.s);
        if (i >= 0) target.splice(i, 1);
      });
    };
    const revert = function () {
      const target = D.ink(D.page(pageIdx), layerId);
      removed.slice().sort(function (a, b) { return a.i - b.i; }).forEach(function (r) {
        target.splice(Math.min(r.i, target.length), 0, r.s);
      });
    };
    D.history.push({ label: label || '擦除', undo: revert, redo: apply });
    D.touch();
    emit('invalidate');
    emit('change', { reason: 'remove', pageIdx: pageIdx, layerId: layerId });
  };

  /* ---------------- 文字写操作 ---------------- */
  D.addText = function (pageIdx, layerId, text, label) {
    const page = D.page(pageIdx);
    const arr = D.texts(page, layerId);
    const apply = function () { D.texts(D.page(pageIdx), layerId).push(text); IB.render.invalidate(); };
    const revert = function () {
      const a = D.texts(D.page(pageIdx), layerId);
      const i = a.indexOf(text);
      if (i >= 0) a.splice(i, 1);
      IB.render.invalidate();
    };
    apply();
    D.history.push({ label: label || '插入文字', undo: revert, redo: apply });
    D.touch();
    emit('invalidate');
    emit('change', { reason: 'text-add', pageIdx: pageIdx });
    return text;
  };

  D.removeText = function (pageIdx, layerId, text, label) {
    const arr = D.texts(D.page(pageIdx), layerId);
    const i = arr.indexOf(text);
    if (i < 0) return false;
    const apply = function () {
      const a = D.texts(D.page(pageIdx), layerId);
      const j = a.indexOf(text);
      if (j >= 0) a.splice(j, 1);
      IB.render.invalidate();
    };
    const revert = function () { D.texts(D.page(pageIdx), layerId).splice(i, 0, text); IB.render.invalidate(); };
    apply();
    D.history.push({ label: label || '删除文字', undo: revert, redo: apply });
    D.touch();
    emit('invalidate');
    emit('change', { reason: 'text-remove', pageIdx: pageIdx });
    return true;
  };

  /* 修改文字（内容 / 样式 / 位置），supports before/after 快照以便撤销 */
  D.updateText = function (pageIdx, layerId, text, patch, label) {
    const before = {};
    Object.keys(patch).forEach(function (k) { before[k] = text[k]; });
    Object.assign(text, patch);
    const after = {};
    Object.keys(patch).forEach(function (k) { after[k] = text[k]; });
    const applyOne = function (o) { Object.assign(text, o); IB.render.invalidate(); };
    D.history.push({
      label: label || '修改文字',
      undo: function () { applyOne(before); },
      redo: function () { applyOne(after); }
    });
    D.touch();
    emit('invalidate');
    emit('change', { reason: 'text-update', pageIdx: pageIdx });
    D.scheduleSave();
  };

  /* 原子替换一组笔划（形状规整、套索缩放走这里） */
  D.replaceStrokes = function (pageIdx, layerId, removeList, addList, label) {
    const page = D.page(pageIdx);
    const arr = D.ink(page, layerId);
    const snapshot = arr.slice();
    const removeIds = removeList.map(function (s) { return s.id; });
    const next = snapshot.filter(function (s) { return removeIds.indexOf(s.id) < 0; }).concat(addList);
    const apply = function () { page.ink[layerId] = next.slice(); emit('invalidate'); };
    const revert = function () { page.ink[layerId] = snapshot.slice(); emit('invalidate'); };
    page.ink[layerId] = next;
    D.history.push({ label: label || '编辑笔划', undo: revert, redo: apply });
    D.touch();
    emit('invalidate');
    emit('change', { reason: 'replace', pageIdx: pageIdx });
  };

  /* ---------------- 图层操作 ---------------- */
  D.addLayer = function (name) {
    const l = { id: U.uid('ly'), name: name || ('图层 ' + (D.doc.layers.length + 1)), visible: true, locked: false, opacity: 1 };
    const snapshot = D.doc.layers.map(function (x) { return x.id; });
    const pageSnapshots = D.doc.pages.map(function (p) { return Object.keys(p.ink || {}); });
    const apply = function () {
      D.doc.layers.push(l);
      D.doc.pages.forEach(function (p) {
        if (!p.ink[l.id]) p.ink[l.id] = [];
        if (!p.texts) p.texts = {};
        if (!p.texts[l.id]) p.texts[l.id] = [];
      });
      D.activeLayerId = l.id;
      emit('layers'); emit('invalidate');
    };
    const revert = function () {
      const i = D.doc.layers.indexOf(l);
      if (i >= 0) D.doc.layers.splice(i, 1);
      D.doc.pages.forEach(function (p) { delete p.ink[l.id]; });
      if (D.activeLayerId === l.id) D.activeLayerId = D.doc.layers[0] ? D.doc.layers[0].id : null;
      emit('layers'); emit('invalidate');
    };
    apply();
    D.history.push({ label: '新建图层', undo: revert, redo: apply });
    D.touch();
    emit('change', { reason: 'layer-add' });
    return l;
  };

  D.removeLayer = function (id) {
    if (D.doc.layers.length <= 1) return false;
    const idx = D.layerIndex(id);
    if (idx < 0) return false;
    const l = D.doc.layers[idx];
    const inkSnapshot = {};
    const textSnapshot = {};
    D.doc.pages.forEach(function (p) {
      inkSnapshot[p.id] = p.ink[l.id] || [];
      textSnapshot[p.id] = (p.texts || {})[l.id] || [];
    });
    const apply = function () {
      D.doc.layers.splice(D.layerIndex(id), 1);
      D.doc.pages.forEach(function (p) { delete p.ink[l.id]; if (p.texts) delete p.texts[l.id]; });
      if (D.activeLayerId === id) D.activeLayerId = D.doc.layers[0].id;
      emit('layers'); emit('invalidate');
    };
    const revert = function () {
      D.doc.layers.splice(idx, 0, l);
      D.doc.pages.forEach(function (p) {
        p.ink[l.id] = inkSnapshot[p.id] || [];
        if (!p.texts) p.texts = {};
        p.texts[l.id] = textSnapshot[p.id] || [];
      });
      emit('layers'); emit('invalidate');
    };
    apply();
    D.history.push({ label: '删除图层', undo: revert, redo: apply });
    D.touch();
    emit('change', { reason: 'layer-remove' });
    return true;
  };

  D.updateLayer = function (id, patch, label) {
    const l = D.layer(id);
    if (!l) return;
    const before = { visible: l.visible, locked: l.locked, name: l.name, opacity: l.opacity };
    Object.assign(l, patch);
    const after = { visible: l.visible, locked: l.locked, name: l.name, opacity: l.opacity };
    D.history.push({
      label: label || '修改图层',
      undo: function () { Object.assign(l, before); emit('layers'); emit('invalidate'); },
      redo: function () { Object.assign(l, after); emit('layers'); emit('invalidate'); }
    });
    D.touch();
    emit('layers');
    emit('invalidate');
    emit('change', { reason: 'layer-update' });
  };

  D.moveLayer = function (id, dir) {
    const idx = D.layerIndex(id);
    const to = idx + dir;
    if (idx < 0 || to < 0 || to >= D.doc.layers.length) return;
    const l = D.doc.layers.splice(idx, 1)[0];
    D.doc.layers.splice(to, 0, l);
    emit('layers');
    emit('invalidate');
    D.touch();
    D.history.push({
      label: '调整图层顺序',
      undo: function () { const i = D.layerIndex(id); const x = D.doc.layers.splice(i, 1)[0]; D.doc.layers.splice(idx, 0, x); emit('layers'); emit('invalidate'); },
      redo: function () { const i = D.layerIndex(id); const x = D.doc.layers.splice(i, 1)[0]; D.doc.layers.splice(to, 0, x); emit('layers'); emit('invalidate'); }
    });
  };

  /* ---------------- 页面操作 ---------------- */
  /* after：插在哪一页之后；opt.fresh：这一页是一张全新的空白纸，
     不沿用当前页的模板（"新建一页"vs"续一张纸"是两件事，别混成一个动作） */
  D.addPage = function (after, opt) {
    const d = D.doc;
    const fresh = !!(opt && opt.fresh);
    const idx = after == null ? d.pages.length : after + 1;
    const p = newPage(d);
    const prev = d.pages[Math.min(idx - 1, d.pages.length - 1)];
    p.template = fresh ? 'blank' : (prev ? prev.template : 'blank');
    if (fresh) { p.bookmark = false; p.title = ''; }
    const apply = function () { D.doc.pages.splice(idx, 0, p); emit('pages'); emit('invalidate'); };
    const revert = function () {
      const i = D.doc.pages.indexOf(p);
      if (i >= 0) D.doc.pages.splice(i, 1);
      D.pageIndex = Math.min(D.pageIndex, D.doc.pages.length - 1);
      emit('pages'); emit('invalidate');
    };
    apply();
    D.history.push({ label: fresh ? '新建页面' : '续一张纸', undo: revert, redo: apply });
    D.touch();
    emit('change', { reason: 'page-add' });
    return p;
  };

  /* ---------------- 无限画布 ----------------
     分页模式下每页就是一张纸，写满了只能翻页。
     无限画布模式下纸没有边界：整片画面都是纸，往哪写都行，
     坐标可以跑到页面矩形外面（负数也算），导出时再按内容范围切成一页一页。
     早期 1.10 的「平铺（长卷）」就是把纸往右拉长，那种纸还是有边的，
     结果只能在一条横带里写字——这一版把它整个换掉了。 */
  D.isCanvas = function () {
    return !!(D.doc && D.doc.settings && D.doc.settings.flow === 'canvas');
  };
  /* 旧名字，老代码/测试还在用 */
  D.isTile = D.isCanvas;

  /* 这一页的纸有多宽。无限画布模式下没有"长卷"，就是纸宽本身 */
  D.pageWidth = function (page) {
    if (!page) return 0;
    if (!D.isCanvas() && page.tileW > page.w) return page.tileW;
    return page.w;
  };

  D.setFlow = function (mode) {
    const d = D.doc;
    if (!d) return;
    const before = d.settings.flow === 'canvas' ? 'canvas' : 'paged';
    const after = (mode === 'canvas' || mode === 'tile') ? 'canvas' : 'paged';
    if (before === after) return;
    const prevIdx = D.pageIndex;
    const apply = function () {
      d.settings.flow = after;
      /* 无限画布只有一张画布：切过去就用第一页当画布。
         多页的笔记切回来还是原样，内容一条没丢。 */
      if (after === 'canvas') D.pageIndex = 0;
      if (IB.shapes && IB.shapes.clear) IB.shapes.clear();   // 选中框别跟着切过去
      D.touch();
      emit('pages');
      emit('invalidate');
      emit('change', { reason: 'flow' });
    };
    const revert = function () {
      d.settings.flow = before;
      D.pageIndex = Math.min(prevIdx, d.pages.length - 1);
      if (IB.shapes && IB.shapes.clear) IB.shapes.clear();
      D.touch();
      emit('pages');
      emit('invalidate');
      emit('change', { reason: 'flow' });
    };
    apply();
    D.history.push({ label: after === 'canvas' ? '切到无限画布' : '切回分页模式', undo: revert, redo: apply });
  };

  /* 写到边上就自动再接一页纸那么长。这一步不记撤销：
     它不改变任何内容，只是把纸变长，记进去只会让 ⌘Z 变得难用。 */
  D.growTile = function (idx, needW) {
    const page = D.doc && D.doc.pages[idx];
    if (!page || !D.isTile()) return false;
    const cur = page.tileW || page.w;
    if (!needW || needW <= cur - page.w * 0.5) return false;
    const next = cur + page.w;
    page.tileW = next;
    D.touch();
    emit('pages');
    emit('invalidate');
    emit('change', { reason: 'tile-grow' });
    return true;
  };

  /* 复制一页：连笔迹、文字、图形、导图一起搬（新 id，互不牵连） */
  D.duplicatePage = function (idx) {
    const d = D.doc;
    const src = d.pages[idx == null ? D.pageIndex : idx];
    if (!src) return null;
    const copy = JSON.parse(JSON.stringify(src));
    (copy.ink && Object.keys(copy.ink)).forEach(function (lid) {
      (copy.ink[lid] || []).forEach(function (st) { st.id = U.uid('st'); });
    });
    (copy.shapes || []).forEach(function (sh) { sh.id = U.uid('sh'); });
    (copy.minds || []).forEach(function (md) { md.id = U.uid('md'); md._lk = ''; });
    const at = (idx == null ? D.pageIndex : idx) + 1;
    const apply = function () { D.doc.pages.splice(at, 0, copy); emit('pages'); emit('invalidate'); };
    const revert = function () {
      const i = D.doc.pages.indexOf(copy);
      if (i >= 0) D.doc.pages.splice(i, 1);
      D.pageIndex = Math.min(D.pageIndex, D.doc.pages.length - 1);
      emit('pages'); emit('invalidate');
    };
    apply();
    D.history.push({ label: '复制页面', undo: revert, redo: apply });
    D.touch();
    emit('change', { reason: 'page-dup' });
    return copy;
  };

  /* 拖动排序：把第 from 页搬到"移除后数组"的第 to 个位置。
     当前页用 id 反查，不跟着下标漂移——拖完还是停在原来的那一页上。 */
  D.movePage = function (from, to) {
    const pages = D.doc.pages;
    const n = pages.length;
    if (from == null || to == null) return false;
    if (from < 0 || from >= n) return false;
    if (to < 0) to = 0;
    if (to > n - 1) to = n - 1;
    if (from === to) return false;
    const curId = pages[D.pageIndex] && pages[D.pageIndex].id;
    const doMove = function (a, b) {
      const p = pages.splice(a, 1)[0];
      if (!p) return;
      pages.splice(b, 0, p);
      let at = 0;
      for (let i = 0; i < pages.length; i++) if (pages[i].id === curId) { at = i; break; }
      D.pageIndex = at;
      emit('pages'); emit('invalidate');
    };
    doMove(from, to);
    D.history.push({
      label: '调整页面顺序',
      undo: function () { doMove(to, from); },
      redo: function () { doMove(from, to); }
    });
    D.touch();
    emit('change', { reason: 'page-move' });
    return true;
  };

  /* 清空本页：内容全抹掉，模板/纸张/书签留着——草稿页想重新写一遍时最省事 */
  D.clearPage = function (idx) {
    const p = D.doc.pages[idx == null ? D.pageIndex : idx];
    if (!p) return false;
    const at = idx == null ? D.pageIndex : idx;
    const before = JSON.parse(JSON.stringify({
      ink: p.ink || {}, texts: p.texts || {}, tapes: p.tapes || [], shapes: p.shapes || [], minds: p.minds || []
    }));
    const applyEmpty = function () {
      Object.keys(p.ink || {}).forEach(function (k) { p.ink[k] = []; });
      Object.keys(p.texts || {}).forEach(function (k) { p.texts[k] = []; });
      p.tapes = []; p.shapes = []; p.minds = [];
      emit('invalidate'); emit('pages');
    };
    const restore = function (snap) {
      p.ink = JSON.parse(JSON.stringify(snap.ink));
      p.texts = JSON.parse(JSON.stringify(snap.texts));
      p.tapes = JSON.parse(JSON.stringify(snap.tapes));
      p.shapes = JSON.parse(JSON.stringify(snap.shapes));
      p.minds = JSON.parse(JSON.stringify(snap.minds));
      emit('invalidate'); emit('pages');
    };
    applyEmpty();
    D.history.push({
      label: '清空页面',
      undo: function () { restore(before); },
      redo: function () { applyEmpty(); }
    });
    D.touch();
    D.scheduleSave();
    emit('change', { reason: 'page-clear' });
    return at;
  };

  D.removePage = function (idx) {
    if (D.doc.pages.length <= 1) return false;
    const p = D.doc.pages[idx];
    const idx0 = D.pageIndex;
    const apply = function () {
      const i = D.doc.pages.indexOf(p);
      if (i >= 0) D.doc.pages.splice(i, 1);
      D.pageIndex = Math.min(D.pageIndex, D.doc.pages.length - 1);
      if (IB.shapes && IB.shapes.clear) IB.shapes.clear();   // 选中框可能挂在被删的页上
      emit('pages'); emit('invalidate');
    };
    const revert = function () {
      D.doc.pages.splice(idx, 0, p);
      /* 撤销删除应该回到「刚被恢复的那一页」，而不是停在别处 */
      if (idx >= 0) D.pageIndex = Math.min(idx, D.doc.pages.length - 1);
      emit('pages'); emit('invalidate');
    };
    apply();
    D.history.push({ label: '删除页面', undo: revert, redo: apply });
    D.touch();
    emit('change', { reason: 'page-remove' });
    return true;
  };

  D.renamePage = function (idx, title) {
    const p = D.doc.pages[idx];
    if (!p) return;
    const before = p.title || '';
    const apply = function () { p.title = title; emit('pages'); };
    const revert = function () { p.title = before; emit('pages'); };
    apply();
    D.history.push({ label: '重命名页面', undo: revert, redo: apply });
    D.touch();
    D.scheduleSave();
    emit('change', { reason: 'page-title' });
  };

  /* 纸张排版参数（行距 / 页边线 / 页边距）——影响所有页，不是单页模板 */
  D.setPaper = function (patch, label) {
    const before = {};
    Object.keys(patch).forEach(function (k) { before[k] = D.doc.paper[k]; });
    Object.assign(D.doc.paper, patch);
    emit('invalidate');
    D.touch();
    D.history.push({
      label: label || '纸张设置',
      undo: function () { Object.assign(D.doc.paper, before); emit('invalidate'); D.touch(); },
      redo: function () { Object.assign(D.doc.paper, patch); emit('invalidate'); D.touch(); }
    });
    emit('paper');
  };

  D.setPageTemplate = function (idx, template) {
    const p = D.doc.pages[idx];
    if (!p) return;
    const before = p.template;
    p.template = template;
    emit('invalidate');
    D.touch();
    D.history.push({
      label: '切换模板',
      undo: function () { p.template = before; emit('invalidate'); },
      redo: function () { p.template = template; emit('invalidate'); }
    });
    emit('change', { reason: 'template' });
  };

  /* ---------------- 设置 ---------------- */
  D.setSetting = function (key, value) {
    if (!D.doc) return;
    D.doc.settings[key] = value;
    D.touch();
    D.scheduleSave();
    emit('settings', { key: key, value: value });
  };

  D.stats = function () {
    let strokes = 0, points = 0, texts = 0;
    D.doc.pages.forEach(function (p) {
      D.eachStroke(p, function (s) {
        strokes++;
        points += s.points.length;
      });
      D.eachText(p, function () { texts++; });
    });
    return { pages: D.doc.pages.length, layers: D.doc.layers.length, strokes: strokes, points: points, texts: texts };
  };
})(window.IB);