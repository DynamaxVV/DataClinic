# 最小可运行示例与配置模板（`examples/`）

本目录用于给评委、开发者和兄弟队伍提供开箱即用的最小示例与客户端接入模板，不包含大型真实数据集。

| 目录 | 状态与用途 |
|---|---|
| `mcp-configs/` | **已就绪**：Cursor、Cherry Studio、Claude Desktop 跨工作目录接入 DataClinic 只读计量 stdio MCP 的配置模板 |
| `sample-data/` | **已就绪**：22 行极简脱敏合成 CSV 样例（`clinic_minimal_demo.csv`，覆盖全行重复、跨行冲突、`.0` 漂移、伪空值与豁免、单列混指标、PII 剥离与 11 位订单号防误杀） |
| `rules/` | **已就绪**：5 类封闭规则模板（`clinic.rules.json`，附真实 `rules_sha256` 校验摘要与配套运行说明） |
