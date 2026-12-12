/* Cloudflare 同步后端的本地回归测试：起一个假 Worker，跑一遍 runCF 的四种情况。
 * 用法：node scripts/synctest.js   （不需要 Electron、不需要联网）
 */
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sync = require('../src/sync.js');

const TAG = '.inkboard.json';
const store = new Map();          // key -> { body, mtime }
const TOKEN = 'test-token-123';

const server = http.createServer((req, res) => {
  const u = decodeURIComponent((req.url || '/').split('?')[0].replace(/^\/+/, ''));
  const auth = req.headers.authorization || '';
  const send = (code, obj, raw) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(raw != null ? raw : JSON.stringify(obj));
  };
  if (auth !== 'Bearer ' + TOKEN) return send(401, { error: 'unauthorized' });
  if (req.method === 'GET' && (u === '' || u === 'list')) {
    const items = [...store.entries()].map(([k, v]) => ({ key: k, size: v.body.length, mtime: v.mtime }));
    return send(200, { items });
  }
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    if (!u.endsWith(TAG)) return send(400, { error: 'bad key' });
    if (req.method === 'GET') {
      const it = store.get(u);
      if (!it) return send(404, { error: 'not found' });
      return send(200, null, it.body.toString('utf8'));
    }
    if (req.method === 'PUT') {
      const buf = Buffer.concat(chunks);
      store.set(u, { body: buf, mtime: Date.now() });
      return send(200, { ok: true, size: buf.length });
    }
    if (req.method === 'DELETE') { store.delete(u); return send(200, { ok: true }); }
    return send(405, { error: 'nope' });
  });
});

const checks = [];
function ok(name, pass, extra) { checks.push({ name, pass: !!pass, extra }); }

