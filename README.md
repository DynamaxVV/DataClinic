# DataClinic（数诊 · 本地可信数据闸门）`v0.3.0`

面向 AI Agent 的本地可信数据闸门（Local Trusted Data Gate）：打通 `Ingest -> Inspect & Privacy -> Case State Machine & Proof Gate -> Rule Flywheel -> Verified DuckDB + AST Read-Only Metering MCP + Independent Verify + Local Studio / Offline Replay` 全链路，实现「来数可验、治数可管、用数可控、调用可计量、结果可独立复核」。

![DataClinic v0.3.0 架构总览](docs/assets/architecture.svg)

## Local Studio 与离线签核界面预览

以下截图采自内置最小脱敏演示病例（`examples/sample-data/clinic_minimal_demo.csv`，22 行 × 8 列，可在工作台点击「一键载入现场演示病例」即时复现）：

**1. 5 步「现场主舞台」对照视图 · 原始脏表 → 可信数据闸门 → AI 攻防红盾 `QUERY_REJECTED` 拦截**
![Local Studio 5 步现场主舞台对照视图](docs/assets/studio-stage-hero-light.png)

**2. 零外链单文件离线治理签核回放单（`replay.html`） · 断网 SHA-256 链与载荷自验、行守恒与打印/PDF 签核**
![离线治理签核回放单 replay.html](docs/assets/replay-offline-signoff.png)

**3. 体检与隐私视图 · 四维健康度指数、行守恒与敏感列剥离矩阵**
![Local Studio 体检与隐私视图](docs/assets/studio-light-histogram.png)

**4. 攻防与交付视图 · AI 熔断演练、防篡改实时检出 `CHAIN_BROKEN`、6 项验真与交付包导出**
![Local Studio 攻防与交付视图](docs/assets/studio-trust-delivery-mcp.png)

**5. 投屏暗色模式与 390px 移动端窄屏响应式适配**
<table>
  <tr>
    <td width="72%">
      <img src="docs/assets/studio-presenter-dark.png" alt="Local Studio 投屏暗色模式" />
    </td>
    <td width="28%">
      <img src="docs/assets/studio-mobile-responsive.png" alt="Local Studio 移动端 390px 窄屏适配" />
    </td>
  </tr>
</table>

## 项目入口与核心文档

- [文档总索引](docs/README.md)：[黄金骨架](docs/architecture/GOLDEN_SKELETON.md)（架构唯一事实源）、[v0.3 设计](docs/architecture/DESIGN.md)、[外部借鉴与安全加固](docs/architecture/REFERENCE_AND_ENHANCEMENTS.md)、[自动生成契约清单](docs/contracts.md)、[ADR 架构决策](docs/adr/README.md)、[数据集区分与边界](docs/DATASETS.md)、[赛制与合规要点](docs/competition/KEY_TAKEAWAYS.md)。
- [中国政企商业化与离线交付手册](docs/commercial/CHINA_MONETIZATION_AND_DELIVERY_MANUAL.md) 与 [桌面工作台使用说明](desktop/README.md)：本土四层商业包装、物理断网交付 SOP、国产模型分级选型与 macOS / Windows 桌面启动指南。
- [变更日志](CHANGELOG.md)、[接力状态板](HANDOFF.md) 与 [架构决策备忘](DECISIONS.md)：`v0.3.0` 改动清单、实测基线与工程边界。
- [实表对比演示区](demos/README.md) 与 [客户端配置区](examples/README.md)：3 套端到端实表 Demo 脚本、行业预置规则模板与跨工作目录只读 MCP 接入配置模板。
- [三个项目总览](PROJECTS.md)：DataClinic、Yamibo 数据清理与第五元素创新赛的分工与历史基线。
- 历史归档：v0.2 代码与旧 Observable 查看台保留在本地分支 `archive/v0.2-legacy`（不推远端）。

## 已实现与后续项

