# DataClinic（数诊）项目提交说明书（Submission Brief）

> 适用节点：第五元素创新赛最终提交（2026-12-07 22:00 前）  
> 合规声明：本工具产出 `data_health_index`（0–100 分及 A–D 分级）用于本地前置数据质量核查与治理排障，前置元数据一致性检查逻辑参考对齐 GB/T 48562-2026（2027-05-01 实施），**非 CNAS/CMA 持牌机构官方测评结论，也不代表任何数据交易发证或过审承诺**；所涉原始公共数据均以只读方式本地处理，严禁修改源表。

---

## 1. 一句话定位

**DataClinic（数诊）** 是挡在原始业务表格与下游 AI Agent 之间的**本地可信数据闸门（Local Trusted Data Gate）**：先把脏乱或含个人信息的 `.csv` / `.tsv` / `.jsonl` / `.xlsx` / `.parquet` 表格在本地完成只读诊断、四层隐私剥离、沙盒守恒试算与人工规则裁决，再编译为带 SHA-256 哈希链的只读 DuckDB 容器，通过引擎 AST 白名单与语义护栏受控 MCP 对外供数，并产出国产办公兼容交付包（WPS/Excel 三表 `.xlsx` + 公式转义 `UTF-8-BOM` `.csv` + 零外链离线 SHA-256 签核回放单 `replay.html`）供独立复核。

---

## 2. 要解决的真实问题

真实导出的政务、科创与行业表格直接喂给 AI Agent 或脚本分析时，普遍存在三类问题：

1. **脏数据与隐式语义混杂导致统计失真**：
   - 文件层：`GB18030` 乱码、`.xls` 二进制伪装为 `.csv`、未命名列 `Unnamed_*`、暴露数据库内部同步字段。
   - 值与口径层：“暂无* / 未知 / 无”等伪空值、整型 `.0` 漂移、Excel 科学计数法精度截断、同列混杂绝对数值与同比百分比（如 `第三产业行业分布信息` 10,599 行中同时存在多期累计户数与 5,286 行同比增幅，直接 `SUM` 既不报语法错又会把口径放大十几倍；16 行原表直喂模型甚至出现 12 个整数心算加错：`863,818` vs 真值 `751,716`）。
   - 拓扑与跨列矛盾：主键重复或一实体多值冲突（如泊位数/坐标打架）、连续坐标列大量以字面量 `0`/`0.0` 充当缺失（如 `拱墅区城管局停车场基本信息` 2,479 行中 `高德经度坐标` 等 6 个坐标列各有 2,041–2,453 行零占位）、跨列算术不平（如 `上市企业科技投入信息` 6,067 行中有 **4,500 行（74.2%）** `有效发明专利数 = 0` 却有非零占比，叠加 ±0.5 百分点算术偏差与占比超 100% 后全表合计 **4,962 行（81.8%）** 存在跨列算术矛盾，最大值达 `217,348%`）。
2. **个人敏感信息（PII）随整表出域**：部分开放或内部表格存在列级未打码、地址/备注等自由文本混入身份证号或人名电话的情况（如 `第二类医疗器械经营备案信息` 住所列混入有效校验位身份证号、`衢州市招投标招标公告信息` 自由文本出现无前缀联系人与电话），整表发往外部大模型会带来合规风险。
3. **生成式模型直接改表不可控、不可审计**：让大模型直接重写 CSV 或在无护栏环境下执行自由 SQL/Python，容易覆盖真实业务值、丢失记录，且无法向审核人交代改动依据与完整度守恒。

---

## 3. 核心技术方案

DataClinic 采用「**确定性内核为主、AI 只补狭窄语义缝隙**」的五阶段本地流水线（全部出入口共用 `src/engine.ts` TypeBox 统一契约）：

