# DataClinic 项目现状体检报告、建议与残余风险提示

> 核查日期：2026-12-05  
> 核查基准：`master`（基线 `537693c` 及本次 P0 修复后验证）  
> 关联文档：[HANDOFF.md](../../HANDOFF.md) · [KEY_TAKEAWAYS.md](../competition/KEY_TAKEAWAYS.md) · [DEMO_SAMPLES_AND_MCP_HUB.md](./DEMO_SAMPLES_AND_MCP_HUB.md)

---

## 一、现状核验总览（声明 vs 现实）

经过只读代码审计、端到端命令行实测与合规扫描，DataClinic `v0.3.0` 的工程主干与 [HANDOFF.md](../../HANDOFF.md) 所述基本一致，但对外竞赛交付物与少数安全/算子一致性边界存在缺口：

| 检查维度 | 核验状态 | 实测细节 |
|---|---|---|
| 核心源码与测试基线 | **真实全绿** | `npm run contracts:check` 通过；`npm run typecheck` 0 错误；`npm test` **131/131** 通过（13 套件，含经纬度探针与 Studio 样本列回归测试）；`npm run eval` 9/9 黄金场景（含 54 条对抗 SQL）通过 |
| 独立验真与离线回放 | **真实有效** | `npm run verify` 与 `npm run verify:export` 均通过；单单元格篡改触发 `CHAIN_BROKEN`，删行触发 `CONSERVATION_VIOLATED` |
| 竞赛提交与路演材料 | **文字稿已齐，待出 PPT** | `submission-brief.md`、`demo-script.md` 与 `public-data-proposal.md` 均已成稿；仅剩 `pitch-deck/`（PPT/PDF 终稿）与 `media/` |
| 最小样例、路径与配置一致性 | **已收口** | 已补齐 `examples/sample-data/clinic_minimal_demo.csv` 与 `examples/rules/clinic.rules.json` 并过 `gate` + `verify` 实跑；已修正 `README.md` / `examples/README.md` 的 stdio MCP 客户端文案；全仓跟踪文档本机绝对路径已清零 |

---

## 二、本次查出的核心工程缺陷与 P0 处理结果

### 1. [已修复 P0] `audit_lineage_log.detail_json` 与摘要报告曾泄漏被剥离敏感列明文
- **发现依据**：[src/query-gate/allowlist.ts](../../src/query-gate/allowlist.ts) 将 `audit_lineage_log` 列入下游 AI 可查询的 `SAFE_VIEWS`；此前 [src/gate/duckdb-compiler.ts](../../src/gate/duckdb-compiler.ts) 将未脱敏的 `preview.cellDiffSamples` 直接写入 `audit_lineage_log.detail_json`，同时 [src/surfaces/cli.ts](../../src/surfaces/cli.ts) 在渲染 `gate_summary.md` 的「SAVEPOINT 沙盒试算样本 Diff」时也直接打印原值。
- **复现影响**：若一个被物理 `EXCLUDE` 剥离的敏感列（如 `银行卡号`）同时命中修复算子（如 `strip_dot_zero`），下游 Agent 通过合法 MCP 查询 `SELECT detail_json FROM audit_lineage_log` 即可绕过视图排除读出明文卡号。
- **修复措施**：在 `src/gate/duckdb-compiler.ts` 新增 `redactAuditCellValue` 与 `sanitizeAuditOpAndDiffs`，写入 `audit_lineage_log` 前对命中 `excludedSensitiveColumns` 的 `sampleDiffs`、主键（若为主敏感列）及 `MapDictionaryValue.mapping` 强制替换为 `[REDACTED]`，同时对非排除列的行内 PII（手机号/身份证/银行卡）做 span 掩码；`src/surfaces/cli.ts` 复用同一脱敏函数输出 `gate_summary.md`。已在 [tests/duckdb-mcp-gate.test.ts](../../tests/duckdb-mcp-gate.test.ts) 增加端到端拦截断言。

### 2. [已修复 P0] 探针层与修复算子层的伪空值词表不一致（`"无"` 修复空转）
- **发现依据**：此前 [src/inspect/probes.ts](../../src/inspect/probes.ts) 的 `PROBE_SENTINEL_TOKENS` 包含 `"无"`，但 [src/dsl.ts](../../src/dsl.ts) 的 `DEFAULT_SENTINEL_TOKENS` 未包含 `"无"`，且案卷生成器生成 `NormalizeColumnFormat(rule: "sentinel_to_null")` 时未显式透传 `sentinelValues`。
- **复现影响**：对值为 `"无"` 的列，探针会标出伪空值病灶并触发自动修复或人工同意转空，但 `dsl.ts` 与 `prove/residual.ts` 实际执行时修改 `0` 行，最终 `clean_verified_view` 中 `"无"` 仍未被转为 `NULL`。
- **修复措施**：将 `"无"` 纳入 `DEFAULT_SENTINEL_TOKENS`（使 `dsl.ts`、`prove/residual.ts` 与 `probes.ts` 共用同一权威词表，`PROBE_SENTINEL_TOKENS` 改为直接从 `DEFAULT_SENTINEL_TOKENS` 派生），保持 `sentinel_override` 豁免机制不变。已在 `tests/duckdb-mcp-gate.test.ts` 验证 `"无"` 最终在 `clean_verified_view` 中被转为 `null`。

