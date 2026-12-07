# 最小可运行示例与配置模板（`examples/`）

本目录为评委、开发者和协作队伍提供开箱即用的最小脱敏示例、行业封闭规则模板与主流 AI 客户端 MCP 接入模板，不包含任何大型或涉敏真实数据集。

| 目录 | 状态与用途 |
|---|---|
| `mcp-configs/` | **已就绪**：Cherry Studio、Claude Desktop、Cursor、Codex（`codex.config.toml`）、VS Code（`vscode.mcp.json`）等 5 类主流客户端跨工作目录接入 DataClinic 只读计量 MCP 的配置模板 |
| `sample-data/` | **已就绪**：22 行极简脱敏合成 CSV 样例（`clinic_minimal_demo.csv`，覆盖全行重复、跨行冲突、`.0` 漂移、伪空值与豁免、单列混指标、PII 剥离与 11 位订单号防误杀）及 20 行跨期离线复诊对照表（`clinic_minimal_next_month.csv`） |
| `rules/` | **已就绪**：5 类封闭规则基础模板（`clinic.rules.json`，附 `rules_sha256` 校验摘要）及临床科研、招投标合规、财务对账 3 套行业起步模板（`presets/`） |
