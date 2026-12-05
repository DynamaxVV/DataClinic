# DataClinic 架构与实现设计文档（v0.3 重构方案）

> 状态：设计定稿（待执行）  
> 模块划分与契约已由 [GOLDEN_SKELETON.md](./GOLDEN_SKELETON.md) 接管；本文的规则原语、哈希链字段和 Studio 接口细节仍然有效，两者冲突时以黄金骨架为准。  
> 适用仓库：`https://github.com/DynamaxVV/DataClinic.git`（本地路径 `/Users/vv/Code/DataClinic`）  
> 目标：在保留既有可靠底座的前提下，剥离低收益多 Agent 诊断与双前端包袱，落地「本地只读数据编译闸门 + 受限规则回测飞轮 + 哈希链防篡改凭证 + 伴生本地审查台」。

---

## 1. 产品形态与边界定调

### 1.1 唯一产品形态：本地数据编译闸门 + 伴生审查台（形态 A）

DataClinic 的定位是**挡在原始脏表与下游 AI Agent 之间的本地数据编译闸门（Local-First Trusted Data Gate）**，形态上类比 `dbt` / `Prisma`：

- **自动化常态（CLI / MCP）**：面向批量数据与下游智能体，纯离线确定性扫描、执行已沉淀的规则契约、编译单文件只读 `.duckdb` 胶囊并通过 MCP 供数（0 人工、0 Token）。
- **人机介入态（Local Studio）**：只在首次体检或遇到跨行冲突、口径争议时打开伴生本地审查台。人在待裁卡上拍板或驳回，把一句话业务口径沉淀为确定性规则并回测入库，随后交回确定性引擎持续执行。

### 1.2 核心原则与不做什么

1. **原始文件绝对只读**：任何输入 CSV/JSONL 不得被原地改写，改动仅存在于编译出的副本视图中。
2. **确定性代码掌管执行与边界，LLM 只做两件事：找疑点、转译人话**：
   - LLM 可以提出候选病灶（单 Agent 诊断）和把驳回理由翻成规则草案（distill），但所有行数、样本都由引擎回算，LLM 给的数字一律不采信；
   - 禁止让 LLM 接触原始 PII 明文行；
   - 禁止让 LLM 生成自由 SQL 直接修改或过滤数据；
   - 禁止在无权威真值源时对跨行多值冲突猜测覆盖（铁律隔离至 `quarantine_conflicts`）。
3. **明确不做的事**：
   - 不做通用网页 ChatBI 或电子表格编辑器（不与兄弟队的上层应用争入口，专注做底层可信供数底座）；
   - 赛期不做面向写库的 Agent PR 闸门（避免心智分裂与同场撞车），但将规则契约、回测器、历史裁决账本和哈希链做成与业务域解耦的通用核心，赛后可无缝延展至写闸门或开源工具；
   - 不做“国标测评打分 / 认证背书 / 三证过审判断”，统一使用客观指标 `data_health_index` 并声明为前置工程核查工具。

---

## 2. 总体架构与职责分工

### 2.1 四层内核 + 三个薄外壳（单向依赖）

外壳层仅负责协议适配与交互展示，不含核心业务逻辑，全部通过 `src/engine.ts` 调用底层四层内核。

```mermaid
flowchart TB
    subgraph Surfaces["薄外壳层（协议适配与呈现）"]
        CLI["CLI (src/cli.ts)<br/>scan / rule / compile / verify / mcp / ui"]
        Studio["Local Studio (src/studio/)<br/>零依赖 HTTP API + SSE + 单页审查台"]
        MCP["Read-Only MCP (src/mcp/)<br/>受控只读查询 + 调用计量账本"]
    end

    subgraph Engine["统一引擎门面 (src/engine.ts)"]
        L4["L4 编译与验真层 (src/gate/)<br/>SAVEPOINT 沙盒试算 · DuckDB 四表编译 · 哈希链 · verify 校验"]
        L3["L3 裁决与规则契约层 (src/rules/ + state-machine)<br/>source_sha256 案卷状态机 · 5 类受限规则 · AI 提炼 · 确定性回测"]
        L2["L2 确定性体检与隐私层 (src/inspect/)<br/>确定性探针 · PII 识别与脱敏 · outbound_payload 留档 · 健康度打分"]
        L1["L1 只读接入层 (src/ingest/)<br/>魔数拦截 · GB18030 回退 · _malformed_rows 旁路 · SQLite 快照 · API 适配器"]
    end

    CLI & Studio & MCP --> L4 & L3 & L2 & L1
    L1 --> L2 --> L3 --> L4
    L3 -. "clinic.rules.json 跨分片/重扫反哺" .-> L2
```

