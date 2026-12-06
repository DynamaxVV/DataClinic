# DataClinic 项目说明（供协作 LLM 读取）

本文档供接入本仓库或参与讨论的 LLM 快速对齐项目目标、架构分工、代码现状与工程边界。跨项目分工见 [PROJECTS.md](PROJECTS.md)，全局编码约定见上级目录 `../AGENTS.md`。

## 0. 多目录全景、Git 仓库与关键文档索引（按需读取）

**本项目不只是 `DataClinic/` 单个目录**，而是由 `/Users/vv/Code/` 下多个围绕数据治理、真实业务清洗与“第五元素”赛事协同推进的目录共同构成。不同目录职责、Git 状态与读写边界如下，动手前先确认目标文件所在目录：

| 目录（均位于 `/Users/vv/Code/` 下） | 角色与核心内容 | 与 `DataClinic` 的关系及操作边界 |
|---|---|---|
| `DataClinic/`（**本仓库**） | **主工程仓库**：DataClinic v0.3.0 可信数据闸门核心实现（`src/`、`tests/`、`golden/`、`plugins/`、`demos/`、`examples/`、`docs/`），含 CLI、Engine、DuckDB 编译、AST 只读 MCP、Local Studio 与离线回放 | 所有通用治数内核开发、测试、文档沉淀与工程演示均在此推进；Git 远端为 `https://github.com/DynamaxVV/DataClinic.git`（严禁提交原始 PII、`runs/`、`archive/`、`archive/v0.2-legacy` 及缓存文件） |
| `../第五元素创新赛/` | **赛事工作区、原始开放数据集与赛场 MCP Hub**：包含 6 批原始公共数据（`data_hzdata/`、`data_poster/`、`data_extra/`、`data/`、`data_b_to_a/`、`data_incremental/`）、全省目录汇总表（`数据集全景视图-主表.csv` / `次级表.csv`）、零依赖浙江开放数据全景只读 MCP 服务（`mcp_server/` + `scripts/build_catalog_views.py`）及战略/审计/最新同步文档（含 `DataClinic_v0.3_2026-12-05_现状与赛制同步.md`、`notion-export/`） | 既给 `DataClinic` 提供 `--catalog` 对账、测试/演示原表与赛事口径基线，也独立承载赛场公共数据全景检索 `mcp_server/`；**所有 `data*` 原表绝对只读，严禁修改或拷入 `DataClinic` Git** |
| `../Yamibo数据清理/` | **历史真实业务清洗案例与工程前身（`yamibo-cleaner`）**：完成 Yamibo 漫画区（`forum_id = 30`）三轮线上收口（系列归属 / 标题解析 / 尾部收口），含独立 `src/core/`（SQLite WAL 账本、`SAVEPOINT` 试算）、`src/remote/`、`src/ui/`（Hall-A 控制台）、`handoff*` 交付物与 `work/` 账本 | 是 `DataClinic` 试算、账本与插件化架构的真实业务前身，只读复用 `DataClinic/plugins/yamibo/data/bangumi_manga.sqlite`；两者的插件接口、账本结构与执行流程各自独立、不跨仓混用（当前目录未纳入 Git） |
| `../Yamibo/` | **上游业务源系统（「百合会归档助手」`v1.6.10`）**：Python FastMCP + FastAPI + React WebUI 的论坛本地归档与内容管理系统 | `../Yamibo数据清理/` 所清洗数据的上游源系统，也是 `DataClinic/plugins/yamibo/` 评测基准的业务源头；与 `DataClinic` 无直接代码耦合，排查历史字段或业务背景时按需只读查看 |
| `../guomu/` | **备赛中途孵化的独立设计原型（「过目（guomu）」）**：2026-12-01 至 12-02 围绕“AI 数据修改复核台（过目不忘）”沉淀的讨论与竞品调研（`docs/design.md`、`docs/report.md`、`docs/research/landscape.md`，尚无实现代码） | 其中“提案编译为逐行变更 Diff → 副本试算 → 驳回记忆防复发 → 哈希链凭证”的核心理念已回流并与 `DataClinic` v0.3 的封闭算子、案卷状态机及规则飞轮合流；仅作设计脉络参考，不代表当前可运行代码 |

