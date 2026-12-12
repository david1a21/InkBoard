/* InkBoard Mobile - msync.js
 * 手机端的 WebDAV 同步。协议、目录结构、合并规则和桌面端 src/sync.js 完全一致，
 * 所以两边指向同一个远端文件夹就能互通（文件名 <id>.inkboard.json）。
 *
 * 网络请求用普通 fetch：
 *   · 原生壳里 CapacitorHttp 会把 fetch 转成原生请求，不受 CORS 限制
 *   · 浏览器里调试时如果服务端允许跨域也能跑
 */
(function (IB) {
  'use strict';
  const KEY = 'inkboard.sync';
  const TAG = '.inkboard.json';
  const M = (IB.msync = {});

  M.defaults = function () {
    return {
      provider: 'webdav',            // 'webdav' | 'cf'
      url: '', dir: 'InkBoard', username: '', password: '',
      cfUrl: '', cfToken: '',        // Cloudflare 后端：同步地址（.../api）+ 同步口令
      enabled: false, lastAt: 0, lastMsg: ''
    };
  };

  M.cfg = function () {
    try {
      const raw = JSON.parse(localStorage.getItem(KEY) || 'null');
      return raw ? Object.assign(M.defaults(), raw) : M.defaults();
    } catch (_) { return M.defaults(); }
  };

  M.save = function (patch) {
    const next = Object.assign(M.cfg(), patch || {});
    next.enabled = next.provider === 'cf'
      ? !!(next.cfUrl && next.cfToken)
      : !!(next.url && next.username);
    try { localStorage.setItem(KEY, JSON.stringify(next)); } catch (_) { }
    return next;
  };

  function trim(u) { return String(u || '').trim().replace(/\/+$/, ''); }

  function dirUrl(cfg) {
    const segs = String(cfg.dir || 'InkBoard').split('/').filter(Boolean).map(encodeURIComponent);
    return trim(cfg.url) + '/' + (segs.join('/') || 'InkBoard');
  }

  function headers(cfg, extra) {
    const h = Object.assign({ 'User-Agent': 'InkBoard-Mobile' }, extra || {});
    if (cfg.username) {
      h.Authorization = 'Basic ' + btoa(unescape(encodeURIComponent(cfg.username + ':' + (cfg.password || ''))));
    }
    return h;
  }

  async function dav(cfg, method, url, body, extra) {
    const ctrl = new AbortController();
    const timer = setTimeout(function () { ctrl.abort(); }, 15000);
    try {
      const res = await fetch(url, {
        method: method,
        headers: headers(cfg, extra),
        body: body,
        signal: ctrl.signal
      });
      const text = await res.text().catch(function () { return ''; });
      return { status: res.status, text: text };
    } finally {
      clearTimeout(timer);
    }
  }

  function stripNs(xml) { return String(xml).replace(/<(\/?)([A-Za-z0-9_.-]+:)?/g, '<$1'); }
  function tag(block, name) {
    const m = block.match(new RegExp('<' + name + '[^>]*>([\\s\\S]*?)</' + name + '>', 'i'));
    return m ? m[1].trim() : '';
  }
  function dec(s) { try { return decodeURIComponent(s); } catch (_) { return s; } }

  async function listDir(cfg) {
    const body = '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop>' +
      '<d:getlastmodified/><d:getcontentlength/><d:resourcetype/></d:prop></d:propfind>';
    const res = await dav(cfg, 'PROPFIND', dirUrl(cfg) + '/', body, {
      Depth: '1', 'Content-Type': 'application/xml; charset=utf-8'
    });
    if (res.status === 401) throw new Error('认证失败：账号或密码不对（坚果云要用应用密码）');
    if (res.status === 404) throw new Error('远端文件夹不存在，先在网盘里建一个');
    if (res.status !== 207 && res.status !== 200) throw new Error('列目录失败 HTTP ' + res.status);

    const xml = stripNs(res.text || '');
    const out = [];
    const re = /<response>([\s\S]*?)<\/response>/gi;
    let m;
    while ((m = re.exec(xml))) {
      const b = m[1];
      if (/<collection\s*\/?>/.test(b)) continue;
      const href = dec(tag(b, 'href'));
      const name = href.split('/').filter(Boolean).pop() || '';
      if (!name.endsWith(TAG)) continue;
      out.push({
        id: name.slice(0, -TAG.length),
        name: name,
        mtime: Date.parse(tag(b, 'getlastmodified')) || 0
      });
    }
    return out;
  }

  async function ensureDir(cfg) {
    const base = trim(cfg.url);
    const segs = String(cfg.dir || 'InkBoard').split('/').filter(Boolean);
    let cur = base;
    for (let i = 0; i < segs.length; i++) {
      cur += '/' + encodeURIComponent(segs[i]);
      const r = await dav(cfg, 'MKCOL', cur + '/', null);
      if (r.status >= 400 && r.status !== 405 && r.status !== 409) {
        if (r.status === 401) throw new Error('认证失败：账号或密码不对');
        throw new Error('建目录失败 HTTP ' + r.status);
      }
    }
  }

  /* ---------- Cloudflare 后端（和桌面端 src/sync.js 的 cf 分支同一套协议）----------
   * 地址形如 https://xxx.pages.dev/api 或 https://inkboard-sync.xxx.workers.dev
   * 服务端把清单/读/写都放在这一个前缀下，认证只要 Bearer 口令。 */
  function cfBase(c) { return trim(c.cfUrl); }

  async function cfFetch(c, method, url, body, extra) {
    const ctrl = new AbortController();
    const timer = setTimeout(function () { ctrl.abort(); }, 20000);
    try {
      const h = Object.assign({ Authorization: 'Bearer ' + String(c.cfToken || '') }, extra || {});
      const res = await fetch(url, {
        method: method,
        headers: h,
        body: body == null ? undefined : body,
        signal: ctrl.signal
      });
      const text = await res.text().catch(function () { return ''; });
      if (res.status === 401 || res.status === 403) {
        throw new Error('同步口令不对（HTTP ' + res.status + '）：和服务端配的 SYNC_TOKEN 要一致');
      }
      return { status: res.status, text: text };
    } finally { clearTimeout(timer); }
  }

  async function cfList(c) {
    const r = await cfFetch(c, 'GET', cfBase(c) + '/list', null);
    if (r.status >= 400) throw new Error('列清单失败 HTTP ' + r.status);
    let d;
    try { d = JSON.parse(r.text || '{}'); } catch (_) { throw new Error('返回的不是 JSON，地址可能指到了别处'); }
    return (Array.isArray(d.items) ? d.items : []).map(function (o) {
      const key = String(o.key || '');
      return {
        name: key,
        id: key.endsWith(TAG) ? key.slice(0, -TAG.length) : key,
        mtime: Number(o.mtime) || 0
      };
    }).filter(function (o) { return o.id; });
  }

  /* 把两种后端收成同一个三件套：list / get(name) / put(name, text) */
  function iface(c) {
    if (c.provider === 'cf') {
      return {
        cf: true,
        list: function () { return cfList(c); },
        get: function (name) { return cfFetch(c, 'GET', cfBase(c) + '/' + encodeURIComponent(name), null); },
        put: function (name, text) {
          return cfFetch(c, 'PUT', cfBase(c) + '/' + encodeURIComponent(name), text,
            { 'Content-Type': 'application/json; charset=utf-8' });
        },
        del: function (name) { return cfFetch(c, 'DELETE', cfBase(c) + '/' + encodeURIComponent(name), null); }
      };
    }
    return {
      cf: false,
      list: function () { return listDir(c); },
      get: function (name) { return dav(c, 'GET', dirUrl(c) + '/' + encodeURIComponent(name), null); },
      put: function (name, text) {
        return dav(c, 'PUT', dirUrl(c) + '/' + encodeURIComponent(name), text,
          { 'Content-Type': 'application/json; charset=utf-8' });
      },
      del: function (name) { return dav(c, 'DELETE', dirUrl(c) + '/' + encodeURIComponent(name), null); }
    };
  }

  M.errorText = function (e) {
    const m = String((e && e.message) || e || '出错');
    if (/abort/i.test(m)) return '连接超时，检查网络或服务器地址';
    if (/failed to fetch|networkerror|load failed/i.test(m)) return '连不上服务器：地址写错 / 没联网 / 需要 CORS';
    return m;
  };

  M.test = async function (cfg) {
    const c = cfg || M.cfg();
    try {
      if (c.provider === 'cf') {
        if (!cfBase(c)) return { ok: false, msg: '先填同步地址（.../api）' };
        if (!c.cfToken) return { ok: false, msg: '先填同步口令' };
        const items = await cfList(c);
        return { ok: true, msg: '连接正常 · 远端已有 ' + items.length + ' 本笔记' };
      }
      if (!c.url) return { ok: false, msg: '先填服务器地址' };
      await ensureDir(c);
      const items = await listDir(c);
      return { ok: true, msg: '连接正常 · 远端已有 ' + items.length + ' 本笔记' };
    } catch (e) {
      return { ok: false, msg: M.errorText(e) };
    }
  };

  /* ---------- 删除记录（墓碑）----------
     手机上删掉一本，如果只删本地，同步下一轮会把远端那份当新笔记下载回来，
     表现就是「删了还在」。所以删除时记一笔，同步时先删远端、并且不再下载它。 */
  const TOMB_KEY = 'inkboard.deleted';
  const TOMB_MS = 30 * 864e5;
  function tombRead() {
    try {
      const arr = JSON.parse(localStorage.getItem(TOMB_KEY) || '[]');
      const cut = Date.now() - TOMB_MS;
      return (Array.isArray(arr) ? arr : []).filter(function (t) { return t && t.id && Number(t.at) > cut; });
    } catch (_) { return []; }
  }
  function tombWrite(arr) {
    try { localStorage.setItem(TOMB_KEY, JSON.stringify(arr || [])); } catch (_) { }
  }
  M.tombAdd = function (id) {
    const arr = tombRead();
    const sid = String(id);
    const i = arr.findIndex(function (t) { return String(t.id) === sid; });
    const rec = { id: sid, at: Date.now() };
    if (i >= 0) arr[i] = rec; else arr.push(rec);
    tombWrite(arr);
  };
  M.tombList = tombRead;

  M.run = async function (cfg) {
    const c = cfg || M.cfg();
    const isCf = c.provider === 'cf';
    if (isCf ? !cfBase(c) : !c.url) return { ok: false, msg: '还没配置云同步' };
    const api = iface(c);
    const stats = { up: 0, down: 0, same: 0, errors: [] };
    try {
      if (IB.doc && IB.doc.dirty) await IB.doc.saveNow('sync');
      if (!api.cf) await ensureDir(c);
      const remote = await api.list();
      const rmap = new Map();
      remote.forEach(function (r) { rmap.set(String(r.id), r); });

      const locals = await IB.storage.list();

      /* 先按墓碑把远端删干净，再从清单里剔除——不然后面「远端独有 → 下载」
         会把刚删的这本又搬回手机里 */
      const tomb = tombRead();
      const tombIds = new Set(tomb.map(function (t) { return String(t.id); }));
      if (tombIds.size && api.del) {
        const alive = [];
        for (const id of tombIds) {
          if (!rmap.has(id)) continue;
          try { await api.del(id + TAG); } catch (_) { }
        }
      }
      for (let i = remote.length - 1; i >= 0; i--) {
        const rid = String(remote[i].id);
        if (!tombIds.has(rid)) continue;
        remote.splice(i, 1);
        rmap.delete(rid);
      }

      for (let i = 0; i < locals.length; i++) {
        const meta = locals[i];
        const r = rmap.get(String(meta.id));
        const localAt = Number(meta.updatedAt) || 0;
        if (!r) {
          const data = await IB.storage.load(meta.id);
          if (!data) continue;
          const txt = JSON.stringify(data);
          /* KV 的 list 索引有几十秒延迟，刚传完的那本可能还没进清单。
             先按 key 直接探一次（单键读是实时的），内容一样就别重传。 */
          if (api.cf) {
            let peek = null;
            try { peek = await api.get(meta.id + TAG); } catch (_) { }
            if (peek && peek.status === 200 && String(peek.text).trim() === txt.trim()) { stats.same++; continue; }
          }
          const put = await api.put(meta.id + TAG, txt);
          if (put.status >= 400) stats.errors.push('上传《' + meta.title + '》失败 ' + put.status);
          else stats.up++;
          continue;
        }
        if (localAt > r.mtime + 2000) {
          const data = await IB.storage.load(meta.id);
          const put = await api.put(meta.id + TAG, JSON.stringify(data));
          if (put.status >= 400) stats.errors.push('上传《' + meta.title + '》失败 ' + put.status);
          else stats.up++;
        } else if (r.mtime > localAt + 2000) {
          const got = await api.get(r.name);
          if (got.status >= 400) { stats.errors.push('下载《' + meta.title + '》失败 ' + got.status); continue; }
          /* 远端时间戳更新常常只是「刚刚上传过」的错觉，先比内容 */
          if (api.cf) {
            const mine = await IB.storage.load(meta.id);
            if (mine && String(got.text).trim() === JSON.stringify(mine).trim()) { stats.same++; continue; }
          }
          try {
            const data = JSON.parse(got.text);
            await IB.storage.save(data);
            stats.down++;
          } catch (_) { stats.errors.push('远端《' + meta.title + '》不是合法笔记'); }
        } else {
          stats.same++;
        }
      }

      // 远端独有 → 下载
      const localIds = new Set(locals.map(function (d) { return String(d.id); }));
      for (let i = 0; i < remote.length; i++) {
        const r = remote[i];
        if (localIds.has(String(r.id))) continue;
        if (tombIds.has(String(r.id))) continue;
        const got = await api.get(r.name);
        if (got.status === 404) continue;   // 已被删、清单索引没跟上，跳过
        if (got.status >= 400) { stats.errors.push('下载 ' + r.name + ' 失败 ' + got.status); continue; }
        try {
          const data = JSON.parse(got.text);
          if (!data || !data.pages) throw new Error('bad');
          await IB.storage.save(data);
          stats.down++;
        } catch (_) { stats.errors.push('远端 ' + r.name + ' 不是合法笔记'); }
      }

      M.save({ lastAt: Date.now(), lastMsg: '↑' + stats.up + ' ↓' + stats.down });
      return {
        ok: stats.errors.length === 0,
        stats: stats,
        msg: '上传 ' + stats.up + ' 本 · 下载 ' + stats.down + ' 本' +
          (stats.errors.length ? ' · ' + stats.errors.length + ' 个问题' : '')
      };
    } catch (e) {
      return { ok: false, msg: M.errorText(e), stats: stats };
    }
  };
})(window.IB);