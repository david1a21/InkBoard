/* InkBoard - audio.js
 * 上课录音，笔迹跟着声音走：点某一行字，就从那句话开始听。
 *
 * 机制照 Xournal++（GPL-2）的思路独立实现，没有搬它一行代码——它给每一笔存
 * 「哪段录音 + 相对开始的毫秒」，播放时按这个毫秒 seek。就这么简单，值钱的是
 * 那个「点哪听哪」的交互，不是代码。
 *
 * 三处和它不一样的取舍，都写清楚：
 *
 * ① 录音文件进 IndexedDB（复用 media.js 那个文件仓），笔记本 JSON 里只留
 *    a = [录音 id, 毫秒]。一小时课约 25MB，base64 塞进存档会让每次自动保存
 *    都卡住——这个坑插视频那次已经踩过一遍了。
 *    代价和视频一样：录音只跟着录音的那台设备走。换机器打开会明确告诉你
 *    「这段录音不在这台设备上」，而不是假装在播。
 *
 * ② 波形自己算（decodeAudioData 抽 480 个峰值）。不是装饰：四十分钟的课，
 *    一根进度条根本找不着位置，得能看着声音的形状跳。
 *
 * ③ 播放（也就是播放条打开）时，没挂录音的笔迹变淡。Xournal++ 叫 fadeOutNonAudio，
 *    作用是一样的：一眼看出「这几页我压根没在写」。
 */
