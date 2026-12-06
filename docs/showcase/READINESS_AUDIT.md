# DataClinic 项目现状体检报告、建议与残余风险提示

> 核查日期：2026-12-06  
> 核查基准：`master`（基线 `d565c88` 及工作区最新状态机/脱敏修复，含 40+ 张实表只读全链路审计）  
> 关联文档：[HANDOFF.md](../../HANDOFF.md) · [DECISIONS.md](../../DECISIONS.md) · [KEY_TAKEAWAYS.md](../competition/KEY_TAKEAWAYS.md) · [DEMO_SAMPLES_AND_MCP_HUB.md](./DEMO_SAMPLES_AND_MCP_HUB.md)

---

## 一、现状核验总览（声明 vs 现实）

经过只读代码审计、端到端命令行实测、40+ 张公共实表扫表复核与合规扫描，DataClinic `v0.3.0` 的工程主干与 [HANDOFF.md](../../HANDOFF.md) 所述基本一致，同时部分默认自动路由策略、算子口径与路演交付物仍存在明确的待闭环边界：

| 检查维度 | 核验状态 | 实测细节 |
|---|---|---|
| 核心源码与测试基线 | **真实全绿** | `npm run contracts:check` 通过；`npm run typecheck` 0 错误；`npm test` **157/157** 通过（14 套件，含经纬度探针、Studio 样本列、多格式 `.xlsx`/`.tsv`/`.parquet` 与防漏检/狗食回归测试）；`npm run eval` 9/9 黄金场景（含 54 条对抗 SQL）通过；145 张去重真实表压测中 4 份伪装 `.xls` 正常拦截、**141/141** 有效表独立验真通过 |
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
- 已新增 [docs/showcase/submission-brief.md](./submission-brief.md)（覆盖赛道三要求的数据来源、方案边界、隐私保护、商业路径与实测指标）和 [docs/showcase/demo-script.md](./demo-script.md)（覆盖 5 分钟路演分镜、3 级断网兜底预案与 Q&A 应对）。

