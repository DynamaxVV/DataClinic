# DataClinic 黄金骨架设计

> **历史设计基线说明（2026-12-07 冻结注记）**：本文档为 v0.3.0 早期架构骨架设计稿；文中规划的 S0–S8 核心模块及新一代 `DataClinic Next`（`studio-next/`）工作台、分级特征保留脱敏（`pseudonymize` / `mask_partial`）、平等表集跨表联查与可计量 Streamable HTTP MCP 均已在主干落地。当前最新代码结构、命令入口与自动生成契约请以 [README.md](../../README.md)、[docs/contracts.md](../contracts.md) 与 [studio-next/README.md](../../studio-next/README.md) 为准。
> 定位：规定 DataClinic 模块边界、统一契约、状态机、证明机制和评测方式。[DESIGN.md](./DESIGN.md) 里的规则原语、哈希链字段等细节仍然有效；两份设计稿冲突时，以本文的模块划分和契约为准。

---

## 1. 一句话骨架

**引擎只做能证明的事，证明不了的交给人，人说过的话变成规则，所有出口共用一套契约。**

拆开说是五条：

1. **确定性内核**：解析、体检、修复、编译、验真、查询网关全部由代码完成，同输入同输出。模型只负责两件事：提出疑点、把人话翻成规则草案。
2. **证明后才自动执行**（借 DataRanger）：每个修复候选都在副本上试算，算出它和"守恒量"之间的残差。只有低风险档、残差为零、而且没有"打平"歧义的候选，才允许自动执行；其余一律升级给人，并附上证据。
3. **一套契约、三个出口**（借 RevGuard ADR-0006/0007）：CLI、本地 HTTP 和 MCP 都调用同一个 `engine.execute()`，共用同一套 Schema、状态机、错误码和审计。
4. **查询闸门用引擎自己的解析器**（借 AWS sample-data-agent-on-duckdb）：MCP 收到的 SQL 先经 DuckDB 自己拆语句、取 AST，再按白名单放行，然后才会执行。
5. **隐私是分层检测器**（借 Magpie）：列级规则、值级规则、已知值追踪和本地 NER 小模型按顺序叠加。出域前失败一律拦截，审计里不留原值。

---

## 2. 总体结构

```mermaid
flowchart TB
    subgraph Surfaces["出口层：只做协议适配"]
        CLI["CLI"]
        HTTP["Local Studio HTTP + SSE"]
        MCP["MCP（只读查询 + 只读证据）"]
        Replay["replay.html 静态回放页"]
    end

    subgraph Contract["契约层 src/contracts/（唯一事实源）"]
        Schemas["TypeBox Schema → TS 类型 / JSON Schema / 文档"]
        Errors["错误码枚举"]
        States["状态枚举 + 迁移白名单"]
    end

    Engine["engine.execute(command, principal)"]

    subgraph Kernel["确定性内核"]
        Ingest["ingest：只读快照"]
        Inspect["inspect：探针 + 单 Agent 疑点"]
        Privacy["privacy：分层 PII 检测 + 出域闸门"]
        Prove["prove：沙盒试算 + 守恒量残差 + 分档闸门"]
        Rules["rules：规则草案 → 回测 → 灰度 → 生效"]
        Gate["gate：DuckDB 编译 + 哈希链"]
        Verify["verify：独立只读验真"]
        QGate["query-gate：SQL 闸门 + 语义层"]
    end

    Audit["audit：哈希链审计 + 计量"]

    CLI & HTTP & MCP --> Engine
    Engine --> Contract
    Engine --> Kernel
    Kernel --> Audit
    Gate --> Replay
```

依赖方向只有一个：出口层 → `engine` → 内核模块 → `contracts`。内核模块之间只通过 `contracts` 里的类型传值，不互相读取内部状态。

### 2.1 目录骨架

