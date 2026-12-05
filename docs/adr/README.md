# DataClinic 架构决策记录

ADR 只记录已经进入代码、测试和可运行契约的决策，路线图不写成现状。目标形态见 [GOLDEN_SKELETON.md](../architecture/GOLDEN_SKELETON.md)，那里的内容每落地一项，就在这里补一份。

| ADR | 决策 | 状态 |
|---|---|---|
| [0001](0001-read-only-snapshot-ingest.md) | 原始文件只读快照与接入拦截 | 已采纳 |
| [0002](0002-agent-submits-selectors-only.md) | 模型只交选择器，数字由引擎回算 | 已采纳 |
| [0003](0003-closed-repair-ops-savepoint.md) | 封闭修复算子与 SAVEPOINT 行守恒 | 已采纳 |
| [0004](0004-case-pinned-to-source-hash.md) | 案卷绑定源文件哈希 | 已采纳 |
| [0005](0005-duckdb-gate-exclude-readonly-mcp.md) | DuckDB 闸门物理剥离与只读计量 MCP | 已采纳（含已知缺口） |
| [0006](0006-offline-default-domestic-endpoints.md) | 默认离线，联网只许本地或境内端点 | 已采纳 |
| [0007](0007-unified-contracts-and-engine.md) | TypeBox 统一契约、引擎门面与出口权限 | 已采纳（S0） |

尚未写 ADR 的设计（代码里还没有）：哈希链与独立验真、规则飞轮、守恒量残差闸门、HMAC 假名、本地 NER、AST 查询闸门、案卷乐观锁、回放页。
