#!/usr/bin/env node
/* InkBoard - scripts/build-mobile.js
 * 把「桌面端同一份核心」拷进手机端 www/，保证笔迹格式、渲染、文档结构只有一份实现。
 *
 *   node scripts/build-mobile.js
 *
 * 核心（从 src/js 拷）：util / ink / text / shapes / render / doc / storage
 * 外壳（apps/mobile/web）：index.html / css / js（idb、mtools、msync、mapp）
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
/* pdf.js：手机端也要看得了「桌面导入的 PDF 页」。
   页面里只存 PDF 引用，翻到才渲染——同一套实现桌面/手机共用。 */
const CORE = ['util.js', 'ink.js', 'text.js', 'media.js', 'audio.js', 'shapes.js', 'pdf.js', 'pdfstore.js', 'pdftext.js', 'render.js', 'doc.js', 'storage.js', 'study.js', 'hwr.js'];
const SRC = path.join(ROOT, 'src', 'js');
const WEB = path.join(ROOT, 'apps', 'mobile', 'web');
const OUT = path.join(ROOT, 'apps', 'mobile', 'www');

function rmrf(p) {
  if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
}

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(from)) {
    const a = path.join(from, name);
    const b = path.join(to, name);
    const st = fs.statSync(a);
    if (st.isDirectory()) copyDir(a, b);
    else fs.copyFileSync(a, b);
  }
}

rmrf(OUT);
fs.mkdirSync(path.join(OUT, 'js'), { recursive: true });
fs.mkdirSync(path.join(OUT, 'css'), { recursive: true });

for (const f of CORE) {
  const from = path.join(SRC, f);
  if (!fs.existsSync(from)) throw new Error('缺核心文件: ' + from);
  fs.copyFileSync(from, path.join(OUT, 'js', f));
}
copyDir(path.join(WEB, 'js'), path.join(OUT, 'js'));
// 手写识别的字形库不常驻，但要跟着包走：手机离线也要能认字
for (const extra of ['hwr-seed.js', 'en-dict.js']) {
  const f = path.join(SRC, extra);
  if (fs.existsSync(f)) fs.copyFileSync(f, path.join(OUT, 'js', extra));
}
copyDir(path.join(WEB, 'css'), path.join(OUT, 'css'));
/* pdf.js 本体 + worker：手机端要按需栅格化 PDF 页，缺了它笔记里的 PDF 就是白页 */
if (fs.existsSync(path.join(ROOT, 'vendor', 'pdfjs'))) {
  copyDir(path.join(ROOT, 'vendor', 'pdfjs'), path.join(OUT, 'vendor', 'pdfjs'));
}
fs.copyFileSync(path.join(WEB, 'index.html'), path.join(OUT, 'index.html'));

// Capacitor 需要一个 index.html + 静态资源；顺手把图标/清单也放进去
const icon = path.join(ROOT, 'build', 'icon.png');
if (fs.existsSync(icon)) {
  copyDir(path.join(ROOT, 'build'), path.join(OUT, 'res'));
}

/* 版本号写进包里：手机端要拿它跟线上 latest.json 比，
   否则「检查更新」永远不知道自己装的是哪一版。 */
const VER = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
fs.writeFileSync(path.join(OUT, 'js', 'version.js'),
  '/* 由 scripts/build-mobile.js 生成，别手改 */' + '\n' +
  'window.INKBOARD_VERSION = ' + JSON.stringify(VER) + ';' + '\n' +
  'window.INKBOARD_BUILT = ' + JSON.stringify(new Date().toISOString().slice(0, 10)) + ';' + '\n');

const files = fs.readdirSync(path.join(OUT, 'js')).sort();
console.log('[build-mobile] 版本 ' + VER);
const total = files.reduce((n, f) => n + fs.statSync(path.join(OUT, 'js', f)).size, 0);
console.log('[build-mobile] www/ 就绪');
console.log('  js: ' + files.join(' '));
console.log('  体积: ' + (total / 1024).toFixed(1) + ' KB');