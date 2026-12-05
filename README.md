# DataClinic（数诊 · 本地可信数据闸门）

面向 AI Agent 的本地可信数据闸门（Local Trusted Data Gate）：打通 `Profile -> HITL Repair DSL -> Quarantine -> Verified DuckDB + Read-Only Metering MCP` 全链路，实现「来数可验、治数可管、用数可控、调用可计量」。

## 项目入口与当前进度

- [文档总索引](docs/README.md)：架构设计（[v0.3 设计](docs/architecture/DESIGN.md) / [外部借鉴与安全加固](docs/architecture/REFERENCE_AND_ENHANCEMENTS.md)）、[数据集区分与边界](docs/DATASETS.md)、赛制与胡雷分享提炼（[核心要点](docs/competition/KEY_TAKEAWAYS.md) 及原始转写备份）、路演展示材料（[showcase](docs/showcase/README.md)）。
- [工程演示区](demos/README.md) 与 [最小示例区](examples/README.md)：预留 AI 翻车对比、规则错题本跨分片复诊、哈希链篡改验真、现场数据门诊案例与 MCP 接入模板。
- [三个项目总览](PROJECTS.md)：DataClinic、Yamibo 数据清理与第五元素创新赛的分工、产物和后续事项（2026-12-01 整理）。
- [Yamibo 专项清理](../Yamibo数据清理/README.md)：真实业务清洗与远端执行记录；本项目 `yamibo` 插件负责诊断和评测。
- [竞赛材料与数据索引](../第五元素创新赛/README.md)：演示数据、概念稿和路演材料。
- 当前停车场样例已生成 [DuckDB 闸门摘要](runs/parking-lot-gate/gate_summary.md)，其中仍有一项开放时间格式问题待人工裁决。下文实测数字来自留存产物，不表示本次重新执行了验收。

## 已实现与路线图

| 已实现（有代码和测试，见 [ADR](docs/adr/README.md)） | 路线图（只在 [黄金骨架](docs/architecture/GOLDEN_SKELETON.md) 里） |
|---|---|
| 只读快照、魔数拦截、GB18030 回退、损坏行隔离 | 统一契约层，CLI / HTTP / MCP 共用一个执行入口 |
| 单 Agent 只交选择器，引擎回算行数 | 案卷状态迁移白名单与版本乐观锁 |
| 封闭四算子、SAVEPOINT 试算、行守恒 | 守恒量残差闸门、打平检测、只收紧的限制条件 |
| 案卷绑定 `source_sha256` | 规则飞轮：驳回理由 → 规则 → 回测 → 灰度 |
| DuckDB 四表编译、`EXCLUDE` 剥离、只读计量 MCP | AST 查询闸门（修复现有字面量路径绕过）、语义层 |
| 默认离线、境内端点白名单、列级与行内脱敏 | HMAC 假名、已知值追踪、本地 NER、出域 Fail-Closed |
| | 哈希链、独立验真、单文件回放页、黄金场景评测 |

表格统计和隐私判断不走 RAG，也不让模型写会被直接执行的 SQL。

## 核心设计

- **只读快照与二进制/编码加固底座**：基于 Node.js 内置 `node:sqlite` 与 `worker_threads` 池解析表格并固化只读快照（自动为非高唯一度分组列构建最多 14 个索引），前置拦截 OLE2 `.xls` / ZIP / PDF / HTML 伪装文件并支持 UTF-8 严格解码失败自动回退 `gb18030`；畸形引号或列数错位行旁路隔离进 `_malformed_rows` 表，精准拦截同块双扫描与关联子查询全表扫的笛卡尔自连接。
- **确定性基线 + 多视角对抗诊断**：支持 `--mode offline | redacted | local-llm` 三挡隐私路由，`non-ai`（含小表、单位混写、CDC 技术列、起止时序倒挂与占比求和探针）、`single`、`lenses`（字段 / 拓扑 / 外部参考三路并行）以及 `+critic` 独立对抗证伪（超时未交卷标 `UNVERIFIED` 转人工确认），并确定性计算 `data_health_index`（数据健康度指数，前置元数据一致性检查逻辑参考对齐 `GB/T 48562-2026`，非持牌测评结论）。
- **封闭四算子 HITL Repair DSL 与提案钉版**：提供 `DropRedundantColumns`、`NormalizeColumnFormat`、`MapDictionaryValue`、`QuarantineRows` 四个封闭算子；所有变更先在 SQLite `SAVEPOINT` 沙盒中零副作用试算并校验行级守恒不变量，绑定源文件 `source_sha256` 拦截跨版本漂移（`SOURCE_HASH_DRIFT`），跨行实体/约束冲突严禁猜值覆盖，强制路由至物理隔离表，人工拍板自动追加沉淀至 `golden_regression.jsonl`。
- **Verified DuckDB 四表契约 + 只读计量 MCP Gate**：基于 `@duckdb/node-api` 编译单文件 `verified_gate.duckdb`（包含 `raw_immutable_snapshot`、`quarantine_conflicts`、`audit_lineage_log` 及利用 DuckDB 原生 `SELECT * EXCLUDE (...)` 物理剥离敏感 PII 列并剔除冲突行的 `clean_verified_view`）；内置 `@modelcontextprotocol/sdk` 只读服务强制 `READ_ONLY` 连接、`MAX_ROWS=50` 硬截断、拦截直读原表/外部文件函数绕过，并在每次返回携带 `data_gate_meta` 审计信封与本地 SQLite 调用计量回执（`metering_receipt`）。
- **插件化领域扩展与 E 盘共享构建缓存**：内置 `yamibo` 领域插件（Bangumi 离线 425k 条目对照索引）；快照与参考表索引默认缓存在 `/Volumes/E/cache/DataClinic/`（通过 `CRAFT_CACHE_ROOT` 或 `/Volumes/E/cache` 校验）。