### 3. [已补齐基础稿 P0] 赛前提交说明与路演操作脚本
- 已新增 [docs/showcase/submission-brief.md](./submission-brief.md)（覆盖赛道三要求的数据来源、方案边界、隐私保护、商业路径与实测指标）和 [docs/showcase/demo-script.md](./demo-script.md)（覆盖 5 分钟路演分镜、3 级断网兜底预案与 5 个 Q&A 应对）。

---

## 三、二次加固后的残余风险与明确边界

继 P0 修复之后，本次又补齐了 4 项工程收口：
- **编译期确定性全表早停扫描**：[src/gate/duckdb-compiler.ts](../../src/gate/duckdb-compiler.ts) 在流式写入 `raw_immutable_snapshot` 的同一趟遍历中，对未标敏且未被 `enforced allow_expose` 豁免的列追加 `valueRules` 早停检查，已堵住中性列名在抽样行之外出现明文手机号/身份证/邮箱/银行卡的漏剥问题；
- **高频政务列名对齐**：[src/privacy/detectors/column-rules.ts](../../src/privacy/detectors/column-rules.ts) 已补齐 `证件号`/`证件号码`、`护照`、`法人代表`、`经办人`、`监护人`、`居住地址`/`户籍地址`/`家庭|个人|户籍住所`/`^住所$`，并经阴性对照确认不误杀“企业住所”及专利类字段；
- **`examples/` 与文档一致性**：已填充 [examples/sample-data/clinic_minimal_demo.csv](../../examples/sample-data/clinic_minimal_demo.csv) 与 [examples/rules/clinic.rules.json](../../examples/rules/clinic.rules.json) 并实测通过 `gate` + `verify`，同步清理 Dify 预置模板文案偏差；
- **跟踪文档相对路径化**：全仓 `git grep "/Users/vv"` 已清零。

目前**仍然存在以下 3 项已知边界与赛后演进项**，提交材料与现场答辩需如实说明：

1. **中性列名 + 抽样外纯自由文本裸中文人名（非结构化 PII）未在编译期跑全表 ONNX NER（中）**
   - **原因**：编译期已对全表跑确定性 `valueRules`（覆盖手机号/座机/身份证/邮箱/银行卡），但刻意不对全表每一行运行本地 ONNX NER，以避免大表编译延迟暴涨以及 NER 误报地名/机构名导致整列业务备注被误删。
   - **防守策略**：对自由文本备注列，结合 `studio --ner-model-dir` 抽样风险提示，配合 `--sensitive-cols` 或 `column_privacy_policy (force_exclude)` 显式兜底；`出生日期`、`车牌号`、`学号` 等准标识符或扩展证件类同样按需用策略或 `--sensitive-cols` 指定。

2. **`verified_gate.duckdb` 文件本体仍包含 `raw_immutable_snapshot` 与 `quarantine_conflicts.raw_record_json`（高合规边界）**
   - **原因**：为了支持独立验真（行守恒 `raw == clean + quarantined + deduplicated` 与表内容哈希链），`.duckdb` 库内必须物理保留原始表与隔离行原值；当前对下游 AI 的隔离依赖只读 MCP 服务与 DuckDB AST 查询闸门。
   - **风险**：如果直接把 `.duckdb` 文件本身拷给不可信第三方，对方用普通 DuckDB CLI 打开即可直接 `SELECT * FROM raw_immutable_snapshot`。
   - **防守策略**：对外明确「`.duckdb` 运行在本地/可信空间，外部 AI 仅接入 MCP 端口；跨主体交付只读证明材料时仅导出经脱敏的 `replay.html` 与 `gate_receipt.json`」。

3. **已记录未实现项（赛前勿盲目开大坑）**
   - `Shield for Data` 对单 Agent 自由文本叙事（`modelNarrative`）的数字硬熔断尚未落地（结构化命中行数已由本地 SQL 选择器确定性回算）；
   - `plugins/export-adapters/`（如三证协同预检单模板）与在线 REST 拉取适配器尚未实现。

---

## 四、后续分优先级建议（P1 / P2）

### P1（12 月 7 日提交前高性价比动作）
1. **制作精简版路演 PPT（`docs/showcase/pitch-deck/`）**：严格按 [demo-script.md](./demo-script.md) 的 5 分钟节奏做 6–8 页（痛点钩子 → 3 步闭环 → 实表翻车对比 → 规则飞轮 → 篡改验真 → 合规与商业边界），每页少字多图，优先使用 `docs/assets/` 实拍截图。
2. *(已完成)* [public-data-proposal.md](./public-data-proposal.md)（《公共数据开放质量改进建议》，用于冲刺可叠加的**特别建议奖**）。

### P2（赛后再做，12 月 7 日前不要动）
- `plugins/export-adapters/` 政务/财务文书导出插件；
- 赛事在线 REST API 自动拉取器；
- `Shield for Data` 自由文本数字白名单硬熔断；
- 自由文本单元格级假名化（替代整列删除）与按需全表 NER 管线。