### 4. [已修复 P0] 拱墅停车场经纬度 `.0` 误洗、零占位吞报与 Studio 样本表主角列截断
- **发现依据**：`data_extra/01_精选必补包/数据集-跨表-拱墅区城管局停车场基本信息.csv`（2,479 行 × 30 列）中 `高德经度坐标`、`高德纬度坐标`、`百度纬度坐标`、`百度经度坐标` 4 列实测均为 **1,722 行 `'0'` + 319 行 `'0.0'` = 2,041 行（82.33%）零值占位**与 **438 行（17.67%）真实坐标小数**（0 个非零整数）；旧版 [src/inspect/probes.ts](../../src/inspect/probes.ts) 未检查是否存在非 `.0` 真小数，将这 4 列及《省招标投标无感监测》`数字保函应用率` 误判为「整型主导列混入 `.0`」并默认 `AUTO_APPROVED`（把 `'0.0'` 改写成 `'0'`，顺带吞掉 `nonai-zero-sentinel` 并让顶部质量条误显 `有效 87.1%`）；同时 Studio「冲突样本对照」硬截对象前 6 个键，导致排在第 20 列的 `高德经度坐标` 未显示。
- **修复措施**：① [src/inspect/probes.ts:673-755](../../src/inspect/probes.ts#L673-L755) 在 `nonai-float-drift-*` 增加 `realFractionCnt === 0`（零真小数）硬条件与连续小数列名排除，同时扩展 `nonai-zero-sentinel-*` 联合统计 `'0'`/`'0.0'`/`'0.00'` 并放行低真小数占比的高填零列，收紧 `nonai-unit-mix-*` 单位正则；② [src/dsl.ts:270-292](../../src/dsl.ts#L270-L292) 为 `strip_dot_zero` 补齐纯整数前缀校验（防止 `'v1.0'` 误截断）；③ [src/surfaces/studio/template.ts:1064,1788-1801](../../src/surfaces/studio/template.ts#L1064) 新增 `selectConflictSampleColumns` 优先置顶病灶主角列，并重拍 `docs/assets/` 4 张实拍截图（当前 6 个坐标列全部路由为 `AWAITING_HUMAN` 待裁决）。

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

### 三（续）、40+ 张实表全链路只读审计新发现的待闭环项（2026-12-06 源码复核）

结合全链路源码通读与 40+ 张浙江公共开放原表（`data_poster` / `data_extra`）的只读扫表实测，确认当前仍存在以下需优先收口的纯规则与状态机工程缺口（均在 `--mode offline` 下稳定触发，与大模型调用无关）：

1. **[待修 P0-A] 默认 `autoQuarantine` 越权隔离（`metric-mix` 已在工作区封堵，余留低唯一率外键与比例熔断）**
   - **已封堵部分**：当前工作区 [src/state-machine.ts:197-248](../../src/state-machine.ts#L197-L248) 已新增 `isMetricMix` 拦截，`nonai-metric-mix-*` 与 `rule-metric-mix-*` 不再生成 `QuarantineRows` 选项也不参与自动隔离（堵住了《第三产业行业分布信息》10,582 / 10,599 行 99.84% 误隔）。
   - **未闭环部分**：[src/state-machine.ts:240-259](../../src/state-machine.ts#L240-L259) 仅判断了规则标签 `route:hold_for_human`，既未尊重探针默认的 `routingGate = "hold_for_human"` 也未加隔离比例熔断，只要非 `metric-mix` 确定性案卷属于 `entity_topology`、`constraint_ref` 或 `nonai-dup-pk-*` 且 `affectedCount < rowCount` 仍会默认置为 `QUARANTINED`；同时 [src/inspect/probes.ts:555-558](../../src/inspect/probes.ts#L555-L558) 对匹配 `主键`/`id`/`tid` 的列仍无唯一率门槛，也未在表已有真主键时跳过 1:N 外键列。
   - **实测影响**：直接跑默认 `npm run gate` 时，《数字社会服务人次信息》仍会把唯一率 2.8% 的外键 `应用主键` 当单列主键隔离 **43,368 / 43,378 行（99.98%）**；《招商楼宇层信息》把唯一率 5.4% 的 `ID` 隔离 **984 / 985 行（99.90%）**；招投标合同/公示表把 1:N 外键 `招标项目编号`、`标段（包）编号` 自动隔离 53–1,447 行。
   - **修法**：① `nonai-dup-pk-*` 为 `主键`/`id`/`tid` 补齐高唯一率门槛，并在表已有独立唯一主键时跳过其他外键列；② 收紧 `autoQuarantine`，仅对显式规则 `route:quarantine` 授权项执行自动隔离（尊重 `routingGate = "hold_for_human"`），并加设受影响比例熔断（如超过 20% 强制挂起 `AWAITING_HUMAN`）。

2. **[待修 P0-B] 高歧义单字 `"无"` 等占位词默认自动转空/删整列，且 Studio 无法覆写 `AUTO_APPROVED` / `QUARANTINED`**
   - **依据**：[src/dsl.ts:11-35](../../src/dsl.ts#L11-L35) 把高歧义值 `"无"`、`"-"`、`"--"`、`"/"` 与无歧义占位词（`暂无*`、`未知`、`null`、`N/A`）同列并统一走 `AUTO_APPROVED`；[src/contracts/case.ts:9-10](../../src/contracts/case.ts#L9-L10) 与 [src/surfaces/studio/template.ts:1225-1227](../../src/surfaces/studio/template.ts#L1225-L1227) 锁死 `AUTO_APPROVED` 与 `QUARANTINED` 无法转入 `REJECTED`。
   - **实测影响**：《衢州市招投标中标候选人公示信息》《招标公告信息》中具有明确“没有否决/未延期”业务语义的全列 `"无"` 会被 `nonai-all-sentinel-empty-col` 自动物理删列；《浙江省中外合作办学项目信息表》11 列 `"无"` 自动抹为 `NULL`，且默认启动 Studio 后人工无法在界面点「驳回并提炼规则」。
   - **修法**：把伪空词拆为无歧义强占位词（可 `auto_recommend`）与高歧义词（`"无"`/`"-"`/`"/"` 强制 `hold_for_human` 且不自动删整列）；同时开放状态机与 Studio 对未最终归档的 `AUTO_APPROVED`/`QUARANTINED` 案卷执行人工驳回与规则提炼。

3. **[待修 P1-C] 规则执行、证明校验与次级探针/展示脱节（5 项）**
   - **`sentinel_override` 豁免未贯通执行层**：[src/dsl.ts:259-305](../../src/dsl.ts#L259-L305) 的 `buildNormalizeSqlExpr` 尚无 `excludeSentinels` 参数且硬编码 `SUBSTR(TRIM(col), 1, 2) = '暂无'`，[src/state-machine.ts:139-155](../../src/state-machine.ts#L139-L155) 亦未传入 `includeTokens`；同列混有已豁免词与占位词时审批仍会误洗豁免词，或扩展词条只报不洗。
   - **独立残差证明层未并入真实编译主链**：`src/prove/`（`trialCandidate` / `computeResidual`）目前仅由 `golden/run.ts` 与单测调用，真实 CLI / Studio 编译只跑 [src/dsl.ts:326](../../src/dsl.ts#L326) 的 `previewRepairOpsWithSavepoint`；且 [src/prove/residual.ts:5,34,42](../../src/prove/residual.ts#L5) 仍缺 `暂无*` 前缀识别，也不允许删除非空 CDC 技术列。
   - **CDC 删除/镜像标记列未校验值域**：[src/inspect/probes.ts:485-509](../../src/inspect/probes.ts#L485-L509) 对命中 `is_deleted`/`del_flag`/`更新前数据` 等列名直接自动删列，若遇到含 `'D'`/`'1'`/`'Y'` 逻辑删除行的表会直接抹掉过滤依据，且全空 CDC 列与 `nonai-empty-or-unnamed-cols` 重复上报。
   - **时间倒挂探针未兼容 Epoch 时间戳且缺前缀约束**：[src/inspect/probes.ts:132-146,803-862](../../src/inspect/probes.ts#L132-L146) 不识别 10/13 位毫秒时间戳（执法处罚送达压测表未检出），且同组双重循环存在跨业务前缀错配风险。
   - **Studio 试算 Diff 透传与去重回退口径**：[src/surfaces/cli.ts:528](../../src/surfaces/cli.ts#L528) 生成 `cases_manifest.json` 未将 `dryRun.opPreviews[].cellDiffSamples` 填入 `uiHints.trialDiffs`；[src/surfaces/studio/server.ts:2630-2652](../../src/surfaces/studio/server.ts#L2630-L2652) 未编译回退路径计算 `deduplicated` 时漏掉 `AUTO_APPROVED` 且误用全组总行数而非多余行数。

---

### 三（再续）、工程结论：为什么确定性闸门不需要大规模规则后训练

上述问题看似是“规则写得不够多”，按第一性原理拆解后实际上是**“把需要业务语义拍板的灰区交给了默认自动执行”**。通用治数核心并不依赖大规模规则后训练或事前穷举行业词库，而依靠如下两层切分（已写入 [DECISIONS.md](../../DECISIONS.md) 第 9 条）：

| 层级 | 问题特征 | 能否靠事前通用规则解决 | Day 1 正确策略 |
|---|---|---|---|
| **第一层：无歧义结构与数学铁律** | 文件魔数伪装、编码回退、100% 全空列、全业务列精确重复、0 真小数的纯整型 `.0` 归一、校验位硬核验 | **可以（核心仅 8–10 类）**，靠严密数学前置条件与真实脏表回归保证可靠性 | 允许 `AUTO_APPROVED`，Day 1 即接近 0 误杀 |
| **第二层：带业务语义的灰区** | `"无"` 的业务含义、连续列 `0` 占位、外键/复合键粒度、查询期混指标、含多值状态的 CDC 列 | **永远写不完**（同一字在不同业务表口径相反，事前穷举与黑盒猜测皆不可靠） | 强制 `hold_for_human`（只取证告警、零自动灭表），并靠人工驳回进错题本增量沉淀为封闭规则 |

在此边界下，AI 模型集中承担两项确定性工具做不到的职责：**脱敏后探索长尾跨列隐式约束**（只产出 SQL 选择器交人复核），以及**在规则飞轮中将自然语言驳回理由转译为受控封闭规则**（经历史回归账本验真后，次月/分片数据零 Token 自动复诊）。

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