### 2.2 确定性代码与 LLM 的职责边界

| 环节 | 执行主体 | 允许做的事 | 明确禁止的事 |
|---|---|---|---|
| 接入解析、编码探测、病灶扫描 | 确定性代码 | 校验魔数、UTF-8/GB18030 解码、隔离损坏行、运行固定探针与已生效规则、计算 `data_health_index` | 发起任何外部网络请求 |
| 跨行语义病灶发现（可选，`--strategy single`） | 单 Agent（境内合规 LLM） | 读取脱敏列画像与确定性病灶清单，调用只读 `query_sql` / `sample_rows` 探查，提交 `SELECT <主键>` 选择器与根因说明 | 读取被屏蔽的 PII 列、自报受影响行数（一律由引擎执行选择器回算，0 行或非法 SQL 直接拒收）、修改数据 |
| 规则提炼（`distill`） | 境内合规 LLM（离线时回退本地模板） | 读取**脱敏列画像 + 当前病灶 + 用户一句驳回理由 + 5 类规则 Schema**，输出受限 JSON 规则草案，同时落盘 `outbound_payload.json` | 接收原始 PII 明文、输出自由 SQL、直接写入生效规则库 |
| 规则回测（`backtest`） | 确定性代码 | 在当前 SQLite 快照上回算受影响行数与样本 Diff；对比 `golden_regression.jsonl` 汇报历史裁决矛盾数 | 跳过回测直接生效 |
| 修复试算、冲突隔离、编译与验真 | 确定性代码 + SQLite/DuckDB | `SAVEPOINT` 试算封闭算子、核验行守恒与主键不可变、`SELECT * EXCLUDE` 剥离敏感列、串联 SHA-256 哈希链 | 猜测跨行冲突真值、修改原始快照 |
| 下游 AI 取数 | 只读 MCP Server | 仅允许针对 `clean_verified_view` / `quarantine_summary_view` 的单条只读查询，`MAX_ROWS=50`，写入计量流水 | 写操作、直查 `raw_immutable_snapshot`、调用外部读文件函数 |

### 2.3 运行时依赖极简化

剥离 Observable 静态站与多视角 / Critic 实验后，可移除 `@observablehq/framework`。运行时核心依赖收敛为：

- `@duckdb/node-api`（单文件列存与只读视图编译）
- `@modelcontextprotocol/sdk`（stdio MCP 协议层）
- `@mariozechner/pi-agent-core`、`@mariozechner/pi-ai`、`typebox`（仅服务单 Agent 诊断的有界工具调用循环与 `submit_finding` 参数校验；`--mode offline` 下不加载网络调用）
- Node 24 内置模块（`node:sqlite`、`node:http`、`node:crypto`、`fetch`）

**为什么只留单 Agent**：Yamibo 100 题黄金集实测，`single:deepseek` 召回 53.3%、`non-ai` 33.3%，两者精确率均为 100%、干净样本误报率均为 0；`lenses+critic` 消耗约 124 万输入 Token、耗时 659s，召回仍停在 33.3%，`single+critic` 反而把召回压回 33.3%。多视角与 Critic 是负收益，单 Agent 是唯一有实测增益的 AI 环节。

---

## 3. 目标目录结构与归档清理边界

### 3.1 重构后的主分支目录树