1. **多格式只读接入与魔数/编码防护（Ingest）**：
   - 支持 `.csv` / `.tsv` / `.jsonl`（通过 `JSON.parse` 源文本保留 64 位超安全整数无损读取，防止大整数精度丢失与误去重）/ 纯 Node 零依赖多工作表 `.xlsx`（`--sheet` 选表）与 `.parquet`；前置校验文件头魔数（直接拦截 OLE2 `.xls`、ZIP/XLSX、PDF、HTML 等伪装文件并记入审计链）；
   - UTF-8 严格解码失败时自动回退 `GB18030`，畸形语法行旁路隔离至缓存 `_malformed_rows` 并记入 `report.json`（交付 DuckDB 守恒四元组中的 `raw` 口径为成功解析入库的结构化记录数），源表全程只读。
2. **分层诊断与四层隐私检测（Inspect & Privacy）**：
   - **确定性探针**：覆盖全空/全伪空列、CDC 同步列、精确重复 vs 主键冲突拆分、伪空值、`.0` 漂移、科学计数法、时间倒挂、多维混指标与不可加守卫自动识别（自动配对 `<stem>代码 -> <stem>名称` 等价组、按函数依赖裁剪冗余维度、自动将 `%`/`元/平方米`/`上期=100`/`累计值`/`同比增长` 等写入 `clinic.semantic.yaml` `nonAdditive`），并支持挂载最多 10 张只读参照表（`--ref` / 多选拖拽）运行同构分片重复、外键断链与二元状态矛盾等保守跨表探针（全量路由人工复核）。
   - **四层隐私链**：列级强校验位（身份证 Mod-11 / 银行卡 Luhn / 手机与座机号段）→ 值级上下文消歧（区分 11 位订单/证书编号与手机号）→ `<8B` 门槛已知值跨列传染追踪 → 纯离线 CPU 本地 NER（`AstrLink Guard` v0.1.3 int8 ONNX，0.17–0.22 ms/cell）。
   - **受限单 Agent 语义探查（仅 `redacted` / `local-llm`）**：仅看通过 Fail-Closed 出域闸门脱敏后的主表与参照表列画像，排查跨列单位/属性/量级冲突、分项加总、业务逻辑与跨表 `JOIN` 一致性，由本地校验过外层 `FROM` 主键的 SQL 选择器回算命中行数（0 行拒收，全部路由人工复核）。
3. **案卷状态机、守恒试算与规则飞轮（Cases, Prove & Rules）**：
   - 仅允许 5 类封闭算子（`DropRedundantColumns`、`NormalizeColumnFormat`、`MapDictionaryValue`、`DeduplicateExactRows`、`QuarantineRows`）先在 SQLite `SAVEPOINT` 试算（主链硬校验 `DropRedundantColumns` 仅允许空/全伪空/CDC 技术列）并严守 `raw == clean + quarantined + deduplicated`（`src/prove/` 中的内存独立残差、候选打平与 Playbook 证明能力已在 `golden/run.ts` 黄金总测与单测中验证，尚未全量并入大表编译主链）；Studio 与 `DataClinicEngine` 默认阻断未裁决案卷，CLI 生产/演示建议显式加 `--fail-on-pending` 并输出到全新目录整包验真后交付。
   - 主键打平冲突（`ambiguous_tie`）禁止猜值覆盖，强制物理隔离或交人工裁决。
   - **规则飞轮（`distill -> backtest -> canary -> enforced`）**：审核员用一句中文说明驳回理由（例如「“无”在合同质量要求列代表未约定特殊条款，并非缺失值」），模型仅负责将人话转译为 5 类封闭规则（`sentinel_override` / `numeric_guard` / `column_privacy_policy` / `conflict_routing_policy` / `metric_mix_guard`）草案，经当前快照与哈希链回归账本 `golden_regression.jsonl` 回测零矛盾后，凭一次性 `DC1.*` 能力令牌生效；同构新批次分片可在 `--mode offline` 下零网零 Token 自动复诊。
