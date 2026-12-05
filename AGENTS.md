# DataClinic 项目说明（供协作 LLM 读取）

本文档供接入本仓库或参与讨论的 LLM 快速对齐项目目标、架构分工、代码现状与工程边界。跨项目分工见 [PROJECTS.md](PROJECTS.md)，全局编码约定见 `/Users/vv/Code/AGENTS.md`。

## 0. 工作目录、Git 仓库与关键文档索引（按需读取）

- **主工作文件夹**：`/Users/vv/Code/DataClinic`（所有代码开发、测试、文档沉淀与工程演示均在此目录下推进）
- **Git 远端仓库**：`https://github.com/DynamaxVV/DataClinic.git`（推送前先确认分支与版本号策略；严禁提交原始 PII 数据、`runs/`、`archive/` 及缓存文件）
- **关联只读目录**：`/Users/vv/Code/第五元素创新赛`（赛事原表与历史档案，**绝对只读**）；`/Users/vv/Code/Yamibo数据清理`（历史专项参考，不跨仓依赖）

以下文档**按任务需要选择性读取**，无需每轮全量加载：

| 路径 | 简要说明 | 何时读取 |
|---|---|---|
| [docs/README.md](docs/README.md) | 项目文档总入口 | 首次进入仓库或查找文档位置时 |
| [docs/DATASETS.md](docs/DATASETS.md) | **数据集区分与使用边界**（`data_hzdata` / `data_poster` / `data_extra` / `data` / `yamibo` / 合成样例的来源、规模、标靶表与口径避坑） | 挑选测试/演示数据、写数据来源说明、核对行数口径前**必读** |
| [docs/architecture/GOLDEN_SKELETON.md](docs/architecture/GOLDEN_SKELETON.md) | 目标骨架（统一契约、状态机、证明闸门、分层隐私、AST 查询闸门、黄金场景），与 DESIGN.md 冲突时以此为准 | 新建模块、改契约或判断"某能力是否已规划"时 |
| [docs/adr/README.md](docs/adr/README.md) | 只收已进代码的架构决策 | 引用"已实现"能力前核对；落地新能力后补 ADR |
| [docs/architecture/DESIGN.md](docs/architecture/DESIGN.md) | v0.3 重构主设计（L1–L4 四层内核、5 类封闭规则、回测飞轮、哈希链、Local Studio API） | 开发核心模块、调整目录或对齐接口契约时 |
| [docs/architecture/REFERENCE_AND_ENHANCEMENTS.md](docs/architecture/REFERENCE_AND_ENHANCEMENTS.md) | 外部借鉴与安全加固方案（Magpie 脱敏/消歧/HMAC 假名/Fail-Closed、DuckDB MCP 双重锁、灰度规则、竞品定位、AI 编码优先级） | 实现隐私脱敏、MCP 沙箱加固、排查优先序或准备竞品答辩时 |
| [docs/competition/KEY_TAKEAWAYS.md](docs/competition/KEY_TAKEAWAYS.md) | 开营赛制硬节点、60/40 评分结构、导师课安排与胡雷分享的公共数据/合规核心事实 | 对齐截止时间、校准合规口径、准备导师提问或路演内容时 |
| `docs/competition/transcripts/` | 开营与胡雷分享原始录音转写完整备份（两份 `.md`） | 仅在需要核对原话表述或具体细节时检索 |
| [docs/showcase/README.md](docs/showcase/README.md) | 路演 PPT、演示脚本、公共数据改进建议与提交文案预留位 | 制作路演交付物与提交材料时 |
| [demos/README.md](demos/README.md) | 工程演示预留区（`ai-failure-vs-mcp` / `rule-flywheel` / `tamper-verify` / `clinic-cases`） | 编写可复现对比演示脚本或整理现场数据门诊案例时 |
| [examples/README.md](examples/README.md) | 最小脱敏样例、规则模板与 MCP 接入配置片段预留区 | 编写开箱即用示例与客户端配置文档时 |
| [PROJECTS.md](PROJECTS.md) | DataClinic、Yamibo 数据清理与第五元素创新赛三项目分工与历史基线 | 需要核对跨项目边界或历史产物位置时 |

## 1. 项目解决什么问题

