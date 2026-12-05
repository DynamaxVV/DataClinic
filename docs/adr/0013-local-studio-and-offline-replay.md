# ADR-0013：Local Studio 零依赖 HTTP+SSE 审查台与单文件离线 replay.html

状态：已实现（`src/surfaces/studio/`、`src/replay/`、`tests/studio-replay.test.ts`）

## 决策

### 1. Local Studio 零依赖伴生审查台（`src/surfaces/studio/`）

- **零外部运行时依赖与回环隔离**：`startStudioServer` 仅依赖 Node 内置 `node:http`，默认绑定 `127.0.0.1:0`（未显式传 `allowNonLoopback: true` 时拒绝监听非回环地址并返回 `CAPABILITY_REQUIRED`），返回实际监听地址与 `close()` 句柄。
- **统一走 `DataClinicEngine` 契约与乐观锁**：所有核心写操作（`decide`、`distill`、`backtest`、`commit_rule`）及 `get_case_evidence` 均以固定身份 `human-operator` 经 `engine.execute()` 执行，复用 `CaseStore` 与 `RuleStore`：
  - `decide` 与 `commit_rule` 由服务端实时计算 `actualSourceSha256` 并校验 `caseVersion`，版本过期返回 HTTP 409 `STALE_CASE_VERSION`，源文件改动返回 HTTP 409 `SOURCE_HASH_DRIFT` 并将未终结案卷置为 `STALE`；
  - 每次被拒绝的请求同样写入 `engine.auditEntries` 哈希链；
  - 高风险操作（`allow_expose`、存在历史矛盾时的 `force_commit`、`canary -> enforced` 晋升）由 Studio 会话级 `CapabilityAuthority` 签发一次性 `DC1.*` 令牌并由 `DataClinicEngine` 单次消费与记录 `jti`（`RuleStore` 不重复挂接同一 `authority`，避免二次消费）。
- **SSE 实时广播与单页克制界面**：
  - `GET /api/events` 提供 SSE 长连接，维护最近 500 条事件环形缓存并支持 `?since=` / `Last-Event-ID` 补发，在案卷裁决、规则提炼、回测、入库及导出回放时广播事件；
  - `renderStudioHtml` 生成单页审查台，零外部 CDN/字体/脚本，配置严格 CSP，动态文本全部使用 `textContent` / `createElement` 渲染（禁止 `innerHTML`）；支持暗/亮主题切换、桌面 1280px 与手机 390px 无横向滚动布局，以及 `A`（批准）/ `Q`（隔离）/ `R`（驳回并触发离线规则提炼与实时回测 Diff 预览）单键快捷键。
  - 若配置 `runbooksDir`，通过 `src/prove/runbooks.ts` 的 `searchRunbooks` 附带只读 BM25 手册摘录，仅作展示不参与自动判定。

### 2. 单文件离线回放页生成器（`src/replay/`）

- **出域前强制隐私脱敏与 Schema 校验（`builder.ts`）**：
  - `buildReplayPayload` 使用 `src/privacy/` 分层检测器（`PrivacyChain` + `KnownValues` + HMAC `pseudonym`）两遍扫描并替换 `cases` 与 `excludedColumns` 中的明文 PII，再经逐字段与整串 JSON 双重复检；检测失败或存在残留 PII 时 Fail-Closed 抛出 `OUTBOUND_BLOCKED`；
  - 不可变 `auditChain` 不经脱敏改写，原样按 `src/engine.ts:42-43` 公式（`ZERO = '0'.repeat(64)`、`sha256(canonicalJson(omit(entry, 'entryHash')))`）校验连续性与摘要，断链抛出 `CHAIN_BROKEN`；
  - 最终载荷严格校验 `Value.Check(ReplaySchema, payload)`。
- **零外链自包含 HTML 与浏览器 WebCrypto 现场验真（`template.ts`）**：
  - `renderReplayHtml` 输出单文件 `replay.html`，设置 `default-src 'none'` 级别 CSP 且零外链；
  - 将 `dataclinic.replay/v1` JSON 经 `<` / `>` / `&` / `\u2028` / `\u2029` 转义后内嵌于 `<script id="dataclinic-replay-data" type="application/json">`，杜绝 `</script>` 与 `<!--` 注入闭合；
  - 内置独立无 DOM 依赖的 ES2020 脚本 `<script id="dataclinic-replay-verifier">`，页面加载即调用浏览器 `crypto.subtle.digest('SHA-256', ...)` 断网重算整条 `auditChain.entries`：完整时展示绿色「哈希链已离线验真」与链头摘要；任意单字符篡改时标红 `CHAIN_BROKEN` 并高亮首个断链序号 `seq`。

## 验证与边界

- `tests/studio-replay.test.ts` 覆盖：
  - `buildReplayPayload` 对手机、身份证、邮箱、姓名及自由文本已知值传播的 HMAC 假名脱敏、Fail-Closed `OUTBOUND_BLOCKED`、`</script><!--` XSS 转义及 `ReplaySchema` 校验；
  - 直接从生成的 `replay.html` 提取内嵌 JSON 与 `#dataclinic-replay-verifier` 脚本并在 Node `globalThis.crypto.subtle` 中执行，验证完整链通过且单字符篡改 `command` / `previousHash` / `seq` / `ok` 均检出 `CHAIN_BROKEN` 与准确 `firstBrokenSeq`；
  - 真实启动 `127.0.0.1:0` Local Studio 服务：验证非回环拦截、`/api/cases` 与 BM25 手册摘录、SSE 实时推送与 `?since=0` 补发、乐观锁成功与过期 `409 STALE_CASE_VERSION`、源文件变动触发 `409 SOURCE_HASH_DRIFT` 与 `STALE` 落盘、驳回一句话离线提炼规则 → 实时回测 → 入库 `canary` → 令牌校验与防重放晋升 `enforced`，以及 `/api/export-replay` 导出脱敏 `replay.html` 的端到端 WebCrypto 验真。
- 本次未改动 `src/cli.ts`、`src/engine.ts` 及既有 `src/contracts/*`，Studio CLI 子命令入口留待后续集成波次统一接线。