| 已实现（有代码、测试与 ADR，见 [docs/adr/README.md](docs/adr/README.md)） | 后续按需补齐（非核心闸门阻塞项） |
|---|---|
| **S0 统一契约与引擎**：TypeBox 唯一事实源、`src/engine.ts`、11 错误码、3 类出口 `principal` 权限、一次性 `DC1.<payload>.<hmac>` 能力令牌与拒绝审计哈希链（`ADR-0007`） | `Shield for Data` 自由文本未授权数字硬熔断（结构化计数字段已由 SQL 确定性回算） |
| **L1 多格式只读接入与参照表挂载**：支持 `.csv` / `.tsv` / `.jsonl`（64 位超安全整数原样无损保留）/ 纯 Node 零依赖多工作表 `.xlsx` / `.parquet`（`--sheet` 指定工作表，`.xls` 返回转换提示）及最多 10 张只读参照表挂载（`ref_1..ref_10` + 关键列建索引），魔数拦截伪装文件（`GC-001`）、UTF-8 严格解码与 `GB18030` 自动回退、`_malformed_rows` 隔离与大表/跨表笛卡尔连接拦截（`ADR-0001`、`ADR-0014`） | `plugins/export-adapters/` 合规与业务文书导出插件（如三证协同预检单、入表凭单等） |
| **S1+S8 AST 查询闸门与多维语义层**：DuckDB 原生 `extractStatements` + `json_serialize_sql` AST 五道关、`enable_external_access=false` / `lock_configuration=true`、`clinic.semantic.yaml` 多维混指标与不可加守卫（自动配对 `<stem>代码 -> <stem>名称` 等价组、函数依赖剪枝、阻断未过滤不可加 `SUM`/`TOTAL` 含窗口聚合并放行 `AVG`/`MIN`/`MAX`）、返回层污点追踪脱敏（防审计元数据列别名绕过）与模板化查询、`provenance` 分档计量（`ADR-0008`、`ADR-0014`） | 赛事在线 REST API 自动拉取适配器（当前面向本地只读文件/目录接入） |
| **S2+S3 状态机与证明闸门**：案卷迁移白名单、`caseVersion` 乐观锁、源哈希漂移检测、5 类封闭算子（含 `DeduplicateExactRows`）`SAVEPOINT` 试算与 `DropRedundantColumns` 主链非空列硬拦截、跨表隔离 `{ type: "ids" }` 物化编译；`src/prove/` 独立残差核验、`ambiguous_tie` 打平升级、只收紧 Playbook 与离线只读 BM25 手册检索已在 `golden/run.ts` 与单测验证（`ADR-0009`、`ADR-0014`） | |
| **S4+S7 分层隐私与 AstrLink 本地 NER**：列级校验位（身份证 Mod-11 / 银行卡 Luhn / 手机号段）、值级规则与 Unicode 等长索引防护、`<8B` 已知值追踪、`AstrLink Guard`（v0.1.3 int8 ONNX）离线 CPU 真机推理（Rust `tokenizers` + `O_NOFOLLOW` 零 TOCTOU 加载）、HMAC Base32 假名与 Fail-Closed 出域闸门 `outbound_payload.json`（`ADR-0010`） | |
| **S5 探针升级、增强单 Agent 与规则飞轮**：全空/伪空/未命名列修复、全行重复与主键冲突拆分、科学计数法/时间倒挂/多维混指标探针、保守跨表探针（X1 分片重复 / X2 外键断链 / X3 二元状态矛盾 + 代码键优先）、增强 `--ai` 语义/跨表 `JOIN` 排查（含参照表 PII 脱敏与 `dataset` 外层主键锚定）、5 类封闭规则（`sentinel_override` / `numeric_guard` / `column_privacy_policy` / `conflict_routing_policy` / `metric_mix_guard`，含 `dimensionColumns`）与哈希链回归账本 `golden_regression.jsonl`（`ADR-0011`、`ADR-0014`） | |
| **S6 哈希链、独立验真与黄金总测**：DuckDB 流式三表内容哈希链与 `gate_receipt.json`、物理隔离的 `src/verify/`（`verify` / `verify:export`）、9 项一键黄金总测 `npm run eval`（`ADR-0012`） | |
| **S6 演播室 Local Studio、原生桌面壳与国产办公交付包**：`npm start` / 零参 `npm run studio` 与原生桌面端（macOS `dist/DataClinic.app` Swift+`WKWebView`、Windows `Launch-DataClinic.bat` 启动器），支持多文件/参照表路径挂载与脱敏 `/api/state`、「一键载入现场演示病例」、5 步「现场主舞台」对照、防篡改实时演练、WPS/Excel 3 表 `.xlsx` + 公式转义 `UTF-8-BOM .csv`（`src/export/`）与零外链可打印 `replay.html`（WebCrypto + 纯 JS FIPS 180-4 SHA-256 兜底）（`ADR-0013`、`ADR-0014`） | |
| **实表 Demo、最小样例、行业预置规则与客户端配置**：3 套实表端到端可复现脚本（[demos/](demos/README.md)）、22 行最小脱敏样例与 5 类封闭规则模板及 3 套行业预置（[examples/sample-data/](examples/sample-data/)、[examples/rules/](examples/rules/)）及跨工作目录客户端 MCP 配置模板（[examples/mcp-configs/](examples/mcp-configs/)） | |