```text
DataClinic/
├── docs/
│   └── DESIGN.md                 # 本文档
├── src/
│   ├── types.ts                  # 统一类型契约（Profile / Finding / Rule / Case / Receipt）
│   ├── engine.ts                 # 统一引擎门面（供 CLI / Studio 复用）
│   ├── cli.ts                    # CLI 入口：scan / rule / compile / verify / mcp / ui
│   ├── ingest/
│   │   ├── csv-loader.ts         # 复用：魔数拦截 + GB18030 回退 + _malformed_rows + SQLite 快照
│   │   ├── workspace.ts          # 精简复用：只读查询、安全执行与选择器回算
│   │   └── api-fetcher.ts        # 新增薄接口：赛场接入官方封装 API 拉取为只读本地快照
│   ├── llm.ts                    # 保留：境内/本地端点白名单 + 有界 Agent 循环（单 Agent 与 distill 共用）
│   ├── merger.ts                 # 保留：确定性病灶与 Agent 病灶去重合并
│   ├── inspect/
│   │   ├── checks.ts             # 升级自 non-ai.ts：修全空列 Bug + 补全实战探针 + 执行规则
│   │   ├── agent-scan.ts         # 迁移自 strategies/single-agent.ts：可选单 Agent 跨行语义诊断
│   │   ├── health-index.ts       # 复用：data_health_index 确定性打分
│   │   └── redaction.ts          # 升级：PII 识别脱敏 + outbound_payload.json 留档与哈希
│   ├── rules/
│   │   ├── schema.ts             # 新增：5 类封闭 JSON 规则原语定义与强校验
│   │   ├── store.ts              # 新增：clinic.rules.json 与 golden_regression.jsonl 持久化
│   │   ├── distill.ts            # 新增：境内 LLM（OpenAI 兼容 fetch）+ 离线模板规则提炼器
│   │   └── backtest.ts           # 新增：当前表影响面 Diff + 历史裁决矛盾率回测器
│   ├── gate/
│   │   ├── dsl.ts                # 升级：新增 DeduplicateExactRows，补全行守恒校验
│   │   ├── state-machine.ts      # 升级：接入规则覆盖、驳回理由与裁决历史写入
│   │   ├── duckdb-compiler.ts    # 升级：audit_lineage_log 哈希链 + gate_receipt.json
│   │   └── verifier.ts           # 新增：离线验真哈希链完整性与行守恒
│   ├── mcp/
│   │   ├── read-only-server.ts   # 升级：透出 chain_head_hash / rules_version / 混指标护栏
│   │   └── metering.ts           # 复用：调用计量账本
│   └── studio/
│       ├── server.ts             # 新增（参考 Yamibo server.ts）：零依赖 HTTP API + SSE
│       └── index.html            # 新增：极简单页交互审查台
└── tests/
    ├── ingest-checks.test.ts     # 魔数/编码/全空列/全行重复/时间倒挂/科学计数法/混指标
    ├── rules-backtest.test.ts    # 5 类规则校验、离线提炼、回测矛盾检测、分片 01→02 复诊
    ├── gate-verify.test.ts       # SAVEPOINT 守恒、哈希链验真、篡改必检出
    └── mcp-metering.test.ts      # 只读拦截、EXCLUDE 屏蔽、MAX_ROWS 截断、计量记账
```

### 3.2 归档与剥离清单（本地保留，不进主分支远端）

重构前先在本地创建归档分支 `archive/v0.2-legacy`（不推送至 GitHub）完整保留历史代码，随后在 `master` 上移除：

- 旧静态前端：`ui/`、`observablehq.config.js`、`src/ui-data.ts`、`scripts/prepare-ui-cache.ts`
- 多视角与对抗复核实验：`src/strategies/ma-lenses.ts`、`with-critic.ts`、`tests/critic.test.ts`，以及 `bench.ts` 中 `lenses` / `+critic` 分支（实测结论保留在 README 与 2.3 节）
- **保留不归档**：`src/strategies/single-agent.ts`（迁至 `src/inspect/agent-scan.ts`）、`src/llm.ts`、`src/merger.ts`、`src/trace.ts`
- 历史特定领域与本地杂项：`plugins/yamibo/`、`runs/`、误放在仓库根目录的 `92cdaf49-2573-4a95-a783-3f01c9de889b.pbtxt` 与 `antigravity_brain_92cdaf49/`

### 3.3 跨工作目录职责边界