```text
src/
├── contracts/                 # 唯一事实源（TypeBox）
│   ├── commands.ts            # Command 联合类型：scan / decide / distill / backtest / commit_rule / compile / verify / query
│   ├── case.ts                # Case、CaseStatus、ALLOWED_TRANSITIONS、caseVersion()
│   ├── repair.ts              # RepairOp 封闭算子 + 每个算子的守恒承诺 + 风险档
│   ├── rule.ts                # ClinicRule 封闭原语 + RuleStage
│   ├── privacy.ts             # Detection、PrivacyDecision、Placeholder 格式
│   ├── envelope.ts            # Result 信封、ErrorCode 枚举
│   └── replay.ts              # dataclinic.replay/v1、dataclinic.audit-chain/v1
├── engine.ts                  # execute()：校验输入 → 校验状态迁移 → 调内核 → 写审计 → 返回信封
├── ingest/                    # 已实现（csv-loader / sqlite-worker / workspace），只搬家不改语义
├── inspect/
│   ├── probes.ts              # 确定性探针（自 strategies/non-ai.ts）
│   └── agent-scan.ts          # 单 Agent 疑点（自 strategies/single-agent.ts）
├── privacy/
│   ├── detectors/             # column-rules / value-rules / known-values / ner
│   ├── merge.ts               # span 合并："起点最早者胜，同起点取最长"
│   ├── pseudonym.ts           # HMAC 确定性假名
│   ├── outbound.ts            # 出域闸门（Fail-Closed）+ outbound_payload.json
│   └── ner/                   # AstrLink Guard ONNX 运行时 + 模型清单
├── prove/
│   ├── control-totals.ts      # 守恒量：从原始快照和目录元数据取
│   ├── trial.ts               # SAVEPOINT 试算（自 dsl.ts）
│   ├── residual.ts            # 候选 vs 守恒量的残差 + 结果指纹
│   ├── gate.ts                # 分档闸门：auto / escalate / ambiguous_tie
│   └── playbook.ts            # 限制条件：只能把自动改成升级，不能反过来
├── cases/
│   ├── state-machine.ts       # transitionCase()：唯一迁移入口
│   └── store.ts               # cases_manifest.json 原子写 + 乐观锁
├── rules/                     # schema / distill / backtest / store
├── gate/                      # duckdb-compiler / hash-chain / receipt
├── verify/                    # 独立验真：只开只读连接，不复用编译器代码
├── query-gate/
│   ├── parse.ts               # extractStatements + json_serialize_sql
│   ├── allowlist.ts           # AST 白名单
│   ├── semantic.ts            # 指标注册 + 已审核查询模板
│   └── cost.ts                # 行数上限、超时、混指标拦截
├── audit/                     # 哈希链追加、计量账本、导出
├── surfaces/                  # cli.ts / studio/ / mcp/
└── replay/                    # 单文件 HTML 回放页生成
golden/                        # 端到端黄金场景 + 一键评测
docs/adr/                      # 只记已进代码的决策
```

---

## 3. 统一契约与出口（借 RevGuard）

### 3.1 唯一事实源

项目已经依赖 `typebox`，直接拿它做唯一事实源：

- 每个 Command 的输入和输出都是一份 TypeBox Schema，TS 类型由 `Static<>` 推出；
- MCP 的 `tools/list` 直接用同一份 JSON Schema 作为 `inputSchema`，HTTP 也用它做请求校验；
- `docs/contracts.md` 由脚本生成。`npm run contracts:check` 会比较生成结果和仓库里的快照，不一致就失败。照抄 RevGuard ADR-0006 的 `--check` 做法，防止文档写的能力和代码对不上。

### 3.2 统一信封

三个出口返回的结构完全一样：

```ts
type Envelope<T> =
  | { ok: true; data: T; caseVersion?: string; audit: { seq: number; entryHash: string } }
  | { ok: false; error: { code: ErrorCode; message: string; detail?: unknown }; audit: { seq: number; entryHash: string } };

type ErrorCode =
  | "SCHEMA_INVALID" | "SOURCE_HASH_DRIFT" | "STALE_CASE_VERSION" | "ILLEGAL_TRANSITION"
  | "CONSERVATION_VIOLATED" | "AMBIGUOUS_TIE" | "RESTRICTED_BY_PLAYBOOK"
  | "OUTBOUND_BLOCKED" | "QUERY_REJECTED" | "CAPABILITY_REQUIRED" | "CHAIN_BROKEN";
```

