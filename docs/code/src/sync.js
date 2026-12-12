/* InkBoard - sync.js（主进程模块）
 * 极简 WebDAV 双向同步：坚果云 / 群晖 / Nextcloud / 任何标准 WebDAV 都能用。
 * 放主进程是因为渲染进程直接 fetch 会被 CORS 拦死。
 *
 * 同步策略（够用、可解释、不丢东西）：
 *   · 远端一个目录，每本笔记一个 <id>.inkboard.json
 *   · 本地有、远端没有     → 上传
 *   · 远端有、本地没有     → 下载到本地文档目录
 *   · 两边都有            → 比时间，新的赢；输的那份先备份，再覆盖
 *   · 需要证书/自签名的服务器 → 走 allowInsecure 开关（默认关）
 *
 * v1.8 起多一种后端：Cloudflare（R2 + 一个 Worker，见 worker/index.js）。
 * 走 provider === 'cf' 分支，配置只要两样：Worker 地址 + 同步口令。
 */
'use strict';
const fsp = require('node:fs/promises');
const fs = require('node:fs');
const path = require('node:path');

const TAG = '.inkboard.json';

function trimBase(u) {
  return String(u || '').trim().replace(/\/+$/, '');
}
function joinUrl(base, name) {
  return trimBase(base) + '/' + encodeURIComponent(name);
}
function authHeader(cfg) {
  if (!cfg.username) return {};
  const raw = cfg.username + ':' + (cfg.password || '');
  return { Authorization: 'Basic ' + Buffer.from(raw, 'utf8').toString('base64') };
}
function stripNs(xml) {
  return String(xml).replace(/<(\/?)([A-Za-z0-9_.-]+:)?/g, '<$1');
}
function tagText(block, tag) {
  const m = block.match(new RegExp('<' + tag + '[^>]*>([\\s\\S]*?)</' + tag + '>', 'i'));
  if (!m) return '';
  return m[1].replace(/^<!\[CDATA\[|\]\]>$/g, '').trim();
}
function decode(s) {
  try { return decodeURIComponent(s); } catch (_) { return s; }
}

/* 一次请求，带超时；返回 { status, text, headers } */
async function dav(cfg, method, url, body, extraHeaders) {
  const ctrl = new AbortController();
  const ms = Math.max(4000, Number(cfg.timeout) || 12000);
  const timer = setTimeout(() => ctrl.abort(), ms);
  const headers = Object.assign(
    { 'User-Agent': 'InkBoard/1.3 (+webdav)', Accept: '*/*' },
    authHeader(cfg),
    extraHeaders || {}
  );
  if (body && body.length) headers['Content-Type'] = headers['Content-Type'] || 'application/octet-stream';
  try {
    const res = await fetch(url, { method: method, headers: headers, body: body, signal: ctrl.signal, redirect: 'follow' });
    const text = await res.text().catch(() => '');
    return { status: res.status, text: text, headers: res.headers };
  } finally {
    clearTimeout(timer);
  }
}