以下文档**按任务需要选择性读取**，无需每轮全量加载：

| 路径 | 简要说明 | 何时读取 |
|---|---|---|
| [docs/README.md](docs/README.md) | 项目文档总入口 | 首次进入仓库或查找文档位置时 |
| [HANDOFF.md](HANDOFF.md) | 接力状态板：最新进度、波次矩阵、验证基线与回归命令 | 跨会话续跑或核对最近状态时 |
| [DECISIONS.md](DECISIONS.md) | 工程与架构关键决策备忘 | 需要确认跨波次工程取舍时 |
| [docs/contracts.md](docs/contracts.md) | 由 `src/contracts/` 自动生成的契约清单（受 `npm run contracts:check` 守护） | 改动命令入参、错误码、能力令牌或规则/案卷结构前 |
| [docs/DATASETS.md](docs/DATASETS.md) | **数据集区分与使用边界**（`data_hzdata` / `data_poster` / `data_extra` / `data` / `yamibo` / 合成样例的来源、规模、标靶表与口径避坑） | 挑选测试/演示数据、写数据来源说明、核对行数口径前**必读** |
| [docs/architecture/GOLDEN_SKELETON.md](docs/architecture/GOLDEN_SKELETON.md) | 目标骨架（统一契约、状态机、证明闸门、分层隐私、AST 查询闸门、黄金场景），与 `DESIGN.md` 冲突时以此为准 | 新建模块、改契约或判断能力边界时 |
| [docs/adr/README.md](docs/adr/README.md) | 只收已进代码的架构决策（ADR-0001..0014） | 引用“已实现”能力前核对；落地新能力后补 ADR |
| [docs/architecture/DESIGN.md](docs/architecture/DESIGN.md) | v0.3 重构主设计（L1–L4 四层内核、5 类封闭规则、回测飞轮、哈希链、Local Studio API） | 开发核心模块、调整目录或对齐接口契约时 |
| [docs/architecture/REFERENCE_AND_ENHANCEMENTS.md](docs/architecture/REFERENCE_AND_ENHANCEMENTS.md) | 外部借鉴与安全加固方案（Magpie 脱敏/消歧/HMAC 假名/Fail-Closed、DuckDB MCP 双重锁、灰度规则、竞品定位） | 实现隐私脱敏、MCP 沙箱加固或准备答辩时 |
| [docs/competition/README.md](docs/competition/README.md) | **赛事说明总览**：五天赛程、四大赛道、60/40 计分公式、提交要求、官方数据接口与五场导师分享索引 | 对齐比赛规则、截止时间、评审维度或检索导师分享时 |
| [docs/competition/KEY_TAKEAWAYS.md](docs/competition/KEY_TAKEAWAYS.md) | 开营赛制硬节点、评分权重与胡雷分享的公共数据/合规核心事实拆解 | 校准路演口径与公共数据合规红线时 |
| `docs/competition/` & `transcripts/` | 官方 [第五元素赛制与流程.pdf](docs/competition/第五元素赛制与流程.pdf) 及开营、胡雷、赵新华、侯振宇、许崧 5 份完整转写备份 | 仅在需要核对原始宣讲文件或导师原话细节时检索 |
| [docs/showcase/README.md](docs/showcase/README.md) | 路演 PPT、演示脚本、公共数据改进建议与提交文案预留位 | 制作路演交付物与提交材料时 |
| [docs/showcase/NARRATIVE_AND_OPC_STRATEGY.md](docs/showcase/NARRATIVE_AND_OPC_STRATEGY.md) | **路演叙事重构、红队审校与 OPC 商业路径定稿**（信源红线、两轮证伪清单、开源底板 → 国内迷你 FDE → 出海桌面买断先后路径、五评委对位与 5 分钟单线骨架） | 重写提交说明书/讲稿、做 PPT、校准 OPC 商业口径或准备评委 Q&A 前**必读** |
| [demos/README.md](demos/README.md) | 工程演示预留区（`ai-failure-vs-mcp` / `rule-flywheel` / `tamper-verify` / `clinic-cases`） | 编写可复现对比演示脚本或整理现场数据门诊案例时 |
| [examples/README.md](examples/README.md) | 最小脱敏样例、规则模板与 MCP 接入配置片段预留区 | 编写开箱即用示例与客户端配置文档时 |
| [PROJECTS.md](PROJECTS.md) | DataClinic、Yamibo 数据清理与第五元素创新赛三项目分工与历史基线 | 需要核对跨项目边界或历史产物位置时 |