被拒绝的请求也写审计。这样"有人试过绕过闸门"这件事本身就留了痕。

### 3.3 出口的权限

参照 RevGuard ADR-0007 第 1、2、5 条：

| 出口 | principal | 能做什么 |
|---|---|---|
| CLI / Studio | `human-operator` | 所有 Command |
| 单 Agent（进程内） | `agent-scanner` | 只读 SQL 和 `submit_finding`，其中数字由引擎回算 |
| MCP | `downstream-agent` | `query`、`get_case_evidence`、`list_quarantine_summary`、`get_metering_summary`，全部只读 |

principal 由出口进程启动时固定，不能放进请求参数里，模型改不了。MCP 的 `tools/list` 只列出该 principal 允许的工具。

### 3.4 高风险操作用能力令牌（借 RevGuard ADR-0005）

以下三种操作要求带一次性令牌：

- 把 PII 列从 `force_exclude` 改成 `allow_expose`；
- 把规则从灰度升级为强制执行；
- 回测出现历史裁决矛盾，仍要强行提交。

令牌格式为 `DC1.<payload>.<hmac>`，payload 绑定 `purpose`、`caseId`、`sourceSha256`、`caseVersion`、`exp` 和 `jti`。校验时用常量时间比较，用完把 `jti` 记入审计，不能重放。令牌只由 CLI 或 Studio 当场签发，MCP 和 Agent 拿不到。

---

## 4. 案卷状态机（借 RevGuard ADR-0004 与 agent_bridge.py）

### 4.1 状态与白名单

```mermaid
stateDiagram-v2
    [*] --> DETECTED
    DETECTED --> TRIALED: 生成候选并试算
    TRIALED --> AUTO_APPROVED: 自动档 + 残差为零 + 无打平 + 无限制
    TRIALED --> AWAITING_HUMAN: 其余情况
    AWAITING_HUMAN --> APPROVED: 人选一个候选
    AWAITING_HUMAN --> QUARANTINED: 人选隔离
    AWAITING_HUMAN --> REJECTED: 人驳回并写理由
    REJECTED --> RULE_DRAFTED: 理由被提炼成规则草案
    REJECTED --> ARCHIVED: 不提炼
    RULE_DRAFTED --> ARCHIVED: 规则回测后提交或放弃
    AUTO_APPROVED --> COMPILED
    APPROVED --> COMPILED
    QUARANTINED --> COMPILED
    COMPILED --> [*]
    ARCHIVED --> [*]
```

- 只有 `transitionCase(case, to, input)` 能改状态。先查 `ALLOWED_TRANSITIONS`，再写审计，最后落盘，不允许直接改字段。
- 除终态以外，任何状态在源文件哈希变化时都会转入 `STALE`（图里省略）。`STALE` 只能整体重扫，不能继续裁决。
- 驳回不是一句"跳过"就结束。照 RevGuard 的 `REJECTED → KNOWLEDGE_ARCHIVED` 路径，驳回必须走到"提炼成规则"或"明确归档"二者之一，这正是规则飞轮的入口。
- **运行级不变量**：只要还有案卷处于 `AWAITING_HUMAN` 或 `RULE_DRAFTED`，`compile` 就拒绝执行，除非显式传 `--allow-pending`，这时这些案卷对应的行一律进隔离区。

### 4.2 乐观锁

照抄 `agent_bridge.py` 的 `case_version()`：

```ts
caseVersion(c) = "sha256:" + sha256(canonicalJson(omit(c, ["updatedAt", "uiHints"])))
```

每次 `decide`、`commit_rule`、`compile` 请求都必须带上 `sourceSha256` 和 `caseVersion`。服务端重算后如果对不上，就返回 `STALE_CASE_VERSION`。只用于展示的字段不参与哈希，否则界面刷新一次就会让锁失效。RevGuard 在这里踩过坑，源码注释里写了。