真实业务导出的 CSV / JSONL 表格直接交给下游 AI Agent 或分析流程使用时，通常存在三类问题：

1. **脏数据导致统计失真**：编码乱码（如 `GB18030`）、二进制伪装文件（`.xls` 改后缀为 `.csv`）、伪空值占位词（如“暂无信息”）、格式混写（如 `120` 与 `120.0`、`2` 与 `02`）、同记录起止时间倒挂，以及同一业务实体跨行属性矛盾（如同一停车场编号在不同记录中泊位数或坐标不一致）。下游模型直接聚合会算错结果。
2. **敏感字段直接出域**：表中常包含姓名、手机号、身份证号、邮箱等个人敏感信息（PII），整表发往外部模型或暴露给下游 Agent 会造成数据泄露。
3. **让大模型直接改表不可控**：由生成式模型直接重写 CSV 容易篡改数值、丢失记录且无法复现。

DataClinic 的定位是挡在原始表格与下游 AI 之间的**本地可信数据闸门（Local Trusted Data Gate）**：先在本地完成只读诊断、确定性修复试算与冲突隔离，再编译为屏蔽敏感列的只读 DuckDB 容器，通过受控 MCP 接口供下游 AI 查询。

## 2. 主干架构与四步流水线

主干流程按顺序分为四步：

1. **只读快照与确定性探查（`Profile & Non-AI Checks`）**
   - `src/csv-loader.ts` 校验文件头魔数（拦截 OLE2 `.xls`、ZIP/XLSX、PDF、HTML），按 UTF-8 严格解码并在失败时回退 `gb18030`，将语法损坏行隔离至 `_malformed_rows`，正常行写入只读 SQLite 快照 `dataset`。
   - `src/strategies/non-ai.ts` 用确定性规则扫描空列/`Unnamed_*` 列、裸露 CDC 同步列、重复标识列、伪空值、整型 `.0` 漂移、单位混写、同记录时间倒挂、小表占比求和偏离 100%。
   - `src/health-index.ts` 计算确定性健康度指标 `data_health_index`（0–100 分及 A–D 分级），支持结合 `--catalog` 核对标称行数与字段名差异。
2. **受限多视角 Agent 诊断与复核（可选，仅在 `--mode redacted | local-llm` 下启用）**
   - `src/strategies/single-agent.ts` 与 `src/strategies/ma-lenses.ts`（字段、拓扑、外部参考三视角）通过只读 SQL 工具排查确定性规则难以覆盖的跨行语义矛盾。
   - `src/strategies/with-critic.ts` 对候选病灶做独立复核（`PASS` / `NARROW` / `DOWNGRADE` / `REJECT`；超时未提交标为 `UNVERIFIED`），要求驳回或降级必须提供落在原命中集内的真实反例主键 ID。
3. **封闭算子沙盒试算与案卷状态机（`HITL Repair DSL & State Machine`）**
   - `src/dsl.ts` 仅允许四类封闭算子：`DropRedundantColumns`、`NormalizeColumnFormat`（去 `.0`、去首尾空白、伪空值转 `NULL`）、`MapDictionaryValue`、`QuarantineRows`。
   - 所有算子先在内存 SQLite `SAVEPOINT` 中试算，校验行级守恒（`原始行数 == 洁净行数 + 冲突隔离行数`）与主键不被修改，抽取单元格变更样本后回滚沙盒，不污染原快照。
   - `src/state-machine.ts` 将每条病灶封装为绑定源文件 `source_sha256` 的 `GateCaseFile`（文件哈希变化即触发 `SOURCE_HASH_DRIFT` 拒绝执行）：确定性格式与冗余列问题可自动推荐修复；跨行实体冲突、约束冲突与重复主键问题禁止猜测真值，强制路由至 `QuarantineRows` 隔离或留待人工通过 `--decisions` 裁决，人工裁决记录追加至 `golden_regression.jsonl`。
4. **DuckDB 四表编译与只读计量 MCP 供数（`Gate & Read-Only MCP`）**
   - `src/gate/duckdb-compiler.ts` 生成单文件 `verified_gate.duckdb`。
   - `src/mcp/read-only-server.ts` 与 `src/mcp/metering.ts` 以只读模式挂载该 DuckDB 文件，向外部 AI 客户端暴露受控查询工具并记录调用计量流水。

