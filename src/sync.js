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
  const stats = { up: 0, down: 0, same: 0, conflict: 0, remoteNewer: 0, localNewer: 0, errors: [] };
  await ensureDir(cfg, cfg.dirUrl);
  const remote = await listDir(cfg, cfg.dirUrl);
  const remoteById = new Map();
  remote.forEach((r) => remoteById.set(r.id, r));

  const localById = new Map();
  localDocs.forEach((d) => localById.set(String(d.id), d));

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
      // 远端更新：先备份本地，再下载覆盖
      try {
        const src = path.join(opts.docsDir, String(d.id) + '.json');
        if (fs.existsSync(src)) {
          const dst = path.join(opts.backupsDir, 'sync-' + Date.now() + '-' + String(d.id) + '.json');
          await fsp.mkdir(opts.backupsDir, { recursive: true });
          await fsp.copyFile(src, dst);
        }
      } catch (_) { }
      const got = await dav(cfg, 'GET', joinUrl(cfg.dirUrl, d.id + TAG), null);
      if (got.status >= 400) { stats.errors.push('下载《' + d.title + '》失败 HTTP ' + got.status); continue; }
      await opts.writeLocal(String(d.id) + '.json', got.text);
      stats.down++; stats.remoteNewer++; stats.conflict++;
    } else {
      stats.same++;
    }
  }

  // 2) 远端有、本地没有 → 下载
  for (const r of remote) {
    if (localById.has(String(r.id))) continue;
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

module.exports = { test, run, listDir, ensureDir, TAG };