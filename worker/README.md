# InkBoard 云同步后端（Cloudflare Workers KV）

Cloudflare 没有「笔记同步」这种现成产品，但它有两块砖正好能拼出来。这里默认走 **Workers KV**，因为它是唯一**不用绑银行卡**就能用的存储。

| 方案 | 免费额度 | 要绑卡吗 | 结论 |
|---|---|---|---|
| **Workers KV** | 1GB 存储、10 万读/天、1000 写/天 | **不用** | ✅ 默认用这个 |
| R2 | 10GB 存储、出站流量免费 | **要**（免费额度也得绑支付方式，不能绕过） | 有卡再考虑 |
| D1 | 5GB、500 万行读/天 | 不用 | 单行 1MB 装不下大笔记，没选 |

一本笔记就是一个 `.inkboard.json` 键，读写都走这个接口。个人用量（一天同步几次）远远碰不到限额，笔记也只存在你自己的账号里。

## 两种挂法，选一个

### A. 挂在 Pages 站点上（推荐，国内能通）

`*.workers.dev` 在中国大陆经常被 DNS 污染（解析到一个完全不相关的 IP，curl 直接超时），`*.pages.dev` 一般能正常访问。所以项目里放了 `functions/api/[[path]].js`，把同一套逻辑挂到 Pages 的 `/api` 下面：

```bash
# 1. 建 KV（输出里有一行 id，填进 wrangler.toml 的 [[kv_namespaces]]）
npx wrangler kv namespace create inkboard-sync-kv

# 2. 设口令
npx wrangler secret put SYNC_TOKEN

# 3. 在 Pages 项目里也配上这个 KV 绑定和 SYNC_TOKEN
#    （Dashboard → Workers & Pages → 你的项目 → Settings → Functions → KV namespace bindings）
#    或者用 API：把 deployment_configs.production.kv_namespaces 设成 {"KV":{"namespace_id":"<id>"}}

# 4. 回到项目根目录部署站点，functions/ 会被一起打包
npx wrangler pages deploy docs --project-name=<你的项目> --branch=main
```

地址就是站点地址加 `/api`：

```
https://<你的项目>.pages.dev/api
```

### B. 单独部署成 Worker

```bash
cd worker
npx wrangler deploy
```

得到 `https://inkboard-sync.<你的子域>.workers.dev`。墙内不通就换 A。

## 填进 InkBoard

设置 → 资料 → 云同步 → 切到 **Cloudflare**，填「同步地址」和「同步口令」，先点**测试连接**再点**立即同步**。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/list` | 列出所有笔记（`{items:[{key,size,mtime}]}`） |
| GET | `/<id>.inkboard.json` | 读一本 |
| PUT | `/<id>.inkboard.json` | 写一本（上限 20MB） |
| DELETE | `/<id>.inkboard.json` | 删一本 |

所有请求都要带 `Authorization: Bearer <SYNC_TOKEN>`，否则 401。KV 没有文件修改时间，所以写入时把 `mtime` / `size` 塞进了每个键的 metadata。

## 两个 KV 的坑，代码里已经绕过去了

1. **`list` 的索引有延迟。** 刚写完的键，`GET /<key>` 立刻能读，但 `GET /list` 可能几十秒后才把它列出来。所以客户端遇到「清单里没有这本」时，会先按 key 直接 `GET` 探一次内容，一致就不再重传；换设备后的第一次同步如果发现少了几本，等一分钟再同步一次就齐了。
2. **删掉的键会短暂留在清单里。** 这时下载会拿到 404，客户端把它当「已经删了」静默跳过，不会弹错误。

还有一处曾经踩过的坑：`ns.list({ cursor: undefined })` 初始调用看着无害，实际会被当成游标字符串 `"undefined"`，从那个位置往后查 → **永远返回空清单**，表现就是"传到云端了但另一台设备一本都下不来"。现在只有真的拿到 cursor 才传这个参数。

## 两个需要知道的行为

- **`/list` 有几十秒延迟。** KV 的列表索引是最终一致的（单键读是实时的）。所以刚上传的笔记本，另一台设备最多要等半分钟才在清单里看到。客户端已经处理了：上传前会先按 key 直接探一次，内容一样就不重复上传。
- **同一个键每秒只能写一次。** 同步有 20 秒节流，碰不到这个限制；真碰到了 KV 会返回 429。

## 代码在哪

- `core.js` —— 全部逻辑，KV / R2 两套存储在 `pickStore()` 里自动识别（有 `env.KV` 就用 KV，否则用 `env.BUCKET`）
- `index.js` —— Worker 入口，四行
- `../functions/api/[[path]].js` —— Pages 入口，剥掉 `/api` 前缀后交给同一份 `core.js`

## 想换别的后端？

`src/sync.js` 里 WebDAV 和 Cloudflare 两套实现是并列的，条件分派在 `test()` / `run()` 开头。加第三种（比如 S3、自建 HTTP 服务）就是再写一个 `runXxx`，然后在 `cloud.js` 的 `payload()` 里加一个分支。