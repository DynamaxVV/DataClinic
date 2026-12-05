# ADR-0011：五类封闭规则回测飞轮与 Inspect 探针/单 Agent 升级

状态：已实现（独立模块 `src/inspect/` 与 `src/rules/`；旧 `src/strategies/` 与 `src/engine.ts` 接入留待后续集成波次）

## 决策

### 1. 确定性探针修复与规则消费（`src/inspect/probes.ts`）

- **全空列与全伪空值列 Bug 彻底修复**：对非空表（`rowCount > 0`），逐列在只读 SQLite 快照上以 `COUNT(*) WHERE col IS NOT NULL AND TRIM(col, ' ' || char(9) || char(10) || char(13)) <> ''` 实测有效非空数，消除仅看 `inferredType === "empty"` 及默认 `TRIM` 不去制表符/换行的漏报，也不再把含真实数据的 `Unnamed_*` 错归为可自动删空列（拆分为 `nonai-unnamed-cols` 并标为 `hold_for_human`）。当某列全部非空值均命中当前生效伪空值集时，直接标记为 `nonai-all-sentinel-empty-col`（路由至 `DropRedundantColumns`）；0 行空表禁止误报空列；CDC 技术列检测排除 `profile.primaryKey` 与 `_row_id`。
- **全行精确重复与同键属性冲突分离**：`nonai-exact-dup-rows` 用单次扫描窗口函数 `COUNT(*) OVER (PARTITION BY <all business cols>)` 识别全业务列完全重复记录；`nonai-dup-pk-<col>` 通过 `COUNT(DISTINCT json_array(<other cols>)) > 1` 仅捕获同业务键但属性不一致的冲突行或空键值行。
- **补齐高频实战探针**：新增科学计数法溢出检测 `nonai-sci-notation-<col>`；时间倒挂探针以 `substr` 拼接支持 `YYYY-MM-DD`、`YYYY/MM/DD`、`YYYY.MM.DD`、`YYYYMMDD` 四格式归一（避开只读 SQLite 禁用的 `REPLACE` 关键字）及 `发证/签发 ↔ 有效期/到期`、`公示开始 ↔ 公示截止` 列对；新增单列混指标探针 `nonai-metric-mix-<valCol>`（优先显式指标值列及紧邻维度列，排除编号/日期列）。
- **四值冲突路由与五类规则闭环**：仅消费 `enabled === true` 且 `stage === "enforced"`（或显式 `includeCanary: true` 时的 `canary`）的规则。`conflict_routing_policy` 严格区分四值路由：`skip` 将命中病灶移出活跃 `findings` 并记入 `skippedFindings`（绝不折叠为 `auto_recommend`），`deduplicate_exact` 携带 `recommendedOp: "DeduplicateExactRows"` 与 `route:deduplicate_exact`，`quarantine` 携带 `recommendedOp: "QuarantineRows"`，`hold_for_human` 保持人工复核。

### 2. 单 Agent 诊断出域闸门、SQL 防逃逸与主键钉死（`src/inspect/agent-scan.ts`）

- **出域隐私与端点一致性**：支持注入 `outboundGate` 校验钩子，默认提供基于 `src/redaction.ts` 的同步 Fail-Closed 实现 `defaultOutboundGate`；将 `column_privacy_policy` 中的 `force_exclude` 与 `pseudonymize` 均纳入出域脱敏集合（防止 `topValues`/`sampleRows` 裸传明文），`allow_expose` 显式剔除并在 `outbound_payload.json` 中以 `allowed_exposed_columns` 留痕；当默认传输层与 `options.endpoint` 不一致时直接 Fail-Closed 抛出 `OUTBOUND_BLOCKED`，确保审计端点与实际传输端点完全一致。
- **防 UNION/CTE 脱敏绕过**：`sample_rows` 的 `whereSql` 经词法与括号深度校验，严格拒绝任何 `UNION`/`INTERSECT`/`EXCEPT`/`SELECT`/子查询/`;`/`--`/`/*` 与括号逃逸；`query_sql` 在存在敏感列时同步拦截直接投影、复合查询、CTE 列重命名列表及嵌套 `SELECT *`。
- **SQL 选择器主键钉死与返回脱敏**：`submit_finding` 仅接受未起别名的 `profile.primaryKey`（或 `_row_id`）单列只读 SQL 选择器，拒绝 `SELECT 联系电话 AS id` 等借 `"id"` 回退或伪装列名的查询；受影响行数由 `ws.verifyDraft` 回算，返回 `details.sampleRows` 同样经 `redactRows` 脱敏。

