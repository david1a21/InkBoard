/* ---------------- 学习卡（自己给自己出题） ----------------
   为什么做这个：手写笔记最大的问题是「写完就再也没看过第二眼」。
   别的软件（Goodnotes 的学习卡、Anki）解决这件事的钥匙不是界面，
   是**间隔重复**：算准你快要忘的那天再把这张卡递到你面前。

   这里做的是最小可用的一套：
   - 套索圈住要背的内容 → 「做成卡片」，圈住的东西自动当答案（反面）
   - 正面写你要回想的问题（写不出来也能空着，就当"看图回忆"）
   - 复习时只有到期（due）的卡出现；答错 10 分钟后再来，答对隔 1 天、3 天、7 天…
   卡片跟着笔记存档走，云同步也能带过去。
*/
(function () {
  const S = {};
  const DAY = 86400000;
  const AGAIN_WAIT = 10 * 60 * 1000;   // 答错：这一轮里 10 分钟后再见

  function doc() { return IB.doc && IB.doc.doc; }
  /* 同一份代码要跑在桌面（IB.ui.toast）和手机壳（IB.mui.toast）上 */
  function toast(m, ms) {
    try {
      if (IB.ui && IB.ui.toast) return toast(m, ms);
      if (IB.mui && IB.mui.toast) return IB.mui.toast(m);
    } catch (_) { }
  }
  S.toast = toast;
  function store() {
    const d = doc();
    if (!d) return { decks: [] };
    if (!d.study || !Array.isArray(d.study.decks)) d.study = { decks: [] };
    return d.study;
  }
  S.ensure = function () { return store(); };
  S.decks = function () { return store().decks; };

  function save() {
    if (IB.doc.touch) IB.doc.touch();
    if (IB.doc.scheduleSave) IB.doc.scheduleSave(400);
  }

  /* ---------- 卡组 ---------- */
  S.addDeck = function (name) {
    const st = store();
    const d = {
      id: 'dk' + Math.random().toString(36).slice(2, 8),
      name: String(name || '').trim() || ('卡组 ' + (st.decks.length + 1)),
      cards: [],
      createdAt: Date.now()
    };
    st.decks.push(d);
    save();
    return d;
  };
  S.findDeck = function (id) {
    const arr = store().decks;
    for (let i = 0; i < arr.length; i++) if (arr[i].id === id) return arr[i];
    return null;
  };
  S.delDeck = function (id) {
    const st = store();
    const i = st.decks.findIndex(function (x) { return x.id === id; });
    if (i < 0) return false;
    st.decks.splice(i, 1);
    save();
    return true;
  };

  /* ---------- 卡片 ---------- */
  /* 一张卡：q 问题文字 / qi 问题图 / a 答案文字 / ai 答案图
     排期：due 下次到期时间，ivl 当前间隔（天），ease 难度系数，reps 复习次数，lapses 忘了几次 */
  S.addCard = function (deckId, card) {
    const deck = S.findDeck(deckId) || S.addDeck('默认卡组');
    const c = {
      id: 'cd' + Math.random().toString(36).slice(2, 9),
      q: String(card.q || '').slice(0, 400),
      qi: card.qi || '',
      a: String(card.a || '').slice(0, 400),
      ai: card.ai || '',
      due: Date.now(),
      ivl: 0,
      ease: 2.4,
      reps: 0,
      lapses: 0,
      last: 0,
      page: card.page == null ? null : card.page
    };
    deck.cards.push(c);
    save();
    return c;
  };
  S.delCard = function (deckId, cardId) {
    const deck = S.findDeck(deckId);
    if (!deck) return false;
    const i = deck.cards.findIndex(function (x) { return x.id === cardId; });
    if (i < 0) return false;
    deck.cards.splice(i, 1);
    save();
    return true;
  };

  /* ---------- 截图：把套索圈住的那块裁成图 ----------
     走 renderRegionCanvas：它支持任意起点（无限画布里的负坐标也行），
     而且模板线、图形、每层笔迹都跟着画，所见即所得。 */
  S.snap = function (pageIdx, bbox) {
    if (!bbox || bbox.w < 2 || bbox.h < 2) return '';
    try {
      const pad = 10;
      const x0 = bbox.x - pad, y0 = bbox.y - pad;
      const w = bbox.w + pad * 2, h = bbox.h + pad * 2;
      const k = Math.min(1, 900 / Math.max(w, 1));
      const c = IB.render.renderRegionCanvas(pageIdx, x0, w, 2 * k, y0, h);
      return c.toDataURL('image/jpeg', 0.82);
    } catch (_) { return ''; }
  };

  /* ---------- 排期 ---------- */
  S.dueCount = function (deck) {
    if (!deck || !deck.cards) return 0;
    const now = Date.now();
    let n = 0;
    for (let i = 0; i < deck.cards.length; i++) if (deck.cards[i].due <= now) n++;
    return n;
  };
  S.dueCards = function (deck) {
    const now = Date.now();
    return deck.cards.filter(function (c) { return c.due <= now; })
      .sort(function (a, b) { return a.due - b.due; });
  };

  /* g: 'again' | 'hard' | 'good' */
  S.grade = function (card, g, now) {
    now = now || Date.now();
    card.reps = (card.reps || 0) + 1;
    card.last = now;
    if (g === 'again') {
      card.lapses = (card.lapses || 0) + 1;
      card.ease = Math.max(1.3, (card.ease || 2.4) - 0.2);
      card.ivl = 0;
      card.due = now + AGAIN_WAIT;
    } else if (g === 'hard') {
      card.ease = Math.max(1.3, (card.ease || 2.4) - 0.05);
      card.ivl = Math.max(1, Math.round((card.ivl || 1) * 1.2));
      card.due = now + card.ivl * DAY;
    } else {
      card.ease = Math.min(3.0, (card.ease || 2.4) + 0.05);
      card.ivl = card.ivl ? Math.max(2, Math.round(card.ivl * card.ease)) : 1;
      card.due = now + card.ivl * DAY;
    }
    save();
    return card;
  };

  /* 人话版："明天再见" / "3 天后" / "10 分钟后" */
  S.humanDue = function (card) {
    if (!card) return '';
    const ms = card.due - Date.now();
    if (ms <= 60000) return '马上';
    if (ms < 3600000) return Math.round(ms / 60000) + ' 分钟后';
    if (ms < DAY) return Math.round(ms / 3600000) + ' 小时后';
    const d = Math.round(ms / DAY);
    if (d === 1) return '明天';
    return d + ' 天后';
  };

  /* ---------- 复习界面 ---------- */
  let veil = null, session = null;

  function closeReview() {
    if (veil && veil.parentNode) veil.parentNode.removeChild(veil);
    veil = null;
    session = null;
  }
  S.closeReview = closeReview;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function buildVeil() {
    if (veil) return veil;
    veil = el('div', 'study-veil');
    document.body.appendChild(veil);
    return veil;
  }

  function drawProgress() {
    veh.querySelector('.study-prog').textContent =
      (session.done + 1) + ' / ' + (session.done + session.queue.length);
  }
  let veh = null;

  function renderCard(flipped) {
    const c = session.queue[0];
    veh.innerHTML = '';
    const top = el('div', 'study-top');
    top.appendChild(el('span', 'study-deck', session.deck.name));
    top.appendChild(el('span', 'study-prog', ''));
    const x = el('button', 'study-x', '退出');
    x.addEventListener('click', function () { closeReview(); });
    top.appendChild(x);
    veh.appendChild(top);

    const body = el('div', 'study-body' + (flipped ? ' flipped' : ''));
    const qBox = el('div', 'study-side');
    qBox.appendChild(el('div', 'study-tag', flipped ? '问题' : '正面'));
    if (c.q) qBox.appendChild(el('div', 'study-text', c.q));
    if (c.qi) { const im = el('img', 'study-img'); im.src = c.qi; qBox.appendChild(im); }
    if (!c.q && !c.qi) qBox.appendChild(el('div', 'study-text dim', '（这张卡没有正面：直接看反面回忆上下文）'));
    body.appendChild(qBox);

    if (flipped) {
      const aBox = el('div', 'study-side answer');
      aBox.appendChild(el('div', 'study-tag', '答案'));
      if (c.a) aBox.appendChild(el('div', 'study-text', c.a));
      if (c.ai) { const im = el('img', 'study-img'); im.src = c.ai; aBox.appendChild(im); }
      body.appendChild(aBox);
    }
    veh.appendChild(body);

    const acts = el('div', 'study-acts');
    if (!flipped) {
      const b = el('button', 'study-btn primary', '显示答案（空格）');
      b.addEventListener('click', function () { renderCard(true); });
      acts.appendChild(b);
    } else {
      const b1 = el('button', 'study-btn bad', '忘了（1）');
      const b2 = el('button', 'study-btn mid', '有点印象（2）');
      const b3 = el('button', 'study-btn primary', '记住了（3）');
      b1.addEventListener('click', function () { gradeCurrent('again'); });
      b2.addEventListener('click', function () { gradeCurrent('hard'); });
      b3.addEventListener('click', function () { gradeCurrent('good'); });
      acts.appendChild(b1); acts.appendChild(b2); acts.appendChild(b3);
    }
    veh.appendChild(acts);
    drawProgress();
  }

  function gradeCurrent(g) {
    if (!session || !session.queue.length) return;
    const c = session.queue.shift();
    S.grade(c, g);
    session.done++;
    if (g === 'again') {
      session.again++;
      /* 答错的卡放回本轮队尾：这一轮结束前再考你一次，别等 10 分钟 */
      session.queue.push(c);
    } else {
      if (g === 'hard') session.hard++; else session.good++;
    }
    if (!session.queue.length) return renderDone();
    renderCard(false);
  }

  function renderDone() {
    veh.innerHTML = '';
    const top = el('div', 'study-top');
    top.appendChild(el('span', 'study-deck', session.deck.name));
    const x = el('button', 'study-x', '收工');
    x.addEventListener('click', function () { closeReview(); });
    top.appendChild(x);
    veh.appendChild(top);

    const body = el('div', 'study-done');
    body.appendChild(el('div', 'study-done-num', String(session.done)));
    body.appendChild(el('div', 'study-done-cap', '张过完一遍'));
    const line = el('div', 'study-done-line');
    line.textContent = '记住 ' + session.good + ' · 有点印象 ' + session.hard + ' · 当时忘了 ' + session.again;
    body.appendChild(line);
    const left = S.dueCount(session.deck);
    body.appendChild(el('p', 'study-done-hint',
      left > 0 ? ('还有 ' + left + ' 张到期，想接着背就再来一轮') : '今天到期的都过完了，明天会自动给你新的'));
    veh.appendChild(body);

    const acts = el('div', 'study-acts');
    if (left > 0) {
      const again = el('button', 'study-btn primary', '再来一轮');
      again.addEventListener('click', function () { startSession(session.deck, 'smart'); });
      acts.appendChild(again);
    }
    const done = el('button', 'study-btn' + (left > 0 ? '' : ' primary'), '结束');
    done.addEventListener('click', function () { closeReview(); });
    acts.appendChild(done);
    veh.appendChild(acts);
  }

  function onKey(e) {
    if (!veil) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeReview(); return; }
    if (!session || !session.queue.length) return;
    const flipped = !!veh.querySelector('.study-body.flipped');
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault(); e.stopPropagation();
      if (!flipped) renderCard(true);
      return;
    }
    if (flipped && (e.key === '1' || e.key === '2' || e.key === '3')) {
      e.preventDefault(); e.stopPropagation();
      gradeCurrent(e.key === '1' ? 'again' : e.key === '2' ? 'hard' : 'good');
    }
  }

  function startSession(deck, mode) {
    const cards = mode === 'all' ? deck.cards.slice()
      : S.dueCards(deck);
    if (!cards.length) {
      toast(deck.cards.length
        ? '这个卡组今天没有到期的，歇着吧（想全过一遍就点「练习全部」）'
        : '这个卡组还没有卡片：用套索圈住要背的内容，点工具条上的「做成卡片」', 4200);
      return;
    }
    session = { deck: deck, queue: cards, done: 0, again: 0, hard: 0, good: 0 };
    const v = buildVeil();
    v.innerHTML = '';
    veh = el('div', 'study-card');
    v.appendChild(veh);
    renderCard(false);
  }
  /* 跨卡组：手机端没有面板，就一个「复习」按钮 —— 把所有到期的卡汇到一起过。
     mode='all' 是练习（不看排期）。 */
  S.startAll = function (mode) {
    const decks = store().decks;
    let queue = [];
    decks.forEach(function (d) {
      const arr = mode === 'all' ? d.cards.slice() : S.dueCards(d);
      queue = queue.concat(arr);
    });
    if (!queue.length) {
      if (!decks.length) { toast('这台设备上还没有卡片：卡片在电脑上做（套索圈住 → 「卡片」）', 4200); return; }
      toast('今天没有到期的卡，歇着吧', 3000);
      return;
    }
    session = { deck: { id: '__all', name: '全部到期的卡', cards: [] }, queue: queue, done: 0, again: 0, hard: 0, good: 0 };
    const v = buildVeil();
    v.innerHTML = '';
    veh = el('div', 'study-card');
    v.appendChild(veh);
    renderCard(false);
  };

  S.startReview = function (deckId, mode) {
    const deck = S.findDeck(deckId);
    if (!deck) return;
    startSession(deck, mode || 'smart');
  };

  document.addEventListener('keydown', onKey, true);

  /* ---------- 做卡片的小窗 ----------
     不用 ui.openModal：那个是给"提示/选项"用的，这里要输入 + 选卡组 + 看图预览。 */
  let maker = null;
  S.openMaker = function (opt) {
    closeMaker();
    const decks = store().decks;
    maker = el('div', 'study-veil');
    const card = el('div', 'study-card maker');
    card.innerHTML =
      '<div class="study-top"><span class="study-deck">做成学习卡</span>' +
      '<button class="study-x" data-x="1">取消</button></div>' +
      '<div class="maker-body">' +
      '<div class="maker-col"><label class="maker-lab">正面·问题</label>' +
      '<textarea class="maker-q" rows="3" placeholder="要回想什么？例如「《过秦论》中心论点是什么」（可以空着）"></textarea>' +
      '<label class="maker-lab">背面·答案补充</label>' +
      '<textarea class="maker-a" rows="2" placeholder="除了下面这张截图，还想补一句（可以空着）"></textarea>' +
      '<label class="maker-lab">放进哪个卡组</label>' +
      '<select class="maker-deck"></select>' +
      '<label class="maker-check"><input type="checkbox" class="maker-flip" /> <span>把截图放正面（看图回忆：适合地图、图表、公式）</span></label>' +
      '<p class="hint">圈住的内容会截图放到背面当答案，带格子和笔迹，跟纸上看到的一模一样。</p>' +
      '</div>' +
      '<div class="maker-col"><label class="maker-lab">背面·截图</label>' +
      '<div class="maker-img"></div></div>' +
      '</div>' +
      '<div class="study-acts"><button class="study-btn primary" data-x="save">存进卡组</button></div>';
    const sel = card.querySelector('.maker-deck');
    if (!decks.length) {
      const nd = S.addDeck('默认卡组');
      const o = document.createElement('option');
      o.value = nd.id; o.textContent = nd.name;
      sel.appendChild(o);
    } else {
      decks.forEach(function (d) {
        const o = document.createElement('option');
        o.value = d.id;
        o.textContent = d.name + '（' + d.cards.length + ' 张）';
        sel.appendChild(o);
      });
    }
    const imgBox = card.querySelector('.maker-img');
    if (opt && opt.img) {
      const im = document.createElement('img');
      im.src = opt.img;
      imgBox.appendChild(im);
    } else {
      imgBox.appendChild(el('div', 'maker-noimg', '这次没有圈内容：卡片只有文字'));
    }
    card.querySelector('[data-x="1"]').addEventListener('click', closeMaker);
    card.querySelector('[data-x="save"]').addEventListener('click', function () {
      const q = card.querySelector('.maker-q').value.trim();
      const a = card.querySelector('.maker-a').value.trim();
      const deckId = sel.value;
      if (!q && !a && !(opt && opt.img)) { toast('总得有点内容吧：写个问题，或者先圈一块出来'); return; }
      const deck = S.findDeck(deckId);
      const flip = !!card.querySelector('.maker-flip').checked;
      const img = (opt && opt.img) || '';
      S.addCard(deckId, {
        q: q, a: a,
        qi: flip ? img : '',
        ai: flip ? '' : img,
        page: opt && opt.page
      });
      closeMaker();
      toast('存好了 · 「' + (deck ? deck.name : '卡组') + '」现在 ' +
        (deck ? deck.cards.length : 1) + ' 张', 2600);
      try { if (IB.ui && IB.ui.renderStudyPane) IB.ui.renderStudyPane(); } catch (_) { }
    });
    maker.appendChild(card);
    document.body.appendChild(maker);   // 少了这一句，窗子造好了却没人挂到页面上
    const first = card.querySelector('.maker-q');
    if (first) first.focus();
  };
  function closeMaker() {
    if (maker && maker.parentNode) maker.parentNode.removeChild(maker);
    maker = null;
  }
  S.closeMaker = closeMaker;

  /* 导出成 CSV：Anki 的「导入文件」直接认两列（正面,反面）。
     卡片里的截图带不出去（Anki 要单独的 media 文件），所以这里只导文字，
     图文卡会退化成它的问题 + 答案文字。 */
  S.exportCsv = function () {
    const decks = store().decks;
    const rows = [['卡组', '正面', '背面', '下次复习', '忘过次数']];
    decks.forEach(function (d) {
      d.cards.forEach(function (c) {
        rows.push([
          d.name,
          c.q || (c.qi ? '[看图]' : ''),
          c.a || (c.ai ? '[截图答案]' : ''),
          new Date(c.due || Date.now()).toLocaleDateString('zh-CN'),
          String(c.lapses || 0)
        ]);
      });
    });
    if (rows.length <= 1) { toast('还没有卡片可导'); return 0; }
    const csv = rows.map(function (r) {
      return r.map(function (v) {
        const t = String(v == null ? '' : v);
        return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
      }).join(',');
    }).join('\r\n');
    const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = (doc() ? (doc().title || '笔记') : '笔记') + '-学习卡.csv';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
    toast('导出 ' + (rows.length - 1) + ' 张卡 · 拖进 Anki 或 Excel 都能打开', 3600);
    return rows.length - 1;
  };

  /* 从当前套索选区做卡：圈住的东西 → 背面图 */
  S.makeFromSelection = function () {
    const sel = IB.tools.getSelection && IB.tools.getSelection();
    if (!sel || !sel.bbox) {
      S.openMaker({ img: '', page: IB.doc.pageIndex });
      toast('先圈一块再点这个，圈住的东西会自动当答案', 3200);
      return;
    }
    const img = S.snap(sel.pageIdx == null ? IB.doc.pageIndex : sel.pageIdx, sel.bbox);
    S.openMaker({ img: img, page: sel.pageIdx == null ? IB.doc.pageIndex : sel.pageIdx });
  };

  IB.study = S;
})();