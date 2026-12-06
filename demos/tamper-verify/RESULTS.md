# Demo 3: 魔数拦截、哈希链防篡改验真与离线 `replay.html` 实测结果

- 复现命令：`source /Volumes/E/cache-env.sh && npx tsx demos/tamper-verify/run.ts`
- 实测时间：`2026-12-06T23:46:00.052Z`

## Step 1：伪装二进制 `.xls` 魔数拦截（镇海区城市公厕信息）

- 输入文件：`数据集-城市-镇海区全域旅游系统城市公厕信息.csv`（实为 OLE2 二进制 `.xls` 改后缀）
- 引擎返回：`ok=false`，错误码 `SCHEMA_INVALID`
- 拒绝说明：Disguised binary format: '数据集-城市-镇海区全域旅游系统城市公厕信息.csv' is an OLE2 (.xls) binary file masquerading as a text table; convert to UTF-8 CSV or load its JSON export instead.
- 审计链留痕：`audit.seq=1`，`entryHash=20c9b13b24e4de41bcbdab74a70fd0c40a107588b762181181e355dfd9452529`

## Step 2：GB18030 自动回退编译与 10 项独立只读验真（江山市城市公厕信息）

- 输入文件：`数据集-城市-江山市城市公厕信息.csv`（自动识别编码：`gb18030`）
- 行级守恒核验：**56 = 56 + 0 + 0**
- 独立验真结果（`verifyGateSafe --receipt`）：`ok=true`，通过全部 **10** 项检查（`main schema object inventory and fixed table schemas, audit_lineage_log hash chain, _gate_metadata cross-check, anchored table and view column schemas, raw / clean / quarantine / dedup conservation, table content hashes, disjoint _row_id partition (raw = clean ⊔ quarantine ⊔ dedup), clean_verified_view definition and physical column exclusion, quarantine_summary_view definition and column schema, gate_receipt.json anchors`）
- 审计链头哈希：`ee2729b24fb619f853c3ec2dfb9d8a16ccd9cfbfb133b28e51c4f8609a0b2f92`

## Step 3：DuckDB 单单元格篡改 & 单行删除检测

| 篡改操作 | 独立验真结果 | 错误码 | 定位信息 |
| :--- | :---: | :--- | :--- |
| 修改 `raw_immutable_snapshot` 1 个单元格（`_row_id = 1`） | `ok=false` | `CHAIN_BROKEN` | CHAIN_BROKEN: Live table content hashes do not match the audited content hashes |
| 删除 `raw_immutable_snapshot` 1 行（`_row_id = 1`） | `ok=false` | `CONSERVATION_VIOLATED` | CONSERVATION_VIOLATED: measured raw 55 / clean 56 / quarantined 0 / deduplicated 0 do not match audited 56/56/0/0 |

## Step 4：零外链离线 `replay.html` 导出（含 AstrLink ONNX NER）与 1 字节篡改检测

- 导出体积：46,800 bytes｜零外部资源依赖：**true**｜审计链条目数：1
- 原件验真（`verifyExportFile`）：`ok=true`
- 篡改 1 字节后验真：`ok=false`，错误码 `CHAIN_BROKEN`（CHAIN_BROKEN: dataclinic.replay/v1.auditChain entryHash mismatch at entry 1）
