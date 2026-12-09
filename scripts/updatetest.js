#!/usr/bin/env node
/* InkBoard - scripts/updatetest.js
 *
 * 界面层热更新的端到端测试（纯 Node，不需要 Electron、不需要联网）：
 * 起一个假站点托管 manifest + 文件，验证「比对 → 增量下载 → 落盘 → 回滚」。
 *
 *   node scripts/updatetest.js
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const updater = require('../updater.js');

const ROOT = path.resolve(__dirname, '..');
const results = [];

function ok(name, cond, extra) {
  results.push({ name: name, pass: !!cond, extra: extra === undefined ? '' : String(extra) });
}

/* 假的安装包目录：只放两个文件，方便精确断言 */
function makeAppDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-upd-app-'));
  fs.mkdirSync(path.join(dir, 'src', 'js'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'index.html'), '<html>old</html>');
  fs.writeFileSync(path.join(dir, 'src', 'js', 'a.js'), 'A1');
  fs.writeFileSync(path.join(dir, 'src', 'js', 'b.js'), 'B1');
  return dir;
}

/* 假站点：内存里的文件表，可随时改 */
function makeServer(state) {
  return http.createServer((req, res) => {
    const p = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '');
    let key = p;
    for (const k of Object.keys(state.wire || {})) if (state.wire[k] === p) key = k;
    const hit = state.files[key];
    if (!hit) { res.writeHead(404); res.end('no'); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(hit);
  });
}

function manifestFor(state, version) {
  const hashes = {}, sizes = {}, urls = {};
  for (const k of Object.keys(state.files)) {
    if (k === 'manifest.json') continue;
    const buf = Buffer.from(state.files[k], 'utf8');
    hashes[k] = updater.sha(buf);
    sizes[k] = buf.length;
    const w = state.wire[k];
    if (w) urls[k] = w;
  }
  return {
    version: version,
    shell: version,
    builtAt: new Date().toISOString(),
    count: Object.keys(hashes).length,
    files: hashes,
    sizes: sizes,
    urls: urls
  };
}