## 1. 项目解决什么问题

真实业务导出的 CSV / JSONL 表格直接交给下游 AI Agent 或分析流程使用时，通常存在三类问题：

1. **脏数据导致统计失真**：编码乱码（如 `GB18030`）、二进制伪装文件（`.xls` 改后缀为 `.csv`）、伪空值占位词（如“暂无信息”）、格式混写（如 `120` 与 `120.0`、`2` 与 `02`）、科学计数法截断、同记录起止时间倒挂、单列混指标，以及同一业务实体跨行属性矛盾（如同一停车场编号在不同记录中泊位数或坐标不一致）。下游模型直接聚合会算错结果。
2. **敏感字段直接出域**：表中常包含姓名、手机号、身份证号、银行卡号、邮箱等个人敏感信息（PII），整表发往外部模型或暴露给下游 Agent 会造成数据泄露。
3. **让大模型直接改表不可控**：由生成式模型直接重写 CSV 容易篡改数值、丢失记录且无法复现、无法事后验真。

DataClinic 的定位是挡在原始表格与下游 AI 之间的**本地可信数据闸门（Local Trusted Data Gate）**：先在本地完成只读诊断、四层隐私脱敏、封闭算子守恒试算、冲突隔离与人工/规则裁决，再编译为带流式内容哈希链、屏蔽敏感列的只读 DuckDB 容器，通过 AST 白名单受控 MCP 接口供下游 AI 查询，并支持物理隔离的独立验真与断网离线回放。

## 2. 主干架构与核心分层（v0.3 黄金骨架已落地）

1. **统一契约与引擎门面（`src/contracts/`、`src/engine.ts`）**
   - TypeBox 为唯一事实源（`scripts/gen-contracts.ts` 生成 `docs/contracts.md` 并由 `npm run contracts:check` 防漂移），统一 11 个 `ErrorCode`、3 类出口 `principal`（`human-operator` / `diagnostic-agent` / `downstream-ai`）与一次性 `DC1.<payload>.<hmac>` 能力令牌。
   - 任何被拒或畸形请求经 `engine.ts` 写入审计哈希链且不落原始文本。
2. **只读快照、跨表挂载与确定性探查（`src/ingest/`、`src/inspect/`、`src/health-index.ts`）**
   - `src/ingest/`（兼容转发 `src/csv-loader.ts` / `src/workspace.ts` / `src/sqlite-worker.ts`）校验文件头魔数（拦截 OLE2 `.xls`、ZIP/XLSX、PDF、HTML），UTF-8 严格解码失败自动回退 `gb18030`，支持 `.csv` / `.tsv` / `.jsonl`（通过 `JSON.parse` `context.source` 无损保留 64 位超安全整数原值）/ `.xlsx` / `.parquet`，支持挂载最多 10 张只读参照表（`ref_1..ref_10`），隔离畸形行至 `_malformed_rows`（交付 DuckDB 守恒四元组中的 `raw` 统计成功解析入库的结构化记录数，语法坏行记录于 `report.json` 与缓存 `_malformed_rows`），并拦截大表及跨表无索引笛卡尔关联。
   - `src/inspect/probes.ts`、`src/inspect/cross-table.ts` 与 `src/strategies/non-ai.ts` 覆盖全空列/全伪空列/非空 `Unnamed_*`、裸露 CDC 列、全行精确重复 vs 主键冲突拆分、伪空值、整型 `.0` 漂移、科学计数法、单位混写、多格式时间倒挂、多维混指标（自动配对 1:1 `<stem>代码 -> <stem>名称` 等价组、按函数依赖裁剪冗余维度、自动识别 `nonAdditive` 不可加口径）、小表占比求和偏离 100%，以及跨表关系发现（代码键优先于实体名称）与 X1（同构分片重复）/ X2（高唯一外键断链）/ X3（二元状态矛盾）保守探针（全量路由 `hold_for_human`）。
   - `src/health-index.ts` 确定性计算 `data_health_index`（0–100 分及 A–D 分级），支持 `--catalog` 核对标称行数与字段名差异。
