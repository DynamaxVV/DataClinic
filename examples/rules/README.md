# 5 类封闭规则模板（`examples/rules/`）

`clinic.rules.json` 展示 DataClinic 支持的 5 类封闭规则原语（均已通过 TypeBox 契约校验并附带匹配的 `rules_sha256` 摘要），可直接配合 [`../sample-data/clinic_minimal_demo.csv`](../sample-data/clinic_minimal_demo.csv) 运行：

| 规则类型 | 示例规则 ID | 作用 |
|---|---|---|
| `sentinel_override` | `rule-example-sentinel-override` | 豁免 `限行说明` 列的 `"无"`，保留业务含义“无限行”而不转 `NULL` |
| `numeric_guard` | `rule-example-numeric-guard` | 约束 `泊位数 >= 0` 且拦截科学计数法截断，违规行路由隔离 |
| `column_privacy_policy` | `rule-example-privacy-exclude-note` | 对自由文本列 `备注` 显式执行 `force_exclude` 物理剥离 |
| `conflict_routing_policy` | `rule-example-conflict-quarantine` | 对 `nonai-pk-conflict-*` 主键跨行冲突固定路由至 `quarantine` |
| `metric_mix_guard` | `rule-example-metric-mix-guard` | 对 `指标值` 按 `指标名称` 加语义护栏，禁止跨量纲无过滤聚合 |

## 使用与回测说明

- 直接在离线编译中加载本规则文件：
  ```bash
  npm run gate -- examples/sample-data/clinic_minimal_demo.csv --mode offline --rules examples/rules/clinic.rules.json --out runs/example-minimal-rules
  ```
- 若手动增删规则，请通过 Local Studio 规则飞轮或 `RuleStore` 写入，切勿手改 JSON 后忽略 `rules_sha256`（校验不匹配会触发 `CHAIN_BROKEN`）。
