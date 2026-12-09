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
  shell: version,                 // 这一版对应的主程序版本；客户端发现比自己的新就会提示装整包
  builtAt: new Date().toISOString(),
  count: files.length,
  bytes: total,
  files: hashes,
  sizes: sizes,
  urls: urls
};
fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

console.log('[code] v' + version + '  ' + files.length + ' 个文件  ' + (total / 1024).toFixed(1) + ' KB');
console.log('       → docs/code/manifest.json');