### 3. 五类封闭规则契约、防篡改存储与按源回测飞轮（`src/rules/`）

- **强校验与语义指纹（`schema.ts`）**：严格基于 `ClinicRuleSchema` 校验五类原语，拒绝自由 SQL、额外字段、矛盾伪空词与非法数值区间；提供 `ruleFingerprint` 与 `computeRulesetSha256`。
- **域级持久化、指纹去重与双账本防篡改（`store.ts`）**：`clinic.rules.json` 文件锁 + `fsync` 原子落盘并校验 `rules_sha256`；`addDraft` 按 `ruleFingerprint` 拒收重复同义非归档规则。`golden_regression.jsonl` 以严格 TypeBox Schema 校验（禁止未知/缺省 `decision` 静默回落为 `approved`），并为每条记录维护 `seq` + `prevHash` + `entryHash` 哈希链，篡改或破坏结构均 Fail-Closed。规则流转严格执行 `draft -> backtested -> canary -> enforced -> archived`：存在历史矛盾进 `canary` 时，有 `CapabilityAuthority` 须消耗一次性 `force_commit` 令牌，无 `authority` 时与 `canary -> enforced` 保持一致要求 `actor: "human-operator" && confirmed: true`。
- **双通道规则提炼（`distill.ts`）**：默认 `--mode offline` 零网络模板提炼覆盖全部 5 类规则；联网路径先校验非空 `rationale`、境内端点/模型白名单与零原始行 `outboundGate`，为 `fetch` 配置 `AbortController` 超时，并将模型返回结果强制钉死 `stage: "draft"` 后经 `validateClinicRule` 校验。
- **按源限定确定性回测（`backtest.ts`）**：在只读 SQLite 快照上回算新增命中、消除误报与样本 Diff；`golden_regression.jsonl` 矛盾比对默认按当前 `sourceSha256`（或 `datasetKey`）限定范围，避免同目录无关表的同名列污染矛盾率，并支持显式 `regressionScope: "all"` 跨分片回归。

## 验证与边界

- `tests/rules-flywheel.test.ts` 覆盖全空列/全伪空列/非空 `Unnamed_*`/CDC 排除主键回归、四值 `conflict_routing_policy`、单 Agent `sample_rows`/`query_sql` 防逃逸与主键钉死、`pseudonymize`/`allow_expose` 出域策略与端点一致性、规则指纹去重、无 `authority` `force` 门禁、`golden_regression.jsonl` TypeBox 强校验与哈希链防篡改、按源限定回测与 `AbortController` 超时，以及三个完全人工合成的黄金场景：
  - `golden/cases/GC-001-disguised-xls/`（OLE2 魔数伪装 `.csv` 拦截）
  - `golden/cases/GC-002-gb18030/`（通用占位名称的真实 GB18030 字节编码中文表）
  - `golden/cases/GC-007-rule-flywheel-01-02/`（分片 01 离线提炼 → 回测入库 → 令牌晋升强制 → 分片 02 零人工零模型自动拦截并经 `compileVerifiedDuckDbGate` 实测 `quarantine_conflicts`、行守恒 `6 == 3 + 3` 与敏感列物理剥离）。
- 本次新增模块尚未替换 `src/strategies/non-ai.ts`、`src/strategies/single-agent.ts` 及 `src/engine.ts` 既有入口，后续集成波次按需接线。
