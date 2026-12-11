#!/usr/bin/env node
/* InkBoard - scripts/make-mobile-manifest.js
 *
 * 生成 docs/mobile/latest.json：手机端「检查更新」拉的就是这个文件。
 * 手机端代码打在 APK 里，没法像桌面那样热更新，所以这里给的是「最新版本号 + 新包地址」。
 *
 *   node scripts/make-mobile-manifest.js
 *   node scripts/make-mobile-manifest.js --notes "修了导出"
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'docs', 'mobile', 'latest.json');
const REPO = 'david1a21/InkBoard';

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const ver = pkg.version;

let notes = '';
const i = process.argv.indexOf('--notes');
if (i > 0 && process.argv[i + 1]) notes = process.argv[i + 1];
if (!notes) {
  try {
    notes = cp.execSync('git log -1 --pretty=%s', { cwd: ROOT }).toString().trim();
  } catch (_) { notes = ''; }
}

/* GitHub Release 的资产名由 CI 决定：InkBoard-<version>-android.apk */
const apk = 'https://github.com/' + REPO + '/releases/download/v' + ver + '/InkBoard-' + ver + '-android.apk';

const payload = {
  version: ver,
  apk: apk,
  notes: notes,
  at: new Date().toISOString()
};

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(payload, null, 2) + '\n');
console.log('[mobile] ' + ver + ' → docs/mobile/latest.json');
console.log('        ' + apk);