> 表格统计与隐私判断不走 RAG，也不允许生成式模型直接重写原表或绕过确定性闸门执行任意 SQL。

## 核心设计

1. **统一契约与防绕过门面（`src/contracts/` + `src/engine.ts`）**：所有命令输入输出由 TypeBox 唯一定义，经 `npm run contracts:check` 锁定 [docs/contracts.md](docs/contracts.md) 不漂移；CLI、Local Studio HTTP 与 MCP 共用同一鉴权与一次性能力令牌校验逻辑，未授权或非法请求写入审计哈希链且不落原始文本。
2. **只读快照、分层探查与四层隐私闸门（`src/ingest/` + `src/inspect/` + `src/privacy/`）**：原始表格以只读快照导入内存/缓存 SQLite，支持二进制魔数拦截、`GB18030` 回退与畸形行旁路隔离；`--mode offline` 默认物理断网，仅在 `--mode redacted | local-llm` 下允许境内/本地端点运行单 Agent 诊断，出域前强制经过四层隐私检测（含 `AstrLink Guard` 本地 ONNX CPU NER）与 Fail-Closed 闸门。
3. **案卷状态机、守恒试算与规则飞轮（`src/cases/` + `src/prove/` + `src/rules/`）**：案卷绑定 `source_sha256` 与 `caseVersion` 乐观锁；仅允许 5 类封闭算子（`DropRedundantColumns`、`NormalizeColumnFormat`、`MapDictionaryValue`、`DeduplicateExactRows`、`QuarantineRows`）在内存 SQLite `SAVEPOINT` 中试算并校验 `DropRedundantColumns` 非空列约束与四元组行守恒 `raw == clean + quarantined + deduplicated`（`raw` 口径为成功解析入库的结构化记录数，语法坏行旁路记录于 `report.json` 与 `_malformed_rows`）；`src/prove/` 中的内存独立残差核验、打平升级与 Playbook 证明已在黄金总测与单元测试中验证，尚未全量接入大表主链编译；人工驳回可提炼 5 类封闭规则并在真实快照与历史回归账本上即时回测。
4. **DuckDB 哈希链编译、AST 只读 MCP 与独立验真（`src/audit/` + `src/gate/` + `src/query-gate/` + `src/mcp/` + `src/verify/`）**：编译单文件 `verified_gate.duckdb`（`raw_immutable_snapshot`、`quarantine_conflicts`、`audit_lineage_log`、`clean_verified_view`）并输出 `gate_receipt.json`；下游 MCP 连接与 `deliver` 交付导出均前置调用独立 `verifyGate` 验真，并锁死 `READ_ONLY`、`enable_external_access=false`、`lock_configuration=true`、`MAX_ROWS=50`、AST 白名单 + 语义混指标护栏及返回层污点脱敏；`src/verify/` 与编译器物理隔离，可独立离线核验 DuckDB、凭单或 `replay.html` 的单字节篡改与尾截断。
5. **零依赖 Local Studio 与离线 `replay.html`（`src/surfaces/studio/` + `src/replay/`）**：`npm run studio` 启动仅监听回环地址的演播室审查台，支持 `A`/`Q`/`R` 快捷键、P1–P99 直方图叠加、Step-3 验真与红/绿盾 SQL 试探及实时 SSE 同步，一键导出零外链、断网可用 WebCrypto 或纯 JS SHA-256 重算哈希链的单文件 `replay.html`。

## 目录结构

