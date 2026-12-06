# DataClinic 架构决策记录

ADR 只记录已经进入代码、测试和可运行契约的决策，路线图不写成现状。目标形态见 [GOLDEN_SKELETON.md](../architecture/GOLDEN_SKELETON.md)，那里的内容每落地一项，就在这里补一份。

| ADR | 决策 | 状态 |
|---|---|---|
| [0001](0001-read-only-snapshot-ingest.md) | 原始文件只读快照与接入拦截 | 已采纳 |
| [0002](0002-agent-submits-selectors-only.md) | 模型只交选择器，数字由引擎回算 | 已采纳 |
| [0003](0003-closed-repair-ops-savepoint.md) | 封闭修复算子与 SAVEPOINT 行守恒 | 已采纳 |
| [0004](0004-case-pinned-to-source-hash.md) | 案卷绑定源文件哈希 | 已采纳 |
| [0005](0005-duckdb-gate-exclude-readonly-mcp.md) | DuckDB 闸门物理剥离与只读计量 MCP | 已采纳（查询闸门部分已由 ADR-0008 取代） |
| [0006](0006-offline-default-domestic-endpoints.md) | 默认离线，联网只许本地或境内端点 | 已采纳 |
| [0007](0007-unified-contracts-and-engine.md) | TypeBox 统一契约、引擎门面与出口权限 | 已采纳（S0） |
| [0008](0008-duckdb-ast-query-gate-and-semantic-layer.md) | DuckDB 原生 AST 五道关查询闸门与语义层 | 已采纳（S1+S8） |
| [0009](0009-state-machine-and-proof-gate.md) | 案卷状态机乐观锁、守恒残差证明闸门与 Playbook | 已采纳（S2+S3） |
| [0010](0010-layered-privacy-and-local-ner.md) | 四层隐私检测、HMAC 假名、Fail-Closed 出域闸门与本地 NER 框架 | 已采纳（S4+S7 框架） |
| [0011](0011-rule-flywheel-and-inspect-upgrade.md) | 五类封闭规则飞轮、历史矛盾回测与探针/单 Agent 安全升级 | 已采纳（S5+Inspect） |
| [0012](0012-hash-chain-and-independent-verify.md) | 审计哈希链编译、物理隔离只读验真与黄金总测 | 已采纳（S6 后端） |
| [0013](0013-local-studio-and-offline-replay.md) | 零依赖 Local Studio HTTP+SSE 审查台与单文件离线回放页 | 已采纳（S6 前端） |
| [0014](0014-multi-dim-semantic-guard-and-reference-tables.md) | 多维混指标不可加语义守卫、增强单 Agent 语义排查与方案一多表参照联动 | 已采纳 |

v0.3 黄金骨架 S0–S8 及后续多维语义与跨表参照核心决策均已落入代码并完成对应 ADR。