(async () => {
  const appDir = makeAppDir();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-upd-root-'));

  const state = {
    files: {
      'src/index.html': '<html>new</html>',
      'src/js/a.js': 'A2',      // 变了
      'src/js/b.js': 'B1'       // 没变
    },
    /* index.html 在站点上要改名（Pages 会 308 跳目录索引），这里同时提供两份，
       模拟真实的 manifest.urls 映射 */
    wire: { 'src/index.html': 'src/index.html.txt' }
  };
  state.files['manifest.json'] = '';
  state.files['manifest.json'] = JSON.stringify(manifestFor(state, '1.9.0'));

  const server = makeServer(state);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const opts = { root: root, appDir: appDir, base: base };

  try {
    /* 1. 首次比对：三个文件里两个内容不同（index.html / a.js），b.js 相同 */
    const p1 = await updater.check(opts);
    ok('首次检查列出 2 个文件', p1.changed.length === 2, JSON.stringify(p1.changed.map((c) => c.rel)));
    ok('没变的文件不进清单', p1.changed.every((c) => c.rel !== 'src/js/b.js'));
    ok('增量体积只算变动部分', p1.bytes > 0 && p1.bytes < 200, p1.bytes);

    /* 2. 应用：写进覆盖目录 */
    const a1 = await updater.apply(opts, p1);
    ok('写入 2 个文件', a1.written === 2, JSON.stringify(a1));
    const over = path.join(updater.codeDir(root), 'src', 'js', 'a.js');
    ok('覆盖文件已落盘', fs.existsSync(over));
    ok('写了覆盖版本号', updater.readState(root).version === '1.9.0', updater.readState(root).version);
    ok('覆盖可用（有 index.html）', updater.active(root) === true);

    /* 3. 再查一次：应该是最新 */
    const p2 = await updater.check(opts);
    ok('第二次检查 0 个文件', p2.changed.length === 0, JSON.stringify(p2.changed));
    ok('标记为已最新', p2.upToDate === true);

    /* 4. 站点改一个文件、升版本：只报它一个 */
    state.files['src/js/a.js'] = 'A3';
    state.files['manifest.json'] = JSON.stringify(manifestFor(state, '1.9.1'));
    const p3 = await updater.check(opts);
    ok('只报变动的 1 个文件', p3.changed.length === 1 && p3.changed[0].rel === 'src/js/a.js',
      JSON.stringify(p3.changed.map((c) => c.rel)));
    const a2 = await updater.apply(opts, p3);
    ok('第二次只下 1 个文件', a2.written === 1 && a2.bytes === 2, JSON.stringify(a2));

    /* 4.5 urls 映射：index.html 在站点上叫 index.html.txt，也要能正确下载 */
    ok('清单给出了改名后的地址', p1.changed.filter((c) => c.rel === 'src/index.html')[0].url.endsWith('/src/index.html.txt'),
      p1.changed.filter((c) => c.rel === 'src/index.html')[0].url);
    ok('改名后的文件内容正确',
      fs.readFileSync(path.join(updater.codeDir(root), 'src', 'index.html'), 'utf8') === '<html>new</html>');

    /* 5. 回滚：覆盖目录清空，读到的又是安装包内容 */
    await updater.reset(root);
    ok('回滚后覆盖目录消失', !fs.existsSync(updater.codeDir(root)));
    ok('回滚后 active 为假', updater.active(root) === false);

    /* 6. 校验失败要被挡住，不能写坏文件 */
    state.files['src/js/a.js'] = 'A4';
    state.files['manifest.json'] = JSON.stringify(manifestFor(state, '1.9.2'));
    const p4 = await updater.check(opts);
    state.files['src/js/a.js'] = 'TAMPERED';       // 清单说是 A4，实际给的不是
    let threw = '';
    try { await updater.apply(opts, p4); } catch (e) { threw = String(e.message || e); }
    ok('内容对不上时拒绝写入', /校验/.test(threw), threw);
    ok('被拒后没留下坏文件', !fs.existsSync(path.join(updater.codeDir(root), 'src', 'js', 'a.js')));

    /* 7. 清单里塞越界路径要被忽略 */
    ok('拒绝 ../ 路径', updater.safeRel('src/../main.js') === null);
    ok('拒绝非 src 前缀', updater.safeRel('main.js') === null);
    ok('接受正常路径', updater.safeRel('src/js/ui.js') === 'src/js/ui.js');

    /* 8. 拿不到清单时给明确错误 */
    let err2 = '';
    try { await updater.check({ root: root, appDir: appDir, base: base + '/nope' }); }
    catch (e) { err2 = String(e.message || e); }
    ok('清单 404 有明确报错', /取不到更新清单/.test(err2), err2);

    /* 9. 真实项目的清单能生成且文件数对得上 */
    const realManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'code', 'manifest.json'), 'utf8'));
    ok('仓库里的清单有文件列表', Object.keys(realManifest.files).length > 10, Object.keys(realManifest.files).length);
    const realUrls = realManifest.urls || {};
    ok('清单里每个文件都真的存在',
      Object.keys(realManifest.files).every((k) => fs.existsSync(path.join(ROOT, 'docs', 'code', realUrls[k] || k))));
    ok('清单包含界面主文件', !!realManifest.files['src/index.html'] && !!realManifest.files['src/js/ui.js']);
  } finally {
    server.close();
    fs.rmSync(appDir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }

  const bad = results.filter((r) => !r.pass);
  console.log(JSON.stringify({ summary: (results.length - bad.length) + '/' + results.length + ' 通过', results: results }, null, 2));
  process.exit(bad.length ? 1 : 0);
})().catch((e) => {
  console.error('ERR', e && e.stack || e);
  process.exit(1);
});