4. **哈希链 DuckDB 编译、AST 只读 / Streamable HTTP MCP 与独立验真（Gate, Query-Gate & Verify）**：
   - 编译单文件 `verified_gate.duckdb`，包含 `raw_immutable_snapshot`、`quarantine_conflicts`（及去原值 `quarantine_summary_view`）、`audit_lineage_log`（三表流式内容 SHA-256 与守恒四元组上链）和 `clean_verified_view`（支持默认 `SELECT * EXCLUDE` 物理剥离、`pseudonymize` 确定性 HMAC 假名与可选 `--pseudonym-key` 跨表关联，以及 `mask_partial` 结构化局部掩码）。
   - 下游本地 `stdio` MCP、多数据集可计量 Streamable HTTP MCP 网关（`dataclinic mcp-http`，提供 `inspect_data_contract` / `query_verified_sql` / `query_verified_metric` `2+1` 动态工具、Bearer 鉴权及单 Key 并发/RPM/日行配额与 `maxOffset` 防拖库熔断）与 `deliver` 交付导出均前置调用独立 `verifyGate`（验真失败即拒查/拒导）；查询强制 `READ_ONLY` + `enable_external_access=false` + `lock_configuration=true` + DuckDB 原生五道关 AST 白名单 + 多维混指标与不可加语义护栏 + 返回层污点追踪脱敏 + `MAX_ROWS=50` 硬截断，并输出含 `provenance` 与节省 Token 估算的计量回执。
   - `src/verify/` 与编译器物理零共享隔离，支持 `npm run verify`（库内校验）和 `npm run verify:export`（零 DuckDB 校验离线单文件 `replay.html`）。
5. **默认 `DataClinic Next` 可视化工作台、原生桌面端与国产办公交付包（Studio Next & Delivery Pack）**：
   - **原生桌面工作台**：提供 macOS 原生 Swift + `WKWebView` 应用（`DataClinic Next.app`，内置 `blob:` 面板保存桥、打印桥与进程组自动回收，经 `npm run desktop:build` / `npm run desktop:open` 一键启动）与 Windows 双击启动器（`desktop/windows/Launch-DataClinic.bat` / `launch-dataclinic.ps1`），默认拉起 `DataClinic Next`（`studio-next/`，默认回环端口 `127.0.0.1:4318`）。
   - **四视图治数工作台与平等多表队列**：`DataClinic Next`（SolidJS + L1 缓存本地网关，`Host`/`Origin`/常量时间凭据防护）围绕「**工作台 → 数据体检 → 案卷复核 → 闸门交付**」组织主流程，支持最多 **11 张表**平等队列与 500 MB 流式上传、顶栏多表/多 Sheet 即时切换、`A`/`Q`/`R`/`U`/`J`/`K` 键盘驱动复核、SQL 红绿盾 5 级 AST 试探、防篡改非破坏性演练与 5 类客户端 MCP 配置生成（原 `npm run studio` 兼容保留）。
   - **国产办公交付包与离线签核**：支持一键导出 WPS/Excel 兼容 **3 表 `.xlsx`**（`洁净数据_已脱敏`、`隔离冲突核查表`、`体检与守恒验收单`）、防公式注入的 **`UTF-8-BOM` `.csv`**，以及零外链、断网用 WebCrypto / 纯 JS FIPS 180-4 SHA-256 自验哈希链与载荷摘要并支持打印/另存 PDF 的单文件 **`replay.html`**。

---

## 4. 数据合规说明（覆盖赛制 7 项必备要求）

### 4.1 数据来源
- **赛方目录与官方样例快照**：来自赛事官方站点 `hzdata.coze.site` 公开目录接口导出快照（23,897 条目录、18,501 条 5 行预览与接口状态核对），仅作目录 `--catalog` 对账、接口可用性实测统计及公共数据质量建议依据。
- **浙江公共数据开放平台公开原表**：来自浙江公共数据开放平台（`data.zjzwfw.gov.cn`）无条件/受限开放页面公开获取的 L1 级公共数据表（含报名海报点名表 18 套及增补开放表 29 套，覆盖城管、市监、科创、招投标、医药备案、教育等场景；部分历史表已打码，另含极少数自由文本遗漏打码样例，全程只读处理、绝不进入 Git 仓库）。
- **合成基准与对抗集**：仓库内自带 `golden/cases/` 8 个黄金场景、`golden/adversarial/query-gate.yaml` 54 条对抗 SQL 样本、`examples/sample-data/` 22 行最小脱敏合成表及单元测试内嵌合成表。