3. **四层隐私检测、假名化与受限单 Agent 诊断（`src/privacy/`、`src/inspect/agent-scan.ts`）**
   - 默认 `--mode offline` 物理禁止外网（不对「物理单位配指数属性」加离线硬编码特判）；仅在 `--mode redacted | local-llm` 下允许境内/本地端点运行加固后的单 Agent 诊断（`ma-lenses` 与 `with-critic` 已从主干移除并归档于 `archive/v0.2-legacy`），内置跨列单位/量级矛盾、分项加总、业务逻辑与 `ref_*` 跨表 `JOIN` 审计指引；`submit_finding` 严格锚定外层 `FROM` 的 `dataset` 主键或别名，挂载参照表的 PII / 自由文本列同步接入隐私追踪与出域残余拦截。
   - `src/privacy/` 实现列级校验位（身份证 Mod-11 / 银行卡 Luhn / 手机与座机号段）、值级 Magpie 规则与 Unicode 等长索引防护、`<8B` 门槛已知值追踪、自由文本本地 NER 框架（含无明文哈希缓存）、RFC 4648 小写 Base32 确定性 HMAC 假名（`0600` 密钥权限），以及 Fail-Closed 出域闸门（审计落盘 `outbound_payload.json` 严禁含原值）。
4. **案卷状态机、证明闸门与规则飞轮（`src/cases/`、`src/prove/`、`src/rules/`）**
   - `src/cases/` 强制状态迁移白名单、`caseVersion` 乐观锁、服务端/客户端源哈希分离（`SOURCE_HASH_DRIFT` 标记全部非终态为 `STALE`）与原子持久化；`src/state-machine.ts` 在编译前为 `nonai-xtab-*` 等跨表隔离算子物化 `{ type: "ids" }` 主键行集以支持独立编译与试算。
   - `src/dsl.ts` 与 `src/prove/` 仅允许 5 类封闭算子：`DropRedundantColumns`、`NormalizeColumnFormat`、`MapDictionaryValue`、`DeduplicateExactRows`、`QuarantineRows`；主链编译经内存 SQLite `SAVEPOINT` 试算（强制校验 `DropRedundantColumns` 仅允许全空/全伪空/CDC 技术列）并严守 `raw == clean + quarantined + deduplicated`；`src/prove/` 中的内存独立残差核验、打平候选（`ambiguous_tie`）升级、只收紧 `clinic.playbook.yaml` 与离线只读 BM25 手册检索已在 `golden/run.ts` 与单测验证，尚未全量并入大表主链编译。
   - `src/rules/` 支持 5 类封闭规则（`sentinel_override` / `numeric_guard` / `column_privacy_policy` / `conflict_routing_policy` / `metric_mix_guard`，含 `dimensionColumns` 多维支持），打通人工驳回理由提炼 → 真实快照与哈希链回归账本 `golden_regression.jsonl` 回测（零隐性历史矛盾）→ `draft -> backtested -> canary -> enforced` 生命周期。
