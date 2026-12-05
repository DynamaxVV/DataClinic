# 变更日志

## v0.3.0（可信数据闸门演播室、AstrLink 本地 NER 与实表闭环）

- **Feature**：新增 TypeBox 唯一事实源契约层 [src/contracts/](src/contracts/) 与统一执行门面 [src/engine.ts](src/engine.ts)，统一 11 个错误码、3 类出口 `principal` 权限、一次性 `DC1.<payload>.<hmac>` 能力令牌与拒绝审计哈希链，并新增 `npm run contracts:gen` / `npm run contracts:check` 文档漂移校验；CLI 与 MCP 共享契约校验与错误码信封，`ingest` 模块迁入 [src/ingest/](src/ingest/)。
- **Feature**：新增 [src/query-gate/](src/query-gate/) 以 DuckDB 原生 `extractStatements`、`json_serialize_sql` AST 白名单与引擎硬锁（`enable_external_access=false` / `lock_configuration=true`）替换旧词法扫描器，落地 `clinic.semantic.yaml` 混指标护栏、已审核模板参数绑定、`provenance` 来源分档计量与 54+ 条对抗评测集（`golden/adversarial/query-gate.yaml`、`GC-005`）。
- **Feature**：新增 [src/cases/](src/cases/)（案卷状态机迁移白名单、`caseVersion` 乐观锁、服务端/客户端源哈希分离、原子写落盘与编译门禁）及 [src/prove/](src/prove/)（守恒量、5 算子含 `DeduplicateExactRows` 零副作用 `SAVEPOINT` 试算、独立残差校验、打平检测 `ambiguous_tie`、只收紧 `clinic.playbook.yaml` 与离线只读 BM25 参考手册检索，`GC-003` / `GC-004`）。
- **Feature**：新增 [src/privacy/](src/privacy/) 四层隐私检测链（列级强校验位、值级 Magpie 规则与 Unicode 等长索引防绕过、`<8B` 门槛已知值追踪、自由文本本地 NER 与无原文哈希缓存）、RFC 4648 小写 Base32 确定性 HMAC 假名（`0600` 密钥权限、碰撞检测与 `COUNT(DISTINCT)` 守恒）及 Fail-Closed 出域闸门（`outbound_payload.json` 无原值留档，`GC-006`）。
- **Feature**：新增 [src/inspect/](src/inspect/)（修复全空列/全伪空列/非空 `Unnamed_*` 探针，拆分全行重复与主键冲突，补齐科学计数法、多格式时间倒挂与单列混指标探针，并加固单 Agent 词法 SQL 防护、主键钉死与出域脱敏）及 [src/rules/](src/rules/) 五类封闭规则飞轮（离线/境内 LLM 提炼、真实快照与哈希链回归账本 `golden_regression.jsonl` 回测矛盾检测、`draft -> backtested -> canary -> enforced` 生命周期与 `GC-001`/`GC-002`/`GC-007` 端到端飞轮闭环）。
- **Feature**：新增 [src/audit/](src/audit/)、[src/gate/hash-chain.ts](src/gate/hash-chain.ts)、[src/gate/receipt.ts](src/gate/receipt.ts) 与物理隔离的独立只读验真模块 [src/verify/](src/verify/)（`npm run verify` / `npm run verify:export`），在编译期将三表流式内容 SHA-256、视图定义与守恒四元组锚定进 `audit_lineage_log` 哈希链并输出 `gate_receipt.json`，独立验真零共享编译器代码且锁定 `enable_external_access = false`；新增一键黄金总测 [golden/run.ts](golden/run.ts)（`npm run eval`，覆盖 `GC-001`..`GC-008` 与 54 条对抗 SQL）。
- **Feature**：新增零依赖伴生本地审查台 [src/surfaces/studio/](src/surfaces/studio/)（`npm run studio`，HTTP+SSE、`Host`/`Origin`/`X-Studio-Token` 防 DNS rebinding、单键裁决 `A`/`Q`/`R`、乐观锁、单行健康度子维度条、规则飞轮实时回测 Diff 预览与「重新编译闸门」闭环）及单文件零外链离线回放页 [src/replay/](src/replay/)（内嵌 `dataclinic.replay/v1` 脱敏载荷与 WebCrypto 断网哈希链重算 + 尾截断锚定）。
- **Feature**：打通 P0 CLI/Gate/Studio/MCP 统一主链路（`diagnose`/`gate` 全面切至 `src/inspect/probes.ts`、`src/inspect/agent-scan.ts` 与 `src/privacy/` 四层链，支持 `--rules`/`--include-canary` 跨分片复诊、`DeduplicateExactRows` 守恒编译、含单位括号/百分比文本值列的自动 `clinic.semantic.yaml` 生成、`gate` 产出 `Case[]` 清单供 `studio --run` 直接打开并支持 `POST /api/compile` 入链重编与 `distill` 精确字段提示），新增 [tests/cli-e2e.test.ts](tests/cli-e2e.test.ts)。
- **Feature**：落地 `AstrLink Guard`（`QuantumNous/astrlink-guard` v0.1.3 int8 ONNX）纯离线 CPU 真机推理运行时（[src/privacy/ner/tokenizer.ts](src/privacy/ner/tokenizer.ts)、[src/privacy/ner/runtime.ts](src/privacy/ner/runtime.ts)、[scripts/pull-ner-model.ts](scripts/pull-ner-model.ts)），基于 Rust `tokenizers` 精确 UTF-16 偏移映射、单次 `O_NOFOLLOW` 内存字节防 TOCTOU 加载、滑窗与跨层 100% 并集保尾及 `close()` 在途并发保护，并接入 Studio CLI（`--ner-model-dir`）。
- **Feature**：基于 Magpie 本地国产模型网关与 AstrLink ONNX 真机推理落地 3 套实表端到端可复现 Demo（[demos/ai-failure-vs-mcp/](demos/ai-failure-vs-mcp/)、[demos/rule-flywheel/](demos/rule-flywheel/)、[demos/tamper-verify/](demos/tamper-verify/)）及跨工作目录即插即用的客户端 MCP 配置模板（[examples/mcp-configs/](examples/mcp-configs/)）。
- **Feature / Improvement**：升级 Local Studio 演播室体验与离线验真能力（[src/surfaces/studio/](src/surfaces/studio/)、[src/replay/template.ts](src/replay/template.ts)）：`replay.html` 新增零外链纯 JS FIPS 180-4 SHA-256 兜底以兼容非 HTTPS 局域网/受限 WebView；Studio 新增 Step-3「信任交付与只读 MCP 试探」面板（`GET /api/outbound` Fail-Closed 无原值结构化预览、`GET /api/verify` 诚实验真与 `POST /api/probe-query` 预设红/绿盾试探）、字段 3 色质量条、P1–P99 同轴内联 SVG 直方图叠加（独立 HTML/CSS 原生刻度层防缩放变形）与高对比度默认浅色/暗色/投屏模式及禁用按钮虚线样式；清理源码、测试与 Demo 中的个人绝对路径指纹。
- **Removed**：移除旧 Observable 静态查看台（`ui/`、`src/ui-data.ts`、`observablehq.config.js`）与负收益多 Agent 诊断实验（`ma-lenses`、`with-critic`），历史快照完整保留于本地 `archive/v0.2-legacy` 分支。

