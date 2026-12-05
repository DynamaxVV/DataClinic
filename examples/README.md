# 最小可运行示例与配置模板（`examples/`）

本目录用于给评委、开发者和兄弟队伍提供开箱即用的最小示例，不包含大型真实数据集。

| 目录 | 预留用途 |
|---|---|
| `sample-data/` | 极简脱敏合成 CSV 样例（用于演示编码回退、全行重复、跨行冲突、混指标、伪空值与 11 位订单号防误杀） |
| `rules/` | 5 类封闭规则模板（`clinic.rules.json` 样例与对应回测说明） |
| `mcp-configs/` | Cursor、Cherry Studio、Claude Desktop、Dify 等客户端接入 DataClinic 只读 MCP 的配置片段 |