## 3. Agent 与确定性代码的职责边界

| 环节 | 执行主体 | 允许做的事 | 明确禁止的事 |
|---|---|---|---|
| 文件解析、编码回退、基础规则扫描 | 确定性代码 | 解析 CSV/JSONL、统计列分布、执行固定探针、计算 `data_health_index` | 调任何外部网络接口 |
| 复杂语义与跨行拓扑诊断 | 诊断 Agent + Critic Agent | 浏览脱敏后的列画像，调用只读 `query_sql` / `sample_rows` 及领域插件检索工具，提交定位 SQL 选择器（`SELECT <主键>`）和根因说明 | 直接修改数据库、读取被屏蔽的原始 PII 明文列、手写未经选择器回算的受影响行数 |
| 修复试算、冲突隔离、视图编译 | 确定性代码 + SQLite/DuckDB | 校验并执行四类封闭 `RepairOp`、隔离冲突行、用 `SELECT * EXCLUDE` 剥离敏感列 | 对跨行多值冲突自动猜测或覆盖业务真值 |
| 下游 AI 取数服务 | 只读 MCP Server | 仅执行针对安全视图的单条 `SELECT` / `WITH` 查询，截断返回行数并记录计量账本 | 执行写操作、直查原表 `raw_immutable_snapshot` 或调用 `read_csv` 等外部读文件函数 |

## 4. 插件机制体现在哪里

内核（`src/`）只面向通用二维表，行业知识与下游文书通过两类插件边界解耦：

1. **输入侧：领域诊断插件（`DiagnosticPlugin`，已实现接口与 `yamibo` 实例）**
   - 接口定义在 `src/types.ts`，通过 `--plugin <name>` 动态加载 `plugins/<name>/index.ts`。
   - 插件可在 `setup(ws)` 中挂载外部参考表或离线 SQLite 知识库、向 Agent 注册专属只读检索工具、注入领域提示词，并在 `runChecks(ws)` 中补充领域确定性检查。
   - 现有实例：`plugins/yamibo/index.ts`（挂载 42.5 万条 Bangumi 漫画离线索引 `bangumi_manga.sqlite` 与论坛噪声词表，注册 `lookup_manga_ref` 工具，配合 `plugins/yamibo/gold.jsonl` 100 题基准集做策略评测）。
2. **输出侧：合规与场景导出插件（`ExportAdapter`，规划中，尚未编写代码）**
   - 计划置于 `plugins/export-adapters/`，消费统一的诊断报告、案卷裁决清单与 DuckDB 闸门元数据，按需渲染特定业务文书（如杭州数据交易所“三证协同”预检单、数据资源入表凭单、律所合规尽调底稿、OPC 确权轻享单）。
   - 设计目的：保持底层 CLI / MCP 内核通用，不把地域性政务或财务模板硬编码进核心管线。

## 5. 最终输出物

执行 `npm run gate` 后，输出目录（如 `runs/parking-lot-gate/`）生成以下产物：

1. **`verified_gate.duckdb`（核心数据容器）**，内含四项契约对象及自包含元数据表 `_gate_metadata`：
   - `raw_immutable_snapshot`：绑定 `_source_sha256` 的原始只读备份表；
   - `quarantine_conflicts`：跨行冲突与存疑记录物理隔离表（另附不含原始行 JSON 的 `quarantine_summary_view`）；
   - `audit_lineage_log`：记录探查、脱敏、算子执行与视图编译全过程的血缘审计表；
   - `clean_verified_view`：采用 DuckDB 原生 `SELECT * EXCLUDE (...)` 物理剥离敏感 PII 列与已删冗余列、且剔除了 `quarantine_conflicts` 行后的洁净视图。
2. **`mcp_config.snippet.json` 与 stdio MCP 服务（`npm run mcp`）**：
   - 暴露 `inspect_gate_schema`、`query_verified_sql`、`list_quarantine_summary`、`get_metering_summary` 四个工具；
   - 强制 `READ_ONLY` 连接与单次最多返回 `50` 行（`MAX_ROWS = 50`），每次响应携带 `data_gate_meta`（健康度、洁净行数、已隔离冲突行数、已剥离敏感列）与 `metering_receipt`（调用 ID、扫描/返回行数、估算消耗与相比原表 CSV 节省的 Token 数，持久化于 `gate_metering.sqlite`）。