## 目录结构

```text
DataClinic/
├── docs/                         # 项目文档总库（见 docs/README.md）
│   ├── architecture/             # v0.3 架构设计（DESIGN.md）与外部借鉴加固方案
│   ├── competition/              # 赛制与胡雷分享核心提炼（KEY_TAKEAWAYS.md）+ transcripts/ 原稿备份
│   └── showcase/                 # 预留：路演 PPT、演示脚本、公共数据改进建议与媒体素材
├── src/                          # 核心源码（现有 v0.2 实现 + v0.3 分层预留目录）
│   ├── ingest/                   # [v0.3 预留] L1 只读接入、编码回退与官方 API 适配器
│   ├── inspect/                  # [v0.3 预留] L2 确定性探针、PII 消歧脱敏与出域留档
│   ├── rules/                    # [v0.3 预留] L3 5 类封闭规则契约、提炼与回测
│   ├── gate/                     # L4 DuckDB 四表编译（后续汇入 DSL / 状态机 / 哈希链 / verifier）
│   ├── mcp/                      # 只读计量 MCP 服务（read-only-server.ts + metering.ts）
│   ├── studio/                   # [v0.3 预留] Local Studio 本地审查台 HTTP API 与单页界面
│   ├── cli.ts                    # diagnose / gate / mcp / bench CLI 入口
│   ├── dsl.ts / state-machine.ts # 封闭四算子 SAVEPOINT 试算与 source_sha256 状态机（v0.2）
│   ├── csv-loader.ts / workspace.ts / sqlite-worker.ts  # 只读快照与查询工作区（v0.2）
│   ├── health-index.ts / redaction.ts / llm.ts          # 健康度、脱敏与端点校验（v0.2）
│   └── strategies/               # non-ai / single-agent / ma-lenses / with-critic（v0.2）
├── demos/                        # [展示预留] ai-failure-vs-mcp / rule-flywheel / tamper-verify / clinic-cases
├── examples/                     # [示例预留] sample-data / rules / mcp-configs
├── plugins/
│   ├── yamibo/                   # yamibo 领域插件、100 条黄金评测集与 Bangumi 离线索引
│   └── export-adapters/          # [预留] 合规与业务文书导出插件
├── tests/                        # duckdb-mcp-gate、hardening、workspace、critic、ui-data 测试
├── ui/                           # Observable Framework 可视化工作台（v0.2，待 v0.3 替换）
├── scripts/                      # E 盘缓存初始化等辅助脚本
└── runs/                         # 本地运行产物（Git 忽略）
```

## 快速上手

先挂载共享缓存（或指定 `CRAFT_CACHE_ROOT`）并执行类型检查与测试：

```bash
source /Volumes/E/cache-env.sh
npm install
npm run typecheck
npm test
```

### 1. 构建 Yamibo 离线 Bangumi 索引（一次性）

从 Bangumi Archive 抓取最新全量归档至 `/Volumes/E/cache/DataClinic/bangumi-dump/` 并裁剪生成漫画子集索引 `plugins/yamibo/data/bangumi_manga.sqlite`（425,126 条条目，约 208.4 MB）：

```bash
npm run prep:bangumi
```

### 2. 运行单表质量诊断（`diagnose`）