5. **哈希链编译、AST 只读 MCP、独立验真与本地审查/回放（`src/audit/`、`src/gate/`、`src/query-gate/`、`src/mcp/`、`src/verify/`、`src/surfaces/studio/`、`src/replay/`）**
   - `src/gate/duckdb-compiler.ts` 编译单文件 `verified_gate.duckdb`，通过流式读取将三表内容 SHA-256、视图定义与守恒四元组锚定进 `audit_lineage_log` 哈希链并签发 `gate_receipt.json`。
   - `src/query-gate/` 以 DuckDB 原生 `extractStatements` + `json_serialize_sql` AST 五道关白名单与引擎硬锁（`enable_external_access=false`、`lock_configuration=true`）替代旧词法扫描，并配合 `clinic.semantic.yaml`（多维等价组、`nonAdditive` 及 `equivalentValues` 代码映射）拦截混指标聚合、未加和过滤 `SUM`/`TOTAL`（含 `WINDOW_AGGREGATE`）与提供参数化已审核模板；`src/mcp/` 暴露只读计量 MCP 并记录 `provenance` 分档计量。
   - `src/verify/` 与 `src/gate/` 物理零依赖隔离，提供 `npm run verify`（独立只读验 DuckDB + 凭单）与 `npm run verify:export`（零 DuckDB 验 `replay.html` 与审计链 JSON）。
   - `src/surfaces/studio/` 提供零依赖本地 HTTP+SSE 审查台（`Host`/`Origin`/`X-Studio-Token` 防 DNS rebinding、单键 `A`/`Q`/`R`、规则飞轮实时回测、多文件/参照路径上传挂载与脱敏 `/api/state`），`src/replay/` 导出零外链单文件 `replay.html`（内置 WebCrypto 哈希链重算与尾截断锚定）。

## 3. Agent 与确定性代码的职责边界

| 环节 | 执行主体 | 允许做的事 | 明确禁止的事 |
|---|---|---|---|
| 文件解析、编码回退、基础规则扫描、隐私检测 | 确定性代码（+ 可选本地离线 NER） | 解析 CSV/JSONL、统计列分布、执行固定探针、四层 PII 检测与 HMAC 假名化、计算 `data_health_index` | 调任何外部网络接口 |
| 复杂语义与跨行拓扑诊断 | 单诊断 Agent（仅 `redacted` / `local-llm`） | 浏览过出域闸门脱敏后的列画像，调用只读 `query_sql` / `sample_rows` 及领域插件检索工具，提交定位 SQL 选择器（`SELECT <主键>`）和根因说明 | 直接修改数据库、读取被屏蔽的原始 PII 明文列、手写未经选择器回算的受影响行数 |
| 修复试算、冲突隔离、规则回测、哈希链编译 | 确定性代码 + SQLite/DuckDB | 校验并执行 5 类封闭 `RepairOp`、隔离冲突行、校验残差与行守恒、用 `SELECT * EXCLUDE` 剥离敏感列并写入审计哈希链 | 对跨行多值冲突或打平候选自动猜测/覆盖业务真值 |
| 下游 AI 取数服务 | AST 查询闸门 + 只读 MCP Server | 仅执行通过 DuckDB AST 白名单与语义护栏的单条只读查询（或已审核模板），截断至 50 行并记录分档计量 | 执行写操作、直查 `raw_immutable_snapshot`、触发 replacement scan / 外部文件函数或跨口径混指标聚合 |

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

执行 `npm run gate` / `npm run studio` 后，输出目录生成以下产物：

1. **`verified_gate.duckdb`（核心数据容器）**，内含四项契约对象及自包含元数据表 `_gate_metadata`：
   - `raw_immutable_snapshot`：绑定 `_source_sha256` 的原始只读备份表；
   - `quarantine_conflicts`：跨行冲突与存疑记录物理隔离表（另附不含原始行 JSON 的 `quarantine_summary_view`）；
   - `audit_lineage_log`：带 `prev_hash` / `entry_hash` 的全链路哈希链审计表，锚定三表流式内容哈希、视图定义与行守恒四元组；
   - `clean_verified_view`：采用 DuckDB 原生 `SELECT * EXCLUDE (...)` 物理剥离敏感 PII 列与已删冗余列、且剔除了 `quarantine_conflicts` 行后的洁净视图。
2. **`gate_receipt.json`**：面向独立验真器（`npm run verify`）的编译凭单，记录源哈希、守恒计数、内容哈希与链头哈希。
3. **`mcp_config.snippet.json` 与 stdio MCP 服务（`npm run mcp`）**：
   - 强制 `READ_ONLY` + `enable_external_access=false` + `lock_configuration=true` + AST 五道关白名单 + 语义层护栏 + `MAX_ROWS=50` 硬截断；
   - 每次响应携带 `data_gate_meta` 与 `metering_receipt`（含 `provenance` 来源分档与估算节省 Token 数，持久化于 `gate_metering.sqlite`）。
