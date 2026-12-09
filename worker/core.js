/* InkBoard 云同步后端：核心逻辑（Worker 与 Pages Functions 共用这一份）
 *
 * 协议（就四个动作，故意做得笨一点，方便你自己审代码）：
 *   GET    /list                  → { items: [{ key, size, mtime }] }
 *   GET    /<id>.inkboard.json    → 笔记原文
 *   PUT    /<id>.inkboard.json    → 覆盖写入（单本上限 20MB）
 *   DELETE /<id>.inkboard.json    → 删除
 *
 * 鉴权：请求头 Authorization: Bearer <SYNC_TOKEN>
 * 存储：两个绑定谁在就用谁，客户端不用改
 *   env.KV     → Workers KV（免费版可用，不需要信用卡）
 *   env.BUCKET → R2 桶（要先开 R2，开 R2 要求账户绑支付方式）
 */
'use strict';

const TAG = '.inkboard.json';
const MAX_BYTES = 20 * 1024 * 1024; // 单本笔记上限 20MB，超了直接拒

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400'
};

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, CORS)
  });
}

/* ---------- 存储层：KV ----------
 * KV 没有文件修改时间，所以把 mtime/size 塞进每个键的 metadata，
 * list 一次就能拿到，不用为每本书多读一次。 */
function kvStore(ns) {
  return {
    kind: 'kv',
    async list() {
      const out = [];
      let cursor;
      do {
        /* cursor 第一次不能传：传 undefined 会被底层当成字符串 "undefined"，
           从那个游标之后开始查 → 永远返回空列表（踩过一次）。 */
        const opt = { limit: 1000 };
        if (cursor) opt.cursor = cursor;
        const page = await ns.list(opt);
        for (const k of page.keys) {
          const m = k.metadata || {};
          out.push({ key: k.name, size: Number(m.size) || 0, mtime: Number(m.mtime) || 0 });
        }
        cursor = page.list_complete ? null : page.cursor;
      } while (cursor);
      return out;
    },
    async get(key) {
      const r = await ns.getWithMetadata(key, 'text');
      if (r.value === null || r.value === undefined) return null;
      const m = r.metadata || {};
      return {
        body: r.value,
        size: Number(m.size) || r.value.length,
        mtime: Number(m.mtime) || 0,
        etag: '"' + (Number(m.mtime) || 0) + '"'
      };
    },
    async put(key, buf, mtime) {
      await ns.put(key, buf, { metadata: { mtime: mtime, size: buf.byteLength } });
    },
    async del(key) {
      await ns.delete(key);
    }
  };
}

/* ---------- 存储层：R2 ---------- */
function r2Store(bucket) {
  return {
    kind: 'r2',
    async list() {
      const out = [];
      let cursor;
      do {
        const opt = { limit: 1000 };
        if (cursor) opt.cursor = cursor;
        const page = await bucket.list(opt);
        for (const o of page.objects) {
          out.push({ key: o.key, size: o.size, mtime: o.uploaded ? new Date(o.uploaded).getTime() : 0 });
        }
        cursor = page.truncated ? page.cursor : null;
      } while (cursor);
      return out;
    },
    async get(key) {
      const obj = await bucket.get(key);
      if (!obj) return null;
      return {
        body: obj.body,
        size: obj.size,
        mtime: obj.uploaded ? new Date(obj.uploaded).getTime() : 0,
        etag: obj.httpEtag
      };
    },
    async put(key, buf) {
      await bucket.put(key, buf, { httpMetadata: { contentType: 'application/json; charset=utf-8' } });
    },
    async del(key) {
      await bucket.delete(key);
    }
  };
}

function pickStore(env) {
  if (env.KV) return kvStore(env.KV);
  if (env.BUCKET) return r2Store(env.BUCKET);
  return null;
}

/* prefix：挂在 Pages Functions 的子路径上时要先剥掉，比如 /api */
export async function handle(request, env, prefix) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

  const auth = request.headers.get('Authorization') || '';
  const token = env.SYNC_TOKEN || '';
  if (!token) return json({ error: '服务端还没配 SYNC_TOKEN' }, 500);
  if (auth !== 'Bearer ' + token) return json({ error: 'unauthorized' }, 401);

  const store = pickStore(env);
  if (!store) return json({ error: '没绑存储：wrangler.toml 里加 [[kv_namespaces]] 或 [[r2_buckets]]' }, 500);

  const url = new URL(request.url);
  let path = url.pathname;
  if (prefix && path.indexOf(prefix) === 0) path = path.slice(prefix.length);
  let key = '';
  try { key = decodeURIComponent(path.replace(/^\/+/, '')); } catch (_) { return json({ error: 'bad path' }, 400); }

  // 列清单
  if (request.method === 'GET' && (key === '' || key === 'list')) {
    const items = await store.list();
    return json({ items: items, store: store.kind });
  }

  if (!key.endsWith(TAG)) return json({ error: 'key must end with ' + TAG }, 400);

  if (request.method === 'GET') {
    const obj = await store.get(key);
    if (!obj) return json({ error: 'not found' }, 404);
    return new Response(obj.body, {
      status: 200,
      headers: Object.assign({
        'Content-Type': 'application/json; charset=utf-8',
        'ETag': obj.etag,
        'Cache-Control': 'no-store'
      }, CORS)
    });
  }

  if (request.method === 'PUT') {
    const buf = await request.arrayBuffer();
    if (!buf.byteLength) return json({ error: 'empty body' }, 400);
    if (buf.byteLength > MAX_BYTES) return json({ error: 'too large' }, 413);
    await store.put(key, buf, Date.now());
    return json({ ok: true, key: key, size: buf.byteLength });
  }

  if (request.method === 'DELETE') {
    await store.del(key);
    return json({ ok: true });
  }

  return json({ error: 'method not allowed' }, 405);
}