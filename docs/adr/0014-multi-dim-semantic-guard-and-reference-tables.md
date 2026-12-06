# ADR-0014：多维混指标不可加语义守卫、增强单 Agent 语义排查与方案一多表参照联动

- 状态：已采纳（2026-12-06）
- 关联：`src/query-gate/semantic.ts`、`src/inspect/probes.ts`、`src/gate/duckdb-compiler.ts`、`src/inspect/agent-scan.ts`、`src/inspect/cross-table.ts`、`src/ingest/*`、`src/state-machine.ts`、`src/surfaces/cli.ts`、`src/surfaces/studio/*`

## 背景

1. **多维混指标与不可加口径**：统计表往往同时按指标、分组项、计量单位、属性等多个正交维度决定数值含义，且每个维度常伴随 `<stem>代码 -> <stem>名称` 配对。此前语义层仅固定单维度与单名称列，既放任 `%`、`元/平方米`、`累计值`、`上期=100`、`同比增长` 等不可加口径执行 `SUM`/`TOTAL`，又在 `free-text.ts` 将含括号的受控枚举列（如 `指标名称`、`地区名称`、`分组项名称`）误标为自由文本列而禁作中文筛选或按代码列筛选。
2. **语义冲突 vs 离线硬编码边界**：部分异常体现为跨列语义矛盾（如指数系列 `属性='上期=100'` 却标为物理单价 `'元/平方米'`）。若为特定字面组合编写离线硬编码探针，极易误伤正常指标，违背 `DECISIONS.md` 第 9 条保守自动化边界。
3. **跨表关联场景**：黑名单与修复台账、主表与同构分片表、主表与外键主档之间存在跨表重复、外键断链和状态矛盾，需在保持单表可信闸门独立编译契约的前提下接入多表只读联查。

## 决策

### 1. 多维混指标等价组、函数依赖剪枝与不可加守卫

- **契约与规则飞轮**：`metric_mix_guard`（`src/contracts/rule.ts`、`src/rules/*`）新增可选 `dimensionColumns`，支持多维规则指纹计算、冲突重叠判定以及离线/联网规则提炼与回测。
- **探针与等价组自动推导（`src/inspect/probes.ts`、`src/gate/duckdb-compiler.ts`）**：
  - 采集全部正交低基数粒度维度并保持原有 `findings[].columns` 口径（`columns[0]` 为主维度、`columns[1]` 为数值列）；
  - 自动检测 `<stem>代码 -> <stem>名称` 的 1:1 或函数依赖关系并合并为 `DimensionSpec = string | string[]` 等价组；
  - 对被更高优先级粒度组函数依赖决定的冗余维度（如 `报表名称`）自动剪枝；
  - 自动识别 `%`、`元/平方米`、`累计值`、`上期=100`、`同比增长`、`人均` 等不可加口径及对应代码映射写入 `nonAdditive` 与 `equivalentValues`。
- **AST 语义闸门强制执行（`src/query-gate/semantic.ts`）**：
  - 按等价组校验 `GROUP BY`、窗口 `PARTITION BY` 与 `WHERE` 过滤，允许按等价代码列或名称列满足维度约束；
  - 对命中的 `nonAdditive` 规则，在普通聚合、`WINDOW_AGGREGATE`（`SUM(...) OVER (...)`）与结构化 `{ metric, filters }` 查询中，只要未把所有 `nonAdditive` 维度收紧到合法加和值或排除全量不可加值，即以 `QUERY_REJECTED`（`metric_mix_guard`）阻断 `SUM`/`TOTAL`，同时放行 `AVG`/`MIN`/`MAX`；`metric_mix_guard` 不对无规则覆盖的场景生成自动隔离操作。

### 2. 离线零特判与增强 `--ai` 语义/跨表审计

- 不为「`元/平方米` + `上期=100`」等跨列语义矛盾增加离线确定性特判探针；
- 在 `src/inspect/agent-scan.ts` 的 `systemPrompt` 中纳入四类语义排查策略（单位/属性/报表/量级冲突、分项与总计重复计入、跨列业务/算术矛盾、针对已挂载 `ref_*` 表的跨表 `JOIN` 一致性），所有 `--ai` / `redacted` 发现统一路由 `hold_for_human`；
- 收紧 `assertSelectorProjectsPrimaryKey`：强制外层 `FROM` 直接查询 `dataset` 并绑定其真实表别名，拒绝 `FROM ref_1` 或投影 `ref_1._row_id` 等跨表伪造主键；
- 挂载的 `ref_*` 表同步运行列名、值驱动短 PII 与自动自由文本检测并写入 `PrivacyChain`，阻断 `query_sql` 投影参照表敏感列，出域摘要经脱敏和残余 PII 检查后方可外发。

