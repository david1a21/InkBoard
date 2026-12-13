/* InkBoard - media.js
 * 视频：文件存在哪儿、画布上怎么显示、真正播的时候那一层从哪来。
 *
 * 三个决定，先说清楚为什么：
 *
 * ① 视频文件不塞进笔记本 JSON。
 *    图片是 dataURL 直接写进存档的，一张照片几 MB 还能忍；一段 30 秒的手机视频
 *    轻松几十 MB，base64 之后还要再胖三分之一，每次自动保存都要把这坨字符串
 *    stringify 一遍再写盘——改一个字就卡半秒，存档也会涨到几百 MB。
 *    所以文件本身进 IndexedDB（键是 vid），笔记本里只留「vid + 时长 + 首帧海报」。
 *    代价是视频只跟着这台设备走，换机器打开只有一个占位框——这是明确的取舍，
 *    不是漏掉的。
 *
 * ② 画布上画的永远是「首帧海报 + 播放徽标」，不是视频本身。
 *    画布每帧重绘的成本跟整屏内容成正比，把 decode 出来的一帧塞进去，
 *    滚动/缩放就会变成持续解码。首帧海报是一张 300px 的小 JPEG，怎么拖都不掉帧。
 *
 * ③ 真正播放的是浮在画布上的一个 <video> 元素。
 *    走浏览器自己的解码管线（硬解、音频、倍速、全屏全都是原生的），
 *    我们只负责在视图变化时把它摆到正确的位置和大小上。
 *    这样播放不占画布重绘，拖动笔迹也不会跟视频抢主线程。
 */
