/* InkBoard - updater.js（主进程模块）
 *
 * 界面层热更新：不重新下载安装包，只把改过的 src/ 文件换掉。
 *
 * 为什么可以这么做：InkBoard 的界面是纯 HTML/CSS/JS，没有原生模块，
 * 每次改动往往只有一两个文件；而安装包里有 Chromium + Node，一百多兆，
 * 为了改一行 CSS 去下它实在太亏。
 *
 * 机制：
 *   1. 站点上放一份 /code/manifest.json，列出 src/ 下每个文件的 sha256
 *   2. 启动时（或手动点检查）拉这份清单，和本地实际内容逐个比 hash
 *   3. 只下载 hash 不一致的那几个文件，写到 userData/InkBoard/code/src/...
 *   4. main.js 的 app:// 协议优先从这个目录取文件，重启即生效
 *   5. 出问题一键回滚：删掉覆盖目录就回到安装包自带的版本
 *
 * 主进程的改动（main.js / preload.js / 这个文件）热更新覆盖不到，
 * 那种情况清单里会用 shell 字段标出来，提示去下整包。
 */
'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_BASE = 'https://inkboard-8f9.pages.dev/code';
const SCOPE = 'src/';                 // 只允许覆盖界面层，别的一概不碰
const STATE = '.state.json';

function sha(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
}

/* 覆盖目录：<userData>/InkBoard/code */
function codeDir(root) { return path.join(root, 'code'); }

function stateFile(root) { return path.join(codeDir(root), STATE); }

/* 读一份"当前生效"的文件：先看覆盖目录，没有就读安装包里的 */
function readCurrent(root, appDir, rel) {
  const over = path.join(codeDir(root), rel);
  if (fs.existsSync(over)) {
    try { return fs.readFileSync(over); } catch (_) { }
  }
  const orig = path.join(appDir, rel);
  try { return fs.readFileSync(orig); } catch (_) { return null; }
}

/* 合法路径：必须是 src/ 下面，且规范化后没跳出覆盖目录 */
function safeRel(rel) {
  const s = String(rel || '').replace(/\\/g, '/');
  if (!s.startsWith(SCOPE)) return null;
  if (s.indexOf('..') >= 0) return null;
  if (!/^src\/[\w./\-]+$/.test(s)) return null;
  return s;
}

function readState(root) {
  try {
    const d = JSON.parse(fs.readFileSync(stateFile(root), 'utf8'));
    return {
      version: String(d.version || ''),
      at: Number(d.at) || 0,
      count: Number(d.count) || 0
    };
  } catch (_) {
    return { version: '', at: 0, count: 0 };
  }
}

/* 是否已经有热更新的文件在生效。
   注意不能要求 index.html 必须存在：只改了一个 js 的时候覆盖目录里就只有那一个文件，
   协议那边是逐文件回退的，缺的会从安装包里取。 */
function active(root) {
  const st = readState(root);
  if (!st.version) return false;
  return fs.existsSync(codeDir(root));
}

async function fetchText(url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(6000, timeoutMs || 20000));
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'Cache-Control': 'no-cache' } });
    const text = await res.text();
    return { status: res.status, text: text };
  } finally { clearTimeout(timer); }
}

async function fetchBuf(url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(10000, timeoutMs || 60000));
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'Cache-Control': 'no-cache' } });
    const buf = Buffer.from(await res.arrayBuffer());
    return { status: res.status, buf: buf };
  } finally { clearTimeout(timer); }
}

/* 拉清单 + 比对，只算不做任何写入 */
async function check(opts) {
  const root = opts.root;
  const appDir = opts.appDir;
  const base = String(opts.base || DEFAULT_BASE).replace(/\/+$/, '');
  const cur = readState(root);

  const r = await fetchText(base + '/manifest.json');
  if (r.status >= 400) throw new Error('取不到更新清单（HTTP ' + r.status + '）');
  let m;
  try { m = JSON.parse(r.text); } catch (_) { throw new Error('更新清单不是合法 JSON'); }
  if (!m || typeof m.files !== 'object') throw new Error('更新清单格式不对');

  const urls = m.urls || {};
  const changed = [];
  let bytes = 0;
  let skipped = 0;
  for (const k of Object.keys(m.files)) {
    const rel = safeRel(k);
    if (!rel) { skipped++; continue; }
    const want = String(m.files[k] || '');
    const curBuf = readCurrent(root, appDir, rel);
    const curHash = curBuf ? sha(curBuf) : '';
    if (curHash !== want) {
      const wire = String(urls[rel] || rel);
      changed.push({ rel: rel, url: base + '/' + wire, size: Number((m.sizes || {})[rel] || 0) });
      bytes += Number((m.sizes || {})[rel] || 0);
    }
  }

  return {
    version: String(m.version || ''),
    shell: String(m.shell || ''),
    builtAt: String(m.builtAt || ''),
    total: Object.keys(m.files).length - skipped,
    changed: changed,
    bytes: bytes,
    files: m.files,                       // apply() 要用它校验下载内容
    applied: cur.version,
    appliedAt: cur.at,
    upToDate: changed.length === 0 && cur.version === String(m.version || '')
  };
}

/* 下载变化的文件并落盘。返回实际写入了多少 */
async function apply(opts, plan) {
  const root = opts.root;
  const dir = codeDir(root);
  const list = (plan && plan.changed) || [];
  if (!list.length) {
    /* 文件都一样，只更新一下记录的版本号，避免每次都重新比对 */
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(stateFile(root), JSON.stringify({
      version: (plan && plan.version) || '', at: Date.now(), count: 0
    }), 'utf8');
    return { written: 0, bytes: 0 };
  }

  let bytes = 0;
  const done = [];
  for (const f of list) {
    const rel = safeRel(f.rel);
    if (!rel) continue;
    const got = await fetchBuf(f.url);
    if (got.status >= 400) throw new Error('下载 ' + rel + ' 失败（HTTP ' + got.status + '）');
    /* 半截文件或者中间被改过，宁可不装 */
    const want = (plan.files && plan.files[rel]) || '';
    if (want && sha(got.buf) !== want) throw new Error('下载到的 ' + rel + ' 校验对不上，已放弃');
    const dest = path.join(dir, rel);
    if (!dest.startsWith(dir)) throw new Error('路径不合法：' + rel);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    const tmp = dest + '.tmp';
    await fsp.writeFile(tmp, got.buf);
    await fsp.rename(tmp, dest);
    bytes += got.buf.length;
    done.push(rel);
  }

  await fsp.writeFile(stateFile(root), JSON.stringify({
    version: (plan && plan.version) || '',
    at: Date.now(),
    count: done.length,
    files: done
  }), 'utf8');

  return { written: done.length, bytes: bytes };
}

/* 回滚：整个覆盖目录删掉，下次启动就是安装包里的版本 */
async function reset(root) {
  await fsp.rm(codeDir(root), { recursive: true, force: true });
  return true;
}

module.exports = {
  DEFAULT_BASE,
  codeDir,
  stateFile,
  sha,
  safeRel,
  readState,
  active,
  check,
  apply,
  reset
};