### 3. 方案一多表支持（主表 + 最多 10 张只读参照表）

- **工作区与 SQLite 防护（`src/ingest/`）**：支持通过 `mountReferenceTable(alias, filePath, options?)` 挂载最多 10 张 `.csv`/`.tsv`/`.jsonl`/`.xlsx`/`.parquet` 只读参照表（`ref_1..ref_10`），跳过 `_malformed_rows` 并为主键及键类列自动建索引；`sqlite-worker` 的执行计划护栏扩展至拒绝 `dataset` 与 `ref_*` 之间在大表上的无索引笛卡尔扫描。
- **跨表关系发现与保守探针（`src/inspect/cross-table.ts`、`src/state-machine.ts`）**：
  - 区分 `homogeneous_shard`、`foreign_key_candidate`、`shared_entity_key`、`domain_companion` 四类关系；在多候选连接键覆盖率相近时，使结构化代码/编号键（`STRICT_CODE_KEY_RE`）优先于自由文本实体名称键；
  - 新增 3 类跨表探针：同构分片精确重复（X1）、高唯一度外键断链（X2）与二元状态跨表矛盾（X3），全部默认 `routingGate = "hold_for_human"`；
  - `buildGateCaseFiles` 在生成 `QuarantineRows` 时对 `nonai-xtab-*`、`ref_*` 或 CTE 选择器提前物化 `{ type: "ids" }` 行号集合，确保脱离参照表单独执行 `SAVEPOINT` 试算和 DuckDB 编译、验真闭环无误。
- **CLI、报告与 Studio 全端接通（`src/surfaces/cli.ts`、`src/reporter.ts`、`src/surfaces/studio/`）**：
  - CLI `diagnose` / `gate` / `studio` 支持 `--ref` 与多余位置参数自动转为 `--ref`；Markdown 报告新增 `## 关联参照表与跨表拓扑` 小节；
  - Studio 支持 `POST /api/sources/upload`（`role: "reference"` + `runId`）、`POST /api/session/open`（`referenceFiles` / `referencePaths` 与防误复用校验）、`openExistingRunIntoSession` 挂载恢复、脱敏且无本机绝对路径的 `GET /api/state`（`referenceTables` / `crossTableRelations`）以及多选拖拽与参照表路径输入交互。

## 验证摘要

- `tests/query-gate.test.ts`（13/13）：覆盖多维等价组、`nonAdditive` + `equivalentValues` 代码映射、`WINDOW_AGGREGATE`、`IN`/`NOT IN`/`<>` 与 `{ metric, filters }` 拦截和放行对照。
- `tests/multi-dim-and-xtab.test.ts`（6/6）：覆盖函数依赖剪枝正反例、离线零特判、增强 `runAgentScan` 参照表 PII 阻断/选择器拦截/`JOIN` 回算、多格式挂载、X1/X2/X3 探针与独立编译、CLI `--ref`、Studio API/HTML、受控低基数枚举自由文本豁免（兼防低基数真实隐私泄露）及第 15–17 位 `'E'` 长编码科学计数法排除。
- 真实开放表端到端核验：
  - 省级《统计指标数据信息（对内）》（7,086 × 20）：自动收敛为 4 组等价维度并剪枝 `报表名称`，受控枚举列（`指标名称`/`分组项名称`/`地区名称`/`报表名称`）零自由文本误杀，支持直接使用 `WHERE "地区名称" = '杭州市' GROUP BY "指标名称", ... AVG(CAST("指标值" AS DOUBLE))` 查询与按代码列查询并严格拦截不可加 `SUM`；`npm run verify` 通过。
  - 《省生态环境严重失信名单信息》（303 行）+《修复记录信息》（296 行）：优先锁定 `统一信用代码 ↔ 统一社会信用代码`，检出精确 43 行 `nonai-xtab-status-conflict-ref_1`（`hold_for_human`），独立编译与 `npm run verify` 通过。
