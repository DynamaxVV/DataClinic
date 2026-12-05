# ADR-0012：统一哈希链、独立只读验真与离线导出校验

状态：已实现（`src/audit/`、`src/gate/hash-chain.ts`、`src/gate/receipt.ts`、`src/verify/`；S6）

## 背景

S6 之前的 `audit_lineage_log` 只是普通追加表，`gate_summary` 与 MCP 元数据均由编译器自报，无法证明编译后没有单行审计记录被静默修改。RevGuard ADR-0002 要求“编译与验真分离”：验真方只能打开只读数据库，自行重算哈希链与守恒量，不采信编译器的成功声明。同时 `replay.html` 与 `dataclinic verify-export` 必须能在没有 DuckDB 的断网环境复核导出文件。

## 决策

### 1. 统一审计链契约（`src/audit/`）

- `dataclinic.audit-chain/v1` 直接复用 `AuditEntrySchema`，哈希公式与 `src/engine.ts` 完全一致：
  - `seq = index + 1`；
  - `previousHash = 前一条 entryHash`，首条为 `'0'.repeat(64)`；
  - `entryHash = sha256(canonicalJson(omit(entry, 'entryHash')))`。
- 提供 `AuditChainBuilder`、`appendAuditEntry`、`verifyAuditChain`、`verifyAuditEntries` 与 `exportAuditChain`，供回放导出、测试夹具和离线校验共用。
- 任何 schema 不合法、序号跳号、前序哈希断裂或 entryHash 不一致均抛 `CHAIN_BROKEN`。

### 2. DuckDB 闸门内嵌哈希链与凭单（`src/gate/`）

- `audit_lineage_log` 保留既有业务列（`seq_id`、`occurred_at`、`stage`、`actor`、`source_sha256`、`action_op`、`affected_rows`、`detail_json`），新增：
  - `seq`（与 `seq_id` 同值，供链式重算使用）；
  - `occurred_at_iso`（精确 ISO 文本，避免 TIMESTAMP 序列化歧义）；
  - `prev_hash`、`entry_hash`。
- 链式公式（与 `src/verify/verifier.ts` 独立实现逐字节一致）：
  `sha256([prev_hash, seq, occurred_at_iso, stage, actor, source_sha256, action_op, affected_rows, detail_json].join('|'))`；
  首条 `prev_hash = "GENESIS"`。
- `_gate_metadata` 新增 `chain_head_hash`、`rules_sha256`、`deduplicated_rows` 显式列；同一摘要也写入 `meta_json`，使 MCP `data_gate_meta` 能原样透出。
- 编译后同目录生成 `gate_receipt.json`：包含 `chain_head_hash`、`source_sha256`、`rules_sha256`、守恒四元组 `{raw, clean, quarantined, deduplicated}`、敏感/冗余剥离列、`verified_at`、`audit_entry_count` 与制单/复核信息。
- 行守恒升级为 `raw === clean + quarantined + deduplicated`；当前未启用 `DeduplicateExactRows` 时 `deduplicated = 0`，既有 GC-007 断言保持通过。

### 3. 物理隔离的独立验真（`src/verify/`）

- `src/verify/*` 严禁 import `src/gate/*`（包括 type-only import），由 `tests/gate-verify.test.ts` 做静态源码断言。
- `verifier.ts`：
  - 仅以 DuckDB `READ_ONLY` 打开 `verified_gate.duckdb`；
  - 逐条重算 `audit_lineage_log` 的 seq 连续性、`prev_hash` 与 `entry_hash`，并核对 `_gate_metadata.chain_head_hash`；
  - 实测 `raw_immutable_snapshot`、`clean_verified_view`、`quarantine_conflicts` 行数并核对 `deduplicated_rows`；
  - 确认 `clean_verified_view` 不含被标记的敏感列/冗余列，且不含任何隔离行；
  - 若提供 `gate_receipt.json`，逐字段比对链头、源哈希、规则哈希、守恒四元组与剥离列；任一不符抛 `CHAIN_BROKEN`，行数不平衡抛 `CONSERVATION_VIOLATED`。
