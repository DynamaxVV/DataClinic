# DataClinic（数诊 · 本地可信数据闸门）

面向 AI Agent 的本地可信数据闸门（Local Trusted Data Gate）：打通 `Ingest -> Inspect & Privacy -> Case State Machine & Proof Gate -> Rule Flywheel -> Verified DuckDB + AST Read-Only Metering MCP + Independent Verify + Local Studio / Offline Replay` 全链路，实现「来数可验、治数可管、用数可控、调用可计量、结果可独立复核」。

## 项目入口与核心文档

- [文档总索引](docs/README.md)：[黄金骨架](docs/architecture/GOLDEN_SKELETON.md)（架构唯一事实源）、[v0.3 设计](docs/architecture/DESIGN.md)、[外部借鉴与安全加固](docs/architecture/REFERENCE_AND_ENHANCEMENTS.md)、[自动生成契约清单](docs/contracts.md)、[ADR 架构决策](docs/adr/README.md)、[数据集区分与边界](docs/DATASETS.md)、[赛制与合规要点](docs/competition/KEY_TAKEAWAYS.md)。
- [接力状态板](HANDOFF.md) 与 [架构决策备忘](DECISIONS.md)：跨会话进度、实测基线与工程边界。
- [工程演示区](demos/README.md) 与 [最小示例区](examples/README.md)：路演对比演示脚本、脱敏样例、规则模板与 MCP 接入配置预留区。
- [三个项目总览](PROJECTS.md)：DataClinic、Yamibo 数据清理与第五元素创新赛的分工与历史基线。
- 历史归档：v0.2 代码与旧 Observable 查看台保留在本地分支 `archive/v0.2-legacy`（不推远端）。

## 已实现与后续项

| 已实现（有代码、测试与 ADR，见 [docs/adr/README.md](docs/adr/README.md)） | 后续按需补齐（非核心闸门阻塞项） |
|---|---|
| **S0 统一契约与引擎**：TypeBox 唯一事实源、`src/engine.ts`、11 错误码、3 类出口 `principal` 权限、一次性 `DC1.<payload>.<hmac>` 能力令牌与拒绝审计哈希链（`ADR-0007`） | `AstrLink Guard` 本地 ONNX 模型权重拉取与离线推理启用（框架、SHA-256 清单与无明文哈希缓存已就位） |
| **L1 只读接入**：魔数拦截（OLE2 `.xls` / ZIP / PDF / HTML）、UTF-8 严格解码与 `GB18030` 自动回退、`_malformed_rows` 隔离与大表笛卡尔自连接拦截（`ADR-0001`） | `plugins/export-adapters/` 合规与业务文书导出插件（如三证协同预检单、入表凭单等） |
| **S1+S8 AST 查询闸门与语义层**：DuckDB 原生 `extractStatements` + `json_serialize_sql` AST 五道关、`enable_external_access=false` / `lock_configuration=true`、`clinic.semantic.yaml` 混指标护栏与模板化查询、`provenance` 分档计量（`ADR-0008`） | `Shield for Data` 自由文本未授权数字硬熔断（结构化计数字段已由 SQL 确定性回算） |
| **S2+S3 状态机与证明闸门**：案卷迁移白名单、`caseVersion` 乐观锁、源哈希漂移检测、5 类封闭算子（含 `DeduplicateExactRows`）`SAVEPOINT` 试算、独立残差核验、`ambiguous_tie` 打平升级、只收紧 Playbook 与离线只读 BM25 手册检索（`ADR-0009`） | `demos/` 与 `examples/` 路演演示脚本、最小合成样例与客户端配置片段填充 |
| **S4+S7 分层隐私与出域闸门**：列级校验位（身份证 Mod-11 / 银行卡 Luhn / 手机号段）、值级规则与 Unicode 等长索引防护、`<8B` 已知值追踪、自由文本本地 NER 框架、RFC 4648 小写 Base32 确定性 HMAC 假名与 Fail-Closed 出域留档 `outbound_payload.json`（`ADR-0010`） | 赛事在线 REST API 自动拉取适配器（当前面向本地只读文件/目录接入） |
| **S5 探针升级与规则飞轮**：全空/伪空/未命名列修复、全行重复与主键冲突拆分、科学计数法/时间倒挂/混指标探针、单 Agent 安全加固、5 类封闭规则（`distill -> backtest -> canary -> enforced`）与哈希链回归账本 `golden_regression.jsonl`（`ADR-0011`） | |
| **S6 哈希链、独立验真与黄金总测**：DuckDB 流式三表内容哈希链与 `gate_receipt.json`、物理隔离的 `src/verify/`（`verify` / `verify:export`）、9 项一键黄金总测 `npm run eval`（`ADR-0012`） | |
| **S6 本地审查台与离线回放**：零依赖 HTTP+SSE `Local Studio`（`Host`/`Origin`/`X-Studio-Token` 防 DNS rebinding、单键 `A`/`Q`/`R`、实时回测 Diff 预览）与零外链单文件 `replay.html`（WebCrypto 断网哈希链重算 + 尾截断锚定）（`ADR-0013`） | |

