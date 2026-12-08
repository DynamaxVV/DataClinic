# DataClinic（数诊）中国政企商业化包装与物理断网交付手册

> **适用版本**：DataClinic `v0.4.0`  
> **文档性质**：中国本土商业化分层、示意性报价结构与政企私有化交付实施手册。  
> **价格口径提示**：本文中全部套餐切分、人日估算与价格区间均属**示意性商业包装（Illustrative Commercial Packaging）**，用于售前核算、项目试点报价与商务结构设计，不代表既定中标价或挂网目录价。  
> **合规口径声明**：DataClinic 输出的 `data_health_index`（0–100 分及 A–D 分级）属于本地确定性前置数据质量指标，其元数据一致性检查逻辑参考对齐 GB/T 48562-2026（2027-05-01 实施），**非 CNAS/CMA 持牌机构官方测评结论，不构成合规过审、数据交易挂牌或资产入表背书**。

---

## 一、中国本土目标客群与采购现实

在中国政企、科研与中小团队场景中，数据治理工具能否成交，往往不取决于功能列表有多长，而取决于三件事：**原始数据是否离机、交付物能否进现有审批流归档、采购主体与预算口是否匹配**。以下是四类核心客群的真实需求与采购约束。

| 目标客群 | 典型预算口与审批周期 | 核心痛点 | 常见采购卡点 | 现实切入方式 |
|---|---|---|---|---|
| **省/市政务数据局与公共数据运营机构** | 财政信息化立项 / 运营服务外包；6–12 个月 | 开放目录与授权出库前的脏表（`.xls` 改后缀、GB18030 乱码、自由文本 PII 漏打码、跨期混指标）频发，人工抽查覆盖面低 | 招投标与供应商资质门槛高；严守“所商分离”，不接受外部无资质团队拷走原表代洗，也不采买“替官方发证”工具 | 定位为部署在供给方或受托运营方内网的**本地前置安检仪与封闭规则闸门**；早期随集成商或二级开发商项目联调切入，不作为单人团队直签大单主战场 |
| **国企数据治理与财务内审部门** | 部门技术服务 / 内控合规专项；1–3 个月（20 万以下常见小额询价） | 月度 ERP、招投标公告、资金流水直接喂给内部 AI 助手或分析脚本时，易出现 0 元占位、科学计数法截断、银行卡/手机号泄密及口径静默错算 | 要求内网离线运行、原始表零离机、问责链条清晰；结果必须能直接用 WPS/Excel 打开并打印签字存档 | 从财务对账、招投标台账等固定周期表切入，以预置规则包 + 三表 `.xlsx` 交付包 + 离线 `replay.html` 签核单完成部门内验收 |
| **科研院所、医院临床课题组与咨询交付团队** | 课题经费 / 项目外协与工具报销；1–4 周 | 临床随访表与调研表含大量患者姓名、现病史与住址，严禁上传公有云；手工 `Ctrl+F` 易漏掉自由文本敏感信息或破坏患者 ID 分组结构 | 缺少专职运维，排斥复杂命令行与重型部署；对误杀非敏感编号（如标本号、专利号）极其敏感 | 直接交付单机桌面工作台（macOS `DataClinic Next.app` / Windows 双击启动器）+ 本地 CPU 离线 NER 与确定性假名，或 2–4 天驻场/远程规则配置 |
| **OPC 一人公司与独立 AI/数据交付顾问** | 项目制服务毛利内部覆盖 / 客户项目工具费；即时决策 | 帮中小企业做 AI 接入、知识库建表或运营对账时，客户不敢交出涉敏原表；手工写脚本清洗后一旦下游 AI 算错数，拿不出逐行守恒凭证自证清白 | 个人主体扛不起《个保法》受托代洗赔付责任；低客单 SaaS 或通用插件在中国个人市场付费意愿极低 | 采用**「迷你 FDE（微型前场部署）」**模式：人带工具进入客户本机或内网，原始数据零离机，2–4 天配齐规则库、只读 MCP 与验真账本，按结果交付收费 |