## v0.2.0（可信数据闸门闭环）

- **Feature**：新增 [dsl.ts](src/dsl.ts) 与 [state-machine.ts](src/state-machine.ts)，落地封闭四算子 **HITL Repair DSL**（`DropRedundantColumns`、`NormalizeColumnFormat`、`MapDictionaryValue`、`QuarantineRows`）、基于 SQLite `SAVEPOINT` 的零副作用沙盒试算与单元格 Diff 预览、绑定源文件 `source_sha256` 的提案钉版锁（`SOURCE_HASH_DRIFT` 拦截）、处方三分法自动分流（跨行实体/约束冲突严禁猜值覆盖，强制路由至物理隔离）及人工裁决黄金回归集追加（`golden_regression.jsonl`）。
- **Feature**：新增 [health-index.ts](src/health-index.ts)，纯确定性计算 `data_health_index`（0–100 分与 A–D 分级，涵盖元数据对齐、结构完整度、格式一致性与拓扑约束四项子指标，支持可选 `--catalog` 元数据目录对账并附带非持牌前置核查合规声明）。
- **Feature**：引入 `@duckdb/node-api` 并新增 [duckdb-compiler.ts](src/gate/duckdb-compiler.ts) 与 `npm run gate` 命令，一键编译 **Verified DuckDB 四表/视图契约**（`raw_immutable_snapshot`、`quarantine_conflicts`、`audit_lineage_log`，以及利用 DuckDB 原生 `SELECT * EXCLUDE (...)` 物理剥离疑似 PII 敏感列与冗余列并剔除冲突行的 `clean_verified_view`），同时输出可即插即用的 `mcp_config.snippet.json`。
- **Feature**：引入 `@modelcontextprotocol/sdk` 并新增 [read-only-server.ts](src/mcp/read-only-server.ts)、[metering.ts](src/mcp/metering.ts) 与 `npm run mcp` 命令，提供 **只读计量 MCP Server**（连接级 `READ_ONLY` + 词法与表级作用域双重守卫拦截直读 `raw_immutable_snapshot` / 外部文件函数 + `MAX_ROWS=50` 硬截断 + 每次响应携带 `data_gate_meta` 审计信封与本地 SQLite 调用计量回执 `metering_receipt`）。
- **Test**：新增 [duckdb-mcp-gate.test.ts](tests/duckdb-mcp-gate.test.ts) 端到端协议测试，并将 `package.json` 脚本统一为 `node --no-warnings --import tsx/esm` 以消除受限沙箱下的 IPC 管道权限报错。