> 表格统计与隐私判断不走 RAG，也不允许生成式模型直接重写原表或绕过确定性闸门执行任意 SQL。

## 核心设计

1. **统一契约与防绕过门面（`src/contracts/` + `src/engine.ts`）**：所有命令输入输出由 TypeBox 唯一定义，经 `npm run contracts:check` 锁定 [docs/contracts.md](docs/contracts.md) 不漂移；CLI、Local Studio HTTP 与 MCP 共用同一鉴权与一次性能力令牌校验逻辑，未授权或非法请求写入审计哈希链且不落原始文本。
2. **只读快照、分层探查与四层隐私闸门（`src/ingest/` + `src/inspect/` + `src/privacy/`）**：原始表格以只读快照导入内存/缓存 SQLite，支持二进制魔数拦截、`GB18030` 回退与畸形行旁路隔离；`--mode offline` 默认物理断网，仅在 `--mode redacted | local-llm` 下允许境内/本地端点运行单 Agent 诊断，出域前强制经过四层隐私检测与 Fail-Closed 闸门（无明文残留方可出域）。
3. **案卷状态机、守恒残差证明与规则飞轮（`src/cases/` + `src/prove/` + `src/rules/`）**：案卷绑定 `source_sha256` 与 `caseVersion` 乐观锁；仅允许 5 类封闭算子（`DropRedundantColumns`、`NormalizeColumnFormat`、`MapDictionaryValue`、`DeduplicateExactRows`、`QuarantineRows`）在 `SAVEPOINT` 中试算并通过独立残差核验；跨行实体/主键打平冲突禁止猜值，强制物理隔离或交人工裁决；人工驳回可提炼 5 类封闭规则并在真实快照与历史回归账本上即时回测。
4. **DuckDB 哈希链编译、AST 只读 MCP 与独立验真（`src/audit/` + `src/gate/` + `src/query-gate/` + `src/mcp/` + `src/verify/`）**：编译单文件 `verified_gate.duckdb`（`raw_immutable_snapshot`、`quarantine_conflicts`、`audit_lineage_log`、`clean_verified_view`）并输出 `gate_receipt.json`；下游 MCP 连接锁死 `READ_ONLY`、`enable_external_access=false`、`lock_configuration=true`、`MAX_ROWS=50` 及 AST 白名单 + 语义混指标护栏；`src/verify/` 与编译器物理隔离，可独立离线核验 DuckDB、凭单或 `replay.html` 的单字节篡改与尾截断。
5. **零依赖 Local Studio 与离线 `replay.html`（`src/surfaces/studio/` + `src/replay/`）**：`npm run studio` 启动仅监听回环地址的交互裁决与规则回测台，支持 `A`/`Q`/`R` 快捷键和实时 SSE 同步，一键导出零外链、断网可用浏览器 WebCrypto 重算哈希链的单文件 `replay.html`。

## 目录结构