```text
DataClinic/
├── docs/                         # 项目文档总库（见 docs/README.md）
│   ├── assets/                   # 矢量架构图（architecture.svg）与 Studio 多视角实拍截图
│   ├── adr/                      # 已进代码的架构决策记录（ADR-0001..0014）
│   ├── architecture/             # GOLDEN_SKELETON.md / DESIGN.md / REFERENCE_AND_ENHANCEMENTS.md
│   ├── commercial/               # 中国政企商业化包装与物理断网交付手册
│   ├── competition/              # 赛制与合规要点（KEY_TAKEAWAYS.md）+ transcripts/ 备份
│   ├── showcase/                 # 路演材料与标靶样本对账
│   ├── DATASETS.md               # 6 类数据集来源与口径边界
│   └── contracts.md              # TypeBox 契约自动生成清单（npm run contracts:check）
├── src/
│   ├── contracts/                # S0 TypeBox 唯一契约、错误码、principal 与 DC1 能力令牌
│   ├── engine.ts                 # S0 统一执行门面与拒绝审计哈希链
│   ├── ingest/                   # L1 只读接入、魔数拦截、GB18030 回退、参照表挂载、工作区与 SQLite Worker
│   ├── inspect/                  # L2 多维确定性探针、跨表保守探针（cross-table.ts）与单 Agent 安全加固
│   ├── privacy/                  # S4+S7 四层隐私检测、HMAC 假名、Fail-Closed 出域闸门与 AstrLink ONNX NER
│   ├── cases/                    # S2 案卷状态机白名单、caseVersion 乐观锁与编译门禁
│   ├── prove/                    # S3 守恒量、5 算子 SAVEPOINT 试算、独立残差核验、Playbook 与 BM25
│   ├── rules/                    # S5 5 类封闭规则提炼、真实快照回测、回归账本与灰度生命周期
│   ├── query-gate/               # S1+S8 DuckDB AST 五道关与 clinic.semantic.yaml 多维/不可加语义护栏
│   ├── audit/                    # S6 规范化 JSON 与 SHA-256 哈希链原语
│   ├── gate/                     # L4 DuckDB 四表编译、流式内容哈希上链与 gate_receipt.json
│   ├── verify/                   # S6 物理隔离的独立只读验真器（verify / verify-export）
│   ├── replay/                   # S6 零外链单文件 replay.html 构建器与离线 SHA-256 自验模板
│   ├── export/                   # 国产办公交付包导出（WPS/Excel 3 表 .xlsx 与公式转义 UTF-8-BOM CSV）
│   ├── mcp/                      # 只读计量 MCP 服务（read-only-server.ts + metering.ts）
│   ├── surfaces/                 # CLI 出口（cli.ts）与零依赖 Local Studio 演播室（studio/）
│   ├── strategies/               # non-ai 与 single-agent 诊断策略
│   └── dsl.ts / state-machine.ts / health-index.ts / llm.ts / redaction.ts / bench.ts / reporter.ts
├── desktop/                      # 原生桌面工作台（macOS Swift+WKWebView 应用脚本与 Windows 双击启动器）
├── golden/                       # 黄金场景评测（GC-001..GC-008 + 54 条对抗 SQL，npm run eval）
├── tests/                        # 21 个测试文件、267 项单测（22 套件），覆盖全链路、多维语义、跨表联动、交付包、桌面壳、HTTP MCP 与真机 NER
├── demos/                        # 4 套可复现 Demo（ai-failure-vs-mcp / rule-flywheel / tamper-verify / http-mcp-commerce）
├── examples/
│   ├── mcp-configs/              # Cursor / Cherry Studio / Claude Desktop 只读 stdio MCP 接入配置
│   ├── sample-data/              # 22 行最小脱敏合成 CSV 样例（可离线一键跑通 gate & verify）
│   └── rules/                    # 5 类封闭规则模板（clinic.rules.json，含校验摘要）
├── plugins/
│   ├── yamibo/                   # yamibo 领域诊断插件与 100 题黄金评测集
│   └── export-adapters/          # [预留] 合规与业务文书导出插件
├── scripts/                      # 契约生成与漂移校验（gen-contracts.ts）、AstrLink 模型拉取校验（pull-ner-model.ts）
└── runs/                         # 本地运行产物（Git 忽略）
```

## 快速上手

先挂载共享缓存（或临时指定 `CRAFT_CACHE_ROOT`），再执行契约校验、类型检查、单测与黄金总测：

```bash
source /Volumes/E/cache-env.sh
npm install
npm run contracts:check
npm run typecheck
npm test
npm run eval
```

### 1. 桌面工作台（macOS / Windows）与一键启动 Local Studio（推荐）

