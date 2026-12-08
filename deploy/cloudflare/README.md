# 把 DataClinic Studio 部署到 Cloudflare Containers

这是完整的 `npm start` 工作台（`studio-next` + DuckDB 引擎），不是静态路演页。Node 进程跑在容器里，Worker 通过 Durable Object 的 Container API 把 HTTP / SSE 转进去。

当前文档用的是 Durable Object 调度策略，类用 `exports` 声明（SQLite）。这是新 Worker 的写法；旧的 `migrations` 数组不能和 `exports` 一起用。

## 架构

- 镜像：`deploy/cloudflare/Dockerfile`，构建上下文是仓库根目录，基础镜像 `node:22-bookworm-slim`，`linux/amd64`。
- 进程：`npm start`，监听 `0.0.0.0:$PORT`（容器内 `8080`）。
- Worker：`deploy/cloudflare/src/index.ts` 把全部请求打到名为 `studio` 的单个容器。页面令牌在该进程内存里，所以不能打散到多个实例。
- 离线：不设置 `DATACLINIC_API_KEY`，容器 `enableInternet: false`。SQL 闸门和哈希链没有为部署改松。
- 磁盘：容器休眠后磁盘回到镜像。运行目录和缓存在 `/tmp/dataclinic-*`。不要上传敏感表。
- 规格：`standard-1`（1/2 vCPU、4 GiB 内存、8 GB 磁盘）。镜像必须小于实例磁盘。空闲约 10 分钟后休眠。
- 这是一台共享工作台。打开页面的人拿到同一个会话令牌，能看到同一份内存里的表。

账号 `822a4e2069eddc7f1206fa4ddd8ab6a2`。期望地址：

- `https://dataclinic.dynamaxvv.me`
- `https://dataclinic.dynamaxvv.workers.dev`（该账号的 workers.dev 子域是 `dynamaxvv`）

`dynamaxvv.me` 上已有一条代理的通配 `AAAA *.dynamaxvv.me`。自定义域会再写一条更具体的 `dataclinic` 记录；如果 Wrangler 拒绝，先确认没有同名 CNAME，再重试。通配记录本身不要删。

## 本地构建和冒烟

需要 Docker Buildx（`docker build --load`）。Docker Desktop 自带；Linux 上如果只有旧版 `docker build`，安装 `docker-buildx` 插件。镜像构建还要能拉 `node:22-bookworm-slim` 和 npm 依赖（含 `@duckdb/node-api`、`onnxruntime-node` 预编译包）。

```bash
docker build -f deploy/cloudflare/Dockerfile -t dataclinic-studio:local .
docker run --rm -p 8080:8080 dataclinic-studio:local
```

另一个终端：

```bash
curl -fsS http://127.0.0.1:8080/health
curl -fsS http://127.0.0.1:8080/ | grep -o '<title>[^<]*</title>'
```

冷启动要等引擎加载完，`/health` 才会返回 `{"ok":true}`。标题应为 `DataClinic Studio`。

离线闸门（上传 → 体检 → 案卷 → 编译）可用内置小样例。从首页 HTML 取出 `window.__STUDIO_TOKEN__`，再带 `X-Studio-Token` 和 `Origin: http://127.0.0.1:8080`：

```bash
TOKEN=$(curl -fsS http://127.0.0.1:8080/ | sed -n 's/.*__STUDIO_TOKEN__="\([^"]*\)".*/\1/p')
CSV=examples/sample-data/clinic_minimal_demo.csv
curl -fsS -X POST http://127.0.0.1:8080/api/sources/upload \
  -H "Origin: http://127.0.0.1:8080" \
  -H "X-Studio-Token: $TOKEN" \
  -H "X-Upload-Role: table" \
  -H "X-Filename: clinic_minimal_demo.csv" \
  -H "Content-Type: application/octet-stream" \
  --data-binary @"$CSV"
```

上传响应里的 `runId` / `storedName` 再交给 `POST /api/session/open`（`mode: "upload"`）做体检，然后 `GET /api/cases`，最后 `POST /api/compile`。样例表有待裁决案卷时，编译体用 `{"allowPending":true}`，这是界面上已有的开关，不是把闸门关掉。

没有 `Origin` 的本机 curl 也会被放行（和本地工作台一样）。带了别人的 `Origin` 则 `403`。

## 部署

在 `deploy/cloudflare/` 安装 Wrangler 后：

```bash
cd deploy/cloudflare
npm install
npx wrangler types
npx wrangler deploy
```

`wrangler deploy` 会用本机 Docker 构建并推送镜像，再发布 Worker。首次发布后容器就绪可能要几分钟，这期间页面可能 `503`，`Retry-After: 15`。

环境变量（不要写进仓库）：

```bash
export CLOUDFLARE_API_TOKEN="..."   # 见下方权限
export CLOUDFLARE_ACCOUNT_ID="822a4e2069eddc7f1206fa4ddd8ab6a2"
```

也可以在该目录执行 `npx wrangler login`（OAuth，权限不分级），再 `npx wrangler deploy`。

### API Token 需要的权限

在仪表盘创建 Account API Token，不要用只含 “Edit Cloudflare Workers” 的模板，那个模板没有 Containers。

| 范围 | 权限 | 原因 |
|---|---|---|
| Account | Containers Edit（`containers:write`） | 构建、推送镜像、创建容器应用 |
| Account | Workers Admin（产品级，能新建 Worker） | 第一次创建名为 `dataclinic` 的 Worker。已存在的 Worker 用 Workers Editor 即可继续发布 |
| Zone `dynamaxvv.me` | Workers Routes Write | 绑定自定义域 `dataclinic.dynamaxvv.me` |
| User | User Details Read、Memberships Read | `wrangler whoami` |

Workers Paid 计划是 Containers 的前提。免费计划会在镜像构建完之后返回含糊的 `403 Authentication error`（`/accounts/.../containers/me`），看起来像令牌错了，实际是套餐不够。

发布后：

```bash
curl -fsS https://dataclinic.dynamaxvv.workers.dev/health
curl -fsS https://dataclinic.dynamaxvv.me/ | grep -o '<title>[^<]*</title>'
npx wrangler containers list
```

自定义域证书签发可能比 Worker 本身晚几分钟。

## 参考

- https://developers.cloudflare.com/containers/get-started/
- https://developers.cloudflare.com/containers/guides/deploy/
- https://developers.cloudflare.com/containers/platform-details/limits/
- https://developers.cloudflare.com/workers/configuration/routing/custom-domains/