```text
DataClinic/
├── docs/                         # 项目文档总库（见 docs/README.md）
│   ├── adr/                      # 已进代码的架构决策记录（ADR-0001..0013）
│   ├── architecture/             # GOLDEN_SKELETON.md / DESIGN.md / REFERENCE_AND_ENHANCEMENTS.md
│   ├── competition/              # 赛制与合规要点（KEY_TAKEAWAYS.md）+ transcripts/ 备份
│   ├── showcase/                 # 路演材料与标靶样本对账
│   ├── DATASETS.md               # 6 类数据集来源与口径边界
│   └── contracts.md              # TypeBox 契约自动生成清单（npm run contracts:check）
├── src/
│   ├── contracts/                # S0 TypeBox 唯一契约、错误码、principal 与 DC1 能力令牌
│   ├── engine.ts                 # S0 统一执行门面与拒绝审计哈希链
│   ├── ingest/                   # L1 只读接入、魔数拦截、GB18030 回退、工作区与 SQLite Worker
│   ├── inspect/                  # L2 确定性探针升级与单 Agent 安全加固
│   ├── privacy/                  # S4+S7 四层隐私检测、HMAC 假名、Fail-Closed 出域闸门与本地 NER 框架
│   ├── cases/                    # S2 案卷状态机白名单、caseVersion 乐观锁与编译门禁
│   ├── prove/                    # S3 守恒量、5 算子 SAVEPOINT 试算、独立残差核验、Playbook 与 BM25
│   ├── rules/                    # S5 5 类封闭规则提炼、真实快照回测、回归账本与灰度生命周期
│   ├── query-gate/               # S1+S8 DuckDB AST 五道关与 clinic.semantic.yaml 语义护栏
│   ├── audit/                    # S6 规范化 JSON 与 SHA-256 哈希链原语
│   ├── gate/                     # L4 DuckDB 四表编译、流式内容哈希上链与 gate_receipt.json
│   ├── verify/                   # S6 物理隔离的独立只读验真器（verify / verify-export）
│   ├── replay/                   # S6 零外链单文件 replay.html 构建器与 WebCrypto 自验模板
│   ├── mcp/                      # 只读计量 MCP 服务（read-only-server.ts + metering.ts）
│   ├── surfaces/                 # CLI 出口（cli.ts）与零依赖 Local Studio HTTP+SSE（studio/）
│   ├── strategies/               # non-ai 与 single-agent 诊断策略
│   ├── dsl.ts / state-machine.ts / health-index.ts / llm.ts / redaction.ts / bench.ts / reporter.ts
├── golden/                       # 黄金场景评测（GC-001..GC-008 + 54 条对抗 SQL，npm run eval）
├── tests/                        # 10 个测试文件、105 项单测与端到端协议测试
├── plugins/
│   ├── yamibo/                   # yamibo 领域诊断插件与 100 题黄金评测集
│   └── export-adapters/          # [预留] 合规与业务文书导出插件
├── demos/                        # [预留] 路演对比演示脚本与脱敏门诊案例
├── examples/                     # [预留] 最小脱敏样例、规则模板与 MCP 配置片段
├── scripts/                      # 契约文档生成与漂移校验脚本（gen-contracts.ts）
└── runs/                         # 本地运行产物（Git 忽略）
```

## 快速上手

先挂载 E 盘共享缓存（或临时指定 `CRAFT_CACHE_ROOT`），再执行契约校验、类型检查、单测与黄金总测：

```bash
source /Volumes/E/cache-env.sh
npm install
npm run contracts:check
npm run typecheck
npm test
npm run eval
```

### 1. 运行单表质量诊断（`diagnose`）

```bash
# 纯离线确定性扫描（默认 --mode offline，物理阻断外网调用）
npm run diagnose -- /path/to/data.csv --mode offline --strategy non-ai --out runs/demo-check

# 脱敏网关 + 境内/本地模型单 Agent 深度语义探查
npm run diagnose -- /path/to/data.csv \
  --mode redacted \
  --strategy single \
  --model opencode-go/deepseek-v4.1-flash \
  --out runs/demo-redacted
```

### 2. 编译可信数据闸门与独立离线验真（`gate` / `verify` / `verify:export`）

```bash
# 编译 verified_gate.duckdb + gate_receipt.json + cases_manifest.json + mcp_config.snippet.json
npm run gate -- /path/to/data.csv --mode offline --out runs/demo-gate

# 应用已生效规则；需要试用 canary 时显式加 --include-canary
npm run gate -- /path/to/data.csv --mode offline --rules runs/demo-gate/clinic.rules.json --include-canary --out runs/demo-rules

# 复用已有诊断报告，或传入绑定 source_sha256 的人工裁决 JSON
npm run gate -- /path/to/data.csv \
  --mode offline \
  --report runs/demo-check/report.json \
  --decisions my_decisions.json \
  --out runs/demo-gate

# 物理隔离的独立只读验真（校哈希链、三表内容哈希、行守恒、视图 PII 剥离与凭单）
npm run verify -- runs/demo-gate/verified_gate.duckdb --receipt runs/demo-gate/gate_receipt.json

# 在 Studio 导出 replay.html 后，不依赖 DuckDB 验证该文件
npm run verify:export -- /path/to/replay.html
```