- `verify-export.ts`：零 DuckDB 依赖，直接复用 `AuditChainSchema` / `ReplaySchema` 与 `canonicalJson` 重算整链，支持纯 `.json` 与从 `replay.html` 提取 `<script id="dataclinic-replay-data" type="application/json">` 内嵌数据；任何篡改抛 `CHAIN_BROKEN`。

### 4. 黄金总测（`golden/run.ts`）

- 新增 `npm run eval`，串起 `GC-001` 至 `GC-008` 与 `golden/adversarial/query-gate.yaml`，输出逐项状态表；任一失败以非零码退出。
- `GC-008-tamper` 使用完全合成的 3 行小表，验证编译后可独立验真，并对以下四类篡改逐一检出 `CHAIN_BROKEN`：
  1. 直接修改 `audit_lineage_log` 行；
  2. 修改 `gate_receipt.json` 的链头/规则锚点；
  3. 修改 `dataclinic.audit-chain/v1` 导出；
  4. 修改 `replay.html` 内嵌回放数据。

### 5. Round 1 跨家族审查加固

- **内容锚定**：`COMPILE_VIEW` 的 `detail_json` 现在同时写入 `rulesSha256`、三表行数、守恒四元组、剥离列、`cleanViewDdl`、`duckdb_views()` 规范化视图定义，以及 `raw_immutable_snapshot` / `clean_verified_view` / `quarantine_conflicts` 按 `_row_id` 排序流式计算的内容 SHA-256。验真方从已验真的链尾提取这些权威值，强制与 `_gate_metadata`、实测行数/内容哈希、`_source_sha256`、视图类型与定义、列剥离、隔离主键唯一性、洁净行来源做交叉核对。
- **链编码**：DuckDB 链从 `join("|")` 改为确定性 JSON 数组编码，并把 `rules_sha256` 与 `occurred_at` 一并纳入哈希；`occurred_at` 必须等于 `CAST(occurred_at_iso AS TIMESTAMP)`。
- **空链与伪造回放**：`dataclinic.audit-chain/v1` / `replay/v1` 必须至少 1 条记录；`replay.html` 只接受唯一一个属性精确匹配的 `id="dataclinic-replay-data" type="application/json"` 块，注释内伪块、`data-id` 诱饵、重复块一律 `CHAIN_BROKEN`。
- **外部访问锁**：独立验真打开 `.duckdb` 后立即执行 `SET enable_external_access = false` 与 `SET lock_configuration = true`，避免恶意视图在验真时读取本地文件；所有坏库/缺表/缺视图异常统一转为 `CHAIN_BROKEN`。
- **去重统计**：`deduplicated_rows` 不再由行数差值倒推；无显式去重算子统计时固定为 0，并在编译期断言 `raw == clean + quarantined + deduplicated`。
- **凭单全字段**：`gate_receipt.json` 的版本、时间、源文件、源哈希、规则哈希、出域哈希、链头、审计条数、守恒、剥离列、算子数、隐私档位与制单/复核信息全部对照审计链权威值核验。

## 安全边界

哈希链证明的是“编译后审计记录未被单行静默修改或断链”。它不能防止攻击者重算整库并重写链头；若需防整库重算，需把 `chain_head_hash` 锚定到外部只追加账本（数据交易所、机构日志服务或时间戳服务）。本模块定位为“本地防静默篡改 + 制单/复核分离”的确定性证据链，不宣称国标测评或监管保过。

## 验证

- `tests/gate-verify.test.ts`：静态隔离检查、正常编译+凭单验真、DuckDB 审计行篡改、凭单篡改、审计链导出篡改、`replay.html` 内嵌数据篡改，以及 `golden/run.ts` 全绿。
- `npm run eval`：GC-001..GC-008 与对抗查询集逐项通过。