### 采购现实中的三条红线判断

1. **不做“收走原表代客洗表”外包**：把涉敏原始表拷离客户环境，不仅直接破坏 DataClinic “数据不出域”的核心价值，还会让交付方背上《个人信息保护法》受托处理赔付风险与客户内审问责。所有交付必须坚持**工具进场、原始表零离机**。
2. **不把通用本地清洗工具包装成国内 C 端高价 SaaS**：国内个人端已有免费 Power Query、WPS 与低价办公插件，强卖纯个人软件订阅难以覆盖获客成本；国内现金流应优先来自**有明确验收节点的项目配置与政企离线交付套件**。
3. **如实限定规则复用范围**：当前规则引擎中的 4/5 类规则按精确字符串列名绑定（见 [docs/contracts.md](../contracts.md)），**成立范围是同一机构、同一套 Schema 的周期表或跨月分片离线 0 Token 复跑**，不向客户夸大为“跨公司异构表自动零配置复用”。

---

## 二、四层商业包装与示意性定价结构

> 以下包装分层与报价区间均为**示意性商业方案（Illustrative Commercial Packaging）**，实际签单按客户表数量、Schema 复杂度、驻场天数与安全评测配合度核算。

| 层级 | 产品与服务形态 | 目标买单方 | 核心交付内容 | 示意性定价区间 | 商业定位 |
|---|---|---|---|---|---|
| **Tier 1**<br>源码公开的 CLI 内核 | 本地内核与验真工具链，项目许可证待定 | 开发者、政企安全评估人员、交付接收方 | 完整 CLI（`diagnose` / `gate` / `deliver` / `verify` / `verify-export` / `mcp` / `studio`）、全套确定性探针、完整四层隐私链（含 Apache-2.0 许可的 37MB `AstrLink Guard` 本地 CPU ONNX NER 运行时）、5 类封闭算子与规则飞轮、DuckDB AST 五道关查询闸门、物理隔离独立验真器 | **¥0（永久免费）** | 解决隐私工具“敢不敢装进本地/内网”的信任门槛；确保任何验收方都能零成本离线验真 |
| **Tier 2**<br>单机原生桌面工作台 | `DataClinic Next`（macOS `DataClinic Next.app` + Windows 启动器） | 科研课题组、业务分析师、合规顾问、独立交付人员 | 默认 `DataClinic Next`（`studio-next/` SolidJS + L1 缓存本地网关）+ 原生 Swift AppKit + `WKWebView` 应用（`studio-next/dist/DataClinic Next.app`，内置 `blob:` 面板保存与打印桥，无 Electron 体积膨胀）、Windows 零依赖启动器（`Launch-DataClinic.bat`）、最多 11 张表平等队列与多 Sheet 切换、5 客户端 MCP 配置生成、WPS/Excel 三表 `.xlsx` + `UTF-8-BOM .csv` + 离线 `replay.html` 一键导出 | **¥399 – ¥999 / 席位**<br>（单机一次性买断，含 12 个月版本更新）<br>5 席团队包 **¥1,800 – ¥4,500** | 消除终端命令行门槛，适配课题经费报销与标准化桌面采购；并为海外 Local-First 买断版统一封装形态 |
| **Tier 3**<br>政企离线规则包、可计量 HTTP MCP 网关与迷你 FDE | 行业离线规则集 + `dataclinic mcp-http` 供数网关 + 迷你 FDE 配置 | 国企财务/内审/招投标部门、临床科研项目、中小数商与垂类 AI 团队 | 面向招投标合规、财务对账、临床科研的离线规则模板包（`examples/rules/presets/`）、多数据集可计量 Streamable HTTP MCP 供数网关（`dataclinic mcp-http`，含 `/mcp/:datasetId` 路由、`2+1` 动态工具、Bearer 鉴权、`GateAccessGuard` 单 Key 并发/RPM/日行配额与 `maxOffset` 防拖库熔断，可对接魔搭/支付宝 A402、百炼按次计费生态）、标准签核归档模板与 2–4 人日“迷你 FDE”口径对齐联调 | 迷你 FDE 单次配置交付：**¥8,000 – ¥35,000 / 项目**<br>部门级年度套件 / 商业 HTTP MCP 网关授权：**¥28,000 – ¥80,000 / 年** | 国内近景现金流与生态连接主力：2–4 天完成工具进场交付，并支持数商按次合规对外供数 |
| **Tier 4**<br>私有化驻场集成与行业规则库定制 | 物理隔离内网集成 + 定制插件与专有文书适配器 | 省/市政务数据运营方、大型国企数据平台、集团内审与风控条线 | 客户物理隔离内网驻场部署与终端适配、定制 `DiagnosticPlugin` 领域诊断插件（挂载企业自有主数据或离线字典库）、按需研发输出侧 `ExportAdapter` 专有文书适配器（如内部预检底稿、审计工作底稿）、对接客户内网私有模型网关（vLLM / Ollama / 私有 DeepSeek 或 Qwen 节点）、二期定制外部时间戳/只追加账本对 `chain_head_hash` 的锚定集成 | **¥80,000 – ¥250,000+ / 项目**<br>（按插件数、驻场人日与内网安全评测工作量核算） | 高客单私有化专案：在现有通用内核外通过插件边界解耦行业定制，避免核心代码分叉 |