/* 列出目录：PROPFIND Depth:1 */
async function listDir(cfg, dirUrl) {
  const body = '<?xml version="1.0" encoding="utf-8"?>' +
    '<d:propfind xmlns:d="DAV:"><d:prop>' +
    '<d:getlastmodified/><d:getcontentlength/><d:resourcetype/>' +
    '</d:prop></d:propfind>';
  const res = await dav(cfg, 'PROPFIND', trimBase(dirUrl) + '/', body, { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' });
  if (res.status === 401) throw new Error('认证失败（401）：账号或密码不对，坚果云要用「应用密码」而不是登录密码');
  if (res.status === 403) throw new Error('没有权限（403）：请检查这个目录是否可写');
  if (res.status === 404) throw new Error('目录不存在（404）：请先在网盘里建好这个文件夹');
  if (res.status !== 207 && res.status !== 200) throw new Error('列目录失败：HTTP ' + res.status + ' ' + (res.text || '').slice(0, 120));

  const xml = stripNs(res.text || '');
  const out = [];
  const re = /<response>([\s\S]*?)<\/response>/gi;
  let m;
  while ((m = re.exec(xml))) {
    const block = m[1];
    const href = decode(tagText(block, 'href'));
    const isDir = /<collection\s*\/?>/.test(block) || /<collection>/.test(block);
    if (isDir) continue;
    const name = href.split('/').filter(Boolean).pop() || '';
    if (!name.endsWith(TAG)) continue;
    const lm = Date.parse(tagText(block, 'getlastmodified')) || 0;
    const size = Number(tagText(block, 'getcontentlength')) || 0;
    out.push({ name: name, id: name.slice(0, -TAG.length), mtime: lm, size: size, href: href });
  }
  return out;
}

/* 确保远端目录存在（逐级 MKCOL，409/405 说明已存在） */
async function ensureDir(cfg, dirUrl) {
  const base = trimBase(cfg.url);
  const rel = trimBase(dirUrl).slice(base.length).replace(/^\/+/, '');
  if (!rel) return;
  let cur = base;
  const parts = rel.split('/').filter(Boolean);
  for (const p of parts) {
    cur = cur + '/' + encodeURIComponent(p);
    const r = await dav(cfg, 'MKCOL', cur + '/', null);
    if (r.status >= 400 && r.status !== 405 && r.status !== 409 && r.status !== 301) {
      if (r.status === 401) throw new Error('认证失败（401）：账号或密码不对');
      throw new Error('创建目录失败：HTTP ' + r.status);
    }
  }
}

/* 测试连接 */
async function test(cfg) {
  if (cfg.provider === 'cf') return cfTest(cfg);
  const t0 = Date.now();
  await ensureDir(cfg, cfg.dirUrl);
  const items = await listDir(cfg, cfg.dirUrl);
  // 写一个探针文件再删掉，确认真的可写
  const probe = joinUrl(cfg.dirUrl, '.inkboard-write-test');
  const put = await dav(cfg, 'PUT', probe, Buffer.from('ok', 'utf8'));
  if (put.status >= 400) throw new Error('目录可读但不可写：HTTP ' + put.status);
  await dav(cfg, 'DELETE', probe, null);
  return { ok: true, ms: Date.now() - t0, remoteCount: items.length };
}

/* 双向同步
 * localDocs: [{ id, title, updatedAt, json }]
 * opts: { docsDir, backupsDir, writeLocal(fileJson) }
 */
async function run(cfg, localDocs, opts) {
  if (cfg.provider === 'cf') return runCF(cfg, localDocs, opts);
  const stats = { up: 0, down: 0, same: 0, conflict: 0, remoteNewer: 0, localNewer: 0, stale: 0, errors: [] };
  await ensureDir(cfg, cfg.dirUrl);
  const remote = await listDir(cfg, cfg.dirUrl);
  const remoteById = new Map();
  remote.forEach((r) => remoteById.set(r.id, r));

  const localById = new Map();
  localDocs.forEach((d) => localById.set(String(d.id), d));

  /* 0) 先处理墓碑：本地删掉的，远端也要删。
     不做这一步的话，第 2 步看到「远端有、本地没有」会当成新笔记下载回来，
     用户刚删掉的笔记本就又出现在列表里了。 */
  const tomb = Array.isArray(opts.tomb) ? opts.tomb : [];
  const tombIds = new Map();
  tomb.forEach((t) => tombIds.set(String(t.id), Number(t.at) || 0));
  stats.tombDone = [];
  if (tombIds.size) {
    for (const id of tombIds.keys()) {
      if (!remoteById.has(id)) { stats.tombDone.push(id); continue; }
      const del = await dav(cfg, 'DELETE', joinUrl(cfg.dirUrl, id + TAG), null);
      if (del.status >= 400 && del.status !== 404) { stats.errors.push('删除远端 ' + id + ' 失败 HTTP ' + del.status); continue; }
      stats.tombDone.push(id);
      remoteById.delete(id);
    }
    for (let i = remote.length - 1; i >= 0; i--) if (tombIds.has(String(remote[i].id))) remote.splice(i, 1);
  }

  // 1) 本地 → 远端
  for (const d of localDocs) {
    const r = remoteById.get(String(d.id));
    const localAt = Number(d.updatedAt) || 0;
    if (!r) {
      const put = await dav(cfg, 'PUT', joinUrl(cfg.dirUrl, d.id + TAG), Buffer.from(d.json, 'utf8'), { 'Content-Type': 'application/json; charset=utf-8' });
      if (put.status >= 400) stats.errors.push('上传《' + d.title + '》失败 HTTP ' + put.status);
      else stats.up++;
      continue;
    }
    if (localAt > r.mtime + 2000) {
      const put = await dav(cfg, 'PUT', joinUrl(cfg.dirUrl, d.id + TAG), Buffer.from(d.json, 'utf8'), { 'Content-Type': 'application/json; charset=utf-8' });
      if (put.status >= 400) stats.errors.push('上传《' + d.title + '》失败 HTTP ' + put.status);
      else { stats.up++; stats.localNewer++; }
    } else if (r.mtime > localAt + 2000) {
      /* 远端文件时间是「上传时刻」，隔一天才同步的话就永远比本地新。
         先比内容，一样就只是时间戳的错觉，别白覆盖一遍。 */
      const got = await dav(cfg, 'GET', joinUrl(cfg.dirUrl, d.id + TAG), null);
      if (got.status >= 400) { stats.errors.push('下载《' + d.title + '》失败 HTTP ' + got.status); continue; }
      if (String(got.text).trim() === String(d.json).trim()) { stats.same++; continue; }
      // 内容真的不一样：先备份本地，再覆盖
      try {
        const src = path.join(opts.docsDir, String(d.id) + '.json');
        if (fs.existsSync(src)) {
          const dst = path.join(opts.backupsDir, 'sync-' + Date.now() + '-' + String(d.id) + '.json');
          await fsp.mkdir(opts.backupsDir, { recursive: true });
          await fsp.copyFile(src, dst);
        }
      } catch (_) { }
      await opts.writeLocal(String(d.id) + '.json', got.text);
      stats.down++; stats.remoteNewer++; stats.conflict++;
    } else {
      stats.same++;
    }
  }

  // 2) 远端有、本地没有 → 下载
  for (const r of remote) {
    if (localById.has(String(r.id))) continue;
    if (tombIds.has(String(r.id))) { stats.deletedSkip = (stats.deletedSkip || 0) + 1; continue; }
    const got = await dav(cfg, 'GET', joinUrl(cfg.dirUrl, r.id + TAG), null);
    if (got.status >= 400) { stats.errors.push('下载 ' + r.name + ' 失败 HTTP ' + got.status); continue; }
    let ok = true;
    try { JSON.parse(got.text); } catch (_) { ok = false; }
    if (!ok) { stats.errors.push('远端 ' + r.name + ' 不是合法笔记，已跳过'); continue; }
    await opts.writeLocal(String(r.id) + '.json', got.text);
    stats.down++;
  }

  return stats;
}

/* ================= Cloudflare（R2 + Worker） =================
 * 协议极简：GET /list 列清单，GET/PUT/DELETE /<id>.inkboard.json 读写删。
 * 鉴权就是 Authorization: Bearer <token>，没有 OAuth、没有账号体系，
 * 一个口令保护自己的桶，个人用足够。
 */
const CF_TAG = '.inkboard.json';

function cfBase(cfg) {
  return String(cfg.url || '').trim().replace(/\/+$/, '');
}
function cfHeaders(cfg, extra) {
  return Object.assign({
    'Authorization': 'Bearer ' + String(cfg.token || ''),
    'User-Agent': 'InkBoard/1.8 (+cloudflare)'
  }, extra || {});
}

async function cfFetch(cfg, method, url, body, extraHeaders) {
  const ctrl = new AbortController();
  const ms = Math.max(5000, Number(cfg.timeout) || 20000);
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, {
      method: method,
      headers: cfHeaders(cfg, extraHeaders),
      body: body == null ? undefined : body,
      signal: ctrl.signal,
      redirect: 'follow'
    });
    const text = await res.text().catch(() => '');
    if (res.status === 401 || res.status === 403) {
      throw new Error('同步口令不对（HTTP ' + res.status + '）：检查 Worker 里的 SYNC_TOKEN 和这里填的是否一致');
    }
    return { status: res.status, text: text };
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('连接超时：检查 Worker 地址能不能打开');
    if (e && /fetch failed|ENOTFOUND|EAI_AGAIN/.test(String(e.message || e))) {
      throw new Error('连不上 Worker：地址写错或没联网');
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function cfList(cfg) {
  const r = await cfFetch(cfg, 'GET', cfBase(cfg) + '/list');
  if (r.status >= 400) throw new Error('列清单失败：HTTP ' + r.status + ' ' + (r.text || '').slice(0, 120));
  let data;
  try { data = JSON.parse(r.text || '{}'); } catch (_) { throw new Error('Worker 返回的不是 JSON，地址可能指到了别处'); }
  const items = Array.isArray(data.items) ? data.items : [];
  return items.map(function (o) {
    const key = String(o.key || '');
    const id = key.endsWith(CF_TAG) ? key.slice(0, -CF_TAG.length) : key;
    return { name: key, id: id, mtime: Number(o.mtime) || 0, size: Number(o.size) || 0 };
  }).filter(function (o) { return o.id; });
}

async function cfTest(cfg) {
  const t0 = Date.now();
  if (!cfBase(cfg)) throw new Error('先填 Worker 地址');
  if (!cfg.token) throw new Error('先填同步口令（Worker 里配的 SYNC_TOKEN）');
  const items = await cfList(cfg);
  // 写一个探针再删掉，确认桶真的可写
  const probe = cfBase(cfg) + '/' + encodeURIComponent('.inkboard-write-test' + CF_TAG);
  const put = await cfFetch(cfg, 'PUT', probe, Buffer.from('ok', 'utf8'), { 'Content-Type': 'application/json; charset=utf-8' });
  if (put.status >= 400) throw new Error('能读但不能写：HTTP ' + put.status + '（R2 绑定或权限问题）');
  await cfFetch(cfg, 'DELETE', probe, null).catch(function () { });
  return { ok: true, ms: Date.now() - t0, remoteCount: items.length };
}

async function runCF(cfg, localDocs, opts) {
  const stats = { up: 0, down: 0, same: 0, conflict: 0, remoteNewer: 0, localNewer: 0, stale: 0, errors: [] };
  const remote = await cfList(cfg);
  const remoteById = new Map();
  remote.forEach(function (r) { remoteById.set(String(r.id), r); });
  const localById = new Map();
  localDocs.forEach(function (d) { localById.set(String(d.id), d); });

  /* 墓碑：先删远端，再挡下载。CF 版本要单独走一遍，因为它的清单来自 R2 索引 */
  const tomb = Array.isArray(opts.tomb) ? opts.tomb : [];
  const tombIds = new Map();
  tomb.forEach(function (t) { tombIds.set(String(t.id), Number(t.at) || 0); });
  stats.tombDone = [];
  if (tombIds.size) {
    for (const id of tombIds.keys()) {
      if (!remoteById.has(id)) { stats.tombDone.push(id); continue; }
      const del = await cfFetch(cfg, 'DELETE', cfBase(cfg) + '/' + encodeURIComponent(id + CF_TAG), null);
      if (del.status >= 400 && del.status !== 404) { stats.errors.push('删除远端 ' + id + ' 失败 HTTP ' + del.status); continue; }
      stats.tombDone.push(id);
      remoteById.delete(id);
    }
    for (let i = remote.length - 1; i >= 0; i--) if (tombIds.has(String(remote[i].id))) remote.splice(i, 1);
  }

  const putDoc = async function (d) {
    const url = cfBase(cfg) + '/' + encodeURIComponent(String(d.id) + CF_TAG);
    const res = await cfFetch(cfg, 'PUT', url, Buffer.from(d.json, 'utf8'), { 'Content-Type': 'application/json; charset=utf-8' });
    if (res.status >= 400) { stats.errors.push('上传《' + d.title + '》失败 HTTP ' + res.status); return false; }
    return true;
  };

  // 1) 本地 → 远端
  for (const d of localDocs) {
    const r = remoteById.get(String(d.id));
    const localAt = Number(d.updatedAt) || 0;
    if (!r) {
      /* 远端清单里没这本，两种可能：真没有，或者 —— KV 的 list 索引有几十秒延迟，
         刚传完的这本还没进清单。所以先按 key 直接探一下（单键读是实时的），
         探到而且内容一样就当没变，别重复上传一遍。 */
      const peek = await cfFetch(cfg, 'GET', cfBase(cfg) + '/' + encodeURIComponent(String(d.id) + CF_TAG), null);
      if (peek.status === 200 && String(peek.text).trim() === String(d.json).trim()) { stats.same++; continue; }
      if (await putDoc(d)) stats.up++;
      continue;
    }
    if (localAt > r.mtime + 2000) {
      if (await putDoc(d)) { stats.up++; stats.localNewer++; }
    } else if (r.mtime > localAt + 2000) {
      /* R2 的 mtime 是「上传时刻」，刚传完就在下一轮显得比本地新。
         所以这里先拉下来比内容：一样就只是时间戳的错觉，别白覆盖一遍。 */
      const got = await cfFetch(cfg, 'GET', cfBase(cfg) + '/' + encodeURIComponent(String(d.id) + CF_TAG), null);
      if (got.status >= 400) { stats.errors.push('下载《' + d.title + '》失败 HTTP ' + got.status); continue; }
      if (String(got.text).trim() === String(d.json).trim()) { stats.same++; continue; }
      try {
        const src = path.join(opts.docsDir, String(d.id) + '.json');
        if (fs.existsSync(src)) {
          await fsp.mkdir(opts.backupsDir, { recursive: true });
          await fsp.copyFile(src, path.join(opts.backupsDir, 'sync-' + Date.now() + '-' + String(d.id) + '.json'));
        }
      } catch (_) { }
      await opts.writeLocal(String(d.id) + '.json', got.text);
      stats.down++; stats.remoteNewer++; stats.conflict++;
    } else {
      stats.same++;
    }
  }

  // 2) 远端有、本地没有 → 下载
  for (const r of remote) {
    if (localById.has(String(r.id))) continue;
    if (tombIds.has(String(r.id))) { stats.deletedSkip = (stats.deletedSkip || 0) + 1; continue; }
    const got = await cfFetch(cfg, 'GET', cfBase(cfg) + '/' + encodeURIComponent(String(r.id) + CF_TAG), null);
    /* 404 = 这本其实已经被删了，只是 KV 的清单索引还没跟上；不是错误，静静跳过 */
    if (got.status === 404) { stats.stale = (stats.stale || 0) + 1; continue; }
    if (got.status >= 400) { stats.errors.push('下载 ' + r.name + ' 失败 HTTP ' + got.status); continue; }
    let ok = true;
    try { JSON.parse(got.text); } catch (_) { ok = false; }
    if (!ok) { stats.errors.push('远端 ' + r.name + ' 不是合法笔记，已跳过'); continue; }
    await opts.writeLocal(String(r.id) + '.json', got.text);
    stats.down++;
  }
  return stats;
}

module.exports = { test, run, listDir, ensureDir, cfList, cfTest, runCF, TAG };