window.IB = window.IB || {};
(function (IB) {
  'use strict';
  const U = IB.util;
  const A = (IB.audio = {});

  /* ---------------- 状态 ---------------- */
  let rec = null;            // 正在录音：{id, t0, mr, chunks, stream, page, at, name}
  let cur = null;            // 当前装进播放器的录音 id
  let rate = 1;
  let el = null;             // 全局唯一的 <audio>
  let mounted = false;
  let bar = null, pill = null, menu = null;
  let tickTimer = 0, pillTimer = 0;
  const peaksCache = new Map();
  let ac = null;
  let lastPos = 0;           // 暂停时的位置（切录音/收起时用）

  const SKIP = 5;            // 快退/快进 5 秒
  const RATES = [1, 1.25, 1.5, 2, 0.75];

  /* ---------------- 数据 ---------------- */
  function lib() {
    const d = IB.doc && IB.doc.doc;
    if (!d) return {};
    if (!d.audio) d.audio = {};
    return d.audio;
  }
  A.lib = lib;
  A.get = function (rid) { return lib()[rid] || null; };
  A.isRec = function () { return !!rec; };
  A.recId = function () { return rec ? rec.id : null; };
  /* 当前时刻在这段录音里是第几毫秒；没在录返回 -1 */
  A.offset = function () { return rec ? Math.max(0, Math.round(U.now() - rec.t0)) : -1; };
  A.rate = function () { return rate; };

  /* 把一个对象挂到「录音的第几毫秒」。笔迹和文字共用同一种字段：a = [录音 id, 毫秒]。
     用数组而不是两个字段，是因为它会被写进每一条笔迹：存档里三条笔就是三个对象，
     键名省下来的字节是实打实的。 */
  A.bind = function (obj, atMs) {
    if (!rec || !obj) return obj;
    const off = atMs == null ? A.offset() : atMs;
    if (!(off >= 0)) return obj;
    obj.a = [rec.id, Math.max(0, Math.round(off))];
    return obj;
  };

  /* 这本书里的录音，按时间排 */
  A.all = function () {
    const L = lib();
    return Object.keys(L).map(function (k) {
      return Object.assign({ id: k }, L[k]);
    }).sort(function (a, b) { return (a.at || 0) - (b.at || 0); });
  };
  /* 当前页能用的（录音时停在这一页，或这一页有笔迹挂了它） */
  A.byPage = function (pageIdx) {
    const pi = pageIdx == null ? IB.doc.pageIndex : pageIdx;
    const used = {};
    const page = IB.doc.doc && IB.doc.doc.pages && IB.doc.doc.pages[pi];
    if (page && page.ink) {
      Object.keys(page.ink).forEach(function (lid) {
        (page.ink[lid] || []).forEach(function (st) { if (st.a) used[st.a[0]] = 1; });
      });
      (page.texts ? Object.keys(page.texts) : []).forEach(function (lid) {
        (page.texts[lid] || []).forEach(function (t) { if (t.a) used[t.a[0]] = 1; });
      });
    }
    return A.all().filter(function (r) { return used[r.id] || r.page === pi; });
  };

  /* ---------------- 录音 ---------------- */
  A.canRecord = function () {
    return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder);
  };

  function pickMime() {
    if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return '';
    const list = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
    for (let i = 0; i < list.length; i++) {
      try { if (MediaRecorder.isTypeSupported(list[i])) return list[i]; } catch (_) { }
    }
    return '';
  }

  function stamp(d) {
    const t = new Date(d || Date.now());
    const p = function (n) { return (n < 10 ? '0' : '') + n; };
    return p(t.getMonth() + 1) + '-' + p(t.getDate()) + ' ' + p(t.getHours()) + ':' + p(t.getMinutes());
  }

  A.start = async function () {
    if (rec) return true;
    if (!A.canRecord()) {
      toast('这个环境不给录音：桌面版和手机 App 里才能录');
      return false;
    }
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }
      });
    } catch (e) {
      toast('没拿到麦克风：' + ((e && e.name) || '权限被拒'));
      return false;
    }
    const mime = pickMime();
    let mr;
    try {
      mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    } catch (e) {
      try { stream.getTracks().forEach(function (t) { t.stop(); }); } catch (_) { }
      toast('这台设备的录音器起不来');
      return false;
    }
    const id = 'aud_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
    const chunks = [];
    mr.ondataavailable = function (e) { if (e.data && e.data.size) chunks.push(e.data); };
    /* 1 秒一片：万一进程被杀，最多丢最后一秒，而不是整节课 */
    try { mr.start(1000); } catch (_) { mr.start(); }

    rec = { id: id, t0: U.now(), mr: mr, chunks: chunks, stream: stream, page: IB.doc.pageIndex, at: Date.now(), name: stamp() };
    mount();
    syncRecUI();
    document.body.classList.add('audio-rec');
    if (IB.tools && IB.tools.effectiveTool() === 'play') IB.tools.setTool('pen');
    toast('开始录音了，接下来写的每一笔都会记住时间点', 2600);
    return true;
  };

  A.stop = function () {
    return new Promise(function (resolve) {
      if (!rec) { resolve(null); return; }
      const r = rec;
      rec = null;
      document.body.classList.remove('audio-rec');
      syncRecUI();

      const finish = async function () {
        try { r.stream.getTracks().forEach(function (t) { t.stop(); }); } catch (_) { }
        const dur = Math.max(300, Math.round(U.now() - r.t0));
        const blob = new Blob(r.chunks, { type: (r.mr && r.mr.mimeType) || 'audio/webm' });
        if (!blob.size) { toast('这段录音是空的，没存'); resolve(null); return; }
        try { await IB.media.putAs(r.id, blob); } catch (e) {
          toast('录音存不进本地仓：' + ((e && e.message) || e));
          resolve(null);
          return;
        }
        const L = lib();
        L[r.id] = { name: r.name, at: r.at, dur: dur, size: Math.round(blob.size / 1024), page: r.page };
        /* 录音本身不改变笔迹，但它让文档多了引用，得存一次 */
        if (IB.doc.touch) IB.doc.touch();
        if (IB.doc.scheduleSave) IB.doc.scheduleSave();
        A.show(r.id);
        drawWave();
        toast('录完了，' + fmt(dur / 1000) + '。用「点哪听哪」点任意一行字就能跳过去', 3600);
        resolve(L[r.id]);
      };

      try {
        if (r.mr && r.mr.state !== 'inactive') {
          r.mr.onstop = function () { finish(); };
          r.mr.stop();
        } else {
          finish();
        }
      } catch (e) {
        finish();
      }
    });
  };

  A.toggleRec = function () { return rec ? A.stop() : A.start(); };

  /* ---------------- 播放 ---------------- */
  function audioEl() {
    if (el) return el;
    el = new Audio();
    el.preload = 'metadata';
    el.addEventListener('ended', function () { stopTick(); lastPos = 0; syncPlayUI(); drawWave(); });
    el.addEventListener('error', function () {
      if (!cur) return;
      toast('这段录音放不出来（文件可能不在这台设备上）');
    });
    el.addEventListener('timeupdate', function () { if (!tickTimer) syncPlayUI(); });
    return el;
  }

  /* 供验收脚本/排查用：拿到那个 <audio> 本体 */
  A._el = function () { return el || audioEl(); };

  function fmt(sec) {
    sec = Math.max(0, Math.round(sec || 0));
    const m = Math.floor(sec / 60), s = sec % 60;
    return m + ':' + (s < 10 ? '0' : '') + s;
  }
  A.fmt = fmt;

  function once(ev, ms) {
    return new Promise(function (resolve) {
      const t = setTimeout(function () { cleanup(); resolve(false); }, ms || 4000);
      function on() { cleanup(); resolve(true); }
      function cleanup() { clearTimeout(t); try { el.removeEventListener(ev, on); } catch (_) { } }
      el.addEventListener(ev, on);
    });
  }

  /* 从某段录音的第几毫秒开始播 */
  A.playFrom = async function (rid, ms) {
    const info = A.get(rid);
    if (!info) { toast('找不到这段录音'); return false; }
    const url = await IB.media.url(rid);
    if (!url) { toast('这段录音不在这台设备上（录音跟着设备走，不跟着笔记本走）', 4200); return false; }
    const a = audioEl();
    if (a.dataset.rid !== rid || a.src.indexOf(url) < 0) {
      a.src = url;
      a.dataset.rid = rid;
      if (a.readyState < 1) await once('loadedmetadata', 5000);
      peaksFor(rid).then(function (p) { if (p) drawWave(); });
    }
    const dur = isFinite(a.duration) ? a.duration : (info.dur || 0) / 1000;
    const want = Math.max(0, (ms || 0) / 1000);
    const seek = Math.min(want, Math.max(0, dur - 0.06));
    try { if (a.readyState >= 1) a.currentTime = seek; } catch (_) { }
    a.playbackRate = rate;
    try { await a.play(); } catch (e) {
      toast('播放没起来：' + ((e && e.message) || e.name || e));
      return false;
    }
    cur = rid;
    lastPos = seek;
    A.fade(true);
    showUI();
    startTick();
    drawWave();
    syncPlayUI();
    return true;
  };

  /* 点页面某处：命中有录音的笔迹 → 从那一笔的时刻播；什么都没点到 → 接着播 */
  A.playAt = async function (x, y) {
    const st = A.nearestAt(x, y);
    if (st && st.a) {
      flashStroke(st);
      return A.playFrom(st.a[0], st.a[1]);
    }
    const list = A.byPage();
    if (!list.length) { toast('这本笔记还没有录音。点左边的麦克风开始录', 2600); return false; }
    const a = audioEl();
    const rid = (cur && A.get(cur)) ? cur : list[list.length - 1].id;
    const at = (a.dataset.rid === rid && !a.paused) ? a.currentTime * 1000 : (a.dataset.rid === rid ? a.currentTime * 1000 : lastPos * 1000);
    return A.playFrom(rid, at);
  };

  /* 屏幕 15px 以内、挂了录音的最近一笔（和 Xournal++ 的 ACTION_RADIUS 一个量级） */
  A.nearestAt = function (x, y, pageIdx) {
    const d = IB.doc && IB.doc.doc;
    if (!d) return null;
    const pi = pageIdx == null ? IB.doc.pageIndex : pageIdx;
    const page = d.pages && d.pages[pi];
    if (!page) return null;
    const scale = (IB.render && IB.render.view && IB.render.view.scale) || 1;
    const r = 15 / Math.max(0.05, scale);
    let best = null, bestD = Infinity;
    const ink = page.ink || {};
    Object.keys(ink).forEach(function (lid) {
      (ink[lid] || []).forEach(function (st) {
        if (!st.a || !st.points || !st.points.length) return;
        if (!IB.ink.hit(st, x, y, r)) return;
        const p0 = st.points[0];
        const dd = Math.hypot(p0.x - x, p0.y - y);
        if (dd < bestD) { bestD = dd; best = st; }
      });
    });
    return best;
  };

  /* 点中的那一笔闪一下，否则用户不知道「点哪听哪」到底听到了哪 */
  let flashTimer = 0, flashSt = null;
  function flashStroke(st) {
    flashSt = st;
    if (flashTimer) clearTimeout(flashTimer);
    if (IB.render && IB.render.invalidate) IB.render.invalidate();
    flashTimer = setTimeout(function () {
      flashTimer = 0; flashSt = null;
      if (IB.render && IB.render.invalidate) IB.render.invalidate();
    }, 700);
  }
  A.flashStrokeOf = function (st) { return flashSt === st ? 1 : 0; };

  A.isPlaying = function () { return !!(el && cur && !el.paused && !el.ended); };
  A.isOpen = function () { return !!(bar && !bar.hidden && cur); };
  A.toggle = function () {
    const a = audioEl();
    if (!cur) {
      const list = A.byPage();
      if (!list.length) { toast('这本笔记还没有录音', 2000); return; }
      return A.playFrom(list[list.length - 1].id, lastPos * 1000 || 0);
    }
    if (a.paused) {
      a.play().then(function () { startTick(); syncPlayUI(); A.fade(true); }).catch(function () { });
    } else {
      lastPos = a.currentTime;
      a.pause();
      stopTick(); syncPlayUI();
    }
  };

  A.seek = function (delta) {
    const a = audioEl();
    if (!cur) return;
    const dur = isFinite(a.duration) ? a.duration : 0;
    a.currentTime = Math.max(0, Math.min(dur || 1e9, a.currentTime + delta));
    lastPos = a.currentTime;
    syncPlayUI(); drawWave();
  };

  A.seekTo = function (sec) {
    const a = audioEl();
    if (!cur) return;
    a.currentTime = Math.max(0, sec);
    lastPos = a.currentTime;
    syncPlayUI(); drawWave();
  };

  A.cycleRate = function () {
    const i = RATES.indexOf(rate);
    rate = RATES[(i + 1) % RATES.length];
    if (el) el.playbackRate = rate;
    syncPlayUI();
    return rate;
  };

  A.close = function () {
    if (el) { try { el.pause(); } catch (_) { } }
    cur = null;
    lastPos = 0;
    stopTick();
    A.fade(false);
    if (bar) bar.hidden = true;
    if (menu) menu.hidden = true;
  };

  /* 没录音的笔迹变淡。开关放在 ink/text 里，因为它们各自管自己的绘制 */
  A.fade = function (on) {
    const v = !!on && !!cur;
    if (IB.ink) IB.ink.fadeOthers = v;
    if (IB.render && IB.render.invalidate) IB.render.invalidate();
  };
  A.fadeOn = function () { return !!(IB.ink && IB.ink.fadeOthers); };

  /* ---------------- 波形 ---------------- */
  /* 抽峰值：每桶取绝对值最大的那个采样。归一化到 1，免得一段特别响的录音
     把整条压成一条缝——课上有人咳嗽一声就把波形全毁了。 */
  function peaksOf(buf, n) {
    const ch = buf && buf.getChannelData ? buf.getChannelData(0) : buf;
    const out = new Float32Array(n);
    if (!ch || !ch.length) return out;
    const step = Math.max(1, Math.floor(ch.length / n));
    for (let i = 0; i < n; i++) {
      let m = 0;
      const s = i * step, e = Math.min(ch.length, s + step);
      for (let j = s; j < e; j++) {
        const v = ch[j] < 0 ? -ch[j] : ch[j];
        if (v > m) m = v;
      }
      out[i] = m;
    }
    let mx = 0;
    for (let i = 0; i < n; i++) if (out[i] > mx) mx = out[i];
    if (mx > 0.0001) for (let i = 0; i < n; i++) out[i] = out[i] / mx;
    return out;
  }
  A.peaksOf = peaksOf;

  async function peaksFor(rid) {
    if (peaksCache.has(rid)) return peaksCache.get(rid);
    try {
      const url = await IB.media.url(rid);
      if (!url) return null;
      const ab = await (await fetch(url)).arrayBuffer();
      if (!ac) ac = new (window.AudioContext || window.webkitAudioContext)();
      const buf = await ac.decodeAudioData(ab.slice(0));
      const p = peaksOf(buf, 480);
      peaksCache.set(rid, p);
      return p;
    } catch (e) {
      return null;
    }
  }

  function drawWave() {
    if (!bar || bar.hidden) return;
    const cv = bar.querySelector('.ab-wave canvas');
    const wrap = cv && cv.parentElement;
    if (!cv || !wrap) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = wrap.clientWidth, H = wrap.clientHeight;
    if (!W || !H) return;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
      cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
      cv.style.width = W + 'px'; cv.style.height = H + 'px';
    }
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const pk = cur ? peaksCache.get(cur) : null;
    const a = audioEl();
    const dur = (cur && el && isFinite(a.duration)) ? a.duration : 0;
    const t = (cur && el) ? a.currentTime : 0;
    const prog = dur ? Math.max(0, Math.min(1, t / dur)) : 0;
    if (!pk) {
      g.fillStyle = 'rgba(239,232,219,.16)';
      g.fillRect(0, H / 2 - 1, W, 2);
      if (cur) peaksFor(cur).then(function () { drawWave(); });
      return;
    }
    const n = pk.length;
    const bw = W / n;
    const mid = H / 2;
    for (let i = 0; i < n; i++) {
      const h = Math.max(2, pk[i] * (H - 8));
      const played = (i + 0.5) / n <= prog;
      g.fillStyle = played ? 'rgba(224,179,124,.95)' : 'rgba(239,232,219,.24)';
      g.fillRect(i * bw, mid - h / 2, Math.max(1, bw - 0.6), h);
    }
    /* 播放头：一根 1.5px 的亮线，比任何数字都直观 */
    const x = Math.round(prog * W) + 0.5;
    g.fillStyle = 'rgba(255,246,232,.9)';
    g.fillRect(x - 0.75, 2, 1.5, H - 4);
  }
  A.drawWave = drawWave;

  /* ---------------- 界面 ---------------- */
  function toast(msg, ms) {
    if (IB.ui && IB.ui.toast) IB.ui.toast(msg, ms);
    else console.log('[audio]', msg);
  }

  function css() {
    return [
      '.ab{position:fixed;left:50%;bottom:18px;transform:translateX(-50%);display:flex;align-items:center;gap:7px;',
      'padding:7px 9px;border-radius:14px;background:var(--panel,var(--surface-solid,#221E1A));',
      'border:1px solid var(--line,rgba(255,255,255,.09));box-shadow:var(--shadow,0 18px 48px rgba(0,0,0,.45));',
      'z-index:70;font:12px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;color:var(--text,#EFE8DB);',
      '-webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px);}',
      '.ab[hidden]{display:none}',
      '.ab button{border:0;background:none;color:inherit;font:inherit;cursor:pointer;border-radius:8px;}',
      '.ab button:hover{background:rgba(255,255,255,.07)}',
      '.ab-pp{width:32px;height:32px;display:grid;place-items:center;background:var(--accent,#C8925A)!important;color:#1A1512!important;}',
      '.ab-pp svg{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round}',
      '.ab-pp .i-play{fill:currentColor;stroke:none}',
      '.ab.playing .i-play{display:none}',
      '.ab:not(.playing) .i-pause{display:none}',
      '.ab-jump{height:26px;padding:0 7px;font-size:11px;color:var(--muted,#9C9184);letter-spacing:.2px}',
      '.ab-wave{position:relative;width:min(320px,32vw);height:30px;border-radius:8px;background:rgba(0,0,0,.24);overflow:hidden;cursor:pointer}',
      '.ab-wave canvas{display:block}',
      '.ab-clock{font-variant-numeric:tabular-nums;color:var(--muted,#9C9184);font-size:11px;white-space:nowrap;min-width:74px;text-align:center}',
      '.ab-rate{height:26px;padding:0 8px;font-size:11.5px;font-weight:600;color:var(--accent-2,#E0B37C)}',
      '.ab-pick{height:26px;padding:0 9px;font-size:11px;color:var(--muted,#9C9184);white-space:nowrap;min-width:44px}',
      '.ab-ear{width:28px;height:28px;display:grid;place-items:center;color:var(--muted,#9C9184)}',
      '.ab-ear svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round}',
      '.ab-ear.on{color:#1A1512!important;background:var(--accent-2,#E0B37C)!important}',
      '.ab-close{width:24px;height:24px;font-size:15px;line-height:1;color:var(--muted,#9C9184)}',
      '.ab-menu{position:fixed;z-index:71;min-width:186px;max-height:264px;overflow:auto;padding:6px;border-radius:12px;',
      'background:var(--panel,var(--surface-solid,#221E1A));border:1px solid var(--line,rgba(255,255,255,.09));',
      'box-shadow:var(--shadow,0 18px 48px rgba(0,0,0,.45));font:12px/1.4 -apple-system,"PingFang SC",system-ui,sans-serif;color:var(--text,#EFE8DB)}',
      '.ab-menu[hidden]{display:none}',
      '.ab-menu b{display:block;padding:5px 8px 4px;font-size:10.5px;font-weight:600;letter-spacing:.08em;color:var(--muted,#9C9184);text-transform:uppercase}',
      '.ab-menu a{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:7px 8px;border-radius:8px;cursor:pointer;text-decoration:none;color:inherit}',
      '.ab-menu a:hover{background:rgba(255,255,255,.07)}',
      '.ab-menu a i{font-style:normal;color:var(--muted,#9C9184);font-size:11px;font-variant-numeric:tabular-nums}',
      '.ab-rec{position:fixed;top:64px;left:50%;transform:translateX(-50%);z-index:70;display:flex;align-items:center;gap:9px;',
      'padding:7px 9px 7px 12px;border-radius:999px;background:rgba(28,22,18,.92);border:1px solid rgba(224,112,95,.36);',
      'box-shadow:0 10px 30px rgba(0,0,0,.42);color:#EFE8DB;font:12px/1 -apple-system,"PingFang SC",system-ui,sans-serif}',
      '.ab-rec[hidden]{display:none}',
      '.ab-rec .dot{width:8px;height:8px;border-radius:50%;background:#E0705F;box-shadow:0 0 0 0 rgba(224,112,95,.55);animation:abPulse 1.6s infinite}',
      '@keyframes abPulse{0%{box-shadow:0 0 0 0 rgba(224,112,95,.55)}70%{box-shadow:0 0 0 9px rgba(224,112,95,0)}100%{box-shadow:0 0 0 0 rgba(224,112,95,0)}}',
      '.ab-rec b{font-variant-numeric:tabular-nums;color:#F3C9C1;font-weight:600;min-width:38px}',
      '.ab-rec button{border:0;background:rgba(224,112,95,.18);color:#F3C9C1;border-radius:999px;padding:5px 11px;font:11.5px/1 inherit;cursor:pointer}',
      '.ab-rec button:hover{background:rgba(224,112,95,.3)}',
      '#btnRec.on{color:#E0705F!important;background:rgba(224,112,95,.16)!important}',
      '#btnRec.armed svg,#btnRec.armed span{color:#E0705F}',
      '@media (max-width:760px){',
      '.ab{left:8px;right:8px;bottom:calc(92px + env(safe-area-inset-bottom,0px));transform:none;gap:5px;padding:6px 7px}',
      '.ab-wave{flex:1 1 0;width:auto;height:30px;min-width:52px}',
      '.ab-jump{display:none}',
      '.ab-clock{flex:0 0 auto;min-width:0;font-size:10.5px;padding:0 1px}',
      '.ab-rec{top:calc(58px + env(safe-area-inset-top,0px));}',
      '}'
    ].join('');
  }

  function mount() {
    if (mounted) return;
    mounted = true;
    const st = document.createElement('style');
    st.id = 'ibAudioCss';
    st.textContent = css();
    document.head.appendChild(st);

    bar = document.createElement('div');
    bar.className = 'ab';
    bar.id = 'audioBar';
    bar.hidden = true;
    bar.innerHTML =
      '<button class="ab-pp" id="abPlay" title="播放 / 暂停">' +
      '<svg viewBox="0 0 24 24" class="i-play"><path d="M8 5.4l11 6.6-11 6.6z"/></svg>' +
      '<svg viewBox="0 0 24 24" class="i-pause"><path d="M8.5 5v14M15.5 5v14"/></svg>' +
      '</button>' +
      '<button class="ab-jump" id="abBack" title="后退 5 秒">−5s</button>' +
      '<button class="ab-jump" id="abFwd" title="前进 5 秒">+5s</button>' +
      '<div class="ab-wave" id="abWave"><canvas></canvas></div>' +
      '<span class="ab-clock" id="abClock">0:00 / 0:00</span>' +
      '<button class="ab-ear" id="abEar" title="点哪听哪：点纸面任意一行，从那句话开始放">' +
      '<svg viewBox="0 0 24 24"><path d="M4 14.4v-2.6a8 8 0 0 1 16 0v2.6"/><rect x="2.4" y="13.2" width="4.8" height="7.2" rx="2.3"/><rect x="16.8" y="13.2" width="4.8" height="7.2" rx="2.3"/></svg>' +
      '</button>' +
      '<button class="ab-rate" id="abRate" title="播放速度">1×</button>' +
      '<button class="ab-pick" id="abPick" title="这本书里的所有录音">录音</button>' +
      '<button class="ab-close" id="abClose" title="收起播放条">×</button>';
    document.body.appendChild(bar);

    menu = document.createElement('div');
    menu.className = 'ab-menu';
    menu.id = 'abMenu';
    menu.hidden = true;
    document.body.appendChild(menu);

    pill = document.createElement('div');
    pill.className = 'ab-rec';
    pill.id = 'audioPill';
    pill.hidden = true;
    pill.innerHTML = '<i class="dot"></i><span>录音中</span><b id="abRecTime">0:00</b><button id="abRecStop">停止</button>';
    document.body.appendChild(pill);

    bar.querySelector('#abPlay').addEventListener('click', function () { A.toggle(); });
    bar.querySelector('#abBack').addEventListener('click', function () { A.seek(-SKIP); });
    bar.querySelector('#abFwd').addEventListener('click', function () { A.seek(SKIP); });
    bar.querySelector('#abRate').addEventListener('click', function () { A.cycleRate(); });
    bar.querySelector('#abClose').addEventListener('click', function () { A.close(); });
    bar.querySelector('#abEar').addEventListener('click', function () { toggleEar(); });
    bar.querySelector('#abPick').addEventListener('click', function (e) {
      e.stopPropagation();
      openMenu();
    });

    /* 波形上点/拖 = 定位。手感和视频播放器一致，不用教 */
    const wave = bar.querySelector('#abWave');
    let dragging = false;
    function at(ev) {
      const r = wave.getBoundingClientRect();
      const p = Math.max(0, Math.min(1, (ev.clientX - r.left) / Math.max(1, r.width)));
      const a = audioEl();
      const dur = isFinite(a.duration) ? a.duration : 0;
      if (dur) A.seekTo(p * dur);
      return p;
    }
    wave.addEventListener('pointerdown', function (ev) {
      dragging = true;
      try { wave.setPointerCapture(ev.pointerId); } catch (_) { }
      if (!cur) return;
      at(ev);
    });
    wave.addEventListener('pointermove', function (ev) { if (dragging) at(ev); });
    wave.addEventListener('pointerup', function () { dragging = false; });
    wave.addEventListener('pointercancel', function () { dragging = false; });

    pill.querySelector('#abRecStop').addEventListener('click', function () { A.stop(); });

    document.addEventListener('click', function (e) {
      if (!menu || menu.hidden) return;
      if (e.target.closest && (e.target.closest('#abMenu') || e.target.closest('#abPick'))) return;
      menu.hidden = true;
    });
    window.addEventListener('resize', function () { drawWave(); });

    /* 切笔记本/退出前收尾：录到一半的数据必须落地，否则整段白录 */
    if (IB.doc && IB.doc.on) {
      IB.doc.on('loaded', function () {
        if (rec) A.stop();
        A.close();
      });
    }
  }
  A.mount = mount;

  /* 「点哪听哪」不是常驻工具：它借用当前的笔，点完一行还要能马上写字。
     所以做成一个开关，开着的时候纸面点哪读哪，关掉就回到笔。 */
  function toggleEar() {
    if (!IB.tools || !IB.tools.setTool) return;
    const now = IB.tools.effectiveTool ? IB.tools.effectiveTool() : IB.tools.tool;
    const on = now === 'play';
    IB.tools.setTool(on ? 'pen' : 'play');
    /* 手机端的 dock 高亮是另一个人（syncDock）在管，这里顺手点一下，
       否则切到耳机之后画笔还亮着，用户会以为没切过去 */
    try {
      const next = on ? 'pen' : 'play';
      document.querySelectorAll('.dk[data-tool]').forEach(function (b) {
        b.classList.toggle('on', b.dataset.tool === next);
      });
    } catch (_) { }
    syncPlayUI();
    toast(on ? '回到写字' : '现在点纸面任意一行，就从那句话开始放', 2400);
  }
  A.toggleEar = toggleEar;

  function openMenu() {
    if (!menu) return;
    const list = A.all();
    if (!list.length) { toast('这本笔记还没有录音', 1800); return; }
    const r = bar.querySelector('#abPick').getBoundingClientRect();
    menu.innerHTML = '<b>这本书里的录音</b>' + list.map(function (it) {
      const on = it.id === cur;
      return '<a data-rid="' + it.id + '" style="' + (on ? 'background:rgba(200,146,90,.16)' : '') + '">' +
        '<span>' + (it.name || '录音') + (on ? ' · 正在放' : '') + '</span><i>' + fmt((it.dur || 0) / 1000) + '</i></a>';
    }).join('');
    menu.hidden = false;
    const mw = menu.offsetWidth || 190;
    menu.style.left = Math.max(8, Math.min(window.innerWidth - mw - 8, r.left - 40)) + 'px';
    menu.style.top = Math.max(8, r.top - menu.offsetHeight - 8) + 'px';
    menu.querySelectorAll('a').forEach(function (a2) {
      a2.addEventListener('click', function () {
        menu.hidden = true;
        A.playFrom(a2.dataset.rid, 0);
      });
    });
  }

  function syncPlayUI() {
    if (!bar) return;
    const a = cur ? audioEl() : null;
    bar.classList.toggle('playing', !!(a && !a.paused && !a.ended));
    const dur = (a && isFinite(a.duration)) ? a.duration : ((cur && A.get(cur) && A.get(cur).dur) || 0) / 1000;
    const t = a ? a.currentTime : 0;
    const clock = bar.querySelector('#abClock');
    if (clock) clock.textContent = fmt(t) + ' / ' + fmt(dur);
    const rateBtn = bar.querySelector('#abRate');
    if (rateBtn) rateBtn.textContent = (rate === Math.round(rate) ? rate : rate.toFixed(2).replace(/0$/, '')) + '×';
    const pick = bar.querySelector('#abPick');
    if (pick) {
      const n = A.all().length;
      pick.textContent = n ? (n + ' 段') : '录音';
    }
    const ear = bar.querySelector('#abEar');
    if (ear) {
      const now = IB.tools && IB.tools.effectiveTool ? IB.tools.effectiveTool() : 'pen';
      ear.classList.toggle('on', now === 'play');
    }
    drawWave();
  }

  function startTick() {
    stopTick();
    tickTimer = setInterval(function () {
      syncPlayUI();
      if (!el || el.paused) stopTick();
    }, 160);
  }
  function stopTick() {
    if (tickTimer) { clearInterval(tickTimer); tickTimer = 0; }
  }

  function runPill() {
    if (pillTimer) { clearInterval(pillTimer); pillTimer = 0; }
    if (!rec) return;
    const upd = function () {
      if (!pill) return;
      const b = pill.querySelector('#abRecTime');
      if (b) b.textContent = fmt((U.now() - rec.t0) / 1000);
    };
    upd();
    pillTimer = setInterval(upd, 500);
  }

  function syncRecUI() {
    if (!mounted) return;
    const on = !!rec;
    if (pill) pill.hidden = !on;
    const btns = document.querySelectorAll('#btnRec, #btnRecM');
    btns.forEach(function (b) { b.classList.toggle('on', on); });
    /* 录音入口现在收在「插入」弹层里：外圈那颗按钮要替它亮红灯，不然不知道正在录 */
    const ins = document.getElementById('btnInsert');
    if (ins) ins.classList.toggle('rec-on', on);
    if (on) runPill();
    else if (pillTimer) { clearInterval(pillTimer); pillTimer = 0; }
  }
  A.syncRecUI = syncRecUI;

  function showUI() {
    mount();
    if (bar) bar.hidden = false;
    syncPlayUI();
    setTimeout(drawWave, 30);
  }
  A.show = function (rid) {
    mount();
    if (rid) cur = rid;
    if (bar) bar.hidden = false;
    A.fade(!!cur);
    syncPlayUI();
    setTimeout(drawWave, 40);
  };
  A.showUI = showUI;
})(window.IB);
