# ADR-0013：Local Studio 零依赖 HTTP+SSE 审查台与单文件离线 replay.html

状态：已实现（`src/surfaces/studio/`、`src/replay/`、`tests/studio-replay.test.ts`）

## 决策

### 1. Local Studio 零依赖伴生审查台（`src/surfaces/studio/`）

- **零外部运行时依赖与回环/反重绑定/CSRF 防护**：
  - `startStudioServer` 仅依赖 Node 内置 `node:http`，默认绑定 `127.0.0.1:0`（支持 IPv6 `::1`，路径解析统一基于固定合法基址避免 `new URL` 崩溃；未显式传 `allowNonLoopback: true` 时拒绝监听非回环地址并返回 `CAPABILITY_REQUIRED`）。
  - 请求入口先严格校验 `Host` 头（hostname 须属于 `{127.0.0.1, localhost, [::1]}` 且端口匹配实际监听端口），防 DNS Rebinding；所有 `POST` 写请求校验 `Origin`（若携带必须严格同源回环）；全部响应统一下发 `Cross-Origin-Resource-Policy: same-origin` 与 `X-Frame-Options: DENY`。
  - 启动时生成随机 32 字节一次性会话令牌 `sessionToken`，经安全 JSON 注入页面并在每次 `/api/*` 请求中以常量时间比对校验 `X-Studio-Token`（SSE `/api/events` 与导出下载支持 `?token=`，写接口强制使用请求头；缺失或错误返 `403`）。
  - `/api/state` 与 `/api/cases` 默认仅返回脱敏摘要（剥离原始 `evidence` 与 `conflictSamples` 并对展示字段脱敏）；原始 `evidence` 仅通过鉴权后的 `GET /api/cases/:caseId/evidence` 按需读取，缩小暴露面。
- **统一走 `DataClinicEngine` 契约、状态机门禁与无共享状态并发安全**：
  - 所有核心写操作（`decide`、`distill`、`backtest`、`commit_rule`）及 `get_case_evidence` 均以固定身份 `human-operator` 经 `engine.execute()` 执行，复用 `CaseStore` 与 `RuleStore`：
    - `decide`、`distill` 与 `commit_rule` 实时在服务端重算 `actualSourceSha256` 并校验 `caseVersion`，版本过期返 `409 STALE_CASE_VERSION`，源文件改动或被删除（`!fs.existsSync(sourcePath)`）直接 Fail-Closed 返 `409 SOURCE_HASH_DRIFT` 并将未终结案卷置为 `STALE`；
    - `distill` 不再使用模块级可变状态，列提示在 handler 内按 `caseId` 无状态确定性推导；写入规则草案前强制校验 `c.status === "REJECTED"`、源哈希、语义指纹去重并先原子流转案卷至 `RULE_DRAFTED`，避免并发串扰或孤儿草案；
    - `backtest` 未挂载真实只读 `Workspace` 时直接 Fail-Closed 抛 `ILLEGAL_TRANSITION`，禁止返回全 0 摘要伪造推进至 `backtested`；
    - 高风险操作（`allow_expose`、存在历史矛盾时的 `force_commit`、`canary -> enforced` 晋升）由 Studio 会话级 `CapabilityAuthority` 签发一次性 `DC1.*` 令牌并由 `DataClinicEngine` 单次消费与记录 `jti`（`RuleStore` 不重复挂接同一 `authority`，避免二次消费）。
- **SSE 实时广播与单页克制界面**：
  - `GET /api/events` 维护最近 500 条事件环形缓存并支持 `?since=` / `Last-Event-ID` 补发；`writeSse` 与心跳写入包裹 `try/catch` 并监听 `res.on("error")`，断流即销毁清理。
  - `renderStudioHtml` 零外链、严格 CSP、动态文本全量使用 `textContent`/`createElement`（禁用 `innerHTML`），支持暗/亮主题、1280px/390px 无横向滚动，以及 `A` / `Q` / `R` 快捷键（忽略 `ev.repeat` 且 `R` 遵循当前案卷可驳回状态判定）；配置 `runbooksDir` 时通过 `searchRunbooks` 附带只读 BM25 手册摘录，仅作展示不参与自动判定。

### 2. 单文件离线回放页生成器（`src/replay/`）