| 本地目录 | 角色 | 操作约束 |
|---|---|---|
| `/Users/vv/Code/DataClinic` | 唯一主开发仓（推送 `DynamaxVV/DataClinic.git`） | 核心开发与测试 |
| `/Users/vv/Code/第五元素创新赛` | 赛事资料与 31 套真实 CSV 样本（`data_poster/`、`data_extra/`） | **绝对只读**，严禁改写源表 |
| `/Users/vv/Code/Yamibo数据清理` | 参考资产（复用 `src/ui/server.ts` HTTP+SSE 架构模式） | 只读参考，不产生跨仓代码依赖 |
| `/Users/vv/Code/Yamibo` | 原始历史目录 | 不涉及、不修改 |

---

## 4. 双生命周期数据与产物契约

将持久化状态清晰切分为**跨批次数据契约**与**单次接诊运行产物**，使“分片 01 驳回提炼规则 → 分片 02 自动拦截”成为自然数据流：

```text
<domain-dir>/（数据域级，跨分片、跨日期快照持续沉淀）
├── clinic.rules.json             # 人类确认生效的强类型规则契约（含 version & rules_sha256）
└── golden_regression.jsonl       # 只追加的历史人工裁决记录（供新规则回测矛盾率）

runs/<run-id>/（单次运行级，严格绑定源文件的 source_sha256）
├── snapshot.sqlite               # 只读快照与 _malformed_rows 旁路表
├── diagnosis.json                # 列画像、病灶清单、data_health_index
├── cases_manifest.json           # 案卷状态机（含选项、人工裁决、人话理由、签发人）
├── outbound_payload.json         # 若调用外部模型：完整脱敏请求体与 SHA-256 摘要
├── verified_gate.duckdb          # 单文件只读胶囊（四表/视图 + _gate_metadata）
├── gate_receipt.json             # 校验凭证（source_sha256 / rules_sha256 / chain_head_hash / 行守恒）
├── mcp_config.snippet.json       # 给下游 Agent / 兄弟队一键粘贴的 MCP 配置片段
└── gate_metering.sqlite          # 下游 MCP 查询调用计量账本
```

---

## 5. 核心模块详细设计

### 5.1 L1 只读接入层（`src/ingest/`）

