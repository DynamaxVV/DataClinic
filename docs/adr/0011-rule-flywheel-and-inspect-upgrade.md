# ADR-0011：五类封闭规则回测飞轮与 Inspect 探针/单 Agent 升级

状态：已实现（独立模块 `src/inspect/` 与 `src/rules/`；旧 `src/strategies/` 与 `src/engine.ts` 接入留待后续集成波次）

## 决策

### 1. 确定性探针修复与规则消费（`src/inspect/probes.ts`）

- **全空列与全伪空值列 Bug 彻底修复**：对非空表（`rowCount > 0`），逐列在只读 SQLite 快照上以 `COUNT(*) WHERE col IS NOT NULL AND TRIM(col) <> ''` 实测有效非空数，消除仅看 `inferredType === "empty"` 带来的漏报，也不再把含真实数据的 `Unnamed_*` 错归为可自动删空列（拆分为 `nonai-unnamed-cols` 并标为 `hold_for_human`）。当某列全部非空值均命中当前生效伪空值集时，直接标记为 `nonai-all-sentinel-empty-col`（路由至 `DropRedundantColumns`），避免转 `NULL` 后在洁净视图残留全空列；0 行空表禁止误报空列。
- **全行精确重复与同键属性冲突分离**：`nonai-exact-dup-rows` 用单次扫描窗口函数 `COUNT(*) OVER (PARTITION BY <all business cols>)` 识别全业务列完全重复记录；`nonai-dup-pk-<col>` 通过 `COUNT(DISTINCT json_array(<other cols>)) > 1` 仅捕获同业务键但属性不一致的冲突行或空键值行，不与全行重复混淆。
- **补齐高频实战探针**：新增科学计数法溢出检测 `nonai-sci-notation-<col>`；将时间倒挂探针扩展为支持 `YYYY-MM-DD`、`YYYY/MM/DD`、`YYYY.MM.DD`、`YYYYMMDD` 四格式归一及 `发证/签发 ↔ 有效期/到期`、`公示开始 ↔ 公示截止` 列对；新增单列混指标探针 `nonai-metric-mix-<valCol>`。
- **规则消费边界**：仅消费 `enabled === true` 且 `stage === "enforced"`（或显式 `includeCanary: true` 时的 `canary`）的规则；`draft`、`backtested`、`archived` 绝不生效。五类规则全部闭环接入：`sentinel_override` 增删有效伪空值集（同步作用于全伪空列与部分伪空值检测）、`numeric_guard` 以数值格式门控避免 SQLite `CAST(text AS REAL)=0` 误判并精准拦截 0/越界/科学计数法、`conflict_routing_policy` 覆盖病灶路由策略、`column_privacy_policy` 与 `metric_mix_guard` 通过 `policyOverlays` 透出并按需触发受保护混指标提示。

### 2. 单 Agent 诊断出域闸门与选择器回算（`src/inspect/agent-scan.ts`）

- 支持注入 `outboundGate` 校验钩子，默认提供基于 `src/redaction.ts` 的同步 Fail-Closed 实现 `defaultOutboundGate`：在调用模型前扫描序列化后的出域载荷，一旦发现未脱敏手机号、身份证号、邮箱或检测器异常，立即返回 `OUTBOUND_BLOCKED` 阻断调用；放行时可选原子落盘 `outbound_payload.json`（含 `payload_sha256`）。
- 严格遵守模型只提交只读 SQL 选择器的契约：`createSelectorOnlyAgentTools` 中的 `submit_finding` 拒绝手工 `rowIds`、空 SQL 及 0 行选择器，所有 `affectedCount` 与 `matchedIds` 由 `ws.verifyDraft` 在只读 SQLite 快照上回算。调用前强制经 `assertCompliantLlmConfig` 校验境内/本地端点与模型白名单。

### 3. 五类封闭规则契约、存储与回测飞轮（`src/rules/`）

- **强校验与指纹（`schema.ts`）**：严格基于 `src/contracts/rule.ts` 的 `ClinicRuleSchema` 校验五类原语（`sentinel_override`、`numeric_guard`、`column_privacy_policy`、`conflict_routing_policy`、`metric_mix_guard`），拒绝任何自由 SQL 片段、额外字段、矛盾伪空词或非法数值区间；提供与时间戳/阶段无关的 `ruleFingerprint` 与规则集摘要 `computeRulesetSha256`。
- **域级持久化与生命周期门禁（`store.ts`）**：`clinic.rules.json` 使用文件锁 + 临时文件 `fsync` + 同目录 `rename` 原子写入，维护递增 `version` 与 `rules_sha256` 完整性校验（落盘篡改抛出 `CHAIN_BROKEN`）；`golden_regression.jsonl` 以 `0o600` 只追加写入并兼容读取既有裁决记录。规则阶段严格执行 `draft -> backtested -> canary -> enforced -> archived` 白名单：禁止跳过回测直接进入灰度或强制；存在历史矛盾（`contradictions > 0`）进入 `canary` 时需显式 `force`（接入 `CapabilityAuthority` 时校验一次性 `force_commit` 令牌）；`canary -> enforced` 必须通过一次性 `enforce_rule` 能力令牌或 `human-operator` 显式确认，防重放。
- **双通道规则提炼（`distill.ts`）**：默认 `--mode offline` 走零网络确定性模板提炼，覆盖全部 5 类规则草案；联网模式（`redacted` / `local-llm`）强制经过 `assertCompliantLlmConfig` + 零原始行出域载荷 + `outboundGate` 校验后调用境内 OpenAI 兼容 `fetch`，返回结果强制钉死 `stage: "draft"` 并经 `validateClinicRule` 校验，自由 SQL 响应一律拒收。
- **确定性回测器（`backtest.ts`）**：在当前只读 SQLite 快照上无副作用对比注入草案前后的探针结果，回算 `addedHitRows`、`eliminatedFalsePositiveRows`、`deltaRows` 与真实行样本 Diff；逐条比对 `golden_regression.jsonl` 输出 `passed / failed / contradictions` 及矛盾明细。

## 验证与边界

- `tests/rules-flywheel.test.ts` 覆盖全空列/全伪空列/非空 `Unnamed_*` 回归、全行重复与主键冲突分离、五类规则消费、单 Agent 出域 Fail-Closed 与 SQL 选择器回算、规则阶段与能力令牌门禁、历史裁决矛盾检出，以及三个新增合成黄金场景：
  - `golden/cases/GC-001-disguised-xls/`（OLE2 魔数伪装 `.csv` 拦截）
  - `golden/cases/GC-002-gb18030/`（真实 GB18030 字节编码中文表解码与探针通过）
  - `golden/cases/GC-007-rule-flywheel-01-02/`（分片 01 离线提炼 `sentinel_override` + `numeric_guard` → 回测入库 → 令牌晋升强制 → 分片 02 零人工零模型自动消除误报并精准拦截异常行）。
- 本次新增模块尚未替换 `src/strategies/non-ai.ts`、`src/strategies/single-agent.ts` 及 `src/engine.ts` 中的既有调用入口，后续集成波次按需接线。