无需记忆命令行参数，支持原生桌面应用双击启动或浏览器工作台直开，内含「一键载入现场演示病例」、5 步「现场主舞台」对照视图、拖入表格（`.csv` / `.tsv` / `.jsonl` / `.xlsx` / `.parquet`）、多 Sheet 切换与一键导出 WPS/Excel 交付包和 `replay.html`：

```bash
# macOS 原生 Swift + WKWebView 应用（产物输出至 dist/DataClinic.app，关闭窗口自动回收后台进程）
npm run desktop:build
npm run desktop:open

# Windows 零依赖双击启动器（无需 Electron，自动拉起独立窗口 Edge/Chrome 并在关闭后清理进程）
# 双击 desktop/windows/Launch-DataClinic.bat（底层调用 desktop/windows/launch-dataclinic.ps1）

# 或直接零参数启动浏览器版 Local Studio（默认 127.0.0.1:4318，端口占用自动回退）
npm start
# 显式传入已有产物目录、只读参照表与本地 CPU NER 模型
npm run studio -- --run runs/demo-gate --source /path/to/data.xlsx --sheet Sheet1 --ref /path/to/ref.csv --ner-model-dir /path/to/models/astrlink-guard
```

> 桌面端构建参数、快捷键与排障说明见 [desktop/README.md](desktop/README.md)。

### 2. CLI 单表/跨表诊断与编译验真（`diagnose` / `gate` / `verify` / `mcp`）

```bash
# 纯离线确定性扫描（默认 --mode offline，物理阻断外网调用；.xlsx 可加 --sheet）
npm run diagnose -- /path/to/data.csv --mode offline --strategy non-ai --out runs/demo-check

# 主表 + 参照表跨表联查（支持 --ref 或额外位置参数，最多 10 张参照表）
npm run diagnose -- /path/to/primary.csv --ref /path/to/ref.csv --mode offline --out runs/demo-xtab

# 脱敏网关 + 境内/本地模型单 Agent 深度语义与跨表 JOIN 排查（--ai 等价于 --mode redacted --strategy single）
npm run diagnose -- /path/to/data.csv --ai --out runs/demo-redacted

# 编译 verified_gate.duckdb + gate_receipt.json + cases_manifest.json + 即用 mcp_config.snippet.json
# （Studio 与 DataClinicEngine 默认阻断未裁决案卷；CLI 生产/演示建议显式加 --fail-on-pending 并输出到全新目录）
npm run gate -- /path/to/data.xlsx --sheet Sheet1 --mode offline --fail-on-pending --out runs/demo-gate
npm run gate -- /path/to/primary.csv --ref /path/to/ref.csv --mode offline --fail-on-pending --out runs/demo-xtab-gate

# 应用已生效规则；需要试用 canary 时显式加 --include-canary
npm run gate -- /path/to/data.csv --mode offline --rules runs/demo-gate/clinic.rules.json --include-canary --fail-on-pending --out runs/demo-rules

# 物理隔离的独立只读验真（校哈希链、三表内容哈希、行守恒、视图 PII 剥离与凭单）
npm run verify -- runs/demo-gate/verified_gate.duckdb --receipt runs/demo-gate/gate_receipt.json

# 在 Studio 导出 replay.html 后，不依赖 DuckDB 验证该文件
npm run verify:export -- /path/to/replay.html

# 启动强制 READ_ONLY + AST 五道关 + MAX_ROWS=50 + 调用计量的 stdio MCP 服务
npm run mcp -- --db runs/demo-gate/verified_gate.duckdb
```

### 3. 运行实表端到端演示与领域评测（`demos/` / `bench`）

```bash
# 3 套实表端到端对比 Demo（详见 demos/README.md）
node --no-warnings --import tsx/esm demos/ai-failure-vs-mcp/run.ts
node --no-warnings --import tsx/esm demos/rule-flywheel/run.ts
node --no-warnings --import tsx/esm demos/tamper-verify/run.ts

# 领域插件黄金集评测
npm run bench -- /path/to/manga-forum30-full.csv \
  --plugin yamibo \
  --gold plugins/yamibo/gold.jsonl \
  --strategies non-ai,single:deepseek \
  --out runs/yamibo-bench
```

## 实测表现

### v0.3.0 自动化回归与实表验收基线（2026-12-06）

