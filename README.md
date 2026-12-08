# DataClinic（数诊 · 本地可信数据闸门）`v0.4.1`

面向 AI Agent 的本地可信数据闸门（Local Trusted Data Gate）：打通 `Ingest -> Inspect & Privacy -> Case State Machine & Proof Gate -> Rule Flywheel -> Verified DuckDB + AST Read-Only / Streamable HTTP Metering MCP + Independent Verify + DataClinic Next / Offline Replay` 全链路，实现「来数可验、治数可管、用数可控、调用可计量、结果可独立复核」。

![DataClinic 架构总览](docs/assets/architecture.svg)

## 快速体验

需要 Node.js 22.5+。在仓库根目录运行：

```bash
npm install
npm start -- --open
```

默认监听 `127.0.0.1:4318`。如果端口已占用，用 `npm start -- --port 0 --open` 由系统分配端口。进入工作台后，可载入 [内置合成表](examples/sample-data/clinic_minimal_demo.csv) 体验体检、复核和交付。

macOS 主应用为 **DataClinic Next.app**。从源码安装并打开可运行 `npm run desktop:open`，后续直接从「应用程序」双击启动。[桌面安装说明](desktop/README.md) · [GitHub Releases](https://github.com/DynamaxVV/DataClinic/releases)

源码已公开供查阅，许可证待定。

## DataClinic Next 实机界面

以下截图使用内置合成演示表，22 行 × 9 列。

**数据体检**

![DataClinic Next 数据体检与隐私矩阵](docs/assets/next-overview.png)

**案卷复核**

![DataClinic Next 案卷复核与证据预览](docs/assets/next-review.png)

**闸门交付**

![DataClinic Next 闸门交付和语义护栏](docs/assets/next-delivery.png)

另见 [工作台](docs/assets/next-workbench.png)、[深色交付界面](docs/assets/next-delivery-dark.png)和[离线审计回放](docs/assets/next-replay.png)。

## 项目入口与核心文档

- [文档总索引](docs/README.md)：[黄金骨架](docs/architecture/GOLDEN_SKELETON.md)（架构唯一事实源）、[v0.3 历史设计基线](docs/architecture/DESIGN.md)、[自动生成契约清单](docs/contracts.md)、[ADR 架构决策](docs/adr/README.md)、[数据集分类与边界](docs/DATASETS.md)。
- [参赛项目说明书](docs/showcase/submission-brief.md)、[展示墙图文稿](docs/showcase/gallery-submission.md)、[18 组离线模型与目录消融评测报告](docs/showcase/OFFLINE_MODEL_EVAL_REPORT.md)、[9 页路演主讲稿](docs/showcase/roadshow/dataclinic-roadshow.pdf)与[手动改表验真](docs/showcase/roadshow/manual-table-verification.md)。
- [DataClinic Next 工作台说明](studio-next/README.md)、[桌面工作台使用说明](desktop/README.md) 与 [商业化与离线交付手册](docs/commercial/CHINA_MONETIZATION_AND_DELIVERY_MANUAL.md)：四步商业化路径、物理断网交付 SOP、国产模型分级选型与 macOS / Windows 原生桌面启动指南。
- [实表对比演示区](demos/README.md) 与 [客户端配置区](examples/README.md)：3 套实表 Demo 和 1 套合成数据 HTTP MCP Demo、行业预置规则模板与 5 类客户端只读 MCP 接入配置模板。
- [变更日志](CHANGELOG.md)：版本变更、实测基线与工程边界。

## 已实现与后续项

| 已实现（有代码、测试与 ADR，见 [docs/adr/README.md](docs/adr/README.md)） | 后续按需补齐（非核心闸门阻塞项） |
|---|---|
| **S0 统一契约与引擎**：TypeBox 唯一事实源、`src/engine.ts`、11 错误码、3 类出口 `principal` 权限、一次性 `DC1.<payload>.<hmac>` 能力令牌与拒绝审计哈希链（`ADR-0007`） | 自由文本报告未授权数字硬熔断（结构化计数字段已由 SQL 确定性回算） |
| **L1 多格式只读接入与平等多表队列**：支持 `.csv` / `.tsv` / `.jsonl`（64 位超安全整数原样无损保留）/ 纯 Node 零依赖多工作表 `.xlsx` / `.parquet`（`--sheet` 指定工作表，`.xls` 返回转换提示）、工作台最多 11 张表平等队列与 CLI 最多 10 张只读参照表挂载（`ref_1..ref_10` + 关键列建索引），魔数拦截伪装文件（`GC-001`）、UTF-8 严格解码与 `GB18030` 自动回退、`_malformed_rows` 隔离与大表/跨表笛卡尔连接拦截（`ADR-0001`、`ADR-0014`） | `plugins/export-adapters/` 合规与业务文书导出插件（如三证协同预检单、入表凭单等） |
| **S1+S8 AST 查询闸门、多维语义层与 Streamable HTTP MCP 网关**：DuckDB 原生 `extractStatements` + `json_serialize_sql` AST 五道关、`enable_external_access=false` / `lock_configuration=true`、`clinic.semantic.yaml` 多维混指标与不可加守卫（自动配对 `<stem>代码 -> <stem>名称` 等价组、函数依赖剪枝、阻断未过滤不可加 `SUM`/`TOTAL` 含窗口聚合并放行 `AVG`/`MIN`/`MAX`）、返回层污点追踪脱敏（防审计元数据列别名绕过）；同时提供本地 `stdio` MCP 与可计量多数据集 Streamable HTTP MCP 网关（`dataclinic mcp-http`，`2+1` 动态工具、Bearer 鉴权与单 Key 并发/RPM/日行配额防拖库熔断）（`ADR-0008`、`ADR-0014`） | 在线 REST API 增量定时拉取适配器（当前面向本地只读文件/目录接入） |
| **S2+S3 状态机与证明闸门**：案卷迁移白名单、`caseVersion` 乐观锁、源哈希漂移检测、5 类封闭算子（含 `DeduplicateExactRows`）`SAVEPOINT` 试算与 `DropRedundantColumns` 主链非空列硬拦截、跨表隔离 `{ type: "ids" }` 物化编译；`src/prove/` 独立残差核验、`ambiguous_tie` 打平升级、只收紧 Playbook 与离线只读 BM25 手册检索已在 `golden/run.ts` 与单测验证（`ADR-0009`、`ADR-0014`） | |
| **S4+S7 分层隐私、预掩码复核与 AstrLink 本地 NER**：列级校验位（身份证 Mod-11 / 银行卡 Luhn / 手机号段）、值级规则与 Unicode 等长索引防护、`<8B` 已知值追踪、`AstrLink Guard`（v0.1.3 int8 ONNX）离线 CPU 真机推理（Rust `tokenizers` + `O_NOFOLLOW` 零 TOCTOU 加载）、三档字段级脱敏策略（`force_exclude` 默认物理剥离 / `pseudonymize` 无反表确定性 HMAC 假名与可选 `--pseudonym-key` / `mask_partial` 局部掩码保留号段或前 6 位行政区划）与 Fail-Closed 出域闸门 `outbound_payload.json`（`ADR-0010`） | |
| **S5 探针升级、增强单 Agent 与规则飞轮**：全空/伪空/未命名列修复、全行重复与主键冲突拆分、科学计数法/时间倒挂/多维混指标探针、保守跨表探针（X1 分片重复 / X2 外键断链 / X3 二元状态矛盾 + 代码键优先）、增强 `--ai` 语义/跨表 `JOIN` 排查（含参照表 PII 脱敏与 `dataset` 外层主键锚定）、5 类封闭规则与哈希链回归账本 `golden_regression.jsonl`（`ADR-0011`、`ADR-0014`） | |
| **S6 哈希链、独立验真与黄金总测**：DuckDB 流式三表内容哈希链与 `gate_receipt.json`、物理隔离的 `src/verify/`（`verify` / `verify:export`）、9 项一键黄金总测 `npm run eval`（`ADR-0012`） | |
| **S6 DataClinic Next 默认工作台、原生桌面壳与国产办公交付包**：`npm start` 默认启动 `studio-next`（SolidJS + L1 缓存本地网关，4 视图「工作台 / 数据体检 / 案卷复核 / 闸门交付」、500 MB 流式上传、键盘驱动 `A/Q/R/U/J/K` 复核、防篡改非破坏性演练与 5 客户端 MCP 配置生成），配套 macOS 默认原生应用 `DataClinic Next.app`（Swift+`WKWebView`，含 `blob:` 面板保存桥与打印桥）与 Windows `Launch-DataClinic.bat` 启动器、WPS/Excel 3 表 `.xlsx` + 公式转义 `UTF-8-BOM .csv`（`src/export/`）及零外链可打印 `replay.html`（`ADR-0013`、`ADR-0014`） | |
| **实表 Demo、最小样例、行业预置规则与客户端配置**：3 套实表 Demo 和 1 套合成数据 HTTP MCP Demo（[demos/](demos/README.md)）、22 行最小脱敏样例与 5 类封闭规则模板及 3 套行业预置（[examples/sample-data/](examples/sample-data/)、[examples/rules/](examples/rules/)）及 5 类客户端 MCP 配置模板（[examples/mcp-configs/](examples/mcp-configs/)） | |

> 表格统计与隐私判断不走 RAG，也不允许生成式模型直接重写原表或绕过确定性闸门执行任意 SQL。

## 核心设计

1. **统一契约与防绕过门面（`src/contracts/` + `src/engine.ts`）**：所有命令输入输出由 TypeBox 唯一定义，经 `npm run contracts:check` 锁定 [docs/contracts.md](docs/contracts.md) 不漂移；CLI、工作台 HTTP 与 MCP 共用同一鉴权与一次性能力令牌校验逻辑，未授权或非法请求写入审计哈希链且不落原始文本。
2. **只读快照、分层探查与四层隐私闸门（`src/ingest/` + `src/inspect/` + `src/privacy/`）**：原始表格以只读快照导入内存/缓存 SQLite，支持二进制魔数拦截、`GB18030` 回退与畸形行旁路隔离；`--mode offline` 默认物理断网，仅在 `--mode redacted | local-llm` 下允许境内/本地端点运行单 Agent 诊断，出域前强制经过四层隐私检测（含 `AstrLink Guard` 本地 ONNX CPU NER）与 Fail-Closed 闸门。
3. **案卷状态机、守恒试算与规则飞轮（`src/cases/` + `src/prove/` + `src/rules/`）**：案卷绑定 `source_sha256` 与 `caseVersion` 乐观锁；仅允许 5 类封闭算子（`DropRedundantColumns`、`NormalizeColumnFormat`、`MapDictionaryValue`、`DeduplicateExactRows`、`QuarantineRows`）在内存 SQLite `SAVEPOINT` 中试算并校验 `DropRedundantColumns` 非空列约束与四元组行守恒 `raw == clean + quarantined + deduplicated`（`raw` 口径为成功解析入库的结构化记录数，语法坏行旁路记录于 `report.json` 与 `_malformed_rows`）；人工驳回可提炼 5 类封闭规则并在真实快照与历史回归账本上即时回测。
4. **DuckDB 哈希链编译、AST 只读 / HTTP MCP 与独立验真（`src/audit/` + `src/gate/` + `src/query-gate/` + `src/mcp/` + `src/verify/`）**：编译单文件 `verified_gate.duckdb`（`raw_immutable_snapshot`、`quarantine_conflicts`、`audit_lineage_log`、`clean_verified_view`）并输出 `gate_receipt.json`；下游 `stdio` MCP、`mcp-http` 多租户网关与 `deliver` 交付导出均前置调用独立 `verifyGate` 验真，并锁死 `READ_ONLY`、`enable_external_access=false`、`lock_configuration=true`、`MAX_ROWS=50`、AST 白名单 + 语义混指标护栏及返回层污点脱敏；`src/verify/` 与编译器物理隔离，可独立离线核验 DuckDB、凭单或 `replay.html` 的单字节篡改与尾截断。
5. **DataClinic Next 可视化工作台与离线 `replay.html`（`studio-next/` + `src/replay/`）**：`npm start` 默认启动仅监听回环地址的高速本地工作台（`127.0.0.1:4318`），支持最多 11 张表平等队列与顶栏即时切表、`A`/`Q`/`R`/`U`/`J`/`K` 快捷键复核、SQL 红绿盾 5 级 AST 试探与实时 SSE 同步，一键导出 WPS/Excel 三表 `.xlsx` 与零外链离线自验 `replay.html`。

## 目录结构

```text
DataClinic/
├── docs/                         # 项目文档总库（见 docs/README.md）
│   ├── assets/                   # 矢量架构图（architecture.svg）与工作台多视角实拍截图
│   ├── adr/                      # 已进代码的架构决策记录（ADR-0001..0014）
│   ├── architecture/             # GOLDEN_SKELETON.md（唯一事实源）与 DESIGN.md（历史基线）
│   ├── commercial/               # 四步商业化路径与物理断网交付手册
│   ├── showcase/                 # 参赛说明书、展示墙图文稿、18 组模型评测报告与单文件路演 PPT
│   ├── DATASETS.md               # 数据集来源与口径边界
│   └── contracts.md              # TypeBox 契约自动生成清单（npm run contracts:check）
├── studio-next/                  # 默认 DataClinic Next 工作台（SolidJS + Vite + L1 缓存本地网关 + 原生壳）
├── desktop/                      # 根级原生桌面工作台（macOS Swift+WKWebView 应用与 Windows 双击启动器）
├── src/
│   ├── contracts/                # S0 TypeBox 唯一契约、错误码、principal 与 DC1 能力令牌
│   ├── engine.ts                 # S0 统一执行门面与拒绝审计哈希链
│   ├── ingest/                   # L1 只读接入、魔数拦截、GB18030 回退、参照表挂载、工作区与 SQLite Worker
│   ├── inspect/                  # L2 多维确定性探针、跨表保守探针（cross-table.ts）与单 Agent 安全加固
│   ├── privacy/                  # S4+S7 四层隐私检测、三档脱敏策略、预掩码复核、Fail-Closed 闸门与本地 NER
│   ├── cases/                    # S2 案卷状态机白名单、caseVersion 乐观锁与编译门禁
│   ├── prove/                    # S3 守恒量、5 算子 SAVEPOINT 试算、独立残差核验、Playbook 与 BM25
│   ├── rules/                    # S5 5 类封闭规则提炼、真实快照回测、回归账本与灰度生命周期
│   ├── query-gate/               # S1+S8 DuckDB AST 五道关与 clinic.semantic.yaml 多维/不可加语义护栏
│   ├── audit/                    # S6 规范化 JSON 与 SHA-256 哈希链原语
│   ├── gate/                     # L4 DuckDB 四表编译、流式内容哈希上链与 gate_receipt.json
│   ├── verify/                   # S6 物理隔离的独立只读验真器（verify / verify-export）
│   ├── replay/                   # S6 零外链单文件 replay.html 构建器与离线 SHA-256 自验模板
│   ├── export/                   # 国产办公交付包导出（WPS/Excel 3 表 .xlsx 与公式转义 UTF-8-BOM CSV）
│   ├── mcp/                      # 只读 stdio MCP 与可计量 Streamable HTTP MCP 网关（http-server.ts + metering.ts）
│   ├── surfaces/                 # CLI 出口（cli.ts）与兼容保留版 CLI Studio（studio/）
│   └── strategies/               # non-ai 与 single-agent 诊断策略
├── golden/                       # 黄金场景评测（GC-001..GC-008 + 54 条对抗 SQL，npm run eval）
├── tests/                        # 27 个测试文件、318 项自动化测试（26 套件），覆盖全链路、隐私红队、桌面壳与 HTTP MCP
├── demos/                        # 4 套可复现 Demo（ai-failure-vs-mcp / rule-flywheel / tamper-verify / http-mcp-commerce）
├── examples/
│   ├── mcp-configs/              # Cherry Studio / Claude / Cursor / Codex / VS Code 5 类客户端只读 MCP 配置
│   ├── sample-data/              # 22 行最小脱敏合成 CSV 样例（可离线一键跑通 gate & verify）
│   └── rules/                    # 5 类封闭规则模板与 3 套行业预置（招投标合规 / 临床科研 / 财务对账）
├── scripts/                      # 契约生成与漂移校验（gen-contracts.ts）、桌面构建与 AstrLink 模型拉取脚本
└── runs/                         # 本地运行产物（Git 忽略）
```

## 快速上手

克隆仓库并安装依赖后，即可直接运行契约校验、类型检查、全量单测与黄金总测（支持通过 `CRAFT_CACHE_ROOT` 自定义缓存目录，无外挂磁盘时自动回退至 `~/.cache/dataclinic`）：

```bash
npm install
npm run contracts:check
npm run typecheck
npm test
npm run eval
```

### 1. 桌面工作台（macOS / Windows）与一键启动 DataClinic Next（推荐）

无需记忆命令行参数，支持原生桌面应用双击启动或浏览器工作台直开，内含 4 视图闭环（「工作台 / 数据体检 / 案卷复核 / 闸门交付」）、最多 11 张表平等队列拖入（`.csv` / `.tsv` / `.jsonl` / `.xlsx` / `.parquet`）、顶栏多表/多 Sheet 即时切换、5 客户端 MCP 配置生成与一键导出 WPS/Excel 交付包和 `replay.html`：

```bash
# 启动并打开默认浏览器版工作台（默认 127.0.0.1:4318）
npm start -- --open

# macOS 构建、安装并打开 DataClinic Next.app
npm run desktop:open

# Windows 在安装 Node.js 和项目依赖后，可双击启动器打开 Edge/Chrome 独立窗口
# 双击 desktop/windows/Launch-DataClinic.bat（底层调用 desktop/windows/launch-dataclinic.ps1）

# 兼容保留的经典 CLI Studio（默认尝试 127.0.0.1:4318，占用时自动选择空闲端口）
npm run studio -- --run runs/demo-gate --source /path/to/data.xlsx --sheet Sheet1 --ref /path/to/ref.csv
```

> 工作台与桌面端构建参数、快捷键及排障说明见 [studio-next/README.md](studio-next/README.md) 与 [desktop/README.md](desktop/README.md)。

### 2. CLI 单表/跨表诊断、编译验真与 MCP 供数（`diagnose` / `gate` / `verify` / `mcp` / `mcp-http`）

```bash
# 纯离线确定性扫描（默认 --mode offline，物理阻断外网调用；.xlsx 可加 --sheet）
npm run diagnose -- /path/to/data.csv --mode offline --strategy non-ai --out runs/demo-check

# 主表 + 参照表跨表联查（支持 --ref 或额外位置参数，最多 10 张参照表）
npm run diagnose -- /path/to/primary.csv --ref /path/to/ref.csv --mode offline --out runs/demo-xtab

# 脱敏网关 + 境内/本地模型单 Agent 深度语义与跨表 JOIN 排查（--ai 等价于 --mode redacted --strategy single）
npm run diagnose -- /path/to/data.csv --ai --out runs/demo-redacted

# 编译 verified_gate.duckdb + gate_receipt.json + cases_manifest.json + 即用 mcp_config.snippet.json
npm run gate -- /path/to/data.xlsx --sheet Sheet1 --mode offline --fail-on-pending --out runs/demo-gate

# 应用已生效规则；需要试用 canary 时显式加 --include-canary
npm run gate -- /path/to/data.csv --mode offline --rules runs/demo-gate/clinic.rules.json --include-canary --fail-on-pending --out runs/demo-rules

# 物理隔离的独立只读验真（校哈希链、三表内容哈希、行守恒、视图 PII 剥离与凭单）
npm run verify -- runs/demo-gate/verified_gate.duckdb --receipt runs/demo-gate/gate_receipt.json

# 在工作台导出 replay.html 后，不依赖 DuckDB 独立验证该单文件
npm run verify:export -- /path/to/replay.html

# 启动本地只读 stdio MCP 服务（强制 READ_ONLY + AST 五道关 + MAX_ROWS=50 + 调用计量）
npm run mcp -- --db runs/demo-gate/verified_gate.duckdb

# 启动多数据集可计量 Streamable HTTP MCP 对外供数网关（默认 127.0.0.1:4320，支持配额与防拖库熔断）
npm run mcp:http -- --db open-stats=runs/demo-gate/verified_gate.duckdb
```

### 3. 运行演示（`demos/`）

前三套使用仓库外的赛事原表。第四套只用合成数据，可在克隆仓库并安装依赖后直接运行。具体前置条件见 [演示说明](demos/README.md)。

```bash
# 1) 混口径 SUM 拦截、省 349,141 Token + 单 Agent 检出 4,962 行（81.8%）算术矛盾
node --no-warnings --import tsx/esm demos/ai-failure-vs-mcp/run.ts

# 2) 一句中文理由提炼封闭规则 -> 50,000 行同构分片 0 网络 0 Token ~1.6s 复诊生效
node --no-warnings --import tsx/esm demos/rule-flywheel/run.ts

# 3) OLE2 伪装拦截、GB18030 解码、单格篡改检出 CHAIN_BROKEN 与离线 replay.html 自验
node --no-warnings --import tsx/esm demos/tamper-verify/run.ts

# 4) 多数据集 Streamable HTTP MCP 网关鉴权、2+1 工具查询与防拖库配额熔断
node --no-warnings --import tsx/esm demos/http-mcp-commerce/run.ts
```

## 实测表现

### v0.4.0 历史回归与实表核验基线（2026-12-07）

- **工程与安全门禁**：`npm run contracts:check` 通过，`npm run typecheck` + `npm run build` 0 错误；全仓 **27 个测试文件、26 个测试套件、318 项自动化测试**（零外部模型/赛题数据裸克隆环境 **314 项直跑全绿 + 4 项本地 ONNX/赛题实表条件验证**，完整环境 **318/318 通过，0 失败**）；`npm run eval` **9/9 黄金场景通过**（`GC-001`..`GC-008` + **54 条**正反 SQL 对抗用例：35 条拒绝、19 条放行）。
- **145 张去重真实开放表批量编译与独立验真**：对去重后的 **145 张**浙江公共开放数据表进行全链路无人值守压测——精准拦截 **4 份**伪装成 `.csv` 的二进制 `.xls`（`SCHEMA_INVALID` 写入拒绝审计链），其余 **141/141 张**有效表 100% 完成纯离线编译并通过物理隔离的 `npm run verify -- --receipt` **10 项独立验真全绿**。
- **58 张真表 × 3 轮隐私红队对抗与 18 组模型消融评测**（详见 [OFFLINE_MODEL_EVAL_REPORT.md](docs/showcase/OFFLINE_MODEL_EVAL_REPORT.md)）：
  - **四层隐私网关**：在 **58 张**含复杂自由文本与证件号码的真实表上经 3 轮红队对抗加固，高敏隐私 **0 泄露**、正常业务字段留存率 **97.5%–100%**；37MB int8 ONNX CPU 模型 `AstrLink Guard`（v0.1.3）在 5 张实表自由文本检出 `1,599` 处隐式姓名/地址，在 `1,200` 格专利阴性对照与《临平专利》`2,000` 行抽样中保持 **0 误杀**。
  - **18 组模型与目录消融**：脱敏云端跨列深查 `7/7` 命中；8B–30B 本地开源及 4-bit 量化模型在 5 类封闭规则提炼上达成 **15/15（100%）** 持平云端，支撑纯内网低成本落地。
- **多维语义守卫、规则飞轮与跨表关联实表核验**：
  - `统计指标数据信息（对内）.csv`（7,086 行 × 20 列）：自动收敛为 `指标 / 分组项 / 计量单位 / 属性` 4 组代码/名称等价组并剪枝冗余的 `报表名称`；阻断 `%`、`元/平方米` 等不可加 `SUM`，放行合法分组 `AVG` 与可加口径 `SUM`（`599.14`）。
  - `公共资源交易工程招投标合同信息-01/02.csv`（各 50,000 行）：分片 01 提炼封闭规则回测入库后，分片 02 在 `--mode offline`（0 网络、0 Token）下约 `1.6s` 自动复诊生效，消除 `nonai-sentinel-质量要求` 误报（`v0.3.0` 扩展哨兵词表后实测 `2,913 → 0` 行、病灶 `3 → 2`；初版基线词表口径为 `2,817 → 0` 行）。
  - `省生态环境严重失信名单信息.csv`（303 行）+ `修复记录信息.csv`（296 行）：优先锁定 `统一信用代码 ↔ 统一社会信用代码` 连接键，检出精确 43 行跨表状态矛盾 `nonai-xtab-status-conflict-ref_1`（`hold_for_human`），独立 DuckDB 编译与验真全绿。
  - `拱墅区城管局停车场基本信息.csv`（2,479 行 × 30 列）：实测 `data_health_index = 48.1`（D 级），自动剔除 5 个全伪空列与 24 条精确重复行（`2,479 = 2,455 + 0 + 24`），**10 项独立验真全绿**。