4. **`report.json` / `report.md`、`cases_manifest.json`、`gate_summary.json` / `gate_summary.md`**：字段画像、病灶选择器、绑定 `source_sha256` 与 `caseVersion` 的案卷清单、`SAVEPOINT` 试算样本 Diff 与受控视图 DDL。
5. **`clinic.rules.json`、`golden_regression.jsonl`、`outbound_payload.json`、`replay.html`**：按流程产生的规则库、哈希链回归账本、无原值出域审计留档与零外链离线自验回放页。

## 6. 当前代码状态：已实现 vs 待补齐

协作修改前请严格区分现状与计划，勿将未实现项当作现成功能引用：

- **已实现并通过全量验证（`contracts:check`、`typecheck`、`build`、267 项单测 / 21 文件 / 22 套件、9 项黄金总测与视觉验收）**：
  - S0 TypeBox 统一契约、`src/engine.ts`、3 类 `principal` 鉴权、一次性 `DC1.*` 能力令牌与拒绝审计哈希链（`src/contracts/`、`scripts/gen-contracts.ts`）；
  - L1 多格式只读接入（含 64 位 JSONL 大整数无损保留与最多 10 张只读参照表 `ref_1..ref_10` 挂载与索引）、魔数拦截、`gb18030` 回退、`_malformed_rows` 隔离、大表及跨表笛卡尔连接拦截（`src/ingest/`）；
  - S1+S8 DuckDB 原生 AST 五道关查询闸门、引擎硬锁、`clinic.semantic.yaml` 多维混指标与不可加护栏（自动识别 `<stem>代码 -> <stem>名称` 等价组、函数依赖裁剪及 `nonAdditive` `SUM`/`TOTAL`/窗口拦截）、返回层污点脱敏（防审计元数据列别名绕过）与模板化查询、stdio + Streamable HTTP 只读计量 MCP（`provenance` 分档计量）、54 条正反 SQL 评测集（35 拦 19 放）（`src/query-gate/`、`src/mcp/`）；
  - S2+S3 案卷状态机白名单、`caseVersion` 乐观锁、源哈希漂移锁、5 类封闭算子（含 `DeduplicateExactRows`）`SAVEPOINT` 试算与 `DropRedundantColumns` 非空列主链硬拦截、跨表隔离 `{ type: "ids" }` 物化编译；`src/prove/` 独立残差核验、`ambiguous_tie` 打平升级、只收紧 Playbook 与离线只读 BM25 检索（已由黄金总测与单测守护，`src/cases/`、`src/prove/`）；
  - S4+S7 四层隐私检测链、Unicode 等长索引防护、`<8B` 已知值追踪、确定性 HMAC 假名、Fail-Closed 出域闸门与 `outbound_payload.json` 留档、`AstrLink Guard`（v0.1.3 int8 ONNX）离线 CPU 真机推理运行时、模型拉取/校验脚本与无明文哈希缓存（`src/privacy/`、`scripts/pull-ner-model.ts`）；
  - S5+Inspect 确定性探针升级（含 X1/X2/X3 保守跨表探针与结构化代码连接键优先）、增强 `--ai` 单 Agent 语义/跨表审计与 `dataset` 外层选择器锚定、5 类封闭规则飞轮（含多维 `metric_mix_guard.dimensionColumns`，`distill` / `backtest` / `store` / 灰度生命周期）与 `golden_regression.jsonl` 哈希链回归账本（`src/inspect/`、`src/rules/`）；
  - S6 流式表内容哈希链编译、`gate_receipt.json`、物理隔离 10 项只读验真（`src/verify/`，并前置守护 `deliver` 交付包导出）、一键黄金总测（`golden/run.ts`）、零依赖 Local Studio HTTP+SSE 演播室审查台（含多文件/参照路径上传挂载、Step-3 信任交付与红/绿盾 MCP 试探、P1–P99 内联 SVG 直方图叠加、投屏/暗色/移动适配，`src/surfaces/studio/`）与零外链单文件离线 `replay.html`（WebCrypto + 纯 JS FIPS 180-4 SHA-256 兜底，`src/replay/`）；
  - 实表端到端演示、最小样例与客户端配置：4 套可复现 Demo（`demos/ai-failure-vs-mcp/`、`demos/rule-flywheel/`、`demos/tamper-verify/`、`demos/http-mcp-commerce/`）、最小合成样例与 5 类封闭规则模板（`examples/sample-data/`、`examples/rules/`），以及跨工作目录即插即用 stdio/HTTP MCP 客户端配置模板（`examples/mcp-configs/`）。