### 商业推进先后顺序（四步务实路线）

1. **第一步 · 公开源码供复核（Day 0）**：不阉割开源权重（37MB 本地离线 ONNX NER 留在免费层），任何客户和评审方均可离线复核源码与 `replay.html` 验真逻辑。
2. **第二步 · 迷你 FDE 先拿现金流（Month 1–3）**：以 Tier 3「迷你 FDE」切入决策链短的临床课题组、中小垂类 AI 团队与高频财务/招投标对账部门，工具进场、原始数据 0 离机，2–4 天完成交付并沉淀一线规则经验。
3. **第三步 · 可计量 HTTP MCP 对外供数出口（Month 2–6）**：依托 `dataclinic mcp-http` 多数据集网关与单 Key 配额防拖库机制，对接魔搭/支付宝 A402、百炼等按次计费生态，以商业网关授权或轻托管帮助中小数商合规变现。
4. **第四步 · 桌面买断破单人上限（Month 3–12）**：将高频刚需沉淀为 Tier 2 零命令行 `DataClinic Next` 原生桌面工作台并拓展海外 Local-First 买断市场（附 90 天真实付费验证止损线）；待案例成熟后再以合作方式承接 Tier 4 政企驻场集成。

---

## 三、政企物理断网环境端到端交付 SOP

本节面向实际交付工程师与客户内网运维人员，给出从离线介质入场到业务签字验收的标准操作步骤（Standard Operating Procedure）。全部环节默认在物理断网终端（`--mode offline`）执行，原始表格全程只读。

```mermaid
flowchart LR
    S0["Step 0 离线介质校验<br/>只读挂载 + 断网自检"] --> S1["Step 1 多格式接入<br/>魔数拦截 + GB18030 回退"]
    S1 --> S2["Step 2 四层本地脱敏<br/>校验位/消歧/追踪/ONNX NER"]
    S2 --> S3["Step 3 HITL 与规则飞轮<br/>5 算子 SAVEPOINT + 回测"]
    S3 --> S4["Step 4 DuckDB 闸门与 MCP<br/>行守恒 + AST 五道关"]
    S4 --> S5["Step 5 办公交付包与验真<br/>3 表 .xlsx / BOM CSV / replay.html"]
```

### Step 0｜入场前离线介质准备与环境锁死

