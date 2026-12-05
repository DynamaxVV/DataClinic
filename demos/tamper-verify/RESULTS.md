# Demo 3: 魔数拦截、哈希链防篡改验真与离线 `replay.html` 实测结果

- 复现命令：`source /Volumes/E/cache-env.sh && npx tsx demos/tamper-verify/run.ts`
- 实测时间：`2026-12-05T08:02:17.041Z`

## Step 1：伪装二进制 `.xls` 魔数拦截（镇海区城市公厕信息）

- 输入文件：`数据集-城市-镇海区全域旅游系统城市公厕信息.csv`（实为 OLE2 二进制 `.xls` 改后缀）
- 引擎返回：`ok=false`，错误码 `SCHEMA_INVALID`
- 拒绝说明：Disguised binary format: '数据集-城市-镇海区全域旅游系统城市公厕信息.csv' is an OLE2 (.xls) binary file masquerading as a text table; convert to UTF-8 CSV or load its JSON export instead.
- 审计链留痕：`audit.seq=1`，`entryHash=8e196c57826674d05f78a177246089453378a726d8f4b0237b4197334410b2e2`

## Step 2：GB18030 自动回退编译与 6 项独立只读验真（江山市城市公厕信息）

- 输入文件：`数据集-城市-江山市城市公厕信息.csv`（自动识别编码：`gb18030`）
- 行级守恒核验：**56 = 56 + 0 + 0**
- 独立验真结果（`verifyGateSafe --receipt`）：`ok=true`，通过全部 **6** 项检查（`audit_lineage_log hash chain, _gate_metadata cross-check, raw / clean / quarantine / dedup conservation, table content hashes, clean_verified_view definition and physical column exclusion, gate_receipt.json anchors`）
- 审计链头哈希：`e5a64bb8f1ec4552e93067bd72135f93926e326178bbc0f1a1014e2482f4a676`

## Step 3：DuckDB 单单元格篡改 & 单行删除检测

| 篡改操作 | 独立验真结果 | 错误码 | 定位信息 |
| :--- | :---: | :--- | :--- |
| 修改 `raw_immutable_snapshot` 1 个单元格（`_row_id = 1`） | `ok=false` | `CHAIN_BROKEN` | CHAIN_BROKEN: Live table content hashes do not match the audited content hashes |
| 删除 `raw_immutable_snapshot` 1 行（`_row_id = 1`） | `ok=false` | `CONSERVATION_VIOLATED` | CONSERVATION_VIOLATED: measured raw 55 / clean 56 / quarantined 0 do not match audited 56/56/0 |

## Step 4：零外链离线 `replay.html` 导出（含 AstrLink ONNX NER）与 1 字节篡改检测

- 导出体积：27,941 bytes｜零外部资源依赖：**true**｜审计链条目数：1
- 原件验真（`verifyExportFile`）：`ok=true`
- 篡改 1 字节后验真：`ok=false`，错误码 `CHAIN_BROKEN`（CHAIN_BROKEN: dataclinic.replay/v1.auditChain entryHash mismatch at entry 1）
