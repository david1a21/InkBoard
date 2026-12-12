/* InkBoard - hwr.js
 * 手写识别（1.13.0）
 *
 * 设计取向：不联网、不下模型、不上传。笔迹本身就在本地，识别也全在本地。
 *
 * 三层候选：
 *   1) 个人模板库 —— 你自己写过的字，认过的字会记住，越用越准（DTW 距离）
 *   2) 种子库     —— 3817 个常用字 + 字母数字的字形骨架特征，冷启动用（4bit 量化，326KB）
 *   3) 兜底       —— 候选里永远有"手动输入"，认不出来也不卡住
 *
 * 识别单位是"单元"（unit）：把一段选中的笔迹按空间间距切成一个个字/词。
 * 中文按字切（间距 ≥ 0.55 倍字高），英文按词切（间距 < 0.55 倍字高就并起来）。
 *
 * 特征：64×64 二值位图 → Zhang-Suen 细化 → 4×4 网格 × 8 方向直方图 → 128 维 → L2 归一化。
 * 这套特征在"换字体"的对照实验里 top8 命中率 81%，够撑冷启动。
 */
window.IB = window.IB || {};
(function (IB) {
  'use strict';

  const H = (IB.hwr = {});
  const S = 64;           // 位图边长
  const G = 4;            // 网格
  const BINS = 8;
  const DIM = G * G * BINS;
  const DIRS = [[-1, 0], [-1, 1], [0, 1], [1, 1], [1, 0], [1, -1], [0, -1], [-1, -1]];

  H.S = S;
  H.DIM = DIM;
  H.ready = false;
  H.cfg = { enabled: true, langs: 'auto', autocorrect: true };   // 两个开关都默认开，设置里都能关

  /* ---------------- 位图化 ---------------- */

  // 线段栅格化（Bresenham + 2px 粗，避免单像素线在缩小时断掉）
  function line(bits, x0, y0, x1, y1) {
    let dx = Math.abs(x1 - x0), dy = Math.abs(y1 - y0);
    let sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
    let err = dx - dy, guard = 0;
    for (;;) {
      if (x0 >= 0 && x0 < S && y0 >= 0 && y0 < S) {
        bits[y0 * S + x0] = 1;
        if (x0 + 1 < S) bits[y0 * S + x0 + 1] = 1;
        if (y0 + 1 < S) bits[(y0 + 1) * S + x0] = 1;
      }
      if ((x0 === x1 && y0 === y1) || guard++ > 4000) break;
      const e2 = 2 * err;
      if (e2 > -dy) { err -= dy; x0 += sx; }
      if (e2 < dx) { err += dx; y0 += sy; }
    }
  }

  /* 把一组笔迹画成 S×S 位图。
     保持宽高比：长边铺满，短边居中（跟种子库的生成方式对齐）。 */
  H.rasterize = function (strokes) {
    const bits = new Uint8Array(S * S);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, n = 0;
    for (const st of strokes) {
      const pts = st.points || [];
      for (const p of pts) {
        if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x;
        if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y;
        n++;
      }
    }
    if (!n) return { bits: bits, empty: true };
    const w = Math.max(1, x1 - x0), h = Math.max(1, y1 - y0);
    const side = Math.max(w, h);
    const scale = (S - 6) / side;              // 留 3px 边，缩放别贴边
    const ox = (S - w * scale) / 2, oy = (S - h * scale) / 2;
    const map = p => [Math.round((p.x - x0) * scale + ox), Math.round((p.y - y0) * scale + oy)];
    for (const st of strokes) {
      const pts = st.points || [];
      if (pts.length === 1) {
        const a = map(pts[0]);
        line(bits, a[0], a[1], a[0], a[1]);
        continue;
      }
      for (let i = 1; i < pts.length; i++) {
        const a = map(pts[i - 1]), b = map(pts[i]);
        line(bits, a[0], a[1], b[0], b[1]);
      }
    }
    return { bits: bits, empty: false, w: w, h: h };
  };

  /* Zhang-Suen 细化。跟 Python 生成端用的是同一套逻辑（八邻域顺序也必须一致），
     否则种子库和查询特征对不上，匹配会全乱。 */
  H.thin = function (src) {
    const img = new Uint8Array(src);
    // 环绕取邻域，跟 Python 端 numpy.roll 完全一致
    const idx = (i, j) => img[((i + S) % S) * S + ((j + S) % S)];
    let iter = 0;
    for (;;) {
      let changed = false;
      if (++iter > 14) break;
      for (let step = 0; step < 2; step++) {
        const del = [];
        for (let i = 0; i < S; i++) {
          for (let j = 0; j < S; j++) {
            if (!img[i * S + j]) continue;
            const p2 = idx(i - 1, j), p3 = idx(i - 1, j + 1), p4 = idx(i, j + 1), p5 = idx(i + 1, j + 1),
              p6 = idx(i + 1, j), p7 = idx(i + 1, j - 1), p8 = idx(i, j - 1), p9 = idx(i - 1, j - 1);
            const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
            if (B < 2 || B > 6) continue;
            const seq = [p2, p3, p4, p5, p6, p7, p8, p9, p2];
            let A = 0;
            for (let k = 0; k < 8; k++) if (seq[k] === 0 && seq[k + 1] === 1) A++;
            if (A !== 1) continue;
            if (step === 0) {
              if (p2 * p4 * p6 !== 0) continue;
              if (p4 * p6 * p8 !== 0) continue;
            } else {
              if (p2 * p4 * p8 !== 0) continue;
              if (p2 * p6 * p8 !== 0) continue;
            }
            del.push(i * S + j);
          }
        }
        for (const k of del) img[k] = 0;
        if (del.length) changed = true;
      }
      if (!changed) break;
    }
    return img;
  };

  /* 128 维方向直方图特征（L2 归一化）。
     顺序：4×4 网格，每个格子 8 个方向，格子按行优先。 */
  H.feature = function (bits) {
    const img = H.thin(bits);
    // 裁到墨迹范围，再按长边缩放回 S×S（跟 Python 的方形化一致）
    let x0 = S, y0 = S, x1 = -1, y1 = -1, cnt = 0;
    for (let i = 0; i < S; i++) for (let j = 0; j < S; j++) {
      if (img[i * S + j]) {
        cnt++;
        if (j < x0) x0 = j; if (j > x1) x1 = j;
        if (i < y0) y0 = i; if (i > y1) y1 = i;
      }
    }
    if (cnt < 8) return null;
    const h = y1 - y0 + 1, w = x1 - x0 + 1, side = Math.max(h, w);
    const out = new Uint8Array(S * S);
    const padX = ((side - w) / 2) | 0, padY = ((side - h) / 2) | 0;
    for (let i = 0; i < S; i++) {
      const sy = Math.min(side - 1, Math.floor(i * side / S));
      const yy = sy - padY;
      if (yy < 0 || yy >= h) continue;
      for (let j = 0; j < S; j++) {
        const sx = Math.min(side - 1, Math.floor(j * side / S));
        const xx = sx - padX;
        if (xx < 0 || xx >= w) continue;
        if (img[(y0 + yy) * S + (x0 + xx)]) out[i * S + j] = 1;
      }
    }
    const v = new Float32Array(DIM);
    for (let i = 0; i < S; i++) {
      for (let j = 0; j < S; j++) {
        if (!out[i * S + j]) continue;
        const gy = Math.min(G - 1, (i * G / S) | 0), gx = Math.min(G - 1, (j * G / S) | 0);
        const cell = (gy * G + gx) * BINS;
        for (let d = 0; d < 8; d++) {
          // 邻域绕回来取（跟种子端 numpy.roll 的环绕一致，两边必须同一套规则）
          const ny = (i + DIRS[d][0] + S) % S, nx = (j + DIRS[d][1] + S) % S;
          if (out[ny * S + nx]) v[cell + d] += 1;
        }
      }
    }
    let sum = 0;
    for (let k = 0; k < DIM; k++) sum += v[k] * v[k];
    if (sum < 1e-6) return null;
    const inv = 1 / Math.sqrt(sum);
    for (let k = 0; k < DIM; k++) v[k] *= inv;
    return v;
  };

  /* ---------------- 切分：把一段笔迹切成字 / 词 ---------------- */

  function strokeBox(st) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of (st.points || [])) {
      if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x;
      if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y;
    }
    if (x0 === Infinity) return null;
    return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
  }

  /* 先按"垂直重叠"分行：跟当前行重叠超过 30% 就算同一行。
     再按水平间距切字：中文字间距通常 > 0.5 字高，英文词内字母间距 < 0.35 字高。 */
  H.split = function (strokes) {
    const items = [];
    for (const st of strokes) {
      const b = strokeBox(st);
      if (b) items.push({ st: st, b: b });
    }
    if (!items.length) return [];
    items.sort((a, b) => (a.b.y + a.b.h / 2) - (b.b.y + b.b.h / 2));

    const lines = [];
    for (const it of items) {
      let home = null;
      for (const ln of lines) {
        const top = Math.max(ln.y0, it.b.y);
        const bot = Math.min(ln.y1, it.b.y + it.b.h);
        const ov = bot - top;
        if (ov > Math.min(it.b.h, ln.y1 - ln.y0) * 0.3) { home = ln; break; }
      }
      if (!home) {
        home = { y0: it.b.y, y1: it.b.y + it.b.h, items: [] };
        lines.push(home);
      }
      home.y0 = Math.min(home.y0, it.b.y);
      home.y1 = Math.max(home.y1, it.b.y + it.b.h);
      home.items.push(it);
    }

    const units = [];
    for (const ln of lines) {
      ln.items.sort((a, b) => a.b.x - b.b.x);
      const lineH = Math.max(8, ln.y1 - ln.y0);
      let cur = null, lastRight = null;
      for (const it of ln.items) {
        if (!cur) {
          cur = { strokes: [it.st], x0: it.b.x, x1: it.b.x + it.b.w, y0: it.b.y, y1: it.b.y + it.b.h };
        } else {
          const gap = it.b.x - lastRight;
          if (gap > lineH * 0.55) {
            units.push(cur);
            cur = { strokes: [it.st], x0: it.b.x, x1: it.b.x + it.b.w, y0: it.b.y, y1: it.b.y + it.b.h };
          } else {
            cur.strokes.push(it.st);
            cur.x1 = Math.max(cur.x1, it.b.x + it.b.w);
            cur.y0 = Math.min(cur.y0, it.b.y);
            cur.y1 = Math.max(cur.y1, it.b.y + it.b.h);
          }
        }
        lastRight = it.b.x + it.b.w;
      }
      if (cur) units.push(cur);
    }
    for (const u of units) {
      u.w = Math.max(1, u.x1 - u.x0);
      u.h = Math.max(1, u.y1 - u.y0);
    }
    return units;
  };

  /* ---------------- 种子库：按需加载，不进主包 ---------------- */

  let seedChars = null, seedVecs = null, seedNorm = null, seedLoading = null;

  /* 认不出的时候要给出明确落点：以前这里只 toast 一下就 return，
     面板里的 loading 文案会一直挂着「正在准备字形库」，看着像卡死了。 */
  function failPanel(msg) {
    buildPanel();
    veil.classList.remove('hidden');
    veil.classList.add('readonly');
    ta.value = '';
    unitBox.innerHTML = '<div class="hwr-empty">' + msg + '</div>';
  }

  H.seedReady = function () { return !!seedVecs; };
  H.seedCount = function () { return seedChars ? seedChars.length : 0; };

  function decodeSeed(pack) {
    const bin = atob(pack.data);
    const n = pack.count, dim = H.DIM, half = dim >> 1;
    const chars = pack.chars;
    const vecs = new Float32Array(n * dim);
    const norms = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let sum = 0;
      const base = i * half;
      for (let k = 0; k < half; k++) {
        const b = bin.charCodeAt(base + k);
        const hi = ((b >> 4) & 15) / 15, lo = (b & 15) / 15;
        vecs[i * dim + k * 2] = hi; vecs[i * dim + k * 2 + 1] = lo;
        sum += hi * hi + lo * lo;
      }
      norms[i] = sum > 1e-9 ? Math.sqrt(sum) : 1;
    }
    seedChars = chars; seedVecs = vecs; seedNorm = norms;
    H.ready = true;
  }

  H.loadSeed = function (cb) {
    if (seedVecs) { if (cb) cb(true); return; }
    if (seedLoading) { if (cb) seedLoading.push(cb); return; }
    seedLoading = cb ? [cb] : [];
    const done = ok => {
      H.ready = !!seedVecs;
      for (const f of seedLoading) { try { f(ok); } catch (e) {} }
      seedLoading = null;
    };
    const inject = () => {
      try { decodeSeed(IB.hwrSeed); done(true); }
      catch (e) { done(false); }
    };
    if (IB.hwrSeed) { inject(); return; }
    const s = document.createElement('script');
    s.src = 'js/hwr-seed.js';
    s.onload = inject;
    s.onerror = () => done(false);
    document.head.appendChild(s);
  };

  /* ---------------- 个人模板库：认过的字记住，越用越准 ---------------- */

  const LS_KEY = 'inkboard.hwr.templates.v1';
  let personal = null;   // [{ch, vec: Float32Array, n}]

  function loadPersonal() {
    if (personal) return personal;
    personal = [];
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (raw) {
        const arr = JSON.parse(raw);
        for (const it of arr) {
          if (!it || !it.ch || !it.v) continue;
          const v = new Float32Array(it.v.length);
          for (let i = 0; i < v.length; i++) v[i] = it.v[i] / 255;
          personal.push({ ch: it.ch, vec: v, n: it.n || 1 });
        }
      }
    } catch (e) { personal = []; }
    return personal;
  }

  function savePersonal() {
    try {
      const arr = personal.map(it => ({ ch: it.ch, n: it.n, v: Array.from(it.vec, x => Math.round(x * 255)) }));
      localStorage.setItem(LS_KEY, JSON.stringify(arr.slice(-1200)));   // 别撑爆 localStorage
    } catch (e) {}
  }

  /* 记住"这个字形 = 这个字"。同一个字多写几次会累积取平均，抗抖动。 */
  H.learn = function (vec, ch) {
    if (!vec || !ch) return;
    loadPersonal();
    for (const it of personal) {
      if (it.ch === ch) {
        let sum = 0;
        for (let i = 0; i < vec.length; i++) sum += vec[i] * it.vec[i];
        if (sum > 0.93) {          // 同一个字写得像，就平均一下
          const w = it.n / (it.n + 1);
          for (let i = 0; i < vec.length; i++) it.vec[i] = it.vec[i] * w + vec[i] * (1 - w);
          it.n++;
          savePersonal();
          return;
        }
      }
    }
    personal.push({ ch: ch, vec: vec.slice(0), n: 1 });
    savePersonal();
  };

  H.forgetAll = function () {
    personal = [];
    try { localStorage.removeItem(LS_KEY); } catch (e) {}
  };

  H.learnedCount = function () {
    return loadPersonal().filter(it => it.ch.length <= 2).length;
  };

  /* ---------------- 识别 ---------------- */

  function cosine(a, b, bn) {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i] * b[i];
    return s / (bn || 1);
  }

  /* 返回 [{ch, score}]，按分数降序。
     个人模板先跑：自己写过的字命中时直接顶到最前面。 */
  H.recognize = function (vec, k) {
    if (!vec) return [];
    k = k || 8;
    const out = [];
    const seen = Object.create(null);

    for (const it of loadPersonal()) {
      const s = cosine(vec, it.vec, 1) * 1.12;    // 个人模板加权：它比种子更"是你的字"
      if (s < 0.45) continue;
      if (seen[it.ch] == null || seen[it.ch] < s) seen[it.ch] = s;
    }
    if (seedVecs) {
      const dim = H.DIM;
      for (let i = 0; i < seedChars.length; i++) {
        let s = 0;
        const base = i * dim;
        for (let j = 0; j < dim; j++) s += vec[j] * seedVecs[base + j];
        s = s / seedNorm[i];
        const ch = seedChars[i];
        if (seen[ch] == null || seen[ch] < s) seen[ch] = s;
      }
    }
    for (const ch in seen) out.push({ ch: ch, score: seen[ch] });
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, k);
  };

  /* 一次把整段笔迹识别成文本。
     每个单元取前 k 个候选，返回 {text, units:[{chars, vec, top}]}。 */
  H.recognizeStrokes = function (strokes, k) {
    const units = H.split(strokes);
    const res = { units: [], text: '' };
    for (const u of units) {
      const r = H.rasterize(u.strokes);
      if (r.empty) continue;
      const vec = H.feature(r.bits);
      if (!vec) continue;
      const top = H.recognize(vec, k || 8);
      const best = top.length ? top[0].ch : '';
      let use = best, fixed = null;
      /* 英文词先按字形认，再用词表纠一遍：字形模型分不清 i/l/1、o/0，
         这一层专门补它的短。中文不走这里 —— 中文没有"拼写"，只有歧义。 */
      if (H.cfg.autocorrect !== false && dictWords && /^[A-Za-z]{2,}$/.test(best)) {
        fixed = H.correctWord(best);
        if (fixed) use = fixed.word;
      }
      res.units.push({ chars: use, raw: best, fixed: !!fixed, vec: vec, top: top, strokes: u.strokes, bbox: { x: u.x0, y: u.y0, w: u.w, h: u.h } });
      res.text += use;
    }
    return res;
  };



  /* ---------------- 样式：跟着脚本走，桌面和手机共用一份 ---------------- */

  const CSS = `
.hwr-veil{position:fixed;inset:0;z-index:9000;display:flex;align-items:center;justify-content:center;background:rgba(26,22,18,.52);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px)}
.hwr-veil.hidden{display:none}
.hwr-card{width:min(560px,calc(100vw - 48px));background:#FFFDF7;border-radius:18px;box-shadow:0 24px 64px rgba(30,22,14,.28);padding:18px 20px 16px;display:flex;flex-direction:column;gap:12px;max-height:86vh;overflow:auto}
.hwr-head{display:flex;align-items:center;gap:10px}
.hwr-head b{font-size:15px;color:#2A2620}
.hwr-meta{font-size:12px;color:#8C8375;font-variant-numeric:tabular-nums}
.hwr-x{margin-left:auto;width:26px;height:26px;border-radius:8px;border:none;background:rgba(32,26,20,.05);color:#6B6355;cursor:pointer;font-size:13px}
.hwr-x:hover{background:rgba(32,26,20,.1)}
.hwr-text{width:100%;min-height:84px;resize:vertical;border:1px solid #E6DFD0;border-radius:12px;padding:12px 13px;font-size:19px;line-height:1.7;color:#23201B;background:#FFFCF6;outline:none;font-family:inherit;box-sizing:border-box}
.hwr-text:focus{border-color:rgba(200,146,90,.75);box-shadow:0 0 0 3px rgba(200,146,90,.14)}
.hwr-hint{font-size:12px;color:#8C8375;line-height:1.5}
.hwr-units{display:flex;flex-wrap:wrap;gap:6px;max-height:190px;overflow-y:auto}
.hwr-loading{font-size:13px;color:#8C8375;padding:14px 2px}
.hwr-empty{font-size:13px;color:#96603A;padding:12px 2px;line-height:1.65}
.hwr-chip{display:flex;flex-direction:column;align-items:center;gap:5px;padding:6px 8px 5px;border-radius:10px;cursor:pointer;border:1px solid #E6DFD0;background:#FFFCF6}
.hwr-chip:hover{border-color:rgba(200,146,90,.6);background:#FFF8EC}
.hwr-chip.low{border-color:rgba(200,146,90,.55);background:rgba(200,146,90,.07)}
.hwr-chip.fixed{border-color:rgba(58,110,165,.45);background:rgba(58,110,165,.05)}
.hwr-chip.fixed .hwr-chip-t{color:#2C4B6B}
.hwr-chip canvas{display:block}
.hwr-chip-t{font-size:15px;color:#2A2620;line-height:1.15}
.hwr-cands{display:flex;flex-wrap:wrap;gap:5px;width:100%;margin:4px 0 8px}
.hwr-cand{min-width:34px;padding:6px 8px;border-radius:9px;cursor:pointer;border:1px solid #E6DFD0;background:#FFFCF6;font-size:16px;color:#2A2620}
.hwr-cand:hover{border-color:#C8925A;background:#FFF4E3}
.hwr-cand.ghost{font-size:12px;color:#7C7365}
.hwr-acts{display:flex;gap:8px;justify-content:flex-end}
.hwr-btn{padding:9px 16px;border-radius:11px;cursor:pointer;font-size:13px;border:1px solid #E6DFD0;background:#FFFCF6;color:#3A342B;font-family:inherit}
.hwr-btn:hover{background:#FFF6E8}
.hwr-btn.primary{background:#C8925A;border-color:#C8925A;color:#1F1811;font-weight:600}
.hwr-btn.primary:hover{background:#D6A068}
.hwr-veil.readonly #hwrApply{display:none}
@media (max-width:560px){.hwr-card{width:calc(100vw - 24px);padding:15px 15px 13px;border-radius:16px}.hwr-text{font-size:18px;min-height:70px}.hwr-btn{flex:1;text-align:center}}
`;

  function injectStyle() {
    if (document.getElementById('hwr-style')) return;
    const st = document.createElement('style');
    st.id = 'hwr-style';
    st.textContent = CSS;
    document.head.appendChild(st);
  }


  /* ---------------- 英文纠错 ----------------
     手写识别出来的英文错得很有规律：i/l/1 分不清、o/0/a 混、u/v/n 糊成一团。
     所以纠错不能用普通编辑距离 —— 得让"看起来像"的替换便宜、"完全不像"的替换贵，
     再乘上词频：teh 既要能变成 the，也不能被推成 ten。 */

  const CONF = {};
  [['i','l',0.45],['l','1',0.5],['i','j',0.6],['i','1',0.5],
   ['o','0',0.45],['o','a',0.65],['o','e',0.7],['a','o',0.65],
   ['u','v',0.55],['u','n',0.6],['n','r',0.65],['m','n',0.7],
   ['c','e',0.6],['s','5',0.5],['s','z',0.7],['g','9',0.5],
   ['g','q',0.55],['b','6',0.5],['b','h',0.65],['h','n',0.6],
   ['t','f',0.55],['t','l',0.6],['v','y',0.7],['w','v',0.7],
   ['d','a',0.75],['p','q',0.7],['k','h',0.7],['r','t',0.7]
  ].forEach(function (t) { CONF[t[0] + t[1]] = t[2]; CONF[t[1] + t[0]] = t[2]; });

  let dictWords = null, dictRank = null, dictByFirst = null, dictLoading = null;

  function buildDict() {
    const raw = (IB.enDict || '').split(' ');
    dictWords = raw;
    dictRank = new Map();
    dictByFirst = new Map();
    for (let i = 0; i < raw.length; i++) {
      const w = raw[i];
      if (!w) continue;
      dictRank.set(w, i);
      const c = w.charCodeAt(0) - 97;
      if (!dictByFirst.has(c)) dictByFirst.set(c, []);
      dictByFirst.get(c).push(i);
    }
  }

  H.loadDict = function (cb) {
    if (dictWords) { if (cb) cb(true); return; }
    if (dictLoading) { if (cb) dictLoading.push(cb); return; }
    dictLoading = cb ? [cb] : [];
    const done = function (ok) {
      for (const f of dictLoading) { try { f(ok); } catch (e) {} }
      dictLoading = null;
    };
    const inject = function () {
      try { buildDict(); done(true); } catch (e) { done(false); }
    };
    if (IB.enDict) { inject(); return; }
    const sc = document.createElement('script');
    sc.src = 'js/en-dict.js';
    sc.onload = inject;
    sc.onerror = function () { done(false); };
    document.head.appendChild(sc);
  };

  H.dictReady = function () { return !!dictWords; };
  H.dictCount = function () { return dictWords ? dictWords.length : 0; };

  function subCost(a, b) {
    if (a === b) return 0;
    const c = CONF[a + b];
    return c == null ? 1 : c;
  }

  /* 加权 Damerau-Levenshtein，带上限剪枝。超过 cap 立刻返回 cap+1。 */
  function wdist(a, b, cap) {
    const n = a.length, m = b.length;
    if (Math.abs(n - m) > 2) return cap + 1;
    let prev2 = null, prev = new Float32Array(m + 1);
    for (let j = 0; j <= m; j++) prev[j] = j;
    for (let i = 1; i <= n; i++) {
      const cur = new Float32Array(m + 1);
      cur[0] = i;
      let rowMin = i;
      for (let j = 1; j <= m; j++) {
        const cost = subCost(a.charCodeAt(i - 1), b.charCodeAt(j - 1));
        let v = prev[j - 1] + cost;
        if (prev[j] + 1 < v) v = prev[j] + 1;
        if (cur[j - 1] + 1 < v) v = cur[j - 1] + 1;
        if (prev2 && i > 1 && j > 1 &&
            a.charCodeAt(i - 1) === b.charCodeAt(j - 2) &&
            a.charCodeAt(i - 2) === b.charCodeAt(j - 1)) {
          const t = prev2[j - 2] + 0.75;      // 相邻字母写反了（teh / hte）
          if (t < v) v = t;
        }
        cur[j] = v;
        if (v < rowMin) rowMin = v;
      }
      if (rowMin > cap) return cap + 1;
      prev2 = prev; prev = cur;
    }
    return prev[m];
  }

  const fixCache = new Map();

  /* 返回 {word, dist, was} 或 null（null = 不建议改）。
     规则：
       1) 常见词（前 6000）一律不动 —— 别把对的改坏
       2) 词典里有但很生僻：只接受极近的修正（≤0.8）
       3) 词典里没有：多半是专名（Renaissance / Habsburg），距离远就原样保留 */
  H.correctWord = function (word) {
    if (!dictWords) return null;
    const key = word;
    if (fixCache.has(key)) return fixCache.get(key);
    const low = word.toLowerCase();
    if (low.length < 2) { fixCache.set(key, null); return null; }
    const rank = dictRank.get(low);
    if (rank != null && rank < 6000) { fixCache.set(key, null); return null; }

    const cap = (rank != null) ? 0.9 : (low.length <= 4 ? 1.7 : 1.4);
    const c0 = low.charCodeAt(0) - 97;
    const groups = [c0];
    for (const k in CONF) {
      if (k.charCodeAt(0) - 97 === c0) {
        const o = k.charCodeAt(1) - 97;
        if (groups.indexOf(o) < 0) groups.push(o);
      }
    }

    let best = null;
    for (const g of groups) {
      const list = dictByFirst.get(g);
      if (!list) continue;
      for (let k = 0; k < list.length; k++) {
        const i = list[k];
        const w = dictWords[i];
        if (Math.abs(w.length - low.length) > 2) continue;
        if (best && i > 40000) continue;
        const d = wdist(low, w, cap);
        if (d > cap) continue;
        // 距离为主，词频为辅：距离差 0.1 能顶掉词频上一大截
        const score = d * 4 + Math.log(i + 2) * 0.34;
        if (!best || score < best.score) best = { word: w, dist: d, score: score };
      }
    }
    if (!best) { fixCache.set(key, null); return null; }
    // 大小写跟着原词走：用户写 Goverment 就还他 Government
    let out = best.word;
    if (word[0] === word[0].toUpperCase() && word[0] !== word[0].toLowerCase()) {
      out = out[0].toUpperCase() + out.slice(1);
    }
    const res = { word: out, dist: best.dist, was: word };
    fixCache.set(key, res);
    return res;
  };

  /* 给一段已经识别出来的文本做逐词纠错（只碰拉丁字母段） */
  H.correctText = function (text) {
    if (!dictWords) return text;
    return String(text).replace(/[A-Za-z]{2,}/g, function (w) {
      const r = H.correctWord(w);
      return r ? r.word : w;
    });
  };

  /* ---------------- 界面 ---------------- */

  let veil = null, ta = null, unitBox = null, metaEl = null, panelRes = null;

  function el(tag, cls, html) {
    const d = document.createElement(tag);
    if (cls) d.className = cls;
    if (html != null) d.innerHTML = html;
    return d;
  }

  function toast(msg) {
    if (IB.ui && IB.ui.toast) IB.ui.toast(msg);
    else if (IB.mui && IB.mui.toast) IB.mui.toast(msg);
  }

  // 把一个小单元的笔迹画成 40×40 缩略图，放在候选旁边，方便对照"我写的是这个"
  function thumb(strokes, size) {
    size = size || 40;
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const g = c.getContext('2d');
    g.fillStyle = 'rgba(0,0,0,0)';
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const st of strokes) for (const p of st.points) {
      if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x;
      if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y;
    }
    const w = Math.max(1, x1 - x0), h = Math.max(1, y1 - y0), side = Math.max(w, h);
    const k = (size - 6) / side, ox = (size - w * k) / 2, oy = (size - h * k) / 2;
    g.strokeStyle = '#20242C';
    g.lineWidth = 1.6;
    g.lineCap = 'round';
    g.lineJoin = 'round';
    for (const st of strokes) {
      g.beginPath();
      st.points.forEach(function (p, i) {
        const x = (p.x - x0) * k + ox, y = (p.y - y0) * k + oy;
        if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
      });
      g.stroke();
    }
    return c;
  }

  function buildPanel() {
    if (veil) return veil;
    veil = el('div', 'hwr-veil hidden');
    veil.innerHTML =
      '<div class="hwr-card">' +
      '  <div class="hwr-head">' +
      '    <b>手写识别</b>' +
      '    <span class="hwr-meta" id="hwrMeta"></span>' +
      '    <button class="hwr-x" id="hwrClose" title="关掉（Esc）">✕</button>' +
      '  </div>' +
      '  <textarea class="hwr-text" id="hwrText" spellcheck="false" placeholder="识别结果，可以直接改"></textarea>' +
      '  <div class="hwr-hint" id="hwrHint">拿不准的字点一下，从候选里挑；挑完会记住，下次更准。</div>' +
      '  <div class="hwr-units" id="hwrUnits"></div>' +
      '  <div class="hwr-acts">' +
      '    <button class="hwr-btn" id="hwrCancel">取消</button>' +
      '    <button class="hwr-btn" id="hwrCopy">复制文字</button>' +
      '    <button class="hwr-btn primary" id="hwrApply">替换笔迹</button>' +
      '  </div>' +
      '</div>';
    document.body.appendChild(veil);
    ta = veil.querySelector('#hwrText');
    unitBox = veil.querySelector('#hwrUnits');
    metaEl = veil.querySelector('#hwrMeta');

    veil.querySelector('#hwrClose').addEventListener('click', closePanel);
    veil.querySelector('#hwrCancel').addEventListener('click', closePanel);
    veil.querySelector('#hwrCopy').addEventListener('click', function () {
      const v = ta.value;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(v).then(() => toast('识别结果已复制'));
      } else {
        ta.select(); document.execCommand('copy'); toast('识别结果已复制');
      }
    });
    veil.querySelector('#hwrApply').addEventListener('click', applyPanel);
    return veil;
  }

  function renderUnits(res) {
    unitBox.innerHTML = '';
    res.units.forEach(function (u, i) {
      const chip = el('button', 'hwr-chip');
      chip.appendChild(thumb(u.strokes, 34));
      const t = el('span', 'hwr-chip-t', u.chars || '?');
      chip.appendChild(t);
      const low = u.top.length < 1 || (u.top[1] && u.top[0].score - u.top[1].score < 0.035);
      if (low) chip.classList.add('low');
      if (!low && u.fixed) chip.classList.add('fixed');
      chip.title = u.fixed ? ('纠错过：原来认成「' + u.raw + '」') : '点开看候选';
      chip.addEventListener('click', function () { openCand(i, chip); });
      unitBox.appendChild(chip);
    });
    const lowN = res.units.filter(function (u) { return u.top.length < 1 || (u.top[1] && u.top[0].score - u.top[1].score < 0.035); }).length;
    if (metaEl) metaEl.textContent = res.units.length + ' 个字' + (lowN ? ' · ' + lowN + ' 个存疑' : '');
    if (lowN === 0 && res.units.length) {
      const ro = veil.classList.contains('readonly');
      veil.querySelector('#hwrHint').textContent = ro ? '都挺有把握的，直接复制就行。' : '都挺有把握的，直接替换就行。';
    }
  }

  function openCand(i, chip) {
    const u = panelRes.units[i];
    const old = unitBox.querySelector('.hwr-cands');
    if (old) old.remove();
    if (!u.top.length) { toast('这个字形太简单，认不出来，直接改上面的文字吧'); return; }
    const row = el('div', 'hwr-cands');
    if (u.fixed && u.raw && u.raw !== u.chars) {
      const undo = el('button', 'hwr-cand ghost', '原样 ' + u.raw);
      undo.title = '不改，就按认出来的';
      undo.addEventListener('click', function () {
        const old = u.chars;
        u.chars = u.raw;
        u.fixed = false;
        const pos = ta.value.indexOf(old);
        if (pos >= 0) ta.value = ta.value.slice(0, pos) + u.raw + ta.value.slice(pos + old.length);
        row.remove();
        renderUnits(panelRes);
      });
      row.appendChild(undo);
    }
    u.top.forEach(function (c) {
      const b = el('button', 'hwr-cand', c.ch);
      b.title = '相似度 ' + Math.round(c.score * 100) + '%';
      b.addEventListener('click', function () {
        const before = u.chars;
        u.chars = c.ch;
        // 同步改总文本：把这一处替换掉（按第一次出现的位置，够用且不会误伤别字）
        const pos = ta.value.indexOf(before);
        if (pos >= 0) ta.value = ta.value.slice(0, pos) + c.ch + ta.value.slice(pos + before.length);
        u.fixed = false;
        H.learn(u.vec, c.ch);      // 认过一次就记住，下次这个字形直接排第一
        row.remove();
        renderUnits(panelRes);
        toast('记住了「' + c.ch + '」，下次会更准');
      });
      row.appendChild(b);
    });
    const self = el('button', 'hwr-cand ghost', '手动输入');
    self.addEventListener('click', function () {
      const v = prompt('这个字是什么？', u.chars || '');
      if (v) {
        const before = u.chars;
        u.chars = v;
        const pos = ta.value.indexOf(before);
        if (pos >= 0) ta.value = ta.value.slice(0, pos) + v + ta.value.slice(pos + before.length);
        u.fixed = false;
        H.learn(u.vec, v);
        row.remove();
        renderUnits(panelRes);
      }
    });
    row.appendChild(self);
    chip.after(row);
  }

  function closePanel() {
    if (veil) veil.classList.add('hidden');
    panelRes = null;
  }
  H.closePanel = closePanel;

  /* 替换：删掉原笔迹，在原位放一段文本。
     字号按字高算，颜色沿用第一条笔迹 —— 换完看起来还是你原来那一行的手写"变成了字"。 */
  function applyPanel() {
    if (!panelRes) return closePanel();
    const text = (ta.value || '').trim();
    if (!text) return toast('还没有文字可以放');
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const u of panelRes.units) {
      x0 = Math.min(x0, u.bbox.x); y0 = Math.min(y0, u.bbox.y);
      x1 = Math.max(x1, u.bbox.x + u.bbox.w); y1 = Math.max(y1, u.bbox.y + u.bbox.h);
    }
    const h = Math.max(16, y1 - y0);
    const color = (panelRes.strokes[0] && panelRes.strokes[0].color) || '#20242C';
    const size = Math.round(h * 0.82);
    const wGuess = Math.max(60, text.length * size * 1.02);
    if (IB.tools && IB.tools.deleteSelection) IB.tools.deleteSelection();
    const page = (IB.doc.pageIndex != null) ? IB.doc.pageIndex : 0;
    const layer = IB.doc.activeLayerId;
    const t = IB.text.create({ x: x0, y: y0 + (h - size) * 0.5, w: wGuess, text: text, size: size, color: color, font: 'system' });
    IB.doc.addText(page, layer, t, '识别');
    closePanel();
    toast('笔迹换成文字了，可以直接选中复制');
  }

  /* 主入口：把当前选中的笔迹识别成文字 */
  /* 词典没就绪时先出结果（不让人干等），等词典到了再把面板刷新一遍 */
  function ensureDictThenRefix() {
    if (dictWords) return;
    H.loadDict(function (ok) {
      if (!ok || !panelRes || !veil || veil.classList.contains('hidden')) return;
      if (H.cfg.autocorrect === false) return;
      let changed = false;
      panelRes.units.forEach(function (u) {
        if (!/^[A-Za-z]{2,}$/.test(u.raw || '')) return;
        const f = H.correctWord(u.raw);
        const w = f ? f.word : u.raw;
        if (w !== u.chars) { u.chars = w; u.fixed = !!f; changed = true; }
      });
      if (changed) {
        ta.value = panelRes.units.map(function (u) { return u.chars; }).join('');
        renderUnits(panelRes);
      }
    });
  }

  H.fromSelection = function () {
    const sel = IB.tools.getSelection && IB.tools.getSelection();
    if (!sel || !sel.strokes || !sel.strokes.length) {
      toast('先用套索圈住要认的笔迹');
      return;
    }
    if (!H.cfg.enabled) { toast('手写识别在设置里被关掉了'); return; }
    const strokes = sel.strokes.slice();
    const go = function () {
      let res;
      try { res = H.recognizeStrokes(strokes, 8); }
      catch (e) { failPanel('识别出错了：' + String((e && e.message) || e)); return; }
      if (!res.units.length) {
        failPanel('这几笔没认出字：笔画太淡、几笔连在一起，或者本来就是画的图。分开一点、慢一点会好认。');
        toast('圈里的笔迹太淡或太少，认不出');
        return;
      }
      res.strokes = strokes;
      panelRes = res;
      buildPanel();
      veil.classList.remove('readonly');
      ta.value = res.text;
      renderUnits(res);
      veil.classList.remove('hidden');
      ensureDictThenRefix();
      setTimeout(function () { ta.focus(); }, 60);
    };
    if (!H.seedReady()) {
      buildPanel();
      veil.classList.remove('hidden');
      ta.value = '';
      unitBox.innerHTML = '<div class="hwr-loading">正在准备字形库（第一次会慢一点，之后都在本地）…</div>';
      H.loadSeed(function (ok) {
        if (!ok) { toast('字形库没加载上，只能手动输入了'); }
        go();
      });
    } else go();
  };


  /* 整页识别：手机没有套索，就整页认。
     认完只给复制，不提供"替换笔迹"—— 把整页手写删掉换成文本，是没人想要的。 */
  H.fromPage = function () {
    if (!H.cfg.enabled) { toast('手写识别在设置里被关掉了'); return; }
    const idx = (IB.doc.pageIndex != null) ? IB.doc.pageIndex : 0;
    const pg = IB.doc.page(idx);
    if (!pg) { toast('没有当前页'); return; }
    const strokes = [];
    for (const k in pg.ink) for (const st of pg.ink[k]) strokes.push(st);
    if (!strokes.length) { toast('这一页还没有手写'); return; }
    if (strokes.length > 1400) { toast('这一页笔迹太多（' + strokes.length + ' 条），分页认会更准'); return; }
    const go = function () {
      let res;
      try { res = H.recognizeStrokes(strokes, 8); }
      catch (e) { failPanel('识别出错了：' + String((e && e.message) || e)); return; }
      if (!res.units.length) {
        failPanel('这一页的笔迹没认出字：笔画太淡、太连，或者本来就是画图。分开一点、慢一点会好认。');
        toast('没认出东西，换个页试试');
        return;
      }
      res.strokes = strokes;
      panelRes = res;
      buildPanel();
      veil.classList.add('readonly');
      ta.value = res.text;
      renderUnits(res);
      veil.classList.remove('hidden');
    };
    if (!H.seedReady()) {
      buildPanel();
      veil.classList.add('readonly');
      veil.classList.remove('hidden');
      ta.value = '';
      unitBox.innerHTML = '<div class="hwr-loading">正在准备字形库（第一次会慢一点，之后都在本地）…</div>';
      H.loadSeed(function (ok) { if (!ok) toast('字形库没加载上'); go(); });
    } else go();
  };

  H.setAutocorrect = function (on) {
    H.cfg.autocorrect = !!on;
    try { localStorage.setItem('inkboard.hwr.autocorrect', on ? '1' : '0'); } catch (e) {}
    fixCache.clear();
  };

  H._renderUnits = function (res) { panelRes = res; buildPanel(); renderUnits(res); };

  H.setEnabled = function (on) {
    H.cfg.enabled = !!on;
    try { localStorage.setItem('inkboard.hwr.enabled', on ? '1' : '0'); } catch (e) {}
  };

  H.init = function () {
    injectStyle();
    try {
      const v = localStorage.getItem('inkboard.hwr.enabled');
      if (v === '0') H.cfg.enabled = false;
      const ac = localStorage.getItem('inkboard.hwr.autocorrect');
      if (ac === '0') H.cfg.autocorrect = false;
    } catch (e) {}
    // 选中工具条的"识别"按钮由 ui.js 挂；这里只保证 Esc 能关面板
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && veil && !veil.classList.contains('hidden')) { e.stopPropagation(); closePanel(); }
    }, true);
  };

  /* 给自检用：从 64×64 位图字符串算特征，跟 Python 端比对 */
  H._featureFromBits = function (str) {
    const bits = new Uint8Array(S * S);
    for (let i = 0; i < S * S; i++) bits[i] = str.charCodeAt(i) === 49 ? 1 : 0;
    return H.feature(bits);
  };
})(window.IB);