1. **离线介质核验**：将提前制备好的 Node.js 20+ 运行时、依赖包目录、DataClinic 仓库包以及可选的 37MB `AstrLink Guard` v0.1.3 int8 ONNX 模型包（由 `scripts/pull-ner-model.ts` 在外网下载并生成清单校验和）拷入内网工作机。运行时通过 `O_NOFOLLOW` 单次内存读取加载模型字节，防符号链接篡改与 TOCTOU 竞争。
2. **源表只读权限**：将客户原始表格目录设为只读（`chmod -R a-w` 或挂载只读卷），严禁在源目录生成运行产物。
3. **启动方式选择**：
   - **业务/内审人员（图形界面）**：macOS 执行 `npm run desktop:open` 或直接双击 `studio-next/dist/DataClinic Next.app`；Windows 双击 [desktop/windows/Launch-DataClinic.bat](../../desktop/windows/Launch-DataClinic.bat)（调用 [desktop/windows/launch-dataclinic.ps1](../../desktop/windows/launch-dataclinic.ps1)）。桌面壳强制监听 `127.0.0.1` 随机空闲端口，校验 `Host`、`Origin` 与 `X-Studio-Token`，拦截外部页面跳转，关闭窗口时自动清理 Node 进程组。详见 [desktop/README.md](../../desktop/README.md)。
   - **交付工程师（批处理 CLI）**：全程显式携带 `--mode offline`（默认即离线），物理阻断任何外网调用。

### Step 1｜多格式只读接入与文件层拦截（Ingest）

- **支持格式**：`.csv`、`.tsv`、`.jsonl`、纯 Node 零依赖多工作表 `.xlsx`（通过 `--sheet <工作表名>` 显式选表）与 `.parquet`。
- **魔数与伪装文件拦截**：在解析正文前先校验文件头魔数，拦截把二进制 OLE2 `.xls`、ZIP/XLSX、PDF、HTML 改后缀伪装成 `.csv` 的脏文件，返回统一审计信封 `SCHEMA_INVALID` 并写入审计哈希链；对于合法后缀 `.xls` 文件，返回明确格式转换提示而不输出静默乱码。
- **编码回退与坏行隔离**：严格按 UTF-8 解码，遇到历史政务/ERP 导出的中文编码失败时自动回退 `GB18030`；列数错位或引号闭合异常的语法坏行隔离至 `_malformed_rows`，不中断整表体检；大表接入自动拦截高危笛卡尔自连接。

```bash
# 离线只读体检示例（.xlsx 可通过 --sheet 指定工作表）
npm run diagnose -- /path/to/source.xlsx --sheet Sheet1 --mode offline --strategy non-ai --out runs/audit-check
```

### Step 2｜四层本地隐私检测与物理剥离（4-Tier Local Privacy Redaction）

系统按顺序执行四层本地检测，不依赖外网 API：

1. **第一层 · 列级语义与强校验位**：结合列名模式与数学校验位识别居民身份证（Mod-11 校验位）、银行卡号（Luhn 校验）、手机号与座机号段、电子邮箱。
2. **第二层 · 值级规则与上下文消歧**：内置 Unicode 等长索引防护，过滤 11 位订单号、合同编号、专利号等非敏感长数字，控制阴性表误报（50,000 行公开专利阴性对照实测 0 误杀）。
3. **第三层 · `<8B` 门槛已知值跨列传染追踪**：将已确认的高敏值建入会话指纹集合，追踪同一手机号、身份证号或账号换列出现在备注、经办说明或地址栏的情况。
4. **第四层 · 纯离线 CPU 本地 NER**：启用 37MB `AstrLink Guard` v0.1.3 int8 ONNX 模型在普通 CPU 上识别自由文本中的人名、住址与联系方式（实测约 0.17–0.22 ms/格），并维护不含明文的哈希缓存加速重复文本扫描。

**脱敏与物理移除机制**：
- 需保留分组统计结构的敏感标识，使用 RFC 4648 小写 Base32 确定性 HMAC 假名替换（HMAC 密钥文件权限锁定 `0600`）。
- 被判定的高敏列（以及通过 `--sensitive-cols` 或规则 `column_privacy_policy: force_exclude` 指定的列）在编译 `clean_verified_view` 时以 DuckDB 原生 `SELECT * EXCLUDE (...)` 物理移除，且在审计详情与样本预览中统一掩码为 `[REDACTED]`。

### Step 3｜人机协同裁决与 5 算子封闭规则飞轮（HITL & Rule Flywheel）