### 4.2 使用方案与边界
- **只读不改源表**：所有源 CSV/JSONL 以只读方式读入本地内存或临时快照，严禁就地改写原始文件；治理结果仅通过新建 `verified_gate.duckdb`、只读视图与审计回执交付。
- **不猜真值、不替官方发证**：跨行实体属性冲突、主键打平冲突（`ambiguous_tie`）与坐标零占位均不自动猜值覆盖，强制路由至人工裁决或物理隔离表 `quarantine_conflicts`；`data_health_index` 为本地工程排障指标，不替代国家数据局产权登记、知识产权登记、财政部资产入表评估或持牌测评机构认证。
- **两条明确的技术边界（如实交代）**：
  1. **哈希链防篡改边界**：`audit_lineage_log` 与 `gate_receipt.json` 用于事后防单点无感篡改（Tamper-Evident），但当前为本地哈希链、尚未接入外部只追加账本或第三方时间戳锚定，无法独立阻止拥有整机控制权的运行者重跑整库；赛后优先补齐 `chain_head_hash` 外部时间戳锚定。
  2. **全表编译期 NER 与本地容器边界**：编译期已对全表每一行跑确定性结构化 `valueRules`（拦截手机号/座机/身份证/银行卡/邮箱），但为控制大表延迟与避免地名/机构名误杀，刻意不对全表逐行运行 ONNX NER——抽样行之外的纯自由文本裸人名需配合 Studio 抽样风险提示与 `column_privacy_policy (force_exclude)` / `--sensitive-cols` 兜底；同时 `.duckdb` 库内为满足行守恒与追溯保留了 `raw_immutable_snapshot`，仅可在可信本地运行，外部 AI 只能接入只读 MCP，跨主体交付只读证明材料时仅导出脱敏后的 `replay.html` 与 `gate_receipt.json`。

### 4.3 隐私保护
- **三档出域开关（「不出境 ≠ 不出域」）**：
  - `--mode offline`（默认）：物理禁止任何外网调用；确定性探针、规则复诊与 37MB 本地 ONNX NER 全部在本机 CPU 运行。
  - `--mode local-llm`：仅允许连接本机或私有内网模型端点，原始数据物理不出客户可控空间。
  - `--mode redacted`：仅允许境内合规模型端点，且强制经过四层 PII 检测、RFC 4648 小写 Base32 确定性 HMAC 假名化与 Fail-Closed 出域闸门；规则提炼（`distill`）零原始业务行出域，单 Agent 诊断仅传剥离 PII 后的列摘要、统计计数与脱敏样本，全部出域文本全量留档 `outbound_payload.json` 并将 SHA-256 锚入审计链（实测演示链路手机号/身份证泄露均为 `0 / 0`）。
- **物理剥离与防侧信道泄漏**：`clean_verified_view` 使用 DuckDB 原生 `SELECT * EXCLUDE (...)` 物理移除敏感列；`audit_lineage_log.detail_json` 与 `gate_summary.md` 的 `sampleDiffs` 同步对已剥离敏感列、字典映射及行内 PII 做 `[REDACTED]` 掩码，堵住下游通过审计视图反查明文的侧信道。

### 4.4 授权范围
- **赛期公共数据用途限定**：本次调用的赛事目录快照与浙江开放平台 L1 公共数据仅限于本届赛事内的质量体检、原型演示与公共数据改进建议撰写，严禁将原始公开表或其简单清洗副本擅自对外公开分发或直接转卖。
- **客户生产环境责任边界**：DataClinic 是运行在用户自有终端或内网环境中的本地工具，不提供公有云托管洗表服务，也不代客户持有、收集或转授权任何原始业务数据。用户在自身业务中导入自有数据或已获合法授权的第三方/公共数据时，须确保具备相应的数据使用与个人信息处理合法授权，DataClinic 仅在用户本地授权边界内以只读方式执行合规前置核查与只读供数。