```bash
# 纯离线确定性扫描（默认 --mode offline，物理阻断外网调用）
npm run diagnose -- /path/to/data.csv --mode offline --strategy non-ai --out runs/check-nonai

# 开启脱敏网关 + 三视角并行 + 独立 Critic 证伪
npm run diagnose -- /path/to/data.csv \
  --mode redacted \
  --strategy lenses+critic \
  --model opencode-go/deepseek-v4.1-flash \
  --critic-model opencode-go/glm-5.3-flash \
  --goal "政务停车场数据上架前质量自检：重点核查主键有效性、同一物理停车场跨记录静态属性自相矛盾等" \
  --out runs/parking-lot
```

### 3. 编译可信数据闸门与启动只读计量 MCP（`gate` / `mcp`）

```bash
# 断网离线一键完成：扫描或复用已有报告 -> SAVEPOINT 试算 -> 冲突隔离 -> 编译四表契约 verified_gate.duckdb
npm run gate -- /path/to/data.csv \
  --mode offline \
  --report runs/parking-lot/report.json \
  --out runs/parking-lot-gate

# 传入人工裁决 JSON（绑定 source_sha256 指纹锁）覆写案卷选项并沉淀黄金回归集
npm run gate -- /path/to/data.csv \
  --mode offline \
  --report runs/parking-lot/report.json \
  --decisions my_decisions.json \
  --out runs/parking-lot-gate

# 启动强制 READ_ONLY + 单次上限 50 行 + 附带 data_gate_meta 与调用计量账本的 stdio MCP 服务
npm run mcp -- --db runs/parking-lot-gate/verified_gate.duckdb
```

`gate` 输出目录会自动生成 `verified_gate.duckdb`、`cases_manifest.json`、`gate_summary.md`、`gate_summary.json` 以及可直接粘贴至 Claude Desktop / Cursor / Cherry Studio 的 `mcp_config.snippet.json`。

### 4. 多策略横向对比评测（`bench`）

```bash
npm run bench -- /path/to/manga-forum30-full.csv \
  --plugin yamibo \
  --gold plugins/yamibo/gold.jsonl \
  --strategies non-ai,single:deepseek,single+critic,lenses+critic \
  --critic-model opencode-go/glm-5.3-flash \
  --goal "聚焦漫画区(forum_id=30)系列分组(series_id)准确性诊断..." \
  --out runs/yamibo-bench
```

### 5. 启动可视化体检网页工作台（`ui` / `ui:build`）

```bash
source /Volumes/E/cache-env.sh
npm run ui
# 或构建纯静态站点输出到 runs/ui-dist/
npm run ui:build
```

## 实测表现

### 数据集 1：拱墅区城管局停车场基本信息（2,479 行 × 30 列，Data Gate 端到端闭环）

- **诊断基线**：共确认 **15 项** 病灶（`data_health_index = 64.3`，C 级），包括 `唯一主键` 重复（48 行）、同 `停车场编号` 高德坐标跨行大幅漂移与截断值 `12.163955833`（26 行，涉及 8 个物理车场）、`989632` 泊位总数 `240` 与开放泊位数 `100` 及分项之和 `260` 矛盾等。
- **可信数据闸门编译与 MCP 实测（`runs/parking-lot-gate/verified_gate.duckdb`）**：14 条修复与隔离算子经 `SAVEPOINT` 试算校验后落库，严守行级守恒（**原始 2,479 行 = 洁净供数 2,421 行 + 跨行/主键冲突物理隔离 58 行**）；子进程 `stdio` MCP 聚合查询耗时 **3ms**，单次调用较直传原表 CSV 估算节省 **201,359 Tokens**，并实时落盘 `gate_metering.sqlite` 计量流水。

### 数据集 2：Yamibo 漫画区全量数据（53,762 行 × 26 列，`yamibo` 插件 + 100 条系列分组黄金集）

| 策略 | 病灶数 | Precision | Recall | F1 | 干净样本误报率 | Cohen's κ | 耗时 | Token (in/out) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `non-ai` | 2 | 100.0% | 33.3% | 50.0% | 0.0% | 0.286 | 2.1s | 0 / 0 |
| `single:deepseek` | 3 | 100.0% | 53.3% | 69.6% | 0.0% | 0.478 | 189.7s | 296,037 / 9,770 |
| `single:deepseek+critic:opencode-go/glm-5.3-flash` | 2 | 100.0% | 33.3% | 50.0% | 0.0% | 0.286 | 254.2s | 259,358 / 13,677 |
| `lenses+critic`（Critic: `glm-5.3-flash`） | 8 | 100.0% | 33.3% | 50.0% | 0.0% | 0.286 | 659.1s | 1,237,795 / 70,703 |