1. **封闭算子试算**：系统严禁大模型直接改写原表或生成自由 Python/SQL，仅允许 5 类封闭算子在内存 SQLite `SAVEPOINT` 中试算，强制校验 `DropRedundantColumns` 仅允许空/全伪空/CDC 技术列并严守四元组行守恒（`src/prove/` 中的内存独立残差核验已在黄金总测与单测中验证）：
   - `DropRedundantColumns`（移除全空、全伪空或裸露 CDC 同步列）
   - `NormalizeColumnFormat`（整型 `.0` 漂移、空白与格式归一）
   - `MapDictionaryValue`（显式确认的伪空值或字典映射）
   - `DeduplicateExactRows`（全业务列精确重复行去重）
   - `QuarantineRows`（跨行冲突或越界异常行物理隔离）
2. **人工待裁与防误杀护栏**：跨行实体属性冲突、主键打平冲突（`ambiguous_tie`）、连续坐标零占位、高歧义词（如「无」在临床过敏史、联合体投标列属于有效业务结论）一律转入 `AWAITING_HUMAN` 待审核员拍板。可在 Local Studio 中用单键 `A`（批准）/ `Q`（隔离）/ `R`（驳回）处理，也可通过 5 步「现场主舞台」向业务负责人直观展示对比效果。
3. **5 类封闭规则沉淀与行业预置**：驳回系统默认建议后，可将业务口径固化为 5 类封闭声明式规则（`sentinel_override`、`numeric_guard`、`column_privacy_policy`、`conflict_routing_policy`、`metric_mix_guard`），仓库已内置 3 套行业起步模板供直接参考与二次修改：
   - 临床科研：[examples/rules/presets/clinical-research.rules.json](../../examples/rules/presets/clinical-research.rules.json)
   - 招投标合规：[examples/rules/presets/bidding-compliance.rules.json](../../examples/rules/presets/bidding-compliance.rules.json)
   - 财务对账：[examples/rules/presets/finance-reconcile.rules.json](../../examples/rules/presets/finance-reconcile.rules.json)
4. **回测与防漂移编译门禁**：所有新规则必须先在当前快照与哈希链回归账本 `golden_regression.jsonl` 上回测零隐性矛盾，再按 `draft -> backtested -> canary -> enforced` 晋升；编译时强制校验 `caseVersion` 乐观锁、源文件 SHA-256（变动即报 `SOURCE_HASH_DRIFT` 阻断编译）及一次性 `DC1.<payload>.<hmac>` 能力令牌。新批次同构分片或周期表到账后，带 `--rules <rules.json>` 在 `--mode offline` 下零网络零 Token 复诊。

### Step 4｜只读 DuckDB 闸门编译与 AST 查询防火墙

```bash
# 编译可信数据闸门（生产/交付建议显式加 --fail-on-pending 并输出到全新目录；试用灰度规则可加 --include-canary）
npm run gate -- /path/to/source.xlsx --sheet Sheet1 --mode offline --fail-on-pending \
  --rules examples/rules/presets/finance-reconcile.rules.json \
  --out runs/finance-gate

# 为本地 AI Agent / ChatBI 启动只读受控 stdio MCP 服务
npm run mcp -- --db runs/finance-gate/verified_gate.duckdb

# 或启动多数据集可计量 Streamable HTTP MCP 供数网关（含 Bearer 鉴权、配额与防拖库熔断）
npm run mcp:http -- --dataset finance=runs/finance-gate/verified_gate.duckdb
```

编译产物与隔离保障：
- **`verified_gate.duckdb` 四项契约对象**：
  1. `raw_immutable_snapshot`：绑定 `source_sha256` 的原始只读底账（仅用于内网审计与行守恒核对，禁止下游 AI 查询）；
  2. `quarantine_conflicts`（附不含原行 JSON 的 `quarantine_summary_view`）：物理隔离的冲突与异常行；
  3. `audit_lineage_log`：以 `prev_hash` / `entry_hash` 串联的流式内容哈希链，锚定三表内容 SHA-256、视图 DDL 与行守恒四元组；
  4. `clean_verified_view`：经 `SELECT * EXCLUDE (...)` 物理移除敏感列与冗余列、并剔除隔离行后的洁净视图。