(async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-synctest-'));
  const docsDir = path.join(tmp, 'docs');
  const bkBid = path.join(tmp, 'bak');
  fs.mkdirSync(docsDir, { recursive: true });

  const written = [];
  const opts = {
    docsDir,
    backupsDir: bkBid,
    writeLocal: async function (name, text) {
      written.push(name);
      fs.writeFileSync(path.join(docsDir, name), text, 'utf8');
    }
  };
  const cfg = { provider: 'cf', url: 'http://127.0.0.1:' + port, token: TOKEN, timeout: 6000 };
  const ctrl = { provider: 'cf', url: 'http://127.0.0.1:' + port, token: 'wrong', timeout: 6000 };

  // 0) 错口令要被挡
  let denied = false;
  try { await sync.cfTest(ctrl); } catch (e) { denied = /口令|401|403/.test(String(e.message)); }
  ok('口令不对时明确报错', denied);

  const t0 = Date.now() - 60000;
  let docs = [
    { id: 'a1', title: '数学', updatedAt: t0, json: JSON.stringify({ id: 'a1', title: '数学', pages: [1] }) },
    { id: 'b2', title: '英语', updatedAt: t0, json: JSON.stringify({ id: 'b2', title: '英语', pages: [1] }) }
  ];

  // 1) 首次同步：全部上传
  let r = await sync.runCF(cfg, docs, opts);
  ok('首次同步把 2 本笔记都传上去', r.up === 2 && r.down === 0, { up: r.up, down: r.down });
  ok('远端真的存下了对象', store.size === 2, store.size);

  // 2) 再跑一次：没变化
  r = await sync.runCF(cfg, docs, opts);
  ok('内容没变就不同步', r.up === 0 && r.down === 0 && r.same === 2, { up: r.up, same: r.same });

  // 3) 本地更新 → 上传
  docs[0] = Object.assign({}, docs[0], { updatedAt: Date.now() + 4000, json: JSON.stringify({ id: 'a1', title: '数学', v: 2 }) });
  r = await sync.runCF(cfg, docs, opts);
  ok('本地更新后上传这一本', r.up === 1 && r.localNewer === 1, { up: r.up });
  ok('远端内容确实被覆盖', store.get('a1' + TAG).body.toString().indexOf('"v":2') > 0);

  // 4) 远端更新 → 下载并覆盖本地（先备份）
  const before = store.get('b2' + TAG).mtime;
  store.set('b2' + TAG, {
    body: Buffer.from(JSON.stringify({ id: 'b2', title: '英语', v: 9 })),
    mtime: before + 60000
  });
  fs.writeFileSync(path.join(docsDir, 'b2.json'), JSON.stringify({ id: 'b2', title: '英语' }), 'utf8');
  written.length = 0;
  r = await sync.runCF(cfg, docs, opts);
  ok('远端更新后下载覆盖本地', r.down === 1 && r.conflict === 1, { down: r.down, conflict: r.conflict });
  ok('下载内容写到了本地', written.indexOf('b2.json') >= 0 && fs.readFileSync(path.join(docsDir, 'b2.json'), 'utf8').indexOf('"v":9') > 0);
  ok('覆盖前留了备份', fs.existsSync(bkBid) && fs.readdirSync(bkBid).length >= 1, fs.existsSync(bkBid) ? fs.readdirSync(bkBid).length : 0);

  // 5) 远端多一本 → 拉下来
  store.set('c3' + TAG, { body: Buffer.from(JSON.stringify({ id: 'c3', title: '历史', pages: [1] })), mtime: Date.now() });
  written.length = 0;
  r = await sync.runCF(cfg, docs, opts);
  ok('远端多出来的笔记会被拉下来', r.down >= 1 && written.indexOf('c3.json') >= 0, { down: r.down });

  // 6) 远端有一坨坏 JSON → 跳过，不炸
  store.set('d4' + TAG, { body: Buffer.from('这不是 JSON'), mtime: Date.now() });
  written.length = 0;
  r = await sync.runCF(cfg, docs, opts);
  ok('远端坏文件被跳过并记一笔', r.errors.length >= 1 && written.indexOf('d4.json') < 0, r.errors);

  /* 7) 删除墓碑：
     a) 先复现老 bug——本地删了但没墓碑，远端那份会被当成新笔记拉回来；
     b) 再验修复——有墓碑时，远端要删掉，而且坚决不再下载。 */
  store.set('a1' + TAG, { body: Buffer.from(docs[0].json), mtime: Date.now() });
  const docsNoA = docs.filter((d) => d.id !== 'a1');
  written.length = 0;
  r = await sync.runCF(cfg, docsNoA, opts);
  ok('没有墓碑时确实会被拉回来（老 bug 复现）', r.down >= 1 && written.indexOf('a1.json') >= 0, { down: r.down, written: written.slice() });

  store.set('a1' + TAG, { body: Buffer.from(docs[0].json), mtime: Date.now() });
  written.length = 0;
  r = await sync.runCF(cfg, docsNoA, Object.assign({ tomb: [{ id: 'a1', at: Date.now() }] }, opts));
  ok('有墓碑时远端那本被删掉', !store.has('a1' + TAG), [...store.keys()]);
  /* 注意 down 里可能还有别的笔记（b2/c3 在这组用例前就被改成「远端有、本地没有」），
     这里只看关键点：a1 一定不能被写回本地 */
  ok('有墓碑时不会再下载回来', written.indexOf('a1.json') < 0, { down: r.down, written: written.slice() });
  ok('墓碑处理完会回报，方便清理记录', Array.isArray(r.tombDone) && r.tombDone.indexOf('a1') >= 0, r.tombDone);

  // 8) 远端本来就没有这本：墓碑也要结算掉，不能一直挂着
  r = await sync.runCF(cfg, docsNoA, Object.assign({ tomb: [{ id: 'zzz', at: Date.now() }] }, opts));
  ok('远端本来没有的墓碑也会结算', Array.isArray(r.tombDone) && r.tombDone.indexOf('zzz') >= 0, r.tombDone);

  // 7) test()：正常情况返回远端数量
  const t = await sync.cfTest(cfg);
  ok('测试连接能报出远端笔记数', t.ok === true && t.remoteCount >= 3, { n: t.remoteCount });
  ok('探针文件不会留在桶里', ![...store.keys()].some((k) => k.indexOf('write-test') >= 0));

  server.close();
  const pass = checks.filter((c) => c.pass).length;
  console.log(JSON.stringify({ summary: pass + '/' + checks.length + ' 通过', checks: checks }, null, 2));
  process.exit(pass === checks.length ? 0 : 1);
})().catch((e) => {
  console.error('EXCEPTION', e && e.stack || e);
  try { server.close(); } catch (_) { }
  process.exit(1);
});