## v0.1.0（诊断底座与可视化工作台）

- **Feature**：新增基于 Observable Framework（`npm run ui` / `npm run ui:build`）的可视化体检与评测工作台，包含数据总览、病灶错例标红与「主系列桶 vs 散落碎片」并排对照卡、全表只读 SQLite 命中检索与 CSV 导出、同桶穿透查询以及 100 道基准题逐题核对表，并将构建缓存与暂存库统一落盘到 `/Volumes/E/cache/DataClinic/`。
- **Improvement**：收紧 `runBoundedAgent` 错误处理逻辑，新增 `isQuotaExhaustedError` 识别配额或额度耗尽报错，遇到额度耗尽时立刻暂停报错而不重试或私自切换模型。
- **Fix**：在 [csv-loader.ts](src/csv-loader.ts) 增加二进制伪装文件（OLE2 `.xls`、ZIP/XLSX、PDF、HTML）魔数前置拦截与 UTF-8 严格解码回退 `gb18030`；在 [non-ai.ts](src/strategies/non-ai.ts) 放宽小表门槛并新增单位混写（含小数+单位/百分号）、裸露 CDC 同步字段、同记录起止时间倒挂与占比列求和偏离 100% 确定性探针。
- **Fix**：在 [with-critic.ts](src/strategies/with-critic.ts) 将 Critic 轮次耗尽超时兜底从静默 `PASS` 改为 `UNVERIFIED`（人工确认），同步更新 [ui-data.ts](src/ui-data.ts) 状态标签。
- **Fix**：移除 [cli.ts](src/cli.ts) 与 [README.md](README.md) 中默认 `antigravity/gemini-3.8-flash` / `single:gemini` 配置；新增 [llm.ts](src/llm.ts) 境内/本地端点与模型白名单校验，以及 [redaction.ts](src/redaction.ts) 出域前敏感列与行内手机号/身份证号/邮箱脱敏拦截（覆盖 Prompt 拼装、`query_sql` 与 `sample_rows`）。
- **Feature**：基于 Node.js 内置 `node:sqlite` 与 `worker_threads` 实现只读表格诊断工作区，支持大表分块导入、多列自动建索引、畸形 CSV/JSONL 行旁路隔离（`_malformed_rows`）、笛卡尔自连接拦截与 E 盘快照增量缓存（`:v2`）。
- **Feature**：实现 `non-ai`、`single`、`lenses`（字段 / 拓扑 / 外部参考三视角）与 `withCritic`（头中尾 12 行分层抽样 + `PASS` / `NARROW` / `DOWNGRADE` / `REJECT`）可插拔诊断策略，支持提交宽限轮、参数自动归一、网关瞬时故障指数退避重试及五要素全量核验报告（Markdown + JSON）。
- **Feature**：提供 `bench` 多策略黄金集评测命令（支持 `--resume` 断点续跑与 `--critic-model` 覆盖），统计 Precision、Recall、F1、干净样本误报率、Cohen's κ、耗时与 Token 消耗。
- **Feature**：新增 `yamibo` 领域插件，包含 forum_noise 噪声词表、Bangumi Archive 漫画子集离线构建脚本（425,126 条条目）与 `lookup_manga_ref` 检索工具，并收敛为「`series_id` 漏并拆碎与错并混桶」诊断规则及 100 条人工核验黄金集 `plugins/yamibo/gold.jsonl`。