### 3. 启动本地审查台与只读计量 MCP（`studio` / `mcp`）

```bash
# 启动零依赖 Local Studio 审查台（单键 A/Q/R 裁决、规则飞轮实时回测与导出 replay.html）
npm run studio -- --run runs/demo-gate --source /path/to/data.csv

# 指定规则库和提炼模式；也可用位置参数指定 cases_manifest.json
npm run studio -- --run runs/demo-gate --rules runs/demo-gate/clinic.rules.json --distill-mode offline --port 0

# 启动强制 READ_ONLY + AST 五道关 + MAX_ROWS=50 + 调用计量的 stdio MCP 服务
npm run mcp -- --db runs/demo-gate/verified_gate.duckdb
```

### 4. 领域插件黄金集评测（`bench`）

```bash
npm run bench -- /path/to/manga-forum30-full.csv \
  --plugin yamibo \
  --gold plugins/yamibo/gold.jsonl \
  --strategies non-ai,single:deepseek \
  --out runs/yamibo-bench
```

## 实测表现

### v0.3 自动化回归与实表验收基线（2026-12-05）

- **工程与安全门禁**：`npm run contracts:check` 通过，`npm run typecheck` 0 错误，`npm test` **105/105 通过**，`npm run eval` **9/9 通过**（`GC-001`..`GC-008` 与 `golden/adversarial/query-gate.yaml` 54 条对抗 SQL）。
- **赛方 `hzdata` 真实原表端到端只读验证**：
  - `镇海区全域旅游系统城市公厕信息.csv`：`npm run diagnose` 以统一审计信封拦截 OLE2 `.xls` 伪装文件（`SCHEMA_INVALID`）并记入哈希链。
  - `江山市城市公厕信息.csv`：自动回退 `GB18030` 解码并编译 `56 = 56 + 0` 闸门，`npm run verify -- --receipt` 6 项独立验真全绿。
  - `浙江省中外合作办学项目信息表.csv`（175 行）：自动物理剥离敏感列 `法定代表人` 与全空/未命名列 `更新时间`、`Unnamed_26`，`npm run verify -- --receipt` 6 项全绿；导出单文件 `replay.html` 经 `npm run verify:export` 独立重算通过。
  - `临平区知识产权专利公共开放信息-01.csv`（50,000 行，抽样 2,000 行阴性对照）：四层隐私检测实测手机号 / 身份证 / 银行卡 / 其他 PII 命中均为 **0（零误杀）**。
- **视觉验收闸口**：Local Studio（1280px 亮/暗、规则回测 Diff 交互、390px 窄屏）与离线 `replay.html`（暗色验真、亮色单字符篡改 `CHAIN_BROKEN`、390px 窄屏）全部 0 console error、0 横向溢出，经 `codex / gpt-6.1-terra` 复核 **PASS**。

### 历史基线记录（v0.2 留存产物）

- **拱墅区城管局停车场基本信息（2,479 行 × 30 列，`runs/parking-lot-gate/`）**：检出 15 项病灶（`data_health_index = 64.3`，C 级），行级守恒 **2,479 = 洁净 2,421 + 物理隔离 58**；`stdio` MCP 聚合查询 3ms，估算较直传原表 CSV 节省 201,359 Tokens（留存产物中仍有 1 项开放时间格式待人工裁决）。
- **Yamibo 漫画区黄金集评测（53,762 行 × 26 列，`yamibo` 插件 + 100 题黄金集）**：`non-ai` 精确率 100.0% / F1 50.0%（2.1s，0 Token）；`single:deepseek` 精确率 100.0% / F1 69.6%（189.7s）。（v0.2 中实测为负收益的 `ma-lenses` 与 `with-critic` 已归档至 `archive/v0.2-legacy` 并从主干移除。）
