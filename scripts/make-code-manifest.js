#!/usr/bin/env node
/* InkBoard - scripts/make-code-manifest.js
 *
 * 生成界面层热更新用的清单和静态文件：
 *   docs/code/manifest.json        版本、最小壳版本、每个文件的 sha256
 *   docs/code/src/...              src 的副本，站点直接当静态文件发
 *
 * 客户端（updater.js）拿 manifest 逐个比 hash，只下载不一致的那几个文件。
 *
 * 用法：
 *   node scripts/make-code-manifest.js            # 版本取 package.json
 *   node scripts/make-code-manifest.js 1.9.0      # 指定版本
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const OUT = path.join(ROOT, 'docs', 'code');
const SKIP_EXT = new Set(['.map']);        // sourcemap 不参与

function sha(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
}
function rmrf(p) { if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true }); }

function walk(dir, base, files) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) { walk(full, base, files); continue; }
    if (SKIP_EXT.has(path.extname(name))) continue;
    files.push(path.relative(base, full).split(path.sep).join('/'));
  }
}

const version = process.argv[2] || require(path.join(ROOT, 'package.json')).version;

/* ---- 主程序（壳）版本 ------------------------------------------------
 * manifest.shell 的语义是「这份界面代码要求的最低安装包版本」，
 * 客户端拿它跟自己的安装包版本比，发现更高才提示「建议装新包」。
 * 它绝不能跟着 package.json 的版本号无脑涨——否则只改了一行 CSS，
 * 用户也会被提示去重下一百多兆。
 * 所以这里用 main.js / preload.js / updater.js 三个文件的合并 hash 当指纹：
 * 指纹没变 → 沿用上次记录的壳版本；指纹变了 → 才升到当前版本。 */
const SHELL_FILES = ['main.js', 'preload.js', 'updater.js'];
const SHELL_STATE = path.join(OUT, 'shell.json');

function shellHash() {
  const bufs = SHELL_FILES.map(function (f) { return fs.readFileSync(path.join(ROOT, f)); });
  return sha(Buffer.concat(bufs));
}
const curShellHash = shellHash();
let prevShell = null;
try { prevShell = JSON.parse(fs.readFileSync(SHELL_STATE, 'utf8')); } catch (_) { prevShell = null; }
const shellVer = (prevShell && prevShell.hash === curShellHash)
  ? String(prevShell.shell || version)
  : version;

const files = [];
walk(SRC, ROOT, files);
files.sort();

rmrf(OUT);
fs.mkdirSync(OUT, { recursive: true });

const hashes = {};
const sizes = {};
const urls = {};
let total = 0;
for (const rel of files) {
  const buf = fs.readFileSync(path.join(ROOT, rel));
  hashes[rel] = sha(buf);
  sizes[rel] = buf.length;
  total += buf.length;
  /* Cloudflare Pages 会把 .../index.html 当目录索引做 308 跳到 .../，
     直接取会拿到 0 字节。所以落盘时给它加个 .txt 尾巴，客户端按 urls 映射去拿。 */
  const wire = /(^|\/)index\.html$/.test(rel) ? rel + '.txt' : rel;
  if (wire !== rel) urls[rel] = wire;
  const dest = path.join(OUT, wire);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, buf);
}

const manifest = {
  version: version,
  shell: shellVer,                // 主程序（壳）版本：只有 main/preload/updater 真变了才会涨
  builtAt: new Date().toISOString(),
  count: files.length,
  bytes: total,
  files: hashes,
  sizes: sizes,
  urls: urls
};
fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

/* 记住这次的壳指纹，下次比对用 */
fs.writeFileSync(SHELL_STATE, JSON.stringify({
  shell: shellVer, hash: curShellHash, files: SHELL_FILES, at: new Date().toISOString()
}, null, 2), 'utf8');

console.log('[code] v' + version + '  ' + files.length + ' 个文件  ' + (total / 1024).toFixed(1) + ' KB');
console.log('       壳版本 ' + shellVer + (shellVer !== version ? '（主程序未改，不需要装新包）' : ''));
console.log('       → docs/code/manifest.json');