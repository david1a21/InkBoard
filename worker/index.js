/* InkBoard 云同步后端：Cloudflare Worker + R2
 *
 * 协议（就四个动作，故意做得笨一点，方便你自己审代码）：
 *   GET    /list                  → { items: [{ key, size, mtime }] }
 *   GET    /<id>.inkboard.json    → 笔记原文
 *   PUT    /<id>.inkboard.json    → 覆盖写入
 *   DELETE /<id>.inkboard.json    → 删除
 *
 * 鉴权：请求头 Authorization: Bearer <SYNC_TOKEN>
 *   SYNC_TOKEN 用 `wrangler secret put SYNC_TOKEN` 配，别写进代码里。
 * 桶：绑在 env.BUCKET，见 wrangler.toml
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

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    const auth = request.headers.get('Authorization') || '';
    const token = env.SYNC_TOKEN || '';
    if (!token) return json({ error: 'worker 还没配 SYNC_TOKEN' }, 500);
    if (auth !== 'Bearer ' + token) return json({ error: 'unauthorized' }, 401);

    const url = new URL(request.url);
    let key = '';
    try { key = decodeURIComponent(url.pathname.replace(/^\/+/, '')); } catch (_) { return json({ error: 'bad path' }, 400); }

    // 列清单
    if (request.method === 'GET' && (key === '' || key === 'list')) {
      const items = [];
      let cursor;
      do {
        const page = await env.BUCKET.list({ cursor: cursor, limit: 1000 });
        for (const o of page.objects) {
          items.push({ key: o.key, size: o.size, mtime: o.uploaded ? new Date(o.uploaded).getTime() : 0 });
        }
        cursor = page.truncated ? page.cursor : null;
      } while (cursor);
      return json({ items: items });
    }

    if (!key.endsWith(TAG)) return json({ error: 'key must end with ' + TAG }, 400);

    if (request.method === 'GET') {
      const obj = await env.BUCKET.get(key);
      if (!obj) return json({ error: 'not found' }, 404);
      return new Response(obj.body, {
        status: 200,
        headers: Object.assign({
          'Content-Type': 'application/json; charset=utf-8',
          'ETag': obj.httpEtag,
          'Cache-Control': 'no-store'
        }, CORS)
      });
    }

    if (request.method === 'PUT') {
      const buf = await request.arrayBuffer();
      if (!buf.byteLength) return json({ error: 'empty body' }, 400);
      if (buf.byteLength > MAX_BYTES) return json({ error: 'too large' }, 413);
      await env.BUCKET.put(key, buf, { httpMetadata: { contentType: 'application/json; charset=utf-8' } });
      return json({ ok: true, key: key, size: buf.byteLength });
    }

    if (request.method === 'DELETE') {
      await env.BUCKET.delete(key);
      return json({ ok: true });
    }

    return json({ error: 'method not allowed' }, 405);
  }
};