---

## 5. 证明机制（借 DataRanger）

现有的行守恒（原始行数 = 洁净行数 + 隔离行数）是一个守恒量。DataRanger 的做法更进一步：**每个修复模板都声明自己承诺不改变什么，试算后量出偏差**。

### 5.1 守恒量从哪来

| 守恒量 | 来源 | 说明 |
|---|---|---|
| 行数、主键集合 | 原始快照 | 已实现 |
| 每列非空计数、数值列求和 | 原始快照 | 格式类修复后这两个量不应改变 |
| 全行内容哈希的去重集合 | 原始快照 | 精确去重后这个集合必须不变 |
| 分组计数（如按区县） | 原始快照的低基数列 | 可选 |
| 标称行数、字段名 | `--catalog`（hzdata 目录） | 相当于 DataRanger 的"源系统控制总数"，证据更强，因为是发布方自己写的 |

### 5.2 每个算子的承诺与风险档

| 算子 | 承诺不变 | 默认档 |
|---|---|---|
| `NormalizeColumnFormat(strip_dot_zero)` | 每个单元格的数值相等 | auto |
| `NormalizeColumnFormat(trim_whitespace)` | 去掉首尾空白后的字符串相等 | auto |
| `NormalizeColumnFormat(sentinel_to_null)` | 只有命中伪空值集合的单元格变化 | auto |
| `DropRedundantColumns` | 只删全空列或全伪空值列 | auto |
| `DeduplicateExactRows` | 内容哈希集合不变；减少的行数等于重复数 | auto |
| `QuarantineRows` | 原始 = 洁净 + 隔离 | auto（不改任何值，原表保留）|
| `MapDictionaryValue` | 无法自证 | escalate |
| 组合算子 | 风险档取各步中最高的一档 | — |

### 5.3 闸门判定

照 DataRanger `repair/gate.py` 的 `select` 和 `decide`：

1. 所有候选都试算，记录 `residual`（违反承诺的单元格或行数）和 `fingerprint`（结果表内容的指纹）；
2. 选残差最小的候选；残差相同时选改动最少的，"不改"排在最前；
3. 如果有多个候选残差都是最小值、但指纹不同，就标 `ambiguous_tie`，把这些候选并排交给人。典型例子是同主键两行，"保留第一条"和"保留最后一条"都守恒，但结果不同；
4. 满足自动档、残差为零、没有打平、没有被 playbook 限制，这四条同时成立才自动执行。

**限制条件文件 `clinic.playbook.yaml`**：照 `restrictions.py`，一条限制只能把"自动"改成"升级"，不能反过来，所以写错了最多是多问一次人。

```yaml
restrictions:
  - never_autofix: { column: 坐标经度 }
    reason: 0.0 可能是真实缺测，不让引擎判
  - escalate_if_rows_changed_over: 500
  - escalate_if_ratio_over: 0.05
```

DataRanger 还用 Learn-then-Test 统计校准残差阈值，前提是手里有足够的历史事件。DataClinic 先把阈值固定为 0。等黄金场景和 `golden_regression.jsonl` 攒到上百条，再考虑校准。

### 5.4 只读的参考手册检索

照 `runbooks.py`：对升级给人的案卷，在本地用 BM25 检索团队文档目录（md/txt/docx/pdf），把最相关的段落原样附在案卷旁边。**它从不参与判定**，只给人看，不联网，也不走模型。

---

## 6. 隐私分层（借 Magpie）

### 6.1 检测器链

```mermaid
flowchart LR
    A["列级规则：列名 + 值校验"] --> M["span 合并"]
    B["值级规则：预筛词 + 窗口正则 + 校验位"] --> M
    C["已知值追踪：识别过的值再出现即命中"] --> M
    D["本地 NER：只扫自由文本列"] --> M
    M --> P["决策：剥离 / 假名 / 放开"]
```