- **行守恒硬校验**：双向校验 **`raw == clean + quarantined + deduplicated`**（导入阶段语法坏行另计入 `malformed_syntax_rows`），杜绝静默丢行或猜值篡改。
- **下游 AI 查询防火墙（AST 五道关 + 语义护栏）**：MCP 进程强制锁定 DuckDB `READ_ONLY`、`enable_external_access=false`、`lock_configuration=true`，使用 DuckDB 原生 `extractStatements` 与 `json_serialize_sql` 对每条 SQL 做 AST 白名单放行（拦截写操作、多语句、`read_csv` 等本地文件穿透、直查 `raw_immutable_snapshot`），并结合 `clinic.semantic.yaml` 拦截跨量纲/混指标直接聚合，结果硬截断至 `MAX_ROWS=50`，同时在 `gate_metering.sqlite` 落盘 `provenance` 来源分档与节省 Token 估算。

### Step 5｜国产办公环境交付包导出与离线独立验真

面对不熟悉 DuckDB 或命令行、习惯在 WPS/Excel 与 PDF 上签核归档的政企与财务验收方，执行交付导出（或在 Studio「攻防与交付」面板点击「完整交付包」）：

```bash
# 导出 WPS/Excel 3 表工作簿 + 公式转义 UTF-8-BOM CSV（加 --ner 同步启用自由文本 NER 扫描）
node --no-warnings --import tsx/esm src/cli.ts deliver \
  --run runs/finance-gate --format both --out runs/finance-delivery

# 物理隔离独立验真（校验哈希链、元数据、行守恒、三表内容哈希、敏感列剥离、凭单锚点）
npm run verify -- runs/finance-gate/verified_gate.duckdb --receipt runs/finance-gate/gate_receipt.json

# 零 DuckDB 环境离线验签 replay.html（防单字节篡改与尾截断）
npm run verify:export -- runs/finance-delivery/replay.html
```

**交付包标准清单**：

1. **WPS / Excel 三表工作簿（`.xlsx`）**（纯 Node 零依赖生成，不调用 Office COM）：
   - `洁净数据_已脱敏`：与 `clean_verified_view` 严格对齐的去敏业务数据，表头经脱敏与重名去重；
   - `隔离冲突核查表`：列明 `_row_id`、脱敏主键值、病灶 ID、冲突类型、隔离原因、隔离时间与脱敏记录摘要，供业务人员逐条销项；
   - `体检与守恒验收单`：汇总源文件指纹（`source_sha256`）、审计链头哈希（`chain_head_hash`）、四元组行守恒校验结果、治理前后 `data_health_index`、物理剥离敏感列与冗余列清单、规则集 SHA-256、隐私档位、NER 启用状态及合规声明。
2. **公式转义 `UTF-8-BOM` CSV（`.csv`）**：带 UTF-8 BOM 头确保 Windows 下 WPS/Excel 双击打开中文不乱码；默认对字符串单元格前导 `=`、`+`、`-`、`@` 执行公式注入转义（防 DDE/公式执行风险）。
3. **零外链离线签核回放单（`replay.html`）**：单文件自包含、零 CDN 请求，内置 WebCrypto 与纯 JS FIPS 180-4 SHA-256 双重重算逻辑；验收人断网双击打开即自动完成全部审计条目与载荷指纹比对，并可直接点击「打印 / 另存 PDF」进入纸质或 OA 签核流。
4. **独立验真凭单（`gate_receipt.json`）**：供审计侧通过与编译器零代码共享的 `src/verify/` 做独立抽验，篡改库内 1 格或删除 1 行即刻报 `CHAIN_BROKEN` 或 `CONSERVATION_VIOLATED`。

---

## 四、国产模型与纯离线分级部署选型