### 4.5 算法风险
- **生成式模型幻觉与越权风险控制**：受限单 Agent 仅在显式开启 `--mode redacted | local-llm` 时介入语义探查与中文理由转译，**严禁直接修改原表、严禁绕过人工审核自动批准**；所有语义发现的受影响行数均由本地 SQL 选择器确定性回算（0 行自动拒收），模型自由文本说明单独隔离为参考假设，且所有单 Agent 提单及伪造 `nonai-*` 编号强制路由至 `AWAITING_HUMAN` 待人工复核。
- **本地 NER 模型漏检与误报风险控制**：37MB 离线 CPU NER 模型采用强校验位、上下文消歧与 `<8B` 已知值追踪下限防误杀（`临平区知识产权专利` 阴性对照在 50 行 / 250 格全层演示与 300 行 / 1,200 格 ONNX NER 专项抽样中均保持 **0 误杀**，另在 50,000 行全表抽样 2,000 行四层检测中 **0 误报**），并将全表漏检边界明确前置提示，避免“过度依赖单一概率模型”。
- **规则过拟合与漂移风险控制**：系统仅允许 5 类封闭声明式规则，物理杜绝模型生成任意 Python/SQL 代码；每条草案必须通过当前快照与哈希链回归账本 `golden_regression.jsonl` 的零隐性矛盾回测，并遵循 `draft -> backtested -> canary -> enforced` 灰度晋升；跨表/跨机构不强行自动套用，仅面向同一机构同构周期表或分片复用。

### 4.6 成果归属
- **工具软件权属**：DataClinic 核心代码、通用架构及文档归参赛团队所有。源码已公开供查阅，项目许可证待定。
- **用户数据、规则与衍生品权属**：用户基于自有或合法授权数据在本地运行 DataClinic 所生成的 `clinic.rules.json` 业务规则库、治理后的洁净视图、`replay.html` 审计材料及后续融入实质性智力劳动形成的分析报告或应用服务，全部权益归数据持有方/使用方所有；工具本身不上传、不截留也不主张对客户数据及其衍生品的任何权属。
- **人机协同责任界定**：AI 仅承担病灶定位提示与规则草案转译，不具备最终裁决权；涉及业务口径豁免、冲突隔离或放行编译的关键操作均需由人工审核员确认并留痕，对应合规责任与业务决策归属清晰可追责。

### 4.7 安全管理措施
- **网络与端点管控**：默认离线运行，内置海外模型与非境内/非本地端点拦截校验；Local Studio 仅绑定本地回环地址，强制校验 `Host` / `Origin` 与 `X-Studio-Token` 抵御 DNS Rebinding 与跨站写请求，并附带 `Cross-Origin-Resource-Policy: same-origin` 与 `X-Frame-Options: DENY`。
- **契约鉴权与能力令牌**：CLI、Local Studio 与 MCP 共用 `src/engine.ts` TypeBox 唯一契约门面，按 `human-operator` / `diagnostic-agent` / `downstream-ai` 三类主体最小权限隔离；高危动作（强行提交、规则晋升 `enforced`）需一次性 `DC1.<payload>.<hmac>` 能力令牌与 `caseVersion` 乐观锁；源表变动立即触发 `SOURCE_HASH_DRIFT` 阻断编译。
- **查询沙箱与防篡改审计**：下游 MCP 强制 DuckDB `READ_ONLY`、`enable_external_access=false`、`lock_configuration=true` 与五道关原生 AST 白名单，阻断写操作、`read_csv` 越权读盘及直查原始表；HMAC 假名密钥落盘严格锁定 `0600` 权限；所有正常操作与被拒/畸形请求均记入 SHA-256 哈希链（被拒请求不落原始输入），由物理零共享的 `src/verify/` 独立核验。

---

## 5. 商业定位与 OPC 四步现实演进路径