3. **`report.json` / `report.md`**：字段画像、病灶定位 SQL、实测命中行数与抽样记录。
4. **`cases_manifest.json` 与 `gate_summary.json` / `gate_summary.md`**：绑定 `source_sha256` 的案卷裁决清单、`SAVEPOINT` 试算样本 Diff 与受控视图 DDL。

## 6. 当前代码状态：已实现 vs 待补齐

协作修改前请严格区分现状与计划，勿将未实现项当作现成功能引用：

- **已实现并通过单测**：
  - CSV/JSONL 流式快照、二进制魔数拦截、`gb18030` 自动回退、`_malformed_rows` 旁路隔离、大表笛卡尔自连接拦截（`src/csv-loader.ts`、`src/sqlite-worker.ts`、`src/workspace.ts`）；
  - `non-ai`、`single`、`lenses`、`withCritic` 策略与黄金集评测器 `bench`（`src/strategies/`、`src/bench.ts`）；
  - 境内/本地模型端点白名单校验与敏感列/行内 PII 脱敏拦截（`src/llm.ts`、`src/redaction.ts`）；
  - `data_health_index` 计算、封闭四算子 `dsl.ts`、`SAVEPOINT` 试算、`source_sha256` 状态机、DuckDB 四表编译与只读计量 MCP Server（`src/health-index.ts`、`src/dsl.ts`、`src/state-machine.ts`、`src/gate/`、`src/mcp/`）；
  - Observable Framework 静态体检与评测查看台（`ui/`、`src/ui-data.ts`）。
- **尚未实现（后续按需开发）**：
  - `Shield for Data` 自由文本未授权数字硬熔断（当前结构化计数字段由 SQL 确定性回算，但模型生成的 `rootCause` 等自由文本尚未做数字白名单拦截）；
  - `--mode redacted` 下独立的零样本静态 `outbound_payload.json` 落盘审计文件与前端预览窗；
  - `plugins/export-adapters/` 下的四类合规文书导出插件与赛事在线 REST API 拉取脚本；
  - Web 端交互式单键裁决（`A` / `Q` / `SKIP`）界面（当前裁决通过 `--decisions <json>` 文件传入，尚未在 `ui/` 中接通实时写回；相邻项目 `../Yamibo数据清理/src/ui/` 已有本地 HTTP+SSE 裁决台可参考）。

## 7. 关键命令与工程约束

```bash
# 1. 挂载 E 盘共享缓存（未挂载 /Volumes/ECache 时，测试可临时指定 CRAFT_CACHE_ROOT）
source /Volumes/E/cache-env.sh

# 2. 类型检查与测试
npm run typecheck
npm test

# 3. 诊断单表（默认 --mode offline 仅允许 non-ai 策略）
npm run diagnose -- /path/to/data.csv --mode offline --strategy non-ai --out runs/demo-check

# 4. 编译可信数据闸门（可直接扫描，或通过 --report 复用已有诊断结果）
npm run gate -- /path/to/data.csv --mode offline --report runs/parking-lot/report.json --out runs/parking-lot-gate

# 5. 启动只读计量 MCP 服务
npm run mcp -- --db runs/parking-lot-gate/verified_gate.duckdb
```

硬性约束：

1. **原始数据只读**：严禁修改 `../第五元素创新赛/data*` 或任何输入源 CSV/JSONL 文件。
2. **合规口径**：严禁在代码、报告或界面中使用 `gb_48562_score` 或宣称“官方国标测评打分 / 保过审”；统一使用 `data_health_index` 并保留非持牌前置核查说明。
3. **模型与隐私边界**：禁止默认引入 `openrouter`、`gpt-*`、`claude-*`、`gemini-*` 等海外端点或模型名；`--mode offline` 下不得产生任何网络请求。
4. **跨项目隔离**：`../Yamibo数据清理` 是已独立完成三轮线上收口的论坛专项清洗仓库，仅作架构演进与方法论参考，其插件接口与 `DataClinic` 不直接混用。