DataClinic 贯彻**「不出境不等于不出域，默认不连网」**的安全原则，在 [src/llm.ts](../../src/llm.ts) 中通过 `assertCompliantLlmConfig` 写死了协议与端点白名单，代码级拦截境外模型前缀与非授权外部端点。交付时按客户安全密级在三档中择一启用：

| 部署档位 | CLI 参数 | 网络与端点约束 | 核心运行组件 | 推荐模型 / 引擎配置 | 典型适用场景 |
|---|---|---|---|---|---|
| **档位 A · 纯离线断网**（默认） | `--mode offline` | **物理零外联**，任何出网调用均被阻断 | 确定性探针 + 5 算子试算 + 规则库复跑 + 37MB `AstrLink Guard` CPU ONNX NER + 只读 MCP | 无需 GPU / 无需大模型 API；纯 CPU（8GB+ 内存即可流畅运行） | 政务涉密/非密内网、医院内网、财务内审终端、已定稿规则的周期表自动复诊 |
| **档位 B · 私有内网模型网关** | `--mode local-llm` | 仅放行回环地址（`127.0.0.1` / `localhost`）或 RFC1918 内网私有网段（`10.x` / `172.16-31.x` / `192.168.x`） | 在档位 A 基础上增加受限单 Agent 跨列语义探查（SQL 选择器回算命中行数）与中文驳回理由转译封闭规则 | 客户自建内网 OpenAI 兼容网关（vLLM / Ollama / SGLang 托管国产开源权重，如 DeepSeek / Qwen 系列） | 已部署国产算力或 GPU 推理服务器的国企、高校计算中心与中大型研发部门 |
| **档位 C · 脱敏出域 + 境内合规 API** | `--mode redacted` | 强制 **HTTPS** + 代码级境内合规端点白名单（拒绝境外端点及明文 HTTP） | 经四层隐私检测 + HMAC 假名化 + Fail-Closed 出域闸门后，仅向境内合规 API 发送无原值列画像与统计摘要；全部请求留档 `outbound_payload.json` 并锚入审计链 | 境内合规商业端点（`api.deepseek.com`、`open.bigmodel.cn`、`dashscope.aliyuncs.com`、`volces.com`、`api.siliconflow.cn`、`api.moonshot.cn`、`baidubce.com`、`hunyuan.cloud.tencent.com`、`xf-yun.com`、`minimaxi.com` 等） | 无本地 GPU 算力、需要对未知复杂表做一次性跨列隐式矛盾探查的科研课题组与中小 AI 团队 |

### 选型落地建议

- **90% 的常态化复诊应锁死在档位 A（`--mode offline`）**：一旦首期把业务口径沉淀进 `clinic.rules.json`，后续按月/按周更新的同构表或数据分片完全不需要再调用大模型，直接离线 0 Token 复跑。
- **单 Agent 权限永远受限于只读与人工复核**：即使开启档位 B 或档位 C，单 Agent 也不能修改原表、不能查看被剥离的敏感列明文，其发现项的受影响行数必须由本地 SQL 回算（0 行自动拒收），且全部单 Agent 提单强制进入 `AWAITING_HUMAN` 待人工确认。

---

## 五、合规声明、技术边界与采购责任划分

政企与科研项目立项前，须在实施方案与验收确认书中明示以下四条边界，避免交付争议。

### 5.1 `data_health_index` 非持牌认证声明

- `data_health_index`（0–100 分及 A–D 分级）是由本地确定性探针计算的前置工程质量指标，其元数据对齐项参考 GB/T 48562-2026（2027-05-01 实施）做结构化预检。
- 该分值及验收单**不构成 CNAS/CMA 持牌测评机构出具的官方检测报告**，不替代国家或地方数据局的公共数据授权审查、数据知识产权登记、财政部数据资源入表审计或数据交易所挂牌核验。

### 5.2 原始数据零离机与交付物分层红线