- **尚未实现（后续按需开发）**：
  - `Shield for Data` 自由文本未授权数字硬熔断（结构化计数字段已由 SQL 确定性回算，模型自由文本 `rootCause` 尚未做数字白名单拦截）；
  - `plugins/export-adapters/` 下的合规文书导出插件与赛事在线 REST API 拉取脚本。

## 7. 关键命令与工程约束

```bash
# 1. 挂载 E 盘共享缓存（未挂载 /Volumes/ECache 时，测试可临时指定 CRAFT_CACHE_ROOT）
source /Volumes/E/cache-env.sh

# 2. 契约校验、类型检查、全量单测与黄金总测
npm run contracts:check
npm run typecheck
npm test
npm run eval

# 3. 诊断单表或主表+参照表（默认 --mode offline 仅允许 non-ai 策略）
npm run diagnose -- /path/to/data.csv --mode offline --strategy non-ai --out runs/demo-check
npm run diagnose -- /path/to/primary.csv --ref /path/to/ref.csv --mode offline --out runs/demo-xtab

# 4. 编译可信数据闸门并执行物理隔离的独立验真（生产/演示建议显式加 --fail-on-pending 并输出到全新目录）
npm run gate -- /path/to/data.csv --mode offline --fail-on-pending --out runs/demo-gate
npm run gate -- /path/to/primary.csv --ref /path/to/ref.csv --mode offline --fail-on-pending --out runs/demo-xtab-gate
npm run gate -- /path/to/data.csv --mode offline --rules runs/demo-gate/clinic.rules.json --include-canary --fail-on-pending --out runs/demo-rules
npm run verify -- runs/demo-gate/verified_gate.duckdb --receipt runs/demo-gate/gate_receipt.json
# 在 Studio 导出 replay.html 后验证
npm run verify:export -- /path/to/replay.html

# 5. 启动 Local Studio 审查台 / 只读计量 MCP 服务
npm run studio -- --run runs/demo-gate --source /path/to/data.csv
npm run studio -- --run runs/demo-xtab-gate --source /path/to/primary.csv --ref /path/to/ref.csv
npm run mcp -- --db runs/demo-gate/verified_gate.duckdb
```

硬性约束：

1. **原始数据只读**：严禁修改 `../第五元素创新赛/data*` 或任何输入源 CSV/JSONL 文件。
2. **合规口径**：严禁在代码、报告或界面中使用 `gb_48562_score` 或宣称“官方国标测评打分 / 保过审”；统一使用 `data_health_index` 并保留非持牌前置核查说明。
3. **模型与隐私边界**：禁止默认引入 `openrouter`、`gpt-*`、`claude-*`、`gemini-*` 等海外端点或模型名；`--mode offline` 下不得产生任何网络请求。
4. **跨目录边界隔离**：`../Yamibo数据清理`（已独立完成三轮线上收口）与 `../Yamibo`（上游归档源系统）各自独立运行，不与 `DataClinic` 混用插件接口或代码；`../第五元素创新赛/mcp_server` 为赛场公共数据全景只读服务，与 `DataClinic` 单表可信闸门互补但分开维护；`../guomu` 仅作历史设计参考。
5. **赛内提交口径**：赛内所有对外提交与路演材料（`docs/showcase/` 下的提交说明书、路演 PPT/PDF、演示脚本、公共数据建议稿及现场展示文案）一律以 DataClinic 自身业务语义与实测结果呈现，**不需要写明外部项目的借鉴与参考出处**；外部参考分析与借鉴演进（`reference/`、`docs/architecture/EXTERNAL_PROJECTS_ANALYSIS.md` 等）仅作内部留档，统一留待赛后处理。
