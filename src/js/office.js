/* InkBoard - office.js
 * Office 文档：借 LibreOffice 做后台排版引擎。
 *
 * 为什么不是把 LibreOffice 的窗口塞进来：原生窗口没法跨平台嵌进 Electron 的渲染层
 * （macOS/Windows 的窗口合成不允许，也不好管焦点和输入法）。所以走一条更稳的路——
 *   soffice --headless 把 docx/pptx/xlsx 排成 PDF → InkBoard 把每页当纸铺上 →
 *   笔直接压在上面批注 → 要改原文就一键跳回真正的 LibreOffice，存盘回来点「重新排版」。
 * 好处是排版保真是 LibreOffice 自己给的，批注是 InkBoard 自己的墨迹，两边都不将就。
 */
window.IB = window.IB || {};
(function (IB) {
  'use strict';
  const O = (IB.office = {});

  O.EXTS = ['docx', 'doc', 'pptx', 'ppt', 'xlsx', 'xls', 'odt', 'odp', 'ods', 'rtf', 'csv'];
  O.LABEL = {
    docx: 'Word', doc: 'Word', rtf: 'RTF', odt: 'Writer',
    pptx: 'PowerPoint', ppt: 'PowerPoint', odp: 'Impress',
    xlsx: 'Excel', xls: 'Excel', csv: 'CSV', ods: 'Calc'
  };

  O.ext = function (name) {
    const m = String(name || '').match(/\.([a-z0-9]+)$/i);
    return m ? m[1].toLowerCase() : '';
  };
  O.isOfficeFile = function (name) { return O.EXTS.indexOf(O.ext(name)) >= 0; };
  O.kindOf = function (name) {
    const e = O.ext(name);
    if (e === 'pptx' || e === 'ppt' || e === 'odp') return 'impress';
    if (e === 'xlsx' || e === 'xls' || e === 'csv' || e === 'ods') return 'calc';
    return 'writer';
  };

  let statusCache = null;
  O.status = async function (force) {
    if (statusCache && !force) return statusCache;
    if (!window.inkboard || !window.inkboard.officeStatus) {
      statusCache = { ok: false, bin: '', reason: 'web' };
      return statusCache;
    }
    try { statusCache = await window.inkboard.officeStatus(); }
    catch (e) { statusCache = { ok: false, bin: '', reason: e.message || 'error' }; }
    return statusCache;
  };

  /* 转换：把 base64 交给主进程，拿回 PDF 字节和原件路径。
     进度文案按时间往后推——LibreOffice 冷启动要几秒，用户需要知道「是在干活，不是卡死」。 */
  O.convert = function (file, onStage) {
    return new Promise(function (resolve, reject) {
      if (!window.inkboard || !window.inkboard.officeConvert) {
        reject(new Error('浏览器模式下没有 LibreOffice，请在桌面端使用'));
        return;
      }
      const stages = [
        [0, '把文件交给 LibreOffice'],
        [1400, 'LibreOffice 正在排版'],
        [4800, '排版中，图多的文档会久一点'],
        [10000, '还在排，稍等一下']
      ];
      let i = 0;
      let timer = 0;
      const say = function () {
        if (i >= stages.length) return;
        try { if (onStage) onStage(stages[i][1]); } catch (_) { }
        i++;
        if (i < stages.length) {
          timer = setTimeout(say, Math.max(600, stages[i][0] - stages[i - 1][0]));
        }
      };
      say();
      window.inkboard.officeConvert({ name: file.name, b64: file.b64 })
        .then(function (r) { clearTimeout(timer); resolve(r); })
        .catch(function (e) { clearTimeout(timer); reject(e); });
    });
  };

  /* 一步到位：文件 → PDF 页 → 铺到当前文档。返回 { ok, pages, meta } */
  O.importFile = async function (file, opts) {
    opts = opts || {};
    const pages = await O.convert(file, opts.onStage);
    if (!pages || !pages.ok) {
      const err = new Error(pages && pages.error === 'no-libreoffice' ? 'no-libreoffice' : (pages && pages.error) || 'convert-failed');
      err.detail = (pages && pages.detail) || '';
      throw err;
    }
    if (opts.onStage) opts.onStage('把每一页排到纸上');
    const bytes = IB.storage.b64ToBytes(pages.pdfB64);
    const imgs = await IB.pdf.open(bytes, function (i, n) {
      if (opts.onProgress) opts.onProgress(i, n);
    }, { name: pages.name, b64: pages.pdfB64 });
    const meta = {
      name: pages.name,
      srcPath: pages.srcPath,
      pdfPath: pages.pdfPath,
      dir: pages.dir,
      kind: O.kindOf(pages.name),
      pages: imgs.length,
      at: Date.now()
    };
    O.remember(meta);
    return { ok: true, pages: imgs, meta: meta, ms: pages.ms };
  };

  /* 铺页：无限画布走纵向长列，分页模式走替换/追加 */
  O.place = function (pages, mode) {
    if (IB.doc.isCanvas && IB.doc.isCanvas()) {
      IB.ui.importPdfPagesToCanvas(pages, { office: true });
      return { mode: 'canvas' };
    }
    const info = IB.pdf.applyToDoc(pages, mode || 'append');
    if (typeof info.firstIndex === 'number') IB.doc.pageIndex = info.firstIndex;
    IB.render.layout();
    IB.render.fitPage(IB.doc.pageIndex);
    IB.ui.refreshAll();
    IB.render.invalidate();
    return info;
  };

  /* 记住原件：重开笔记还能「在 LibreOffice 里打开」「重新排版」 */
  O.remember = function (meta) {
    try {
      const s = IB.doc.doc.settings || (IB.doc.doc.settings = {});
      s.office = s.office || {};
      s.office.last = Object.assign({}, meta);
      IB.doc.touch();
      IB.doc.scheduleSave();
    } catch (_) { }
  };
  O.last = function () {
    try { return (IB.doc.doc.settings || {}).office && IB.doc.doc.settings.office.last; }
    catch (_) { return null; }
  };

  O.openSource = async function (meta) {
    const m = meta || O.last();
    if (!m || !m.srcPath) return false;
    if (!window.inkboard || !window.inkboard.officeOpen) return false;
    const r = await window.inkboard.officeOpen(m.srcPath);
    return !!(r && r.ok);
  };

  /* 重新排版：原件改过之后，把新排出来的页换回原处，笔迹不动。
     分页模式：页是「纸 + 底图」，换底图不碰图层上的墨迹，稳。
     画布模式：PDF 页是作为图片对象铺着的，靠导入时打的 _office 标记找回它们；
     标记只活在一次会话里（重新打开笔记就不认识了），所以找不到时宁可明说，也不乱猜。 */
  O.reflow = async function (opts) {
    opts = opts || {};
    const m = O.last();
    if (!m) throw new Error('这份笔记还没有关联过 Office 原件');
    if (!opts.b64) {
      const bin = await O.status(true);
      if (!bin || !bin.ok) throw new Error('no-libreoffice');
    }
    let b64 = opts.b64;
    if (!b64) {
      if (opts.onStage) opts.onStage('重新读原件');
      const bytes = await O.readSourceBytes(m.srcPath);
      if (!bytes) throw new Error('原件找不到了，可能被移动或删除了');
      b64 = IB.storage.bytesToB64(bytes);
    }
    const out = await O.convert({ name: m.name, b64: b64 }, opts.onStage);
    if (!out.ok) throw new Error(out.error || 'convert-failed');
    if (opts.onStage) opts.onStage('换回原来的位置');
    const imgs = await IB.pdf.open(IB.storage.b64ToBytes(out.pdfB64), null, { name: m.name, b64: out.pdfB64 });
    const applied = O.applyReflow(imgs);
    if (!applied) throw new Error('no-anchor');
    O.remember(Object.assign({}, m, { pages: imgs.length, at: Date.now() }));
    return imgs.length;
  };

  O.readSourceBytes = async function (p) {
    if (!window.inkboard || !window.inkboard.readPath) return null;
    const r = await window.inkboard.readPath(p);
    if (!r || !r.ok) return null;
    return IB.storage.b64ToBytes(r.b64);
  };

  O.applyReflow = function (pages) {
    if (!pages || !pages.length) return 0;
    const doc = IB.doc.doc;
    if (IB.doc.isCanvas && IB.doc.isCanvas()) {
      const idx = IB.doc.pageIndex;
      const pg = doc.pages[idx];
      const targets = (pg.shapes || []).filter(function (s) { return s.kind === 'image' && s._office; });
      if (!targets.length) return 0;
      const before = IB.shapes.beginChange ? IB.shapes.beginChange(idx) : null;
      /* 新版本页数变少时，多出来的旧页整张拿掉，不然画布下面会挂着一截旧内容 */
      const extra = targets.slice(pages.length);
      if (extra.length) {
        pg.shapes = (pg.shapes || []).filter(function (sh) { return extra.indexOf(sh) < 0; });
      }
      targets.slice(0, pages.length).forEach(function (s, i) {
        const b = IB.shapes.box(s);
        const cx = b.x + b.w / 2;
        const ratio = (pages[i].h || 1) / (pages[i].w || 1);
        s.pdf = pages[i].pdfId; s.n = pages[i].n; s.src = '';
        s.w = Math.round(b.w);
        s.h = Math.round(b.w * ratio);
        s.x = Math.round(cx - s.w / 2);
        s.y = Math.round(b.y);
      });
      IB.shapes.clear();
      IB.doc.touch();
      IB.doc.emit('pages');
      IB.render.invalidate();
      IB.render.invalidateLive();
      IB.doc.scheduleSave();
      if (before != null) IB.shapes.commitChange(idx, before, '重新排版');
      return targets.length;
    }
    /* 分页：从前往后，把之前导入的 PDF 页底图换掉，笔迹在图层上不受影响 */
    let i = 0;
    doc.pages.forEach(function (p) {
      if (p.bg && (p.bg.type === 'pdf' || p.bg.type === 'pdfpage') && i < pages.length) {
        p.bg = IB.pdf.bgOf(pages[i]);
        p.w = pages[i].w; p.h = pages[i].h;
        i++;
      }
    });
    if (!i) return 0;
    IB.doc.touch();
    IB.doc.emit('pages');
    IB.doc.emit('invalidate');
    IB.doc.scheduleSave();
    return i;
  };
})(window.IB);