- **列级规则**：结构化表格以它为主。按列名门控，再加身份证模 11 校验、银行卡 Luhn 校验和手机号号段校验。
- **值级规则**：照 Magpie 的 `rule` 结构，字段有 `kind / re / markers / back / ahead / bound / ok / at`：先用子串预筛，不命中就不跑正则；慢正则只在标记词附近的窗口里跑；用 `quantityUnits` 排除"2048 位"这类数量表达。
- **已知值追踪**：照 `known.go`。只要某列识别出一个手机号，备注列里再出现同一个号码就一起遮盖。少于 8 字节的值不追踪。
- **本地 NER**：AstrLink Guard 是 Apache-2.0 许可的 int8 ONNX 模型，三个文件合计约 37MB。在 Node 里用 `onnxruntime-node` 加 HF tokenizer 运行。标签有人名、地址、电话、邮箱、账号等，默认阈值 0.8。
  - **只扫自由文本列**（备注、说明、办理记录）。结果标为"疑似"，进人工复核，不能自动定性。Magpie 的源码注释写明模型在代码类文本上误报很多。
  - 模型由 `dataclinic models pull` 单独下载，固定 revision，并逐个文件校验 sha256。`--mode offline` 运行时只读本地文件，不联网。
  - 推理结果按文本的 sha256 缓存，缓存里不存原文（照 `internal/pii/cache.go`）。
- **重型可选后端**：Magpie 的 pf-serve（1.6GB GGUF，子进程，stdio 小端二进制协议）只作为可选适配器保留接口，默认不装。

### 6.2 三种决策

| 决策 | 编译结果 | 谁能设 |
|---|---|---|
| `force_exclude`（默认） | `SELECT * EXCLUDE` 物理剥离 | 引擎默认 |
| `pseudonymize` | 换成 `{{PHONE_xxxxxxxx}}` 假名列：HMAC-SHA256(key, kind‖0x00‖value)，base32 取前 8 位 | 人工裁决 |
| `allow_expose` | 保留原值 | 人工裁决 + 能力令牌 |

假名密钥由用户持有（文件权限 0600），不写进 DuckDB，也不进日志。不建反查表：DataClinic 要的是可统计，不是可还原，这是和 Magpie 网关场景不同的地方。

### 6.3 出域闸门

单 Agent 和 distill 是仅有的两个出域口，都要经过 `outbound.ts`：

1. 构造脱敏载荷；
2. 对序列化后的整个 JSON 字符串再跑一遍检测器链，**任何命中都拦截**，返回 `OUTBOUND_BLOCKED`；
3. 检测器自身抛异常也拦截（照 Magpie 的 `Safely` 和 `ErrUnmasked`）；
4. 落盘 `outbound_payload.json` 及其 sha256。审计只记录 `{kind, by, placeholder, len}`，不记原值。

---

## 7. 查询闸门与语义层（借 AWS sample-data-agent-on-duckdb）

### 7.1 五道关

```mermaid
flowchart LR
    Q["下游 SQL"] --> S1["① 拆语句：只许 1 条"]
    S1 --> S2["② 取 AST：json_serialize_sql"]
    S2 --> S3["③ AST 白名单：视图名 + 禁表函数"]
    S3 --> S4["④ 语义与成本：混指标 / 行数 / 超时"]
    S4 --> S5["⑤ 引擎硬锁：只读 + 禁外部访问 + 锁配置"]
    S5 --> R["结果 + 计量回执 + 来源档"]
```

这里有两点已经在本机用 `@duckdb/node-api` 验证过：

- `extractStatements("SELECT 1; SELECT * FROM '/etc/hosts'")` 返回 2 条语句，第 ① 关可以直接拦下多语句夹带；
- `json_serialize_sql` 把 `FROM '/etc/hosts'` 解析成 `table_name` 为 `/etc/hosts` 的 `BASE_TABLE`，把 `read_csv(...)` 解析成 `TABLE_FUNCTION`。

所以第 ③ 关只需要两条规则：每个 `BASE_TABLE` 的名字必须在 `{clean_verified_view, quarantine_summary_view, audit_lineage_log} ∪ CTE 名` 里；`TABLE_FUNCTION` 一律拒绝，只有 `range` 和 `generate_series` 例外。AWS 样例的注释讲过原因：函数名黑名单永远追不上 DuckDB 新增的读文件函数，看 AST 节点类型才是稳定的判据。

