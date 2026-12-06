# 最小合成演示数据（`examples/sample-data/`）

`clinic_minimal_demo.csv` 为 22 行全合成脱敏测试表（不含任何真实个人信息），用于在无外部数据集的情况下一键验证 DataClinic 核心能力：

| 覆盖场景 | 对应列 / 行 | 预期行为 |
|---|---|---|
| 全行精确重复 | `R005`（出现 2 次且完全一致） | `DeduplicateExactRows` 去重 1 行，纳入行守恒四元组 |
| 跨行主键实体冲突 | `R008`（`泊位数` 为 `120` vs `180`） | 禁止猜值覆盖，强制 `QuarantineRows` 物理隔离 |
| 整型 `.0` 漂移 | `泊位数`（`90.0`、`110.0`、`140.0`、`88.0`、`150.0`） | `NormalizeColumnFormat(strip_dot_zero)` 确定性去 `.0` |
| 伪空值清洗与业务豁免 | `限行说明`（含 3 行 `"暂无信息"` 与 12 行 `"无"`） | 无规则时将 15 行全部转 `NULL`；挂载 `clinic.rules.json` 的 `sentinel_override` 后跳过该列自动转空，保留 `"无"` 并将剩余 `"暂无信息"` 留交人工审阅 |
| 单列混指标 | `指标名称` + `指标值`（万元 / %） | 自动生成 `clinic.semantic.yaml` 拦截无分组直接 `SUM` |
| PII 物理剥离与防误杀 | `经办人`、`联系电话`、`备注`（第 18 行含手机号） vs `订单号`（11 位数字） | 物理剥离敏感列，同时放行 11 位 `订单号` 不误杀 |

## 快速运行

```bash
# 1. 不带规则编译可信数据闸门并验真
npm run gate -- examples/sample-data/clinic_minimal_demo.csv --mode offline --out runs/example-minimal
npm run verify -- runs/example-minimal/verified_gate.duckdb --receipt runs/example-minimal/gate_receipt.json

# 2. 挂载 5 类封闭规则模板重跑，验证“限行说明=无”豁免与语义护栏
npm run gate -- examples/sample-data/clinic_minimal_demo.csv --mode offline --rules examples/rules/clinic.rules.json --out runs/example-minimal-rules
npm run verify -- runs/example-minimal-rules/verified_gate.duckdb --receipt runs/example-minimal-rules/gate_receipt.json
```
