# Brave Sync Server

把 [brave/go-sync](https://github.com/brave/go-sync) 改写成 Cloudflare Workers 版，用来自建 Brave 同步服务器。不需要 DynamoDB 和 Redis：每条同步链的数据存在各自的 SQLite Durable Object 里，免费套餐就能部署。

书签、密码等内容由 Brave 在本机加密，服务器只保存密文。

## 部署

需要 Node.js 22 或更高版本，以及一个 Cloudflare 账号。

```
npm install
npx wrangler login
npm run deploy
```

本机没有 Node.js，或者想让 GitHub 自动部署，可以把本项目放进一个**私有** GitHub 仓库，再用 Workers Builds 连接：

1. 在 Cloudflare 控制台打开 Worker `brave-sync`（名称必须与 `wrangler.jsonc` 中的 `name` 一致），进入 **Settings → Builds**，连接这个仓库。
2. 生产分支填 `main`，构建命令填 `npm run typecheck`，部署命令填 `npx wrangler deploy`。

以后推送到 `main` 就会自动部署。不要用公开仓库，因为 Workers Builds 会在提交的检查结果里留下你的 Cloudflare 账户 ID。

部署后会得到一个地址，例如 `https://brave-sync.你的子域名.workers.dev`。在后面加上 `/v2`，就是填进 Brave 的同步服务器地址。

想用自己的域名，可以在控制台打开这个 Worker，在域名设置里添加自定义域名。地址同样是域名后面加 `/v2`。

## 设置 Brave

> [!IMPORTANT]
> **切换服务器后，必须重新生成同步链，不能沿用旧的同步码。** 沿用旧链时，Brave 会以为旧数据已经传过，不会重新上传，后续改动也会因为版本冲突被拒绝。

按这个顺序操作：

1. 在**每台**设备的同步设置里退出旧的同步链。书签等数据会留在本机。
2. 按下表在每台设备上填入新的服务器地址，然后重启浏览器。
3. 在一台设备上创建**新的**同步链，其他设备用新的同步码加入。

如果已经直接切换了服务器，也要让所有设备退出，再从第 3 步做起。只要有一台设备还在旧链上，它就不会和其他设备同步。

设备丢失或同步码泄露时，同样要重新生成同步链：移除设备不会更换密钥，拿到旧同步码的人仍能读写旧链里的数据。

| 平台 | 设置方法 |
|---|---|
| 桌面、安卓（1.93 或更高版本） | 打开 `brave://flags/#brave-override-sync-server-url`，启用并填入地址，然后重启浏览器 |
| 桌面（任何版本） | 用启动参数 `--sync-url=https://…/v2` |
| iOS | 正式版目前不支持，见 [brave-core#41791](https://github.com/brave/brave-core/pull/41791) |

重启后打开 `brave://sync-internals`，确认 **Server URL** 是你的地址，再创建或加入新的同步链。

改动大约 30 秒后出现在其他设备上，这是 Brave 的轮询间隔。已在 Windows、Linux 和安卓上用 Brave 1.101 验证过。

## 只允许自己使用

`wrangler.jsonc` 里的 `ALLOWED_CLIENT_IDS` 决定谁能使用服务器。默认值是 `*`：知道地址的人都能在你的服务器上创建同步链，占用你的额度（但读不到你的数据）。要限制使用：

1. 在任意一台已加入同步链的设备上打开 `brave://sync-internals`，找到 **Username**。去掉中间的空格和末尾的 ` @brave.com`，剩下的 64 个字符就是同步链 ID。
2. 用这个 ID 替换 `ALLOWED_CLIENT_IDS` 里的 `*`，多个 ID 用逗号分隔。
3. 再次运行 `npm run deploy`，或推送到 `main` 自动部署。

**不要填同一页的 Sync Client ID。** 它是单台设备的编号，每台都不同；填了它，所有设备都会被拒绝。

**不要把它留空。** 留空或漏掉这个变量时，服务器会拒绝所有人，这样配置写错也不会意外开放。

也可以在 Cloudflare 控制台里修改变量 `ALLOWED_CLIENT_IDS` 并部署。之后每次部署（包括自动部署）都会用 `wrangler.jsonc` 里的值覆盖控制台里的，所以也要把 ID 写进 `wrangler.jsonc`。

重新生成同步链后 ID 会变，需要更新这里，否则新链会被拒绝。被拒绝的 ID 会出现在 Worker 的日志里。

## 与 go-sync 的差别

- 每个实体的 mtime 严格递增，同一毫秒内的改动不会漏传。
- 支持服务器不认识的新数据类型。go-sync 遇到时会让整个请求失败（HTTP 500）。
- 一页更新被某个类型占满时，会告诉客户端其他类型还有更新。
- 恢复一个已删除的实体时，如果它的标签已被新实体占用，会返回冲突，不会产生重复。
- 一次请求最多 500 个条目，单个条目最大 900 KB。Brave 每次最多提交 90 个，正常数据远小于这个大小。
- 删除标记保留一年后清除。一台设备离线超过一年，就收不到这期间其他设备的删除。
- 不限制设备数和条目总数。go-sync 每条链最多 50 台设备、50,000 个条目，其中历史记录最多 30,000 条。
- 没有移植 Prometheus 指标、Sentry，以及 `BLOCKED_CLIENT_IDS` 和 `HIGH_DEVICE_LIMIT_CLIENT_IDS`。

历史记录与 go-sync 一样保留 14 天。

## 用量限制

本项目自己不设数量上限，能用多少取决于你的 Cloudflare 套餐。免费套餐的额度由账号里所有 Worker 共用：

| 项目 | 免费套餐 | 大约相当于 |
|---|---|---|
| 写入行数 | 每天 10 万行 | 新增 2.5 万个条目（每个最多写 4 行，含索引） |
| 读取行数 | 每天 500 万行 | 一般用不完 |
| 请求数 | 每天 10 万次 | 34 台设备全天开着（每台每 30 秒轮询一次） |
| 存储 | 每条链 1 GB，账号共 5 GB | |

超出每日额度后，同步会暂时失败，到 UTC 0 点（北京时间早上 8 点）恢复，Brave 会自动重试。付费套餐没有每日上限，每条链最多 10 GB。最新数字见 Cloudflare 的 [Durable Objects 限制](https://developers.cloudflare.com/durable-objects/platform/limits/)和[价格](https://developers.cloudflare.com/durable-objects/platform/pricing/)。

## 开发

```
npm run dev        # 在本机 8295 端口启动，对所有同步链开放
npm test           # 另开一个终端，对正在运行的服务器做集成测试
npm run typecheck
npm run check      # 类型检查，再自己启动服务器跑全部测试（包括白名单）
```

每次推送，GitHub Actions 都会运行 `npm run check`。把 Workers Builds 的构建命令也改成 `npm run check`，测试不通过就不会部署。

测试也可以对原版 go-sync 运行：`SYNC_URL=http://127.0.0.1:端口 GO_SYNC=1 npm test`。`test/sync.proto.json` 由 go-sync 仓库里的 `.proto` 文件生成，只供测试使用。

| 文件 | 内容 |
|---|---|
| `src/index.ts` | 路由和白名单 |
| `src/auth.ts` | 验证访问令牌 |
| `src/chain.ts` | Durable Object：存储和同步逻辑 |
| `src/protocol.ts`、`src/wire.ts` | 协议消息的编解码 |

## 许可证

[MPL 2.0](LICENSE)，与 go-sync 相同。
