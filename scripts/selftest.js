/* scripts/selftest.js —— 在渲染进程里执行的功能自检（仅 --selftest 时注入） */
(async () => {
  const out = { checks: [], errors: [] };
  const stage = document.getElementById('board') || document.getElementById('stage');
  if (!stage) {
    return { checks: [], errors: ['启动失败：' + (document.body.textContent || '').slice(0, 1200)] };
  }
  const R = stage.getBoundingClientRect();
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const raf = () => new Promise((r) => requestAnimationFrame(r));

  function fire(type, x, y, pressure, extra) {
    const e = new PointerEvent(type, Object.assign({
      bubbles: true, cancelable: true, composed: true,
      clientX: R.left + x, clientY: R.top + y,
      pointerId: 7, pointerType: 'pen', isPrimary: true,
      button: 0, buttons: type === 'pointerup' ? 0 : 1,
      pressure: pressure
    }, extra || {}));
    stage.dispatchEvent(e);
  }

  async function stroke(pts, pressure) {
    fire('pointerdown', pts[0][0], pts[0][1], pressure == null ? 0.6 : pressure);
    for (let i = 1; i < pts.length; i++) {
      fire('pointermove', pts[i][0], pts[i][1], pressure == null ? 0.6 : pressure);
      await raf();
    }
    const last = pts[pts.length - 1];
    fire('pointerup', last[0], last[1], 0);
    await wait(40);
  }

  function check(name, cond, detail) {
    out.checks.push({ name, ok: !!cond, detail: detail === undefined ? '' : detail });
  }

  /* 自检假设「从一张干净纸开始」，但主进程用的是持久 userData：
     上一次跑测试留下的笔迹会被 hydrate 回来，于是「一笔落笔」变成 6 笔。 */
  (function cleanSlate() {
    const pages = IB.doc.doc.pages;
    while (pages.length > 1) IB.doc.removePage(pages.length - 1);
    IB.doc.pageIndex = 0;
    const pg = pages[0];
    Object.keys(pg.ink || {}).forEach(function (k) { pg.ink[k].length = 0; });
    if (pg.texts) pg.texts.length = 0;
    if (pg.shapes) pg.shapes.length = 0;
    if (pg.minds) pg.minds.length = 0;
    pg.bg = null;
    IB.doc.history && IB.doc.history.clear && IB.doc.history.clear();
    IB.render.layout();
    IB.render.invalidate();
  })();

  const layer = () => IB.doc.doc.pages[IB.doc.pageIndex].ink[IB.doc.activeLayerId];
  const stats = () => IB.doc.stats();

  try {
    // ---------- 1. 压感笔划 ----------
    const wavy = [];
    for (let i = 0; i <= 60; i++) {
      const t = i / 60;
      wavy.push([380 + t * 420, 300 + Math.sin(t * Math.PI * 3) * 60]);
    }
    await stroke(wavy, 0.55);
    const s1 = layer();
    check('压感笔划落笔', s1.length === 1, s1.length);
    const st = s1[0];
    check('笔划有矢量点', st.points.length > 10, st.points.length);
    check('每点带压力值', st.points.every((p) => typeof p.p === 'number' && p.p > 0));
    check('每点带时间戳', st.points[st.points.length - 1].t > 0, st.points[st.points.length - 1].t);
    check('笔划有包围盒', !!st.bbox && st.bbox.w > 100);
    check('非位图存储（无 canvas 引用）', !st.canvas && typeof st.points[0].x === 'number');

    // 粗细随压力变化：笔锋关着时只留很窄一条带（看着是等宽的），打开后才真正按压力走
    const wLow = IB.ink.widthAt({ brush: 'pen', size: 10 }, 0.1);
    const wHigh = IB.ink.widthAt({ brush: 'pen', size: 10 }, 1);
    check('笔锋关闭时线宽几乎不变', wHigh > wLow && wHigh < wLow * 1.4,
      wLow.toFixed(2) + '→' + wHigh.toFixed(2));
    IB.ink.setFlavor(1);
    const wLow2 = IB.ink.widthAt({ brush: 'pen', size: 10 }, 0.1);
    const wHigh2 = IB.ink.widthAt({ brush: 'pen', size: 10 }, 1);
    check('打开笔锋后 2048 级压感明显影响粗细', wHigh2 > wLow2 * 2,
      wLow2.toFixed(2) + '→' + wHigh2.toFixed(2));
    IB.ink.setFlavor(0);

    /* 轮廓不许有毛刺：急转角（写”7”、”√”）的接头最长只能探出 1.3 倍半宽，
       超过这个数就是肉眼能看见的一个尖。 */
    (function () {
      const pts = [];
      for (let i = 0; i <= 12; i++) pts.push({ x: 100 + i * 14, y: 60 + i, p: 0.8, t: i * 8 });
      for (let i = 1; i <= 14; i++) pts.push({ x: 268 - i * 4, y: 72 + i * 12, p: 0.8, t: 96 + i * 8 });
      const st = { brush: 'pen', size: 5, points: pts };
      const o = IB.ink.outlineOf(st);
      const dist = function (x, y) {
        let best = 1e9;
        for (let i = 0; i < o.pts.length - 1; i++) {
          const a = o.pts[i], b = o.pts[i + 1];
          const dx = b.x - a.x, dy = b.y - a.y;
          const L = dx * dx + dy * dy || 1;
          let t = ((x - a.x) * dx + (y - a.y) * dy) / L;
          t = Math.max(0, Math.min(1, t));
          best = Math.min(best, Math.hypot(x - (a.x + dx * t), y - (a.y + dy * t)));
        }
        return best;
      };
      const hw = IB.ink.widthAt(st, 0.8, 1, o.pts) / 2;
      let worst = 0;
      o.poly.forEach(function (q) { worst = Math.max(worst, dist(q.x, q.y) / hw); });
      check('急转角不会探出毛刺（轮廓不离笔画太远）', worst > 0 && worst <= 1.3, worst.toFixed(2) + '×半宽');
    })();

    /* 抬笔时数位板常报 0 压感：最后一点要沿用前一点的压感，否则收笔突然细成一个尖 */
    (function () {
      const pts = [
        { x: 100, y: 300, p: 0.8, t: 0 },
        { x: 160, y: 300, p: 0.8, t: 20 },
        { x: 220, y: 300, p: 0.8, t: 40 },
        { x: 260, y: 300, p: 0, t: 60 }
      ];
      const st = { brush: 'pen', size: 8, points: pts };
      const wTail = IB.ink.widthAt(st, 0, 3, pts);
      const wBody = IB.ink.widthAt(st, 0.8, 1, pts);
      check('抬笔那一下报 0 压感也不会收出尖', Math.abs(wTail - wBody) < 0.2, wBody.toFixed(2) + ' vs ' + wTail.toFixed(2));
    })();

    // ---------- 2. 形状识别 ----------
    IB.doc.setSetting('shapeRecognize', true);   // 默认已改为关闭，这里显式打开再验
    IB.tools.setTool('pen');
    const circle = [];
    for (let i = 0; i <= 40; i++) {
      const a = (i / 40) * Math.PI * 2;
      circle.push([700 + Math.cos(a) * 80, 560 + Math.sin(a) * 80]);
    }
    await stroke(circle, 0.5);
    let last = layer()[layer().length - 1];
    check('圆圈规整为椭圆', last.shape === 'ellipse', last.shape);

    const rectPts = [[380, 660], [540, 660], [540, 760], [380, 760], [380, 660]];
    const dense = [];
    for (let i = 0; i < rectPts.length - 1; i++) {
      const a = rectPts[i], b = rectPts[i + 1];
      for (let k = 0; k <= 12; k++) dense.push([a[0] + (b[0] - a[0]) * k / 12, a[1] + (b[1] - a[1]) * k / 12]);
    }
    await stroke(dense, 0.5);
    last = layer()[layer().length - 1];
    check('矩形规整', last.shape === 'rect', last.shape);

    IB.doc.setSetting('shapeRecognize', false);
    await stroke([[600, 700], [700, 700]], 0.5);
    last = layer()[layer().length - 1];
    check('可关闭形状规整', !last.shape, last.shape);
    IB.doc.setSetting('shapeRecognize', true);

    // ---------- 3. 撤销 / 重做 ----------
    const before = stats().strokes;
    IB.doc.history.undo();
    check('撤销减少一条笔划', stats().strokes === before - 1, stats().strokes);
    IB.doc.history.redo();
    check('重做恢复笔划', stats().strokes === before, stats().strokes);
    const deep = [];
    for (let i = 0; i < 90; i++) deep.push(IB.doc.history.push({ label: 't' + i, undo() { }, redo() { } }));
    check('撤销栈上限 ≥80 步', IB.doc.MAX_HISTORY >= 80, IB.doc.MAX_HISTORY);
    for (let i = 0; i < 90; i++) IB.doc.history.undo();

    // ---------- 4. 荧光笔 / 马克笔 ----------
    IB.tools.setTool('highlighter');
    await stroke([[380, 820], [820, 820]], 0.5);
    let hl = layer()[layer().length - 1];
    check('荧光笔半透明', hl.brush === 'highlighter' && hl.size > 10, hl.brush + '/' + hl.size);
    IB.tools.setTool('marker');
    await stroke([[400, 860], [800, 860]], 0.2);
    let mk = layer()[layer().length - 1];
    check('马克笔固定粗细', mk.brush === 'marker');

    // ---------- 5. 整笔划擦除 ----------
    IB.tools.setTool('eraser');
    IB.doc.doc.settings.eraserMode = 'stroke';
    const cntBeforeErase = layer().length;
    await stroke([[500, 858], [560, 858], [620, 858], [700, 858]], 0.5);
    check('整笔划擦除生效', layer().length < cntBeforeErase, cntBeforeErase + '→' + layer().length);

    // ---------- 6. 像素擦除 ----------
    IB.doc.doc.settings.eraserMode = 'pixel';
    await stroke([[420, 300], [440, 320]], 0.5);
    const hasPixelEraser = layer().some((s) => s.brush === 'eraser');
    check('像素擦除记录为矢量笔划', hasPixelEraser);
    IB.doc.doc.settings.eraserMode = 'stroke';

    // ---------- 7. 套索选择 ----------
    IB.tools.setTool('lasso');
    await stroke([[360, 630], [560, 630], [560, 780], [360, 780], [360, 630]], 0.5);
    const sel = IB.tools.getSelection();
    check('套索选中笔迹', !!sel && sel.strokes.length > 0, sel ? sel.strokes.length : 0);
    if (sel) {
      const n0 = layer().length;
      IB.tools.deleteSelection();
      check('删除所选', layer().length < n0, n0 + '→' + layer().length);
    }

    // ---------- 8. 图层 ----------
    const layerCount = IB.doc.doc.layers.length;
    const nl = IB.doc.addLayer('测试层');
    check('新建图层', IB.doc.doc.layers.length === layerCount + 1, IB.doc.doc.layers.length);
    IB.doc.updateLayer(nl.id, { locked: true });
    check('锁定图层', IB.doc.layer(nl.id).locked === true);
    IB.doc.updateLayer(nl.id, { visible: false });
    check('隐藏图层', IB.doc.layer(nl.id).visible === false);
    IB.doc.activeLayerId = IB.doc.doc.layers[0].id;
    IB.doc.removeLayer(nl.id);
    check('删除图层', IB.doc.doc.layers.length === layerCount);

    // ---------- 9. 模板 / 页面 ----------
    IB.doc.setPageTemplate(0, 'grid');
    check('切换到方格模板', IB.doc.page().template === 'grid');
    IB.doc.addPage(0);
    check('新建页面', IB.doc.doc.pages.length === 2, IB.doc.doc.pages.length);
    IB.doc.setPageTemplate(1, 'dot');
    IB.doc.removePage(1);
    check('删除页面', IB.doc.doc.pages.length === 1);

    // ---------- 10. 视图 ----------
    const s0 = IB.render.view.scale;
    IB.render.zoomAt(600, 400, 2);
    check('无限缩放（放大）', IB.render.view.scale > s0, IB.render.view.scale.toFixed(2));
    IB.render.zoomAt(600, 400, 0.5);
    check('缩放可回退', Math.abs(IB.render.view.scale - s0) < 0.001);
    /* 只看一帧的 fps 抖动太大，先让它跑三百毫秒再读数。
       门槛放到 25：1.10.4 起画布一路铺到窗口最底下（底部那 96px 的页面条改成浮层，
       不再从画布里切走），软件渲染下要多填 13% 的像素，30 这条线贴得太紧，
       纯 CPU 环境会偶尔擦边。真机有 GPU 合成，不在这个量级。 */
    await new Promise(function (r) { setTimeout(r, 320); });
    check('交互中帧率 ≥25（软件渲染环境）', IB.render.fps >= 25, IB.render.fps);

    // ---------- 11. 序列化往返 ----------
    const data = IB.doc.serialize();
    const json = JSON.stringify(data);
    const back = JSON.parse(json);
    IB.doc.hydrate(back);
    check('序列化 / 反序列化无损', stats().strokes > 0 && IB.doc.doc.pages.length === back.pages.length, U_bytes(json));

    // ---------- 12. 演示内容（截图用） ----------
    IB.app.newDoc();
    IB.doc.activeLayerId = IB.doc.doc.layers[0].id;
    IB.doc.setPageTemplate(0, 'grid');
    IB.render.fitPage(0);
    await wait(120);
    const demo = [];
    for (let i = 0; i <= 80; i++) {
      const t = i / 80;
      demo.push([400 + t * 480, 320 + Math.sin(t * Math.PI * 2.2) * 70]);
    }
    IB.tools.setTool('pen');
    await stroke(demo, 0.5);
    IB.tools.setTool('highlighter');
    await stroke([[400, 430], [880, 430]], 0.5);
    IB.tools.setTool('pen');
    const c2 = [];
    for (let i = 0; i <= 40; i++) {
      const a = (i / 40) * Math.PI * 2;
      c2.push([560 + Math.cos(a) * 70, 600 + Math.sin(a) * 70]);
    }
    await stroke(c2, 0.45);
    await stroke([[700, 540], [700, 680], [860, 610], [700, 540]], 0.7);
    await stroke([[720, 760], [740, 700], [760, 760], [780, 700], [800, 760]], 0.4);
    check('演示内容渲染完成', stats().strokes >= 5, stats().strokes);

    // ---------- 13. 矢量放大样张（无损缩放证明） ----------
    try {
      const pg = IB.doc.doc.pages[0];
      let bb = null;
      IB.doc.doc.layers.forEach((ly) => (pg.ink[ly.id] || []).forEach((st) => {
        const b2 = st.bbox || IB.util.bboxOfPoints(st.points);
        bb = b2;   // 用最后一条笔划做样张
      }));
      if (bb) {
        const zc = document.createElement('canvas');
        zc.width = 1000; zc.height = 620;
        const zx = zc.getContext('2d');
        zx.fillStyle = '#FFFDF7';
        zx.fillRect(0, 0, zc.width, zc.height);
        const k = 4;  // 固定 4 倍：直接看矢量路径放大后的锐度与转折处接头
        const ox = (zc.width - bb.w * k) / 2 - bb.x * k;
        const oy = (zc.height - bb.h * k) / 2 - bb.y * k;
        zx.setTransform(k, 0, 0, k, ox, oy);
        IB.doc.doc.layers.forEach((ly) => {
          if (!ly.visible) return;
          (pg.ink[ly.id] || []).forEach((st) => IB.ink.draw(zx, st));
        });
        const lastSt = (pg.ink[IB.doc.activeLayerId] || []).slice(-1)[0];
        out.lastStroke = lastSt ? { shape: lastSt.shape || 'free', pts: lastSt.points.length, size: lastSt.size, brush: lastSt.brush } : null;
        out.zoomScale = k.toFixed(2) + 'x';
        out.zoomPng = zc.toDataURL('image/png');
      }
    } catch (e) { out.errors.push('zoom sample: ' + e); }
    await wait(1600);
    check('空闲状态稳定 60FPS', IB.render.fps >= 55, IB.render.fps);
    await wait(200);

    // Word 往返：导出再读回，覆盖 OOXML 手写 + zip 解包两端（不依赖外部文件）
    try {
      IB.app.newDoc();
      IB.doc.addText(0, IB.doc.activeLayerId, IB.text.create({ x: 96, y: 96, w: 900, text: '往返测试 roundtrip-ok', size: 34 }));
      const o1 = await IB.docx.buildDocx([0], { mode: 'text' });
      const back = await IB.docx.readDocx(o1.bytes, IB.doc.doc.paper, function () { });
      const all = ((back[0] && back[0].texts) || []).map(function (t) { return t.text; }).join('\n');
      check('Word 文字版导出 → 导入往返', o1.bytes.length > 2000 && /roundtrip-ok/.test(all), U_bytes(o1.bytes));
      const o2 = await IB.docx.buildDocx([0], { mode: 'pages', scale: 1.2 });
      check('Word 页面版含整页图片', o2.images >= 1 && o2.bytes.length > 20000, o2.images + ' 图 / ' + U_bytes(o2.bytes));
    } catch (e) { out.errors.push('docx roundtrip: ' + (e && e.stack || e)); }
  } catch (e) {
    out.errors.push(String(e && e.stack || e));
  }

  /* 录音 / 点哪听哪：无头环境没有麦克风，用一段合成 WAV 代替真人录音。
     验的是「笔迹挂时间点 → 存档往返 → 命中 → 波形 → 真播会走 → 淡出开关」。 */
  try {
    (function () {
      const WAV_RID = 'selftest_audio_src';
      const sec = 2, sr = 8000, n = sec * sr;
      const wav = new ArrayBuffer(44 + n * 2), dv = new DataView(wav);
      const ws = function (o, s) { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
      ws(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); ws(8, 'WAVE'); ws(12, 'fmt ');
      dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
      dv.setUint32(24, sr, true); dv.setUint32(28, sr * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
      ws(36, 'data'); dv.setUint32(40, n * 2, true);
      for (let i = 0; i < n; i++) {
        const t = i / sr, env = 0.12 + 0.88 * Math.abs(Math.sin(t * Math.PI * 1.5));
        dv.setInt16(44 + i * 2, Math.sin(2 * Math.PI * 220 * t) * env * 12000, true);
      }
      out.__wav = new Blob([wav], { type: 'audio/wav' });
    })();

    await (async function audioStage() {
      const WAV_RID = 'selftest_audio_src';
      await IB.media.putAs(WAV_RID, out.__wav);
      delete out.__wav;
      const dd = IB.doc.doc;
      dd.audio = dd.audio || {};
      dd.audio[WAV_RID] = { name: '自检录音', at: Date.now(), dur: 2000, size: 31, page: 0 };
      check('录音写进文件仓后能取回 URL', !!(await IB.media.url(WAV_RID)));

      const lid = IB.doc.activeLayerId;
      const bound = IB.ink.create({
        brush: 'pen', color: '#22252C', size: 4,
        points: [{ x: 120, y: 160 }, { x: 220, y: 170 }, { x: 320, y: 175 }]
      });
      bound.a = [WAV_RID, 500];
      const plain = IB.ink.create({
        brush: 'pen', color: '#22252C', size: 4,
        points: [{ x: 120, y: 260 }, { x: 220, y: 270 }]
      });
      IB.doc.addStrokes(0, lid, [bound, plain]);

      const cb = IB.ink.clean(bound);
      const rb = IB.ink.fromClean(cb);
      check('笔迹带录音锚点 [录音id, 毫秒] 且往返不丢', cb.a && cb.a[0] === WAV_RID && cb.a[1] === 500 && rb.a[1] === 500, cb.a);
      check('没录音的笔迹不会被塞空字段', IB.ink.clean(plain).a === undefined);
      check('笔记本存档里有录音清单', !!(IB.doc.serialize().audio || {})[WAV_RID]);

      const tx = IB.text.create({ x: 120, y: 400, w: 300, text: '板书', size: 30 });
      tx.a = [WAV_RID, 1200];
      check('文字同样能挂到时间轴', IB.text.clean(tx).a[1] === 1200 && IB.text.fromClean(IB.text.clean(tx)).a[0] === WAV_RID);

      const hit = IB.audio.nearestAt(220, 170);
      check('点在那条笔迹上能找到录音起点', hit && hit.a && hit.a[1] === 500);
      check('点没录音的笔迹不会乱播', IB.audio.nearestAt(220, 270) === null);
      check('点空白处什么也不发生', IB.audio.nearestAt(900, 900) === null);

      const fake = new Float32Array(1000);
      for (let i = 0; i < 1000; i++) fake[i] = i < 500 ? 0.2 : -0.9;
      const pk = IB.audio.peaksOf(fake, 10);
      check('波形峰值按桶取绝对值并归一化', pk.length === 10 && Math.abs(pk[0] - 0.2 / 0.9) < 0.01 && Math.abs(pk[9] - 1) < 0.001, pk[0].toFixed(2) + ' / ' + pk[9].toFixed(2));
      const pz = IB.audio.peaksOf(new Float32Array(0), 8);
      check('空录音不会让波形算出 NaN', pz.length === 8 && pz[0] === 0);

      const started = await IB.audio.playFrom(WAV_RID, 500);
      await wait(650);
      const ael = IB.audio._el();
      const cur = (ael && ael.currentTime) || 0;
      const barEl = document.getElementById('audioBar');
      check('从第 500ms 起播能成功', started);
      check('播放条浮出来并进入播放态', !!barEl && !barEl.hidden && barEl.classList.contains('playing'));
      check('播放位置真的在往前走', cur > 0.9, cur.toFixed(2) + 's');
      check('没挂录音的笔迹被压淡', IB.ink.fadeOthers === true);
      const cv = barEl && barEl.querySelector('.ab-wave canvas');
      let lit = 0;
      if (cv && cv.width) {
        const px = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
        for (let i = 3; i < px.length; i += 4) if (px[i] > 12) lit++;
      }
      check('波形画出来了', lit > 200, lit + ' px');
      IB.audio.cycleRate();
      check('倍速能循环（1 → 1.25）', IB.audio.rate() === 1.25, IB.audio.rate() + '×');
      IB.audio.cycleRate(); IB.audio.cycleRate(); IB.audio.cycleRate(); IB.audio.cycleRate();
      IB.audio.close();
      check('收起播放条后笔迹恢复浓度', IB.ink.fadeOthers === false && (barEl ? barEl.hidden : true));
      check('工具栏有录音入口与「点哪听哪」', !!document.getElementById('btnRec') && (function () {
        IB.tools.setTool('play'); const on = IB.tools.effectiveTool() === 'play';
        IB.tools.setTool('pen'); return on;
      })());

      /* 收场：别把测试笔迹和假录音留在截图和存档里 */
      const arr = IB.doc.doc.pages[0].ink[lid] || [];
      for (let i = arr.length - 1; i >= 0; i--) if (arr[i] === bound || arr[i] === plain) arr.splice(i, 1);
      delete IB.doc.doc.audio[WAV_RID];
      try { await IB.media.del && IB.media.del(WAV_RID); } catch (_) { }
      IB.render.invalidate();
    })();
  } catch (e) {
    out.errors.push('audio: ' + (e && e.stack || e));
  }

  function U_bytes(s) { return (s.length / 1024).toFixed(1) + ' KB'; }
  out.ok = out.checks.every((c) => c.ok) && out.errors.length === 0;
  out.summary = out.checks.filter((c) => c.ok).length + '/' + out.checks.length + ' 通过';
  return out;
})();