遵循「原始数据 0 离机、加工逻辑可复核、公开源码便于复核、先现金流造血再破单人上限」原则，DataClinic 规划为**四步先后演进的 OPC 商业路径**（而非空泛的大政企总包或违背“数据不出域”的代客洗表外包）：

1. **第一步：公开核心源码（Day 0）**：
   - 将 CLI 核心、确定性探针、完整四层隐私链（含 37MB 本地离线 ONNX NER）、基础 AST 只读 MCP 与独立验真器 `verify` 的源码公开供查阅，许可证待定。这让评审方能直接复核实现，降低隐私与安全工具“敢不敢装进本地”的第一道信任门槛。
2. **第二步：国内「迷你 FDE（微型前场部署）」（Month 1–3，近景造血）**：
   - 面向决策链短、有明确交付验收标准的**临床/高校科研课题组、中小垂类 AI 应用团队与高频财务/运营对账团队**，由人带工具在客户本机或私有环境完成 2–4 天驻场/远程协助配置（原始数据 0 离机，规避托管代洗的《个保法》风险），交付贴合其业务表的封闭规则库（内置临床科研、招投标合规、财务对账 3 套预置起点模板）、国产办公交付包、受控只读 MCP 与可核验账本，快速实现早期正向现金流并沉淀真实脏表规则。
3. **第三步：国内可计量 Streamable HTTP MCP 对外供数网关（Month 2–6，生态连接与按次变现）**：
   - 基于已落地的 `dataclinic mcp-http` 多数据集只读网关（`/mcp/:datasetId`、`2+1` 动态工具、Bearer 鉴权、`GateAccessGuard` 单 Key 并发/RPM/日行配额与 `maxOffset` 防拖库熔断），对接魔搭/支付宝 A402、百炼等按次计费生态，帮助 OPC 与中小数商将本地表一键封装为「原表不离手、AI 算不错、按次可计量收费」的合规供数接口，以商业网关授权或轻托管变现。
4. **第四步：海外 Local-First 桌面买断 Pro 版与 90 天止损协议（Month 3–12，打破单人线性天花板）**：
   - 将一线验证出的高频刚需（原生桌面壳、平等多表与多 Sheet 接入、周期表批处理与漂移告警、外部时间戳锚定、GDPR/英文实体识别）封装为零命令行双击桌面软件，切入欧美成熟桌面买断市场（本土政企分层包装与断网交付细则详见 [中国政企商业化与离线交付手册](../commercial/CHINA_MONETIZATION_AND_DELIVERY_MANUAL.md)）。同时设立 **90 天真实付费验证止损线**：赛后 90 天内若既未跑通付费迷你 FDE / HTTP MCP 试点、也未验证出海外买断意向，则停止商业化硬撑，将项目作为可审计的本地数据工具持续留存社区。

---

## 6. 当前实测可验证基线

- **契约与自动化测试**：`npm run contracts:check` 通过、`npm run typecheck` 与 `npm run build` 0 错误；全仓 **27 个测试文件、26 个测试套件、318 项自动化测试**（零外部模型/赛题数据裸克隆环境 **314 项直跑全绿 + 4 项本地 ONNX/赛题实表条件验证**，完整环境 **318/318 通过，0 失败**）；`npm run eval` **9/9** 黄金场景（`GC-001`..`GC-008` + **54 条**正反 SQL 对抗用例：35 条拒绝、19 条放行）通过。
- **大样本实表压测、18 组模型消融与 3 轮隐私红队**：
  - **145 张去重真实开放表批量压测**：精准拦下 4 份二进制伪装 `.xls`（`SCHEMA_INVALID`），其余 **141/141 张**有效表纯离线编译并通过独立只读验真（`--receipt` 10 项全绿）。
  - **18 组模型与目录消融评测**（详见 [OFFLINE_MODEL_EVAL_REPORT.md](./OFFLINE_MODEL_EVAL_REPORT.md)）：脱敏云端跨列深查 `7/7` 命中；8B–30B 本地开源及 4-bit 量化模型在 5 类封闭规则提取上 **15/15（100%）** 追平云端；37MB 离线 CPU NER 在 5 张实表正文检出 `1,599` 处隐式隐私，并在 `1,200` 格专利阴性对照与 `2,000` 行全表抽样中保持 **0 误杀**。
  - **58 张真表 × 3 轮红队对抗加固**：高敏隐私 **0 泄露**、正常业务字段留存 **97.5%–100%**。
