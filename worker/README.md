# InkBoard 云同步后端（Cloudflare R2 + Worker）

Cloudflare 没有「笔记同步」这种现成产品，但它有两个正好够用的零件：

- **R2**：对象存储，10GB 存储免费、**出站流量永久免费**、A 类操作 100 万次/月、B 类 1000 万次/月
- **Workers**：跑一个小函数，免费计划 10 万请求/天

一本笔记就是一个 `.inkboard.json` 对象，读写都走这个 Worker。个人用量远远碰不到免费额度，笔记也只存在你自己的账号里。

## 三步搭好

前提：Cloudflare 账号里先**启用一次 R2**（Dashboard → R2 → 点 Enable，需要绑卡验证，但免费额度内不扣钱）。

```bash
cd worker

# 1. 建桶
npx wrangler r2 bucket create inkboard-sync

# 2. 设口令（自己随便编一串长的，别用 123456）
npx wrangler secret put SYNC_TOKEN

# 3. 部署
npx wrangler deploy
```

部署完会得到一个地址，形如：

```
https://inkboard-sync.your-name.workers.dev
```

把这个地址和刚才的 `SYNC_TOKEN` 填进 InkBoard：设置 → 资料 → 云同步 → 切到 **Cloudflare**。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/list` | 列出所有笔记对象 |
| GET | `/<id>.inkboard.json` | 读一本 |
| PUT | `/<id>.inkboard.json` | 写一本（上限 20MB） |
| DELETE | `/<id>.inkboard.json` | 删一本 |

所有请求都要带 `Authorization: Bearer <SYNC_TOKEN>`，否则 401。

## 为什么不直接用 KV / D1

- **KV** 免费只有 1000 次写/天，而且写入有延迟，同步这种「写完就要读到」的场景不合适
- **D1** 是 SQL，为存几个 JSON 文件引入建表和迁移不划算
- **R2** 是对象存储，key 直接对应笔记文件名，最贴合

## 想换别的后端？

`src/sync.js` 里 WebDAV 和 Cloudflare 两套实现是并列的，条件分派在 `test()` / `run()` 开头。加第三种（比如 S3、自建 HTTP 服务）就是再写一个 `runXxx`，然后在 `cloud.js` 的 `payload()` 里加一个分支。