window.IB = window.IB || {};
(function (IB) {
  'use strict';
  const U = IB.util;
  const M = (IB.media = {});

  /* ================= 文件仓（IndexedDB） ================= */
  const DB = 'inkboard-media';
  const VER = 1;
  const STORE = 'blobs';
  const mem = new Map();          // IndexedDB 用不了时的兜底：只在这次会话里活着
  let dbp = null;
  let warned = false;

  function openDB() {
    if (dbp) return dbp;
    dbp = new Promise(function (res, rej) {
      if (!window.indexedDB) { rej(new Error('no-idb')); return; }
      const req = indexedDB.open(DB, VER);
      req.onupgradeneeded = function () {
        const d = req.result;
        if (!d.objectStoreNames.contains(STORE)) d.createObjectStore(STORE);
      };
      req.onsuccess = function () { res(req.result); };
      req.onerror = function () { rej(req.error || new Error('idb')); };
    });
    dbp.catch(function () { dbp = null; });
    return dbp;
  }

  function putBlob(id, blob) {
    return openDB().then(function (d) {
      return new Promise(function (res, rej) {
        const t = d.transaction(STORE, 'readwrite');
        t.objectStore(STORE).put(blob, id);
        t.oncomplete = function () { res(id); };
        t.onerror = function () { rej(t.error); };
        t.onabort = function () { rej(t.error); };
      });
    });
  }

  function getBlob(id) {
    return openDB().then(function (d) {
      return new Promise(function (res, rej) {
        const t = d.transaction(STORE, 'readonly');
        const r = t.objectStore(STORE).get(id);
        r.onsuccess = function () { res(r.result || null); };
        r.onerror = function () { rej(r.error); };
      });
    });
  }

  function delBlob(id) {
    return openDB().then(function (d) {
      return new Promise(function (res) {
        const t = d.transaction(STORE, 'readwrite');
        t.objectStore(STORE).delete(id);
        t.oncomplete = function () { res(true); };
        t.onerror = function () { res(false); };
      });
    }).catch(function () { return false; });
  }

  /* ================= 读文件 ================= */
  const MAX_BYTES = 320 * 1024 * 1024;   // 超过 320MB 的视频，IndexedDB 写起来会很难看

  /* 抽首帧：顺带把时长和真实宽高一起问出来。
     seek 到 0.1s 是因为 0 秒经常是黑场或纯色片头，抽出来一片黑什么都看不出。 */
  function probe(file) {
    return new Promise(function (resolve) {
      const url = URL.createObjectURL(file);
      const v = document.createElement('video');
      let done = false;
      const fin = function (out) {
        if (done) return;
        done = true;
        v.removeAttribute('src');
        try { v.load(); } catch (_) { }
        URL.revokeObjectURL(url);
        resolve(out);
      };
      const timer = setTimeout(function () { fin(null); }, 9000);
      v.preload = 'metadata';
      v.muted = true;
      v.playsInline = true;
      v.onerror = function () { clearTimeout(timer); fin(null); };

      v.onloadedmetadata = function () {
        const w0 = v.videoWidth || 0, h0 = v.videoHeight || 0;
        const dur = isFinite(v.duration) ? v.duration : 0;
        if (!w0 || !h0) { clearTimeout(timer); fin(null); return; }
        v.onseeked = function () {
          clearTimeout(timer);
          let poster = '';
          try {
            const k = Math.min(1, 320 / Math.max(w0, h0));
            const cw = Math.max(2, Math.round(w0 * k)), ch = Math.max(2, Math.round(h0 * k));
            const cv = document.createElement('canvas');
            cv.width = cw; cv.height = ch;
            const c2 = cv.getContext('2d');
            c2.imageSmoothingQuality = 'high';
            c2.drawImage(v, 0, 0, cw, ch);
            poster = cv.toDataURL('image/jpeg', 0.68);
          } catch (_) { poster = ''; }
          fin({ w: w0, h: h0, dur: dur, poster: poster });
        };
        try {
          /* 太短的片子（<0.4s）直接取中间，免得 seek 到尾部拿到黑帧 */
          v.currentTime = dur > 0.6 ? Math.min(0.35, dur * 0.12) : Math.max(0, dur / 2);
        } catch (_) {
          clearTimeout(timer);
          fin({ w: w0, h: h0, dur: dur, poster: '' });
        }
      };
      v.src = url;
    });
  }
  M.probe = probe;

  /* 自己给键的版本：录音必须先知道键才能把它写进正在写的笔迹里
     （笔迹 a = [录音 id, 毫秒]，一边录一边写，等不了停下来再分配 id） */
  M.putAs = function (id, file) {
    return putBlob(id, file).catch(function () {
      mem.set(id, file);
      if (!warned) {
        warned = true;
        if (IB.ui && IB.ui.toast) IB.ui.toast('这台设备的本地存储用不了，录音只在本次打开期间能播', 4200);
      }
      return id;
    });
  };

  M.put = function (file) {
    const id = 'vid_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
    return putBlob(id, file).catch(function () {
      mem.set(id, file);
      if (!warned) {
        warned = true;
        if (IB.ui && IB.ui.toast) IB.ui.toast('这台设备的本地存储用不了，视频只在本次打开期间能播', 4200);
      }
      return id;
    });
  };

  const urlCache = new Map();
  M.url = async function (id) {
    if (!id) return null;
    if (urlCache.has(id)) return urlCache.get(id);
    let blob = mem.get(id) || null;
    if (!blob) { try { blob = await getBlob(id); } catch (_) { blob = null; } }
    if (!blob) return null;
    let u;
    try { u = URL.createObjectURL(blob); } catch (_) { return null; }
    urlCache.set(id, u);
    return u;
  };
  M.has = async function (id) { return !!(await M.url(id)); };
  M.drop = function (id) {
    if (!id) return;
    const u = urlCache.get(id);
    if (u) { try { URL.revokeObjectURL(u); } catch (_) { } urlCache.delete(id); }
    mem.delete(id);
    delBlob(id);
  };

  /* ================= 插入 ================= */
  /* 尺寸：默认不让一个视频吃掉整页——长边压到纸宽的 78% 以内，
     高度再兜一道 62% 纸高。用户拖一下就改回来了，但第一眼必须是「摆得进去」的。 */
  function fitSize(page, w0, h0) {
    const pw = (page && page.w) || 1240, ph = (page && page.h) || 1754;
    const maxW = pw * 0.78, maxH = ph * 0.62;
    let k = Math.min(1, maxW / Math.max(1, w0), maxH / Math.max(1, h0));
    if (!isFinite(k) || k <= 0) k = 0.4;
    return { w: Math.max(80, Math.round(w0 * k)), h: Math.max(60, Math.round(h0 * k)) };
  }

  M.insert = async function (file, clientX, clientY) {
    if (!file) return null;
    if (!/^video\//.test(String(file.type || '')) && !/\.(mp4|m4v|webm|mov|ogv|mkv)$/i.test(file.name || '')) {
      if (IB.ui && IB.ui.toast) IB.ui.toast('这个文件不是视频');
      return null;
    }
    if (file.size > MAX_BYTES) {
      if (IB.ui && IB.ui.toast) IB.ui.toast('视频太大了（超过 320MB），先压一下再放进来', 3800);
      return null;
    }
    if (IB.ui && IB.ui.toast) IB.ui.toast('正在读视频…', 1200);
    const info = await probe(file);
    if (!info) {
      if (IB.ui && IB.ui.toast) IB.ui.toast('这个视频解不开：编码可能不被支持（推荐 H.264 的 mp4 / webm）', 4600);
      return null;
    }
    const vid = await M.put(file);
    const pageIdx = IB.doc.pageIndex;
    const page = IB.doc.doc.pages[pageIdx];
    const sz = fitSize(page, info.w, info.h);

    /* 落点：拖进来的位置就落在那儿；从按钮进来的就放当前视口中心 */
    let cx, cy;
    if (clientX != null && clientY != null) {
      const pt = IB.render.screenToDoc(clientX, clientY);
      cx = pt.x; cy = pt.y;
    } else {
      const vr = IB.render.visibleDocRect();
      const ox = IB.render.pageOriginX ? IB.render.pageOriginX(pageIdx) : 0;
      const oy = IB.render.pageOriginY(pageIdx);
      cx = vr.x + vr.w / 2 - ox;
      cy = vr.y + vr.h / 2 - oy;
    }
    /* 别让落点在纸外面出不来 */
    cx = Math.max(sz.w / 2 + 16, Math.min((page.w || 1240) - sz.w / 2 - 16, cx));
    cy = Math.max(sz.h / 2 + 16, cy);

    const sh = IB.shapes.addVideo(pageIdx, cx, cy, {
      vid: vid, poster: info.poster, dur: info.dur, vw: info.w, vh: info.h, w: sz.w, h: sz.h
    });
    if (sh && IB.ui && IB.ui.toast) {
      IB.ui.toast('视频放上去了 · 双击播放，拖四角改大小', 2600);
    }
    return sh;
  };

  /* ================= 播放层 ================= */
  let cur = null;       // {shape, pageIdx, wrap, video, bar, pop, url}
  let styleReady = false;

  function host() {
    const c = document.getElementById('base');
    return c ? c.parentElement : document.getElementById('board') || document.getElementById('stage');
  }

  function rectOf(shape, pi) {
    const v = IB.render.view;
    const ox = IB.render.pageOriginX ? IB.render.pageOriginX(pi) : 0;
    const oy = IB.render.pageOriginY(pi);
    return {
      x: (shape.x + ox) * v.scale + v.x,
      y: (shape.y + oy) * v.scale + v.y,
      w: Math.max(1, shape.w) * v.scale,
      h: Math.max(1, shape.h) * v.scale,
      s: v.scale
    };
  }

  function fmt(t) {
    if (!isFinite(t) || t < 0) t = 0;
    const m = Math.floor(t / 60), s = Math.floor(t % 60);
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  const ICON = {
    play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.2v13.6L19 12z" fill="currentColor" stroke="none"/></svg>',
    pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="5" width="3.6" height="14" rx="1.2" fill="currentColor" stroke="none"/><rect x="13.4" y="5" width="3.6" height="14" rx="1.2" fill="currentColor" stroke="none"/></svg>',
    mute: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5h3.2L12 5.6v12.8L7.2 14.5H4z" fill="currentColor" stroke="none"/><path d="M15.6 9.2l4.6 5.6M20.2 9.2l-4.6 5.6"/></svg>',
    sound: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5h3.2L12 5.6v12.8L7.2 14.5H4z" fill="currentColor" stroke="none"/><path d="M15.4 8.6a4.6 4.6 0 0 1 0 6.8M18.1 6.2a8.2 8.2 0 0 1 0 11.6"/></svg>',
    fs: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>',
    close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg>',
    speed: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M12 12l3.4-2.6"/></svg>'
  };

  function injectStyle() {
    if (styleReady) return;
    styleReady = true;
    const css = `
.ibv-wrap{position:absolute;left:0;top:0;z-index:22;transform-origin:0 0;border-radius:10px;
  overflow:hidden;background:#0C0A08;box-shadow:0 10px 34px rgba(0,0,0,.42),0 0 0 1px rgba(255,255,255,.06)}
.ibv-wrap video{display:block;width:100%;height:100%;object-fit:contain;background:#0C0A08}
.ibv-wrap.is-fs{position:fixed!important;inset:0!important;width:100%!important;height:100%!important;
  transform:none!important;z-index:2147483000;border-radius:0}
.ibv-bar{position:absolute;left:0;top:0;z-index:27;display:flex;align-items:center;gap:3px;
  height:38px;padding:0 7px;box-sizing:border-box;border-radius:12px;
  background:rgba(26,22,18,.84);backdrop-filter:blur(16px) saturate(1.5);-webkit-backdrop-filter:blur(16px) saturate(1.5);
  box-shadow:0 10px 30px rgba(0,0,0,.42),inset 0 .5px 0 rgba(255,255,255,.16),0 0 0 1px rgba(255,255,255,.07);
  color:#F3EBE1;font:12px/1 -apple-system,BlinkMacSystemFont,"PingFang SC","Helvetica Neue",sans-serif;
  user-select:none;-webkit-user-select:none;opacity:0;transform:translateY(4px);pointer-events:none;
  transition:opacity .18s ease,transform .18s ease}
.ibv-bar.on{opacity:1;transform:none;pointer-events:auto}
.ibv-btn{flex:0 0 auto;display:flex;align-items:center;justify-content:center;width:28px;height:28px;
  border:none;padding:0;border-radius:8px;background:transparent;color:inherit;cursor:pointer;
  transition:background .14s ease,transform .12s ease}
.ibv-btn:hover{background:rgba(255,255,255,.11)}
.ibv-btn:active{transform:scale(.94)}
.ibv-btn svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:1.75;
  stroke-linecap:round;stroke-linejoin:round}
.ibv-txt{flex:0 0 auto;min-width:76px;text-align:center;font-variant-numeric:tabular-nums;
  font-size:11.5px;letter-spacing:.02em;opacity:.8}
.ibv-rate{flex:0 0 auto;min-width:38px;height:28px;padding:0 6px;border:none;border-radius:8px;
  background:rgba(255,255,255,.08);color:#F3EBE1;font:600 11.5px/1 inherit;cursor:pointer;
  font-variant-numeric:tabular-nums;letter-spacing:.01em;transition:background .14s ease}
.ibv-rate:hover{background:rgba(255,255,255,.16)}
.ibv-seek{flex:1 1 auto;min-width:40px;height:22px;appearance:none;-webkit-appearance:none;
  background:transparent;cursor:pointer;margin:0 2px}
.ibv-seek::-webkit-slider-runnable-track{height:3px;border-radius:2px;
  background:linear-gradient(to right,#C8925A var(--p,0%),rgba(255,255,255,.20) var(--p,0%))}
.ibv-seek::-webkit-slider-thumb{-webkit-appearance:none;width:11px;height:11px;margin-top:-4px;
  border-radius:50%;background:#FFFDF7;box-shadow:0 1px 4px rgba(0,0,0,.5);opacity:0;transition:opacity .14s}
.ibv-bar:hover .ibv-seek::-webkit-slider-thumb{opacity:1}
.ibv-seek::-moz-range-track{height:3px;border-radius:2px;background:rgba(255,255,255,.20)}
.ibv-seek::-moz-range-progress{height:3px;border-radius:2px;background:#C8925A}
.ibv-seek::-moz-range-thumb{width:11px;height:11px;border:none;border-radius:50%;background:#FFFDF7}
.ibv-pop{position:absolute;z-index:28;display:none;flex-direction:column;min-width:96px;padding:5px;
  border-radius:12px;background:rgba(26,22,18,.92);backdrop-filter:blur(16px) saturate(1.5);
  -webkit-backdrop-filter:blur(16px) saturate(1.5);box-shadow:0 14px 34px rgba(0,0,0,.5),
  inset 0 .5px 0 rgba(255,255,255,.14),0 0 0 1px rgba(255,255,255,.07);color:#F3EBE1;
  font:12px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}
.ibv-pop.on{display:flex}
.ibv-opt{display:flex;align-items:center;justify-content:space-between;gap:14px;height:30px;
  padding:0 10px;border:none;border-radius:8px;background:transparent;color:inherit;
  font:12px/1 inherit;cursor:pointer;text-align:left;font-variant-numeric:tabular-nums}
.ibv-opt:hover{background:rgba(255,255,255,.10)}
.ibv-opt.on{color:#E6B583}
.ibv-opt b{font-weight:600}
.ibv-tip{position:absolute;z-index:27;left:0;top:0;padding:5px 10px;border-radius:9px;
  background:rgba(26,22,18,.9);color:#F3EBE1;font:11.5px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;
  pointer-events:none;opacity:0;transition:opacity .2s}
.ibv-tip.on{opacity:1}
`;
    const st = document.createElement('style');
    st.id = 'ibv-style';
    st.textContent = css;
    document.head.appendChild(st);
  }

  function toast(msg, ms) {
    if (IB.ui && IB.ui.toast) IB.ui.toast(msg, ms);
    else if (IB.mui && IB.mui.toast) IB.mui.toast(msg, ms);
  }

  function layout() {
    if (!cur) return;
    if (cur.fullscreen) return;
    const r = rectOf(cur.shape, cur.pageIdx);
    cur.wrap.style.transform = 'translate3d(' + r.x + 'px,' + r.y + 'px,0) scale(' + r.s + ')';
    cur.wrap.style.width = Math.max(1, cur.shape.w) + 'px';
    cur.wrap.style.height = Math.max(1, cur.shape.h) + 'px';

    const barW = Math.max(232, Math.min(r.w, 560));
    const bx = Math.max(6, Math.min(r.x + (r.w - barW) / 2, IB.render.cssW - barW - 6));
    let by = r.y + r.h + 8;
    if (by + 38 > IB.render.cssH - 6) by = Math.max(6, r.y - 46);
    cur.bar.style.width = Math.round(barW) + 'px';
    cur.bar.style.transform = 'translate3d(' + Math.round(bx) + 'px,' + Math.round(by) + 'px,0)';
    if (cur.pop.classList.contains('on')) placePop();
    /* 视频跑到视口外就别挡住别的 */
    const off = r.x + r.w < -20 || r.x > IB.render.cssW + 20 || r.y + r.h < -20 || r.y > IB.render.cssH + 20;
    cur.wrap.style.visibility = off ? 'hidden' : '';
    cur.bar.style.display = off ? 'none' : '';
  }

  function placePop() {
    if (!cur) return;
    const b = cur.bar.getBoundingClientRect();
    const hst = host().getBoundingClientRect();
    const x = b.left - hst.left + b.width - 96;
    let y = b.top - hst.top - cur.pop.offsetHeight - 6;
    if (y < 6) y = b.top - hst.top + b.height + 6;
    cur.pop.style.left = Math.round(Math.max(6, x)) + 'px';
    cur.pop.style.top = Math.round(y) + 'px';
  }

  function syncSeek() {
    if (!cur) return;
    const v = cur.video;
    const d = isFinite(v.duration) ? v.duration : (cur.shape.dur || 0);
    const t = v.currentTime || 0;
    if (!cur.seeking) {
      const p = d > 0 ? Math.max(0, Math.min(1000, Math.round(t / d * 1000))) : 0;
      cur.seek.value = p;
      cur.seek.style.setProperty('--p', (p / 10) + '%');
    }
    cur.time.textContent = fmt(t) + ' / ' + fmt(d);
    cur.icon.innerHTML = v.paused ? ICON.play : ICON.pause;
    cur.icon.title = v.paused ? '播放（空格）' : '暂停（空格）';
  }

  M.isPlaying = function (shape) { return !!(cur && shape && cur.shape === shape && !cur.video.paused); };
  M.current = function () { return cur ? cur.shape : null; };
  M.playingAny = function () { return !!cur; };

  function setRate(r) {
    if (!cur) return;
    r = Number(r) || 1;
    cur.video.playbackRate = r;
    cur.shape.speed = r;
    cur.rateBtn.textContent = (r % 1 ? r.toFixed(2).replace(/0$/, '') : r.toFixed(0)) + '×';
    cur.pop.querySelectorAll('.ibv-opt').forEach(function (b) {
      b.classList.toggle('on', Math.abs(Number(b.dataset.rate) - r) < 0.001);
    });
    IB.doc.touch(); IB.doc.scheduleSave(900);
  }
  M.setRate = setRate;

  function togglePlay() {
    if (!cur) return;
    const v = cur.video;
    if (v.paused) {
      v.play().catch(function () {
        /* 极少数情况下浏览器要一次真实点击才肯放声音，退一步静音起播 */
        v.muted = true;
        cur.muteBtn.innerHTML = ICON.mute;
        v.play().catch(function () { toast('这个视频放不起来，换个格式试试'); });
      });
    } else {
      v.pause();
    }
  }
  M.toggle = togglePlay;

  /* 右键菜单里改的两个开关：正在播的时候要立刻生效，不要「关了再开一次」才看到 */
  M.setMute = function (m) {
    if (!cur) return;
    cur.video.muted = !!m;
    cur.shape.mute = !!m;
    cur.muteBtn.innerHTML = m ? ICON.mute : ICON.sound;
    IB.doc.touch(); IB.doc.scheduleSave(900);
  };
  M.setLoop = function (l) {
    if (!cur) return;
    cur.video.loop = !!l;
    cur.shape.loop = !!l;
    IB.doc.touch(); IB.doc.scheduleSave(900);
  };

  function fullscreen() {
    if (!cur) return;
    const v = cur.video;
    /* iOS 的 WebView 只认 webkitEnterFullscreen，走它自己的播放器 */
    if (v.webkitEnterFullscreen && !document.fullscreenEnabled) {
      try { v.webkitEnterFullscreen(); return; } catch (_) { }
    }
    if (cur.fullscreen) {
      if (document.exitFullscreen) document.exitFullscreen();
      return;
    }
    if (v.requestFullscreen) {
      v.requestFullscreen().then(function () {
        cur.fullscreen = true;
        cur.wrap.classList.add('is-fs');
        v.controls = true;
      }).catch(function () { toast('这台设备不让进全屏'); });
    } else if (v.webkitEnterFullscreen) {
      try { v.webkitEnterFullscreen(); } catch (_) { toast('这台设备不让进全屏'); }
    } else {
      toast('这台设备不让进全屏');
    }
  }
  M.fullscreen = fullscreen;

  document.addEventListener('fullscreenchange', function () {
    if (!cur) return;
    const on = !!document.fullscreenElement;
    if (!on && cur.fullscreen) {
      cur.fullscreen = false;
      cur.wrap.classList.remove('is-fs');
      cur.video.controls = false;
      layout();
    }
  });

  M.play = async function (shape, pageIdx) {
    if (!shape || shape.kind !== 'video') return;
    if (cur && cur.shape === shape) { togglePlay(); return; }
    M.stop(true);
    injectStyle();
    const pi = pageIdx == null ? IB.doc.pageIndex : pageIdx;
    const url = await M.url(shape.vid);
    if (!url) {
      toast('这个视频不在这台设备上——文件只存在插入它的那台机器里', 4600);
      return;
    }

    const hst = host();
    const wrap = document.createElement('div');
    wrap.className = 'ibv-wrap';
    const v = document.createElement('video');
    v.playsInline = true;
    v.setAttribute('playsinline', '');
    v.setAttribute('webkit-playsinline', '');
    v.preload = 'auto';
    v.src = url;
    wrap.appendChild(v);
    hst.appendChild(wrap);

    const bar = document.createElement('div');
    bar.className = 'ibv-bar';
    bar.innerHTML =
      '<button class="ibv-btn" data-v="toggle" title="播放（空格）">' + ICON.play + '</button>' +
      '<span class="ibv-txt">0:00 / 0:00</span>' +
      '<input class="ibv-seek" type="range" min="0" max="1000" value="0" step="1" aria-label="进度">' +
      '<button class="ibv-rate" data-v="rate" title="播放速度">1×</button>' +
      '<button class="ibv-btn" data-v="mute" title="静音">' + ICON.sound + '</button>' +
      '<button class="ibv-btn" data-v="fs" title="全屏（F）">' + ICON.fs + '</button>' +
      '<button class="ibv-btn" data-v="close" title="收起">' + ICON.close + '</button>';
    hst.appendChild(bar);

    const pop = document.createElement('div');
    pop.className = 'ibv-pop';
    [0.5, 0.75, 1, 1.25, 1.5, 2].forEach(function (r) {
      const b = document.createElement('button');
      b.className = 'ibv-opt';
      b.dataset.rate = r;
      b.innerHTML = '<span>' + (r === 1 ? '正常' : (r + '×')) + '</span><b>' + (r === 1 ? '1×' : '') + '</b>';
      pop.appendChild(b);
    });
    hst.appendChild(pop);

    cur = {
      shape: shape, pageIdx: pi, wrap: wrap, video: v, bar: bar, pop: pop,
      seek: bar.querySelector('.ibv-seek'),
      time: bar.querySelector('.ibv-txt'),
      icon: bar.querySelector('[data-v="toggle"]'),
      rateBtn: bar.querySelector('[data-v="rate"]'),
      muteBtn: bar.querySelector('[data-v="mute"]'),
      seeking: false, fullscreen: false
    };

    /* --- 事件 --- */
    v.addEventListener('loadedmetadata', function () {
      if (!cur || cur.video !== v) return;
      try { v.currentTime = Math.max(0, Math.min(shape.t || 0, (v.duration || 0) - 0.05)); } catch (_) { }
      v.playbackRate = Number(shape.speed) || 1;
      v.muted = !!shape.mute;
      v.loop = !!shape.loop;
      cur.muteBtn.innerHTML = v.muted ? ICON.mute : ICON.sound;
      setRate(v.playbackRate);
      syncSeek();
      v.play().then(function () {
        if (cur) bar.classList.add('on');
      }).catch(function () {
        /* 自己起不来就让用户点一下，同时把条亮出来 */
        bar.classList.add('on');
        syncSeek();
      });
    });
    v.addEventListener('timeupdate', function () { if (cur && cur.video === v) syncSeek(); });
    v.addEventListener('play', function () { if (cur) { syncSeek(); bar.classList.add('on'); } });
    v.addEventListener('pause', function () {
      if (!cur || cur.video !== v) return;
      syncSeek();
      shape.t = v.currentTime || 0;
      IB.doc.touch(); IB.doc.scheduleSave(800);
    });
    v.addEventListener('ended', function () {
      if (!cur || cur.video !== v) return;
      shape.t = 0;
      IB.doc.touch(); IB.doc.scheduleSave(600);
      if (!shape.loop) M.stop(false);
    });
    v.addEventListener('error', function () {
      toast('这个视频播不了：编码可能不被支持', 4200);
      M.stop(false);
    });

    bar.addEventListener('pointerdown', function (e) { e.stopPropagation(); });
    bar.addEventListener('wheel', function (e) { e.stopPropagation(); });
    bar.addEventListener('click', function (e) {
      const b = e.target.closest('[data-v]');
      if (!b) return;
      e.stopPropagation();
      const act = b.dataset.v;
      if (act === 'toggle') togglePlay();
      else if (act === 'mute') {
        v.muted = !v.muted;
        shape.mute = v.muted;
        cur.muteBtn.innerHTML = v.muted ? ICON.mute : ICON.sound;
        IB.doc.touch(); IB.doc.scheduleSave(900);
      } else if (act === 'fs') fullscreen();
      else if (act === 'close') M.stop(true);
      else if (act === 'rate') {
        const on = pop.classList.toggle('on');
        if (on) { injectStyle(); placePop(); }
      }
    });

    cur.seek.addEventListener('input', function () {
      if (!cur) return;
      cur.seeking = true;
      const d = isFinite(v.duration) ? v.duration : 0;
      const t = (Number(cur.seek.value) / 1000) * d;
      cur.seek.style.setProperty('--p', (Number(cur.seek.value) / 10) + '%');
      cur.time.textContent = fmt(t) + ' / ' + fmt(d);
    });
    const commitSeek = function () {
      if (!cur) return;
      const d = isFinite(v.duration) ? v.duration : 0;
      try { v.currentTime = (Number(cur.seek.value) / 1000) * d; } catch (_) { }
      cur.seeking = false;
    };
    cur.seek.addEventListener('change', commitSeek);
    cur.seek.addEventListener('pointerup', commitSeek);

    pop.addEventListener('click', function (e) {
      e.stopPropagation();
      const b = e.target.closest('.ibv-opt');
      if (!b) return;
      setRate(Number(b.dataset.rate));
      pop.classList.remove('on');
    });

    wrap.addEventListener('dblclick', function (e) { e.stopPropagation(); fullscreen(); });

    layout();
    bar.classList.add('on');
    syncSeek();
    IB.render.invalidate();
    IB.render.invalidateLive();
  };

  M.stop = function (save) {
    if (!cur) return;
    const c = cur;
    cur = null;
    const sh = c.shape;
    try {
      if (save !== false && sh) {
        sh.t = c.video.currentTime || 0;
        IB.doc.touch(); IB.doc.scheduleSave(700);
      }
    } catch (_) { }
    if (c.fullscreen && document.exitFullscreen) { try { document.exitFullscreen(); } catch (_) { } }
    try { c.video.pause(); } catch (_) { }
    try { c.video.removeAttribute('src'); c.video.load(); } catch (_) { }
    try { c.wrap.remove(); } catch (_) { }
    try { c.bar.remove(); } catch (_) { }
    try { c.pop.remove(); } catch (_) { }
    if (IB.render) { IB.render.invalidate(); IB.render.invalidateLive(); }
  };

  /* 视图/页/窗口变了：把层摆回去。视频跟着手指走，不该有「拖完才跳过去」的那种感觉。 */
  M.sync = function () {
    if (!cur) return;
    if (IB.doc.pageIndex !== cur.pageIdx) { M.stop(true); return; }
    /* 撤销/删除之后这块可能已经不在页里了，播放层不能变成孤儿 */
    const pg = IB.doc.doc && IB.doc.doc.pages[cur.pageIdx];
    const arr = (pg && pg.shapes) || [];
    if (arr.indexOf(cur.shape) < 0) { M.stop(false); return; }
    layout();
  };

  /* 键盘：空格播/停，左右 5 秒，F 全屏，Esc 收起 */
  M.handleKey = function (e) {
    if (!cur) return false;
    const tag = (e.target && e.target.tagName) || '';
    if (/INPUT|TEXTAREA|SELECT/.test(tag)) return false;
    const k = e.key;
    if (k === ' ' || k === 'Spacebar') {
      if (e.target && e.target.closest && e.target.closest('.ibv-bar')) return false;
      e.preventDefault(); togglePlay(); return true;
    }
    if (k === 'ArrowLeft' || k === 'ArrowRight') {
      const d = (isFinite(cur.video.duration) ? cur.video.duration : 0);
      const step = k === 'ArrowLeft' ? -5 : 5;
      try { cur.video.currentTime = Math.max(0, Math.min(d, (cur.video.currentTime || 0) + step)); } catch (_) { }
      syncSeek();
      e.preventDefault();
      return true;
    }
    if (k === 'f' || k === 'F') { fullscreen(); return true; }
    if (k === 'Escape') { M.stop(true); return true; }
    return false;
  };

  /* ================= 画布上的徽标 ================= */
  /* 徽标按「屏幕尺寸」算，不按文档尺寸：缩到 20% 去看整页的时候，
     一个 40 文档像素的圆点只剩 8 个屏幕像素，等于没画。 */
  M.badgeR = function (sh) {
    const s = (IB.render && IB.render.view && IB.render.view.scale) || 1;
    const b = IB.shapes.box(sh);
    const onScreen = Math.min(b.w, b.h) * s;
    const R = Math.max(13, Math.min(30, onScreen * 0.15));
    return R / Math.max(0.02, s);
  };

  M.drawBadge = function (ctx, sh) {
    const s = (IB.render && IB.render.view && IB.render.view.scale) || 1;
    const b = IB.shapes.box(sh);
    const R = M.badgeR(sh);
    const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
    const playing = M.isPlaying(sh);
    ctx.save();
    if (!playing) {
      ctx.beginPath();
      ctx.arc(cx, cy, R, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(18,14,11,0.50)';
      ctx.fill();
      ctx.lineWidth = Math.max(0.6, 1.4 / s);
      ctx.strokeStyle = 'rgba(255,255,255,0.82)';
      ctx.stroke();
      /* 三角形重心往右挪一点点才看着居中 */
      const t = R * 0.44;
      ctx.beginPath();
      ctx.moveTo(cx - t * 0.72 + R * 0.06, cy - t);
      ctx.lineTo(cx - t * 0.72 + R * 0.06, cy + t);
      ctx.lineTo(cx + t * 1.06, cy);
      ctx.closePath();
      ctx.fillStyle = 'rgba(255,253,247,0.96)';
      ctx.fill();
    }
    /* 右下角时长胶囊 */
    const dur = Number(sh.dur) || 0;
    if (dur > 0.5 && b.w * s > 120) {
      const fs = Math.max(9.5, Math.min(13, 11.5));
      const txt = fmt(dur);
      ctx.font = '600 ' + (fs / s) + 'px -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif';
      const tw = ctx.measureText(txt).width;
      const padX = 6 / s, padY = 3.4 / s, hh = (fs + 5) / s;
      const bx = b.x + b.w - tw - padX * 2 - 8 / s;
      const by = b.y + b.h - hh - 8 / s;
      ctx.beginPath();
      IB.shapes.roundRectPath ? null : null;
      const rr = 4 / s;
      const x0 = bx, y0 = by, w0 = tw + padX * 2, h0 = hh;
      const kk = Math.min(rr, h0 / 2);
      ctx.moveTo(x0 + kk, y0);
      ctx.lineTo(x0 + w0 - kk, y0);
      ctx.quadraticCurveTo(x0 + w0, y0, x0 + w0, y0 + kk);
      ctx.lineTo(x0 + w0, y0 + h0 - kk);
      ctx.quadraticCurveTo(x0 + w0, y0 + h0, x0 + w0 - kk, y0 + h0);
      ctx.lineTo(x0 + kk, y0 + h0);
      ctx.quadraticCurveTo(x0, y0 + h0, x0, y0 + h0 - kk);
      ctx.lineTo(x0, y0 + kk);
      ctx.quadraticCurveTo(x0, y0, x0 + kk, y0);
      ctx.closePath();
      ctx.fillStyle = 'rgba(18,14,11,0.62)';
      ctx.fill();
      ctx.fillStyle = 'rgba(255,253,247,0.94)';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(txt, bx + padX, by + hh / 2 + 0.4 / s);
    }
    ctx.restore();
  };

  /* 点没点在徽标上（任何工具下都吃掉这一下，用来起播） */
  M.hitBadge = function (page, pt) {
    if (!page || !pt) return null;
    const arr = page.shapes || [];
    for (let i = arr.length - 1; i >= 0; i--) {
      const sh = arr[i];
      if (!sh || sh.kind !== 'video') continue;
      const b = IB.shapes.box(sh);
      if (pt.x < b.x || pt.x > b.x + b.w || pt.y < b.y || pt.y > b.y + b.h) continue;
      const R = M.badgeR(sh) * 1.18;
      if (Math.hypot(pt.x - (b.x + b.w / 2), pt.y - (b.y + b.h / 2)) <= R) return sh;
      return null;
    }
    return null;
  };

  M.syncView = function () { if (cur) layout(); };
  M.init = function () {
    injectStyle();
    if (IB.doc && IB.doc.on) {
      /* 视图一变就把层摆回去。走 sync 而不是直接 layout：
         切页、撤销、删对象之后这块可能已经不该在这儿了，sync 会顺手收掉它。 */
      IB.doc.on('view', function () { if (cur) M.sync(); });
      IB.doc.on('change', function (e) {
        if (!cur) return;
        const r = e && e.reason;
        if (r === 'page' || r === 'undo' || r === 'redo' || r === 'load') M.sync();
      });
    }
    window.addEventListener('resize', function () { if (cur) layout(); });
    /* 播放中的键盘快捷键要抢在全局之前（空格在 InkBoard 里是「平移」）。
       捕获阶段先过一遍，认下来的键直接吃掉，别再往下传。 */
    window.addEventListener('keydown', function (e) {
      if (!cur) return;
      if (M.handleKey(e)) {
        e.stopPropagation();
        if (e.preventDefault) e.preventDefault();
      }
    }, true);
  };
})(window.IB);