- 保留并复用 [csv-loader.ts](file:///Users/vv/Code/DataClinic/src/csv-loader.ts) 的魔数拦截（识别伪装 `.csv` 的 OLE2 `.xls` / ZIP / PDF / HTML）、UTF-8 严格解码与 `gb18030` 自动回退、`_malformed_rows` 旁路隔离及 SQLite 流式快照。
- 新增 `src/ingest/api-fetcher.ts` 薄接口：定义 `fetchApiToSnapshot(url, headers, outPath)` 占位契约，开赛拿到官方封装 API 文档后直接填入拉取逻辑，将 JSON/分页结果落地为只读本地 JSONL/CSV 快照，再进入完全相同的 L1→L4 管线。

### 5.2 L2 确定性体检与隐私脱敏层（`src/inspect/`）

#### 探针修复与增强（升级自 [non-ai.ts](file:///Users/vv/Code/DataClinic/src/strategies/non-ai.ts)）

1. **修复 100% 伪空值列误留视图 Bug**：
   - 原逻辑未检查 `sentinel_count === non_null_count`，导致停车场表 5 个全为“暂无…”的列转 `NULL` 后仍以全空列形态留在 `clean_verified_view`。
   - 修复：若某列所有非空单元格均命中伪空值集合（去除后有效值计数为 0），直接标记为 `nonai-all-sentinel-empty-col` 并路由至 `DropRedundantColumns`。
2. **拆分“分片全行完全重复”与“同键属性冲突”**：
   - 新增 `nonai-exact-dup-rows`：按除 `_row_id` 外的全业务列内容哈希分组，识别省平台 5 万行分页漂移导致的全行完全重复；默认提供 `DeduplicateExactRows` 选项（保留最小 `_row_id` 行，其余记账剔除）。
   - `nonai-dup-pk-*` 仅针对**同业务键但至少一列业务属性不一致**的冲突行，严格路由至 `QuarantineRows`，绝不与全行重复混为一谈。
3. **补齐 3 个高频实战探针**：
   - **多格式时间倒挂**：支持标准化解析 `YYYY-MM-DD`、`YYYY/MM/DD`、`YYYY.MM.DD`、`YYYYMMDD`；列名规则新增 `发证|签发` ↔ `有效期|到期`、`公示开始` ↔ `公示截止|结束`。
   - **科学计数法溢出**：检测数值/金额/编号列中形如 `^[+-]?\d+(?:\.\d+)?[eE][+-]?\d+$` 的值（如 Excel 导出截断或溢出），生成 `nonai-sci-notation-<col>`。
   - **单列混指标检测**：当表内存在低基数指标/维度列（名称含 `指标|项目|统计项|类型` 且取值同时含 `户数|人数|金额|元` 与 `同比|环比|占比|百分比|%`），且对应数值列跨量纲混放时，生成 `nonai-metric-mix-<valCol>`，提示禁止无维度过滤直接 `SUM/AVG`。

#### 出域审计留档（`src/inspect/redaction.ts`）

每次需要调用外部模型前，必须经由 `buildRedactedOutboundPayload()` 构造出域包并落盘 `outbound_payload.json`：

```json
{
  "generated_at": "2026-12-04T08:00:00.000Z",
  "privacy_mode": "redacted",
  "endpoint": "https://dashscope.aliyuncs.com/compatible-mode/v1",
  "model": "qwen-plus",
  "source_sha256": "...",
  "zero_raw_rows_asserted": true,
  "redacted_columns": ["联系电话", "联系人姓名"],
  "payload_sha256": "...",
  "request_payload": {
    "table_schema_summary": [],
    "target_finding": {},
    "human_rationale": "中外合作办学里的'无'表示不适用，不是缺失值，别转成空",
    "allowed_rule_types": ["sentinel_override", "numeric_guard", "column_privacy_policy", "conflict_routing_policy", "metric_mix_guard"]
  }
}
```

`payload_sha256` 同步写入 `audit_lineage_log` 与 `gate_receipt.json`，确保“发出去什么”和“编译进闸门的审计记录”哈希对齐。

### 5.3 L3 案卷状态机与「过目不忘」规则飞轮（`src/rules/`）

#### 5 类封闭规则原语（`clinic.rules.json`）

每条规则必须符合以下 5 种结构之一（严禁出现任意 SQL 片段），并附带 `id`、`enabled`、`createdAt`、`rationale`、`sourceCaseId`、`backtestSummary`：

```ts
export type ClinicRule =
  | {
      id: string;
      type: "sentinel_override";
      column: string;
      excludeTokens?: string[]; // 从伪空值列表排除，例如 ["无"]
      includeTokens?: string[]; // 追加自定义伪空值，例如 ["/", "待定"]
      rationale: string;
      enabled: boolean;
      createdAt: string;
    }
  | {
      id: string;
      type: "numeric_guard";
      column: string;
      min?: number;
      max?: number;
      disallowZero?: boolean;
      disallowSciNotation?: boolean;
      action: "quarantine" | "hold_for_human";
      rationale: string;
      enabled: boolean;
      createdAt: string;
    }
  | {
      id: string;
      type: "column_privacy_policy";
      column: string;
      decision: "force_exclude" | "allow_expose";
      rationale: string;
      enabled: boolean;
      createdAt: string;
    }
  | {
      id: string;
      type: "conflict_routing_policy";
      findingPattern: string; // 精确 findingId 或前缀，如 "nonai-dup-pk-" / "nonai-exact-dup-rows"
      route: "quarantine" | "hold_for_human" | "deduplicate_exact" | "skip";
      rationale: string;
      enabled: boolean;
      createdAt: string;
    }
  | {
      id: string;
      type: "metric_mix_guard";
      valueColumn: string;
      dimensionColumn: string;
      requireFilterOnAggregate: boolean;
      rationale: string;
      enabled: boolean;
      createdAt: string;
    };
```

#### 规则提炼（`src/rules/distill.ts`）

- **联网模式（`--mode redacted` 或 `local-llm`）**：仅使用 Node 原生 `fetch` 调用境内 OpenAI 兼容接口（环境变量 `DATACLINIC_BASE_URL` / `DATACLINIC_API_KEY` / `DATACLINIC_MODEL`，保留境内端点白名单校验，禁止默认配置海外端点）。要求返回严格 JSON，经 `validateClinicRule()` 强校验；校验失败直接拒收并报错，不降级执行自由文本。
- **离线模式（`--mode offline` 或无 Key 兜底）**：提供确定性本地规则提炼器，根据目标案卷类型和用户理由关键词（如“不是缺失/保留”“大于/小于/0 元/科学计数法”“屏蔽/脱敏”“不要合并/去重”“混放/分组”）生成完全同构的规则草案，保证拔网线场景全流程零中断。

#### 确定性回测器（`src/rules/backtest.ts`）

规则草案在写入 `clinic.rules.json` 之前，必须经由确定性回测输出两类硬证据：

1. **当前表影响面（`currentTableImpact`）**：
   - 将草案临时注入探针与状态机重跑一遍，计算：`beforeAffectedRows`、`afterAffectedRows`、`deltaRows`、`flippedCaseIds`，并抽取最多 5 条变更样本（变更前/后状态对比）。
2. **历史裁决回归检验（`goldenRegression`）**：
   - 读取 `golden_regression.jsonl` 中历史人工已批准/已驳回的裁决记录；
   - 检查新规则是否推翻了过往人工明确拍板的决定，统计 `checkedCount`、`contradictionCount` 与冲突明细列表（若 `contradictionCount > 0`，界面醒目标红提示人工二次确认）。

#### 跨批次复诊闭环（演示主线）

- **分片/跨表复诊（主力场景）**：对 `招投标合同-01.csv` 体检 → 驳回或补充护栏规则并写理由 → AI 提炼 `numeric_guard` / `column_privacy_policy` → 回测确认 0 历史冲突 → 写入 `clinic.rules.json` → 拔网线拖入 `招投标合同-02.csv`，离线自动命中新规则并隔离异常行。
- **同表即时复诊（补充场景）**：对 `中外合作办学项目信息表.csv` 体检 → 驳回将 `"无"` 转 `NULL` → 提炼 `sentinel_override` → 确认入库并当场重扫，该列立即退出伪空值清理列表。

### 5.4 L4 沙盒试算、DuckDB 四表编译与哈希链验真（`src/gate/`）

#### 封闭 5 算子与行守恒

在现有 4 类封闭算子（`DropRedundantColumns`、`NormalizeColumnFormat`、`MapDictionaryValue`、`QuarantineRows`）基础上，新增第 5 个封闭算子：

- `DeduplicateExactRows`：仅允许针对全业务列完全一致的重复行执行（沙盒内强制校验同组所有非 `_row_id` 列值完全相同，否则直接拒绝执行），保留最小 `_row_id`，其余行写入独立记录表 `deduplicated_exact_rows`（或记入隔离审计）。
- **行守恒硬不变量**：`SAVEPOINT` 试算与 DuckDB 编译完成后均强校验：
  `raw_row_count === clean_row_count + quarantined_conflict_rows + deduplicated_exact_rows`，且主键列值零修改。

#### 防篡改哈希链与离线验真（`duckdb-compiler.ts` + `verifier.ts`）

- `audit_lineage_log` 表结构新增两列：`prev_hash VARCHAR NOT NULL`、`entry_hash VARCHAR NOT NULL`。
- 计算规则：
  - 第 1 条记录 `prev_hash = "GENESIS"`；
  - `entry_hash = sha256([prev_hash, seq_id, occurred_at, stage, actor, source_sha256, action_op, affected_rows, detail_json].join("|"))`；
  - 后续每条记录的 `prev_hash` 等于上一条的 `entry_hash`。
- 编译完成同步输出 `gate_receipt.json`（并同步摘要入 `_gate_metadata`）：
  ```json
  {
    "gate_version": "0.3.0",
    "verified_at": "2026-12-04T08:05:00.000Z",
    "source_file": "数据集-招投标-公共资源交易工程招投标合同信息-01.csv",
    "source_sha256": "...",
    "rules_sha256": "...",
    "outbound_payload_sha256": "...",
    "chain_head_hash": "...",
    "audit_entry_count": 7,
    "row_conservation": {
      "raw": 50000,
      "clean": 49120,
      "quarantined": 680,
      "deduplicated": 200,
      "balanced": true
    },
    "maker_checker": {
      "maker": "dataclinic-engine",
      "checker": "human-operator",
      "human_reviewed_cases": 2
    }
  }
  ```
- **离线验真命令 `dataclinic verify --db <verified_gate.duckdb> [--receipt <gate_receipt.json>]`**：
  1. 逐条重算 `audit_lineage_log` 哈希链，校验 `prev_hash` 连续性与每条 `entry_hash`；
  2. 若提供 `gate_receipt.json`，比对 `chain_head_hash`、`source_sha256`、`rules_sha256`；
  3. 实测重算 DuckDB 内 `raw_immutable_snapshot`、`clean_verified_view`、`quarantine_conflicts` 行数，核对行守恒。
- **安全边界声明**：机制定位为“制单-复核分离（引擎提议、人拍板）+ 本地防静默篡改链”。它可确定性检出事后单行修改或审计日志删改；若需防整库重算，需将 `chain_head_hash` 锚定至外部只追加账本（如数据交易所或机构日志服务）。

### 5.5 只读计量 MCP 服务（`src/mcp/`）

保留已通过测试的 [read-only-server.ts](file:///Users/vv/Code/DataClinic/src/mcp/read-only-server.ts) 与 [metering.ts](file:///Users/vv/Code/DataClinic/src/mcp/metering.ts)，做两处轻增强：

1. 在 `data_gate_meta` 中透出 `chain_head_hash`、`rules_sha256`、`active_rules_count`；
2. 若 `_gate_metadata` 中存在 `metric_mix_guard` 规则，当下游 Agent 对受保护数值列执行 `SUM/AVG` 且查询未包含对应 `dimensionColumn` 的 `WHERE`/`GROUP BY` 过滤时，直接拒绝执行或附带结构化警告并提示合法分组列，防止静默算错跨单位汇总。

### 5.6 Local Studio 本地交互台与前后端契约（`src/studio/`）

复用 [Yamibo数据清理/src/ui/server.ts](file:///Users/vv/Code/Yamibo数据清理/src/ui/server.ts) 的零依赖 `node:http` + JSON + SSE 骨架，保证前后端彻底解耦——前端队友可直接消费以下稳定接口，无需修改引擎内核：

| 方法与路径 | 请求体 / 参数 | 核心返回 |
|---|---|---|
| `POST /api/scan` | `{ filePath, rulesPath?, outDir?, privacyMode? }` 或文件上传 | `{ runId, profile, healthIndex, cases, activeRules }` |
| `GET /api/state?runId=...` | `runId` | 完整当前状态（画像、案卷、生效规则、出域 JSON、闸门凭证） |
| `POST /api/cases/:caseId/decide` | `{ runId, optionKey, actor?, rationale? }` | 更新后的 `case` + 持久化写入 `cases_manifest.json` & `golden_regression.jsonl` |
| `POST /api/rules/distill` | `{ runId, caseId, rationale, mode? }` | `{ draftRule, backtestReport, outboundPayload }` |
| `POST /api/rules/commit` | `{ runId, rule }` | 写入 `clinic.rules.json` + 自动重扫返回最新 `cases` 与 `rulesSha256` |
| `POST /api/gate/compile` | `{ runId, checkerName? }` | `{ duckdbPath, receipt, mcpSnippet, cleanViewDdl, dryRun }` |
| `POST /api/verify` | `{ duckdbPath, receiptPath? }` | `{ ok, chainValid, conservationValid, checks[] }` |
| `GET /api/metering?runId=...` | `runId` | `gate_metering.sqlite` 实时调用统计与最近查询流水 |
| `GET /api/events` | SSE 长连接 | 推送扫描进度、回测完成、编译完成、MCP 实时查询事件 |

**单页审查台界面原则**：
- 保持克制简洁，只围绕三个连续步骤组织主视图：**① 体检与待裁卡 → ② 规则提炼与回测对比 → ③ 出域审计、哈希凭证与 MCP 一键接入**；
- 不在主界面堆砌概念解释和副标题，所有直接外露信息必须服务于当前裁决与验收动作。

---

## 6. 现状对照与分阶段施工计划

### 6.1 已有基础 vs 本次改造

| 模块 | 当前状态 | 本次改造动作 |
|---|---|---|
| CSV 魔数/GB18030/SQLite 快照 | 已实现并过测 | 迁移至 `src/ingest/`，补 `api-fetcher.ts` 薄接口 |
| 确定性探针 + `data_health_index` | 已实现（含 100% 伪空值列 Bug） | 迁移至 `src/inspect/`，修 Bug + 拆全行重复 + 补 3 探针 |
| 单 Agent 跨行语义诊断 | 已实现并过测（选择器回算、0 行拒收） | 迁移至 `src/inspect/agent-scan.ts`，接入 `outbound_payload.json` 留档与 Fail-Closed 复检 |
| 隐私脱敏 `redaction.ts` | 已实现列与行内脱敏 | 补 `outbound_payload.json` 落盘与 SHA-256 |
| 规则契约 + 提炼 + 回测（`src/rules/`） | 未实现 | **核心新建**（5 原语 + 境内 API/离线兜底 + 回测器） |
| DSL + 状态机 + DuckDB 编译 | 已实现（无哈希链与精确去重） | 增 `DeduplicateExactRows`、规则路由接入、哈希链 + `verify` |
| 只读 MCP + 计量账本 | 已实现并过测 | 透出链尾哈希 + `metric_mix_guard` 聚合拦截 |
| Local Studio HTTP/UI | 未实现（旧 Observable 归档） | **新建**零依赖 `server.ts` + 极简单页审查台 |

### 6.2 分阶段执行顺序与验收标准

```mermaid
flowchart LR
    P0["P0 归档与瘦身<br/>本地 archive 分支 + 剥离旧模块"] --> P1["P1 探针修复与出域审计<br/>修全空列/全行重复/3探针 + outbound_payload"]
    P1 --> P2["P2 规则契约与回测飞轮<br/>5原语 + distill + backtest + 分片复诊"]
    P2 --> P3["P3 哈希链与离线验真<br/>audit_lineage 链 + receipt + verify"]
    P3 --> P4["P4 Studio API 与极简台<br/>HTTP/SSE + 单页审查台"]
    P4 --> P5["P5 真表验收与推仓<br/>海报主力表双模式跑通 + 推 DynamaxVV"]
```

**端到端验收硬门槛（拒绝同义测试）**：
1. `npm run typecheck` 与 `npm test` 全部通过，测试必须检验真实契约与边界，不写复刻实现的同义断言；
2. 真实数据验收：
   - 停车场表全伪空值列不再以全 `NULL` 形态残留于 `clean_verified_view`；
   - `data_poster` 镇海公厕伪 `.xls` 被魔数拦截、江山公厕 `gb18030` 正常解码、第三产业表检出单列混指标；
   - `招投标合同-01.csv` 提炼规则并回测 → 拔网线拖入 `招投标合同-02.csv` 自动生效拦截；
3. 篡改验证：手动用 DuckDB 修改 `audit_lineage_log` 或删除一行后，运行 `dataclinic verify` 必须返回非零退出码并定位篡改行；
4. 断网验证：`--mode offline` 下零外发网络请求；`--mode redacted` 下 `outbound_payload.json` 中零原始明文手机号/姓名。

---

## 7. 开工前待最终确认项

1. **归档分支策略**：是否确认先将当前工作区完整保存至本地分支 `archive/v0.2-legacy`（不推送远端），再在 `master` 执行瘦身重构并推送 `https://github.com/DynamaxVV/DataClinic.git`？
2. **默认境内 LLM 端点**：实测规则提炼时，优先默认走现有本地转发 `http://127.0.0.1:3425/v1`，还是优先预置阿里云百炼 / 火山方舟端点配置模板（均通过环境变量切换，未配置时自动走离线模板兜底）？
3. **赛场快照对齐（12 月 4 日执行）**：开赛拿到组委会 2026-10-06 官方快照与封装 API 文档后，第一时间填入 `src/ingest/api-fetcher.ts` 并全量重算所有演示表数字。