- **出域前隐私脱敏、自由文本覆盖与无 NER 透明提示（`builder.ts`）**：
  - `buildReplayPayload` 通过 `src/privacy/` 分层检测器（`PrivacyChain` + `KnownValues` + HMAC `pseudonym`）两遍扫描并替换 `cases` 与 `excludedColumns` 中的明文 PII，自由文本正则 `FREE_TEXT_COL_RE` 覆盖 `备注/说明/理由/标题/title/reason/rationale/excerpt/text/detail/note` 等 UI 与证据字段，随后经逐字段与整串 JSON 双重复检；检测失败或残留 PII 时 Fail-Closed 抛出 `OUTBOUND_BLOCKED`。
  - 支持 `nerBackend` 与 `requireNer?: boolean`（当 `requireNer: true` 且未提供本地 NER 后端时直接抛出 `OUTBOUND_BLOCKED`）；未启用本地 NER 时在返回值 `nerEnabled: false` 与 `privacyWarnings` 中显式提示：结构化敏感信息与已知值已脱敏，但自由文本中未标注的人名或地址仍可能残留，外发前需人工抽检。
  - 不可变 `auditChain` 原样按 `src/engine.ts:42-43` 公式（`ZERO = '0'.repeat(64)`、`sha256(canonicalJson(omit(entry, 'entryHash')))`）校验连续性与摘要，同时强制拒绝空链（`entries.length === 0` 抛 `CHAIN_BROKEN`）；最终载荷严格通过 `Value.Check(ReplaySchema, payload)`。
- **零外链自包含 HTML、导出锚点与 WebCrypto 现场验真（`template.ts`）**：
  - `renderReplayHtml` 输出单文件 `replay.html`，设置 `default-src 'none'` 级别 CSP 且零外链；
  - 保持内嵌 JSON 严格符合 `ReplaySchema`，经 `<`/`>`/`&`/`\u2028`/`\u2029` 转义后嵌入 `<script id="dataclinic-replay-data" type="application/json" data-entry-count="..." data-head-hash="...">` 并附带导出锚点属性；
  - 内置无 DOM 依赖的 ES2020 脚本 `<script id="dataclinic-replay-verifier">`，页面加载即用浏览器 `crypto.subtle.digest('SHA-256', ...)` 重算整条链并核对 `entries.length === Number(dataset.entryCount)` 与 `headHash === dataset.headHash`：通过显示绿色「哈希链已离线验真」及链头摘要，任意修改、空链或尾部截断均标红 `CHAIN_BROKEN` 并指出首个断链 `seq`。
  - **验真边界说明**：单文件内嵌锚点用于断网状态下检出**未重算整条哈希链的就地篡改与尾截断**；若需防范攻击者同时改写整条链与锚点，需将导出 `headHash` 锚定到外部只追加存证系统。

## 验证与边界

- `tests/studio-replay.test.ts` 覆盖：
  - PII 脱敏、`FREE_TEXT_COL_RE`（`title`/`reason`）在注入本地 NER 后端下的自由文本人名脱敏、`requireNer: true` 缺后端 `OUTBOUND_BLOCKED`、无 NER 时 `privacyWarnings` 提示、空链 `CHAIN_BROKEN`、XSS `</script><!--` 转义、`ReplaySchema` 校验，以及从 `replay.html` 提取内嵌脚本在 Node `globalThis.crypto.subtle` 中实跑正常验真、单字符篡改与**尾部删除 1 条记录触发 `CHAIN_BROKEN`**；
  - 真实启动 `127.0.0.1:0` 与 `::1:0` Local Studio 服务：验证 DNS Rebinding（伪造 `Host: evil.example`）`403`、跨站 `Origin` `POST` `403`、缺失/错误 `X-Studio-Token` `403`、`CORP: same-origin` 响应头、`/api/state` 与 `/api/cases` 脱敏摘要不含原始 `evidence`/明文 PII、`/api/cases/:caseId/evidence` 按需读取与 BM25 手册摘录、非法 `%ZZ` 路径编码/畸形 JSON/超 1 MiB 请求体返回 `400`、乐观锁 `409 STALE_CASE_VERSION`、源文件修改及删除均报 `409 SOURCE_HASH_DRIFT`、并发 `distill` 无串扰与非 `REJECTED` 拒收且零孤儿草案、无 `ws` 回测 Fail-Closed 保持 `draft`、令牌晋升 `enforced` 及 `/api/export-replay` 端到端离线验真。
- 本次未改动 `src/cli.ts`、`src/engine.ts` 及既有 `src/contracts/*`。