- **工程与安全门禁**：`npm run contracts:check` 通过，`npm run typecheck` + `npm run build`（由 `npm test` 的 `pretest` 自动触发）0 错误，**267/267 单测**（21 文件 / 22 套件，`--test-concurrency=4` 实跑全绿，含 JSONL 大整数无损、MCP 别名脱敏、`deliver` 前置验真与 `DropRedundantColumns` 非空拦截回归），`npm run eval` **9/9 通过**（`GC-001`..`GC-008` 与 54 条正反 SQL 用例：35 条拒绝、19 条放行）。
- **多维语义守卫与跨表关联实表核验**：
  - `统计指标数据信息（对内）.csv`（7,086 行 × 20 列）：自动收敛为 `指标 / 分组项 / 计量单位 / 属性` 4 组代码/名称等价组并剪枝冗余的 `报表名称`；受控低基数枚举（`指标名称`/`分组项名称`/`地区名称`/`报表名称`）不误入自由文本保护，支持直接使用中文名 `WHERE "地区名称" = '杭州市' GROUP BY "指标名称", ...`（自由 SQL 配合 `CAST("指标值" AS DOUBLE)`）查询 `AVG`，同时对 `%`、`元/平方米` 与等价代码 `8d20ebb8904a4d7aab0d4fb938edfde4` 阻断不可加 `SUM`，放行加和口径 `SUM`（`599.14`），`npm run verify` 通过。
  - `省生态环境严重失信名单信息.csv`（303 行）+ `修复记录信息.csv`（296 行）：优先锁定 `统一信用代码 ↔ 统一社会信用代码` 连接键，检出精确 43 行 `nonai-xtab-status-conflict-ref_1`（`hold_for_human`），独立 DuckDB 编译与 `npm run verify` 全绿。
- **AstrLink Guard 本地 ONNX CPU 推理**：基于 `QuantumNous/astrlink-guard` v0.1.3 int8 ONNX 实机验证——《衢州招投标》30 行（210 格）命中 `ADDRESS: 121, NAME: 56`（0.22 ms/cell），《临平专利》阴性对照 50 行（250 格）**0 误杀**。
- **赛方 `hzdata` 真实原表端到端只读验证**：
  - `镇海区全域旅游系统城市公厕信息.csv`：`npm run diagnose` 以统一审计信封拦截 OLE2 `.xls` 伪装文件（`SCHEMA_INVALID`）并记入哈希链。
  - `江山市城市公厕信息.csv`：自动回退 `GB18030` 解码并编译 `56 = 56 + 0 + 0` 闸门，`npm run verify -- --receipt` **10 项独立验真全绿**。
  - `浙江省中外合作办学项目信息表.csv`（175 行）：自动物理剥离敏感列 `法定代表人` 与全空/未命名列 `更新时间`、`Unnamed_26`，`npm run verify -- --receipt` **10 项全绿**；导出单文件 `replay.html` 经 `npm run verify:export` 独立重算通过。
  - `拱墅区城管局停车场基本信息.csv`（2,479 行 × 30 列）：当前口径实测 `data_health_index = 48.1`（D 级，6 个经纬度坐标列零占位路由至 `pending_review`），自动剔除 5 个全伪空列与 24 条精确重复行（`2,479 = 2,455 + 0 + 24`），在 Local Studio 样本对照表优先展示病灶列与清洗前后直方图对比，同时在 Step-3 拦截直查原表 SQL，**10 项独立验真全绿**。
  - `临平区知识产权专利公共开放信息-01.csv`（50,000 行，抽样 2,000 行阴性对照）：四层隐私检测实测手机号 / 身份证 / 银行卡 / 其他 PII 命中均为 **0（零误杀）**。
- **视觉验收闸口**：Local Studio（1280×900 浅色直方图、Step-3 红盾拦截、投屏暗色模式与 390×844 移动端上/中/下全屏）与离线 `replay.html` 均 0 横向溢出，经 `codex / gpt-6.1-terra (max)` 视觉复核 **PASS**。

### 历史基线记录（v0.2 留存产物）

- **Yamibo 漫画区黄金集评测（53,762 行 × 26 列，`yamibo` 插件 + 100 题黄金集）**：`non-ai` 精确率 100.0% / F1 50.0%（2.1s，0 Token）；`single:deepseek` 精确率 100.0% / F1 69.6%（189.7s）。（v0.2 中实测为负收益的 `ma-lenses` 与 `with-critic` 已归档至 `archive/v0.2-legacy` 并从主干移除。）