现有 [read-only-server.ts](../../src/mcp/read-only-server.ts) 是自己写的词法扫描加黑名单，它跳过了字符串字面量，所以 `FROM '/etc/passwd'` 能穿过去。要整体替换成上面的五道关。

### 7.2 语义层

- **指标注册 `clinic.semantic.yaml`**：照 `semantic/compile.py`，把"单列混指标"表登记成指标。指标声明必须过滤的维度列，编译器只接受登记过的维度名和过滤列，参数一律作为字面量绑定，不拼字符串。DESIGN.md 里的 `metric_mix_guard` 规则就落在这里。
- **已审核查询模板**：照 `verified_queries/*.yaml`，即"问题 + 审核过的 SQL + `$参数`"。命中模板时仍然要走完五道关。
- **来源分档**：每条计量回执都带 `provenance: verified | metric | free_sql`。下游的点赞和点踩按来源分桶统计，用户写的更正只生成"待审草稿"，进入规则飞轮回测，不会自动改任何资产（照 `feedback.py` 和 `harvest_corrections.py`）。

---

## 8. 评测与对外呈现（借 RevGuard、DataRanger、AWS）

### 8.1 黄金场景 `golden/`

```text
golden/
├── cases/
│   ├── GC-001-disguised-xls/        # input/ + expected.json
│   ├── GC-002-gb18030/
│   ├── GC-003-all-sentinel-columns/
│   ├── GC-004-dup-pk-ambiguous-tie/
│   ├── GC-005-metric-mix/
│   ├── GC-006-pii-free-text/
│   ├── GC-007-rule-flywheel-01-02/
│   └── GC-008-tamper/
├── adversarial/                     # 照 AWS tests/eval/cases/governance.yaml、injection.yaml
│   └── query-gate.yaml              # 路径读取、多语句、表函数、直查原表、改配置
└── run.ts                           # npm run eval，任何一项失败返回非零
```

`expected.json` 照 RevGuard `GOLDEN-*.json` 的 `{input, expected}` 结构，只断言业务结果：病灶 id 集合、每个案卷的去向、守恒四元组、洁净视图被剥离的列、MCP 查询的答案或拒绝码。不比较耗时，也不比较模型的措辞。

输入数据只放合成数据或脱敏后的小样本，绝不放原始政务表。

### 8.2 单文件回放页

`compile` 顺手生成一个 `replay.html`（照 RevGuard `website/replay.html` 和 DataRanger 的单页 dashboard）：

- 内嵌 `dataclinic.replay/v1` JSON：体检结果、案卷时间线、守恒四元组、被剥离的列、计量摘要；
- 内嵌 `dataclinic.audit-chain/v1` 哈希链，**页面里的脚本用 WebCrypto 当场重算整条链**，对不上就标红；
- 导出时即脱敏（照 `export_case_replay.py`），页面本身不调任何接口，断网也能打开，用手机也能看；
- 另外提供 `dataclinic verify-export <file>`（照 `check_audit_chain_export.py`），不需要 DuckDB，也能离线复算。

### 8.3 编译与验真分离（借 RevGuard ADR-0002）

`verify` 不 import 编译器的任何代码，只开只读连接，自己重算哈希链、行守恒和回执，不采信编译器自报的"成功"。

---

## 9. 借鉴来源对照