- **零托管原则**：DataClinic 仅运行于客户本机或私有内网，不提供公有云洗表托管，不收集、不上传、不留存任何客户原始业务数据。
- **容器与交付包严格分流**：
  - `verified_gate.duckdb` 为满足行守恒与追溯需求，内部保留 `raw_immutable_snapshot` 表；**该文件仅限在数据持有方受控内网保存，并仅通过只读 MCP 向受控下游暴露 `clean_verified_view`，严禁将 `.duckdb` 原文件直接发送给外部第三方**。
  - 面向跨部门或外部验收归档时，只交付经脱敏处理的**三表 `.xlsx`、`UTF-8-BOM .csv`、`replay.html` 与 `gate_receipt.json`**。

### 5.3 确定性兜底与两条既有技术边界（须书面告知验收方）

1. **禁止猜值，异常升级人工**：系统对跨行属性打架、主键打平（`ambiguous_tie`）、高歧义业务词及未覆盖语义异常绝不自动猜值覆盖，强制走物理隔离或人工裁决；业务放行责任归属签核人。
2. **全表自由文本 NER 扫描边界**：编译期已对全表逐行执行确定性结构化 `valueRules`（拦截手机号、座机号、身份证号、银行卡号、邮箱），但为兼顾大表性能并避免地名/机构名误杀，默认不对全表每一行执行本地 ONNX NER；导出交付包时若需对自由文本额外跑本地 NER，须显式开启 `--ner`（结果状态会自动写入 `体检与守恒验收单`），且对抽样外可能潜伏的裸人名自由文本列，应结合人工复核配置 `column_privacy_policy (force_exclude)` 或 `--sensitive-cols` 做整列物理剥离。
3. **单机本地哈希链防篡改边界**：`audit_lineage_log` 与 `gate_receipt.json` 能确定性发现事后单字节篡改、删行与尾截断（Tamper-Evident），但当前标准版本为本地单机哈希链，尚未默认对接外部只追加账本或第三方可信时间戳服务，无法单独抵御拥有整机最高权限的运行者重算整库。如客户存在跨主体司法存证或强第三方防抵赖需求，应在 Tier 4 私有化集成中为 `chain_head_hash` 增加外部时间戳锚定。

### 5.4 三方采购与合同权责切分

| 责任项 | 客户（数据持有方 / 采购方） | DataClinic 软件与交付方 | 下游 AI / 集成方 |
|---|---|---|---|
| **原始数据合法来源与授权** | 负责确认待治理表格已获合法采集、使用与个人信息处理授权 | 不持有、不代管客户原始数据，仅在客户本地终端提供只读处理工具 | 仅在获授权的只读视图范围内调用数据 |
| **业务口径裁决与签核** | 对 `AWAITING_HUMAN` 待裁案卷、豁免规则与最终编译放行签字确认 | 提供封闭算子试算、残差核验、回归账本回测与离线签核单 | 不得绕过闸门直读源表或自行修改交付表口径 |
| **出域与内网安全控制** | 确定启用 `offline` / `local-llm` / `redacted` 档位并管理内网权限与 `.duckdb` 访问范围 | 保证默认离线零外联、代码级拦截境外端点、Fail-Closed 脱敏闸门与 `outbound_payload.json` 留档 | 通过 stdio 只读 MCP 接入，遵守 AST 白名单与 `MAX_ROWS=50` 限流 |
| **产出成果与规则权属** | 享有客户自有数据生成的 `clinic.rules.json`、洁净交付包、`replay.html` 及后续分析成果的全部权属 | 保留 DataClinic 通用核心代码与文档知识产权，不主张任何客户数据与规则衍生权益 | 按主合同约定使用受控查询结果 |

---

## 相关文档入口

- 项目总览与快速上手：[README.md](../../README.md)
- 桌面工作台构建与运行说明：[desktop/README.md](../../desktop/README.md)
- 项目提交说明书与合规细则：[docs/showcase/submission-brief.md](../showcase/submission-brief.md)
- TypeBox 统一契约与错误码清单：[docs/contracts.md](../contracts.md)
- 行业预置规则模板：[临床科研](../../examples/rules/presets/clinical-research.rules.json) · [招投标合规](../../examples/rules/presets/bidding-compliance.rules.json) · [财务对账](../../examples/rules/presets/finance-reconcile.rules.json)