- **桌面工作台与交付包实测**：默认 `DataClinic Next`（`npm start` -> `studio-next`）、macOS 原生 `DataClinic Next.app`（Swift + `WKWebView`）与 Windows `Launch-DataClinic.bat` 启动器均已过单测与构建校验；WPS/Excel 3 表 `.xlsx`、公式转义 `UTF-8-BOM` `.csv`（前置强制 `verifyGate` 验真）与零外链离线签核单 `replay.html` 均支持一键导出并经独立验真。
- **4 套端到端实表 Demo**（位于 [demos/](../../demos/README.md)）：
  - **Demo 1（混指标与 AI 对比 + 语义发现 + ONNX NER）**：`第三产业行业分布信息`（10,599 行）零手动规则护住 8 列并拦下未分组 `SUM`（分组查询 7 ms 返回、估算节省 `349,141` Token），16 行原表直喂模型误算 `863,818` vs 真值 `751,716`（偏高 14.9%）；`上市企业科技投入信息`（6,067 行，SQL 真值 `4,500` 行分子为 0 却有非零占比、±0.5 百分点容差合计 `4,962` 行算术矛盾）单 Agent 发现 5 项语义异常并经本地 SQL 选择器确定性回算命中行数。
  - **Demo 2（规则飞轮）**：`中外合作办学`（175 行）与 `招投标合同` 分片 01（50,000 行）经一句中文理由提炼规则并回测过审（10 项独立验真通过）；同构分片 02（50,000 行）在 `--mode offline` 下 0 网络 0 Token 离线复诊消除 `nonai-sentinel-质量要求` 误报（`v0.3.0` 扩展哨兵词表后实测 **2,913 → 0 行**、耗时约 1.6 秒；初版基线词表口径为 `2,817 → 0 行`）。
  - **Demo 3（魔数拦截与篡改验真）**：`镇海区公厕` OLE2 `.xls` 伪装拦截、`江山市公厕`（GB18030）`56 = 56 + 0 + 0` 编译过 **10 项独立验真**；手改闸门数据库副本中的 1 格或删 1 行后，独立验真分别触发 `CHAIN_BROKEN` / `CONSERVATION_VIOLATED`；零外链 `replay.html`（~46.8 KB）单字节篡改即报错。
  - **Demo 4（可计量 Streamable HTTP MCP 供数网关）**：`dataclinic mcp-http` 多数据集网关（`/mcp/:datasetId`）验证 Bearer 鉴权、`2+1` 动态工具只读查询、单 Key RPM/并发/日行配额记账与 `maxOffset` 防拖库熔断。
  - **工作台实表审查**：`拱墅区城管局停车场基本信息`（2,479 行 × 30 列，实测 `data_health_index = 48.1` / D 级）自动剔除 5 个全伪空列与 24 条重复行（`2,479 = 2,455 + 0 + 24`，10 项独立验真全绿），将 6 个经纬度坐标列的零占位路由至人工待裁并拦截直查原表 SQL。

### 界面与离线签核实拍

**1. 5 步「现场主舞台」对照视图（裸表直喂 AI 翻车 vs 数诊可信闸门，Step 4 越权查询红盾 `QUERY_REJECTED` 实证）**

![Local Studio 5 步现场主舞台对照视图](../assets/studio-stage-hero-light.png)

**2. 零外链离线治理签核回放单（`replay.html` 断网重算哈希链与载荷 SHA-256、行守恒校验与打印/PDF 签核）**

![零外链离线治理签核回放单 replay.html](../assets/replay-offline-signoff.png)