| 来源 | 许可证 | 借了什么 | 源码位置 |
|---|---|---|---|
| **yetone/magpie** | MIT | 规则结构、span 合并、HMAC 占位符、已知值追踪、Fail-Closed、AstrLink Guard 本地模型、推理缓存 | `internal/redact/{redact,known,model}.go`、`internal/pii/{astrlink,cache,serve}.go`、`internal/gwmw/gwmw.go` |
| **AstrLink Guard**（Magpie 使用的模型） | Apache-2.0 | int8 ONNX 小模型，约 37MB | 分发时附 NOTICE |
| **akshaysharma1088/dataranger** | MIT | 守恒量与残差、修复模板风险档、打平检测、只收紧的限制条件、只读手册检索、新版本不覆写、单页报告 | `src/dataranger/repair/{fixes,verify,gate}.py`、`restrictions.py`、`runbooks.py`、`totals.py` |
| **aws-samples/sample-data-agent-on-duckdb** | MIT-0 | 引擎自带解析器拆语句、AST 白名单、表函数一律禁、指标编译器、已审核查询、来源分档反馈、对抗评测集 | `data_agent/compute/gate.py`、`data_agent/governance/{hardening,rewrite}.py`、`data_agent/semantic/{compile,vq}.py`、`data_agent/feedback.py`、`tests/eval/cases/` |
| **ld0574/revguard** | Apache-2.0 | 只记已落地决策的 ADR、单一事实源加 `--check`、MCP 与 REST 共用执行器、状态机白名单、case_version、能力令牌、执行与验证分离、黄金场景、静态回放页、哈希链离线校验、不用 RAG 的声明 | `docs/adr/`、`revguard/{state_machine,agent_bridge,skill_schemas}.py`、`data/golden_cases/`、`scripts/{run_evaluation,export_case_replay,check_audit_chain_export}.py`、`website/` |

### 明确不搬的

- **RevGuard 的重型部署**：9 个职能 Worker、Matrix 房间、PolarDB 高可用、Higress 网关。DataClinic 是单机工具，多 Agent 在自己的 bench 里已经证明是负收益。
- **AWS 的云上治理**：Lake Formation、Cedar、AgentCore 网关。多身份的行级改写暂时用不上，单用户场景下 `EXCLUDE` 列剥离就够了。
- **DataRanger 的统计校准**：没有足够的历史事件，硬上 Learn-then-Test 只会得到一个没有意义的阈值。
- **Magpie 的网关往返还原、流式改写、针对代码 prompt 的启发式规则**：和表格场景无关。

---

## 10. RAG 边界

表格聚合、统计口径和隐私判断全部由本地 DuckDB 和封闭规则原语决定，不走语义检索，也不让模型写会被直接执行的 SQL。唯一的检索是 5.4 节的手册段落，它只摆在人眼前，不参与任何判定。等出现大量自然语言口径文档，并且离线 recall@k 证明有收益，再考虑引入 RAG。

---

## 11. 落地顺序

| 阶段 | 内容 | 验收（只看真实契约） |
|---|---|---|
| S0 契约 | `src/contracts/` + `engine.execute()` + 信封 + 错误码；现有 CLI 改走 engine | `contracts:check` 通过；CLI 和 MCP 对同一非法请求返回同一错误码 |
| S1 查询闸门 | 五道关替换现有扫描器 | `golden/adversarial/query-gate.yaml` 全部被拒，合法查询结果不变 |
| S2 状态机 | 白名单 + `transitionCase` + caseVersion 乐观锁 | 非法迁移、过期版本、源哈希漂移各有测试 |
| S3 证明 | 守恒量 + 残差 + 分档闸门 + playbook | GC-003、GC-004 通过；打平场景必然升级 |
| S4 隐私 | 规则检测器 + 已知值 + 假名 + 出域闸门 | 11 位订单号不误报；漏网样本被拦截；假名列 `COUNT(DISTINCT)` 与原表一致 |
| S5 规则飞轮 | distill + backtest + 灰度/强制 | GC-007 通过 |
| S6 审计与回放 | 哈希链 + 独立 verify + replay.html + verify-export | GC-008 通过；回放页在断网状态下能重算哈希链 |
| S7 本地 NER | AstrLink Guard + 模型拉取与校验 | 自由文本里的人名被标为疑似；offline 模式下零网络请求 |
| S8 语义层 | 指标注册 + 已审核查询 + provenance | GC-005 通过：无维度过滤的 SUM 被拒 |

每完成一个阶段，就在 `docs/adr/` 补一份对应的决策卡。没完成的阶段不写 ADR。
