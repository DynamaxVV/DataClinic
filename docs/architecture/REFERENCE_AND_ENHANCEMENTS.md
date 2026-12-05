# DataClinic 外部参考借鉴与架构增强设计

> 文档定位：[DESIGN.md](./DESIGN.md)（v0.3 主架构）的补充工程参考与加固方案  
> 参考来源：`yetone/magpie` 隐私脱敏源码（`internal/redact` / `internal/pii` / `internal/gateway`）、2026 数据治理调研报告（Shield for Data、Yearning v4、LeDQeR、DuckDB MCP 沙箱评测、Tessera、ODCS v3.2、国内外竞品格局）  
> 适用范围：与现有代码库（`/Users/vv/Code/DataClinic`）逐文件对齐，区分 **72 小时赛期落地项** 与 **赛后演进项**  
> 更新（2026-12-04）：不再按赛期取舍。本地 NER（AstrLink Guard）已纳入目标骨架，DataRanger、AWS DuckDB 数据 Agent 样例和 RevGuard 的借鉴见 [GOLDEN_SKELETON.md](./GOLDEN_SKELETON.md) 第 9 节；本文下面的分期表仅作历史记录。

---

## 1. 采纳原则与三条边界

引入外部参考时先定三条硬边界，防止赛前范围失控或产品定位分裂：

1. **只借机制，不换赛道**：保持 DataClinic「AI 表格安检门（确定性体检 + 冲突小黑屋 + 驳回规则错题本 + 只读 DuckDB MCP）」主线不变，不临阵重写成通用 LLM 代理网关（Magpie），也不重做通用 DBA SQL 审批平台（Bytebase / DMS）。
2. **先堵真漏洞，再补高性价比能力**：代码由 AI 编写，瓶颈不在“手写代码耗时”，而在**外部环境不稳定、跨模块联调成本、以及人工验收与边界校验**。因此按「演示价值、安全兜底收益与集成风险」排序；涉及外部模型权重下载或原生平台绑定的特性一律排到 v0.4。
3. **外部引用口径纪律**：调研报告中的第三方论文号、采购预算、机构统计数字，未经逐条核对原始出处前，一律不直接写进 PPT 或答辩口播；路演只讲经代码验证的机制、自有 31 套政务表与 hzdata 实测数据。

---

## 2. 隐私脱敏引擎增强设计（借鉴 `yetone/magpie`）

### 2.1 现有实现问题诊断

对照当前 [src/redaction.ts](../../src/redaction.ts) 源码，存在 5 处具体缺口：

| 位置 | 现状 | 实战风险 |
|---|---|---|
| `MOBILE_RE`（L9） | 裸匹配 `(?<!\d)1[3-9]\d{9}(?!\d)` | 11 位订单号、流水号、项目编号、字节数会被误判为手机号，整列误标敏感 |
| `ID_CARD_RE`（L10–11） | 仅做日期段正则，无校验位算法 | 18 位非身份证编码可能误报；且未覆盖银行卡 Luhn 校验 |
| `redactRows` / `scrubInlinePii` | 全部替换为固定常量 `"[REDACTED]"` 或 `"<PHONE>"` | 下游无法区分两行是否是同一个人/同一手机号，`GROUP BY` / `COUNT(DISTINCT)` 完全失效 |
| 跨列自由文本 | 仅按单列独立扫描 | 结构化“联系人/手机号”列抓出的值，若同时出现在“备注/说明”自由文本列中，中文人名或无前缀值易漏脱 |
| 出域链路 | 尚未落地 `outbound_payload.json` 与阻断断言 | 缺少“脱敏失败宁可拒发、绝不裸奔”的 Fail-Closed 兜底与原值零落盘约束 |

### 2.2 上下文消歧与强校验位识别

借鉴 `yetone/magpie` 的 `internal/redact/phone.go`、`ids.go`、`zhname.go`，在 `src/inspect/redaction.ts` 中升级为“格式 + 校验位 + 上下文语义”三步判断：

#### (1) 手机号上下文消歧（防误杀 11 位业务编号）
- **带显式区号直接认定**：形如 `+86 1[3-9]...` 或 `86-1[3-9]...`，无论所在列名均判为手机号。
- **结构化列（CSV 单元格）按列名门控**：
  - 列名命中 `PHONE_COL_RE`（`手机|电话|聯繫|联系|座机|phone|mobile|tel|contact`）→ 11 位 `1[3-9]\d{9}` 直接判为手机号；
  - 列名命中 `ID_COL_RE`（`编号|单号|订单|流水|工单|批次|代码|序号|数量|金额|人数|order|trace|req|uid|seq|amount|bytes`）→ 即使数值长 11 位且 `13–19` 开头，**不判为手机号**；
  - 中性列名（如 `备注`、`内容`、`详情`）→ 按自由文本规则扫描。
- **自由文本上下文消歧**：
  - 紧邻前缀含 `订单号|编号|单号|流水号|工单|order|trace|req|id|no\.|#` 或紧邻后缀含 `条|元|万元|人|次|户|bytes|kb|mb`，以及 URL 路径段（`/users/138...`）→ 跳过；
  - 其余独立 11 位 `1[3-9]\d{9}`（两侧非字母数字）→ 命中。

#### (2) 强校验位验证（身份证 / 银行卡）
- **中国大陆 18 位身份证（GB 11643-1999）**：正则命中后必须通过加权模 11 校验（权重 `[7,9,10,5,8,4,2,1,6,3,7,9,10,5,8,4,2]`，余数映射 `10X98765432`），校验失败不判为身份证。
- **银行卡号（16–19 位纯数字或空格分隔）**：必须通过 Luhn 算法校验，且排除明确属于编号/金额的列名。

#### (3) 中文人名反误杀（用于自由文本与“联系人/负责人”混合列）
- 结构化人名列（`姓名|联系人|法定代表人|负责人`）直接按列敏感处理，不依赖词典猜。
- 若在自由文本中扫描中文人名（可选增强），引入常见姓氏开头非人名排除表（借鉴 `zhname.go` 的 `zhWords` 思路，如“文案、毛利、白名单、张量、方向、金额、安全、时间、管理、文件、项目、成本、单位”等），避免在政务说明文字中把常规词汇涂花。

### 2.3 带密钥 HMAC 确定性假名（保留可统计性）

借鉴 Magpie 的 `{{TYPE_8位带密钥哈希}}` 设计，在保留原有 `force_exclude`（整列剔除）能力的同时，引入**确定性假名替换**：

```ts
// 伪代码契约（Node 24 内置 node:crypto，零外部依赖）
export interface RedactSession {
  readonly key: Buffer; // 每次运行或每数据域独立生成的 32-byte 随机盐（仅存内存，绝不写入日志或 DuckDB）
  pseudonymize(kind: "PHONE" | "ID_CARD" | "EMAIL" | "PERSON" | "BANK_CARD" | "TERM", raw: string): string;
}
```

- **生成规则**：`HMAC-SHA256(sessionKey, kind + "\0" + raw.trim())` 取前 5 字节做小写 Base32（8 位字符），输出 `{{PHONE_srhjgvja}}`（或表内视图用的 `PHONE_srhjgvja`）。
- **核心收益**：
  1. 同一个真实手机号在同一张表（及同一运行域）里永远映射为同一个假名，不同值绝不碰撞；
  2. 下游 AI 通过 DuckDB MCP 查表时，仍然可以准确执行 `GROUP BY`、`COUNT(DISTINCT 联系电话)`、跨行关联重复申报人，**安全与可分析性不再二选一**；
  3. 密钥仅驻留进程内存（或由用户显式托管的本地密钥文件），不写入 `verified_gate.duckdb` 和任何日志。
- **规则扩展（兼容 [DESIGN.md](./DESIGN.md) `column_privacy_policy`）**：
  - 将 `decision` 从 `"force_exclude" | "allow_expose"` 扩展为：
    `"force_exclude" | "pseudonymize" | "allow_expose"`
  - 默认策略保持保守：高敏列（身份证、银行卡、手机号）默认 `force_exclude`（`SELECT * EXCLUDE` 物理剥离）；当业务确实需要按人/按号统计时，审核员可通过一条规则显式切为 `pseudonymize`（编译阶段替换为确定性假名列）。

### 2.4 已知敏感值跨列传染追踪（借鉴 `known.go`）

政务宽表常见场景：表里既有 `联系人`、`联系电话` 列，又有 `备注`、`办理记录` 等自由文本列，里面重复写了该联系人的姓名或带空格变形的电话。

- **机制**：
  1. 第一遍扫描已判定的敏感列，将清洗后的有效真值（长度 >= 2 且非空/非伪空值）登记到本次扫描的 `knownSensitiveValues` 内存表（映射为对应确定性假名）；
  2. 第二遍构造出域文本（`outbound_payload`）或编译 `pseudonymize` 视图时，对非敏感文本列额外执行一次 `knownSensitiveValues` 精确子串替换（优先匹配长串，避免短串截断）；
  3. 整个 `knownSensitiveValues` 仅存在本次运行内存，函数返回即销毁。

### 2.5 出域 Fail-Closed 与零原值审计日志

DataClinic 唯一可能访问外部大模型的环节是 `src/rules/distill.ts`（将一句驳回理由翻译成 5 类封闭 JSON 规则）。对这一唯一出域口实行严格闸门：

1. **三层出域保护**：
   - **入参脱敏**：传给外部模型的列画像、样本值、驳回理由必须全部经过 `buildRedactedOutboundPayload()`；
   - **出域前自检断言（Fail-Closed）**：发送 HTTP 请求前，对最终序列化后的 JSON 字符串再跑一遍强校验扫描（身份证/手机号/邮箱 + `knownSensitiveValues`）。一旦命中任何疑似未脱敏原值，或脱敏流程自身抛出异常，**立即中止请求并抛出 `RedactionFailClosedError`**，绝不降级成明文发送；
   - **自动分流离线兜底**：遇到高敏阻断或用户勾选“纯离线/本地模型”，不发云端请求，直接交本地离线规则提炼器或本机 Ollama 处理。
2. **审计日志零原值铁律**：
   - `outbound_payload.json` 与 `audit_lineage_log` 只记录：命中类型（`PHONE`/`ID_CARD` 等）、列名、命中数量、脱敏后的占位符与 `payload_sha256`；
   - 报错信息里严禁回显触发拦截的敏感原值（可借鉴 Magpie 格式，只报类型与长度/掩码前缀，如 `PHONE, 11 chars`）。

### 2.6 明确不借鉴的部分（及演进预留）

- **不做通用 LLM HTTP 代理与流式 SSE 还原**：DataClinic 不是代理中间件，不需要截获第三方 Agent 的聊天流并双向还原，也不需要处理 `thinking` 块签名和 `Shape` 假 API Key。
- **赛期不集成 39MB 本地 NER 模型（AstrLink Guard）**：自由文本里的人名/地址识别若走本地 ONNX/CoreML，会引入模型下载、平台绑定和阈值调优风险。赛期全部坚持纯确定性规则（保证拔网线 100% 稳定），把“可插拔本地轻量 NER 模型接口 `LocalPiiFinder`”留作 v0.4 路线图。

---

## 3. 只读 MCP 与执行层安全加固

### 3.1 修复 DuckDB 只读 MCP“假只读”真实漏洞

检查当前 [src/mcp/read-only-server.ts](../../src/mcp/read-only-server.ts) 后确认存在两处可被绕过的隐患：
1. `DuckDBInstance.create(absDb, { access_mode: "READ_ONLY" })`（L262–264）**未关闭外部文件访问**；
2. `scanDuckSql()`（L97–112）跳过了单引号字符串字面量，而 DuckDB 支持 Replacement Scan（直接写 `SELECT * FROM '/etc/passwd'` 或 `SELECT * FROM './secret.csv'` 即可读盘），能直接绕过现有的 `FORBIDDEN_RELATIONS_OR_FUNCS` 黑名单。

#### 双重 Fail-Closed 加固方案

```mermaid
flowchart LR
    SQL["下游 Agent SQL"] --> P1["第一层：解析层白名单<br/>仅允许单条 SELECT/WITH<br/>禁 FROM/JOIN 接字符串字面量<br/>表名仅限 3 个白名单视图 + CTE"]
    P1 -->|拒绝| BLK["拦截并返回结构化错误<br/>写入计量审计日志"]
    P1 -->|放行| P2["第二层：DuckDB 引擎硬锁<br/>access_mode = READ_ONLY<br/>enable_external_access = false<br/>lock_configuration = true"]
    P2 --> OUT["受控返回（MAX_ROWS=50）"]
```

具体改动（约 40 行代码）：
1. **引擎配置层硬锁**：打开连接时显式传入并锁定：
   - `access_mode: "READ_ONLY"`
   - `enable_external_access: "false"`
   - `allow_community_extensions: "false"`
   - `autoinstall_known_extensions: "false"`
   - `autoload_known_extensions: "false"`
   - 连接建立后立即执行 `SET lock_configuration = true;`（防止任何方式动态改配置）。
2. **解析层从黑名单升级为白名单**：
   - 在 `scanDuckSql` 中保留 Token 类型（关键字 / 标识符 / 字符串字面量 / 符号）；
   - 凡 `FROM` 或 `JOIN` 紧跟**字符串字面量**（如 `FROM '/etc/passwd'`）一律直接拒绝；
   - 提取所有 `FROM` / `JOIN` 后的关系名，校验其必须在 `{ CLEAN_VERIFIED_VIEW, QUARANTINE_SUMMARY_VIEW, AUDIT_LINEAGE_LOG } ∪ CTE_NAMES` 白名单内；
   - 保留既有 `FORBIDDEN_SQL_KEYWORDS` 与 `FORBIDDEN_RELATIONS_OR_FUNCS` 作为纵深防御。
3. **必备回归测试**：在 `tests/mcp-metering.test.ts` 中加入实测用例：执行 `SELECT * FROM '/etc/hosts'`、`SELECT * FROM read_csv('/etc/hosts')`、`SELECT * FROM raw_immutable_snapshot`、`SET enable_external_access = true`，断言全部被拒绝。

### 3.2 数字输出硬熔断与精确指令审批（借鉴 Shield for Data）

1. **数字 100% 确定性注入**：
   - Local Studio 卡片、CLI 摘要、回测报告里展示的受影响行数、空值率、冲突行数、`data_health_index`、回测增减行数，全部由 L2/L3/L4 确定性代码计算并直接渲染；
   - `distill.ts` 返回的规则草案中只允许包含 `ClinicRule` Schema 字段，其自然语言说明字段若尝试自行编造影响行数统计，前端不予展示，统一展示 `backtest.ts` 算出的真实数字。
2. **高风险裁决绑定精确标识**：
   - 对涉及整列删除（`DropRedundantColumns`）、隐私列放开（`allow_expose`）或存在历史回测矛盾（`contradictionCount > 0`）的提交，`/api/cases/:caseId/decide` 与 `/api/rules/commit` 必须显式携带 `caseId` + `sourceSha256`（冲突放行时附带 `acknowledgeContradictions: true`），拒绝含糊批复或跨文件错批。

### 3.3 规范化指纹案卷归并（借鉴 Yearning v4）

- 当前 L2 探针产出的案卷已天然按病灶归类；在接入多批次规则覆盖或未来扩展外部变更提案时，统一由内核按 `(findingKind, columnName, normalizedOpType, parameterFingerprint)` 生成确定性 `caseFingerprint` 做归并，不接受外部输入自定义分组键，防止同类问题被拆成几十张卡片造成审批疲劳，也防不同性质修改混进同一张卡。

---

## 4. 规则飞轮与验真边界补强

### 4.1 规则灰度升档机制（借鉴 LeDQeR）

为避免“一条刚提炼的规则在陌生新批次上误伤大量正常数据”，给 `ClinicRule` 增加可选生命周期状态字段 `mode`：

```ts
export type RuleEnforcementMode = "escalate" | "enforce";
```

- **`escalate`（默认灰度态）**：新规则经回测确认入库后，默认先以 `escalate` 生效——命中条件时**强制标出并送入待裁卡/小黑屋**，等待人工一眼确认，不静默丢弃或改写数据；
- **`enforce`（硬执行态）**：在当前批次或下一分片验证零误报后，由人工一键升档为 `enforce`，之后离线自动按规则动作执行（例如自动隔离异常行或自动跳过伪空值清理）。
- **收益**：既保住“错题本跨分片自动生效”的演示效果，又能直接回答评委“规则学偏了怎么办”的质疑。

### 4.2 哈希链威胁模型声明与外部锚定口（借鉴 Tessera）

在 `gate_receipt.json` 与 `dataclinic verify` 输出中明确界定安全边界：

- **本机能保证什么**：`audit_lineage_log` 的 SHA-256 链 + `raw/clean/quarantined/deduplicated` 行守恒校验，可确定性检出任意事后单行篡改、静默删行或审计日志改写。
- **本机不能保证什么**：如果攻击者拥有宿主机完整权限，理论上可以修改数据后从头重算整条哈希链并同步覆盖 `gate_receipt.json`。
- **生产级补齐路径（预留字段）**：在 `gate_receipt.json` 中预留可选 `anchor` 槽位（`{ provider?: string; txOrRef?: string; anchoredAt?: string }`），生产部署时只需把几十字节的 `chain_head_hash` 定期推送到外部只追加日志/机构见证节点/飞书群即可防整库重算，无需把原始业务数据传出本机。

### 4.3 ODCS v3.2 契约兼容预留

不在 72 小时内手写完整的 ODCS YAML 双向编译器，但为 `clinic.rules.json` 顶层结构预留兼容字段，方便赛后导出对接企业数据契约流水线：

```json
{
  "schema_version": "dataclinic.rules.v1",
  "odcs_mapping_version": "3.2",
  "domain": "public-procurement-contracts",
  "ai_context": {
    "intended_use": "read-only analytics via MCP",
    "prohibited_aggregations": ["SUM without dimension filter on metric_mix columns"]
  },
  "rules": []
}
```

---

## 5. 路演与答辩对照（竞品差异化）

评委最可能问：“这和 Bytebase / 阿里云 DMS / Dolt / Magpie / 蚂蚁密算有什么区别？”统一用下面这张定位表收口：

| 对比对象 | 它解决什么问题 | DataClinic 的差异化切口 |
|---|---|---|
| **Bytebase / 阿里云 DMS / Yearning** | 线上生产库 DBA 工单，审单条 SQL 语法（防删库、防锁表） | 面向脏 CSV / 开放数据进入 AI 前的**业务数据体检与影响面复核**，支持冲突隔离与“驳回→规则→回测”记忆闭环 |
| **Dolt / Neon（分支数据库）** | 存储层版本控制与隔离写分支，输出原始行 Diff | 不要求换库引擎；几千行脏数据没人看得完裸 Diff，DataClinic 把问题压缩成几张**可拍板案卷卡片** |
| **蚂蚁密算 HOP / 重型可信数据空间** | 大型政企跨主体流通的密态算力与可信基础设施 | 同理念（**探索/试算与提交分离**）的**本机零运维轻量实现**，单文件 DuckDB 胶囊 + MCP，让中小团队和一人公司立刻用上 |
| **Magpie / LLM 隐私网关** | 拦截发给模型厂商的通用聊天 HTTP 流量做双向脱敏 | DataClinic 管的是**结构化业务表数据本身**——在数据编译进只读库之前先洗脏、隔冲突、确定性假名/剥离敏感列，再经只读计量 MCP 供数 |

**同时坚持两条答辩红线**：
1. 明确讲清“AI 只把驳回理由翻成 5 类封闭规则，绝不碰原始行、绝不编统计数字”，并坦诚交代为何砍掉负优化的多 Agent 辩论；
2. 不吹“通过国标认证 / 三证预审”，把 `gate_receipt.json` + 哈希链定位为“AI 加工数据的留痕与尽职工程凭证”。

---

## 6. 分期落地清单（面向 AI 编码的优先级与风险排序）

> 说明：代码由 AI 协作编写，不再按人工手写工时估算。排序依据改为**安全/演示必要性、模块依赖顺序与验证风险**（纯本地确定性模块可单轮实现并自动跑测；涉及外部模型权重或跨端原生依赖的项一律后置到 v0.4）。

将上述增强项并入 [DESIGN.md](./DESIGN.md) 的执行顺序，按优先级分为三档：

| 优先级 | 事项 | 目标文件 | 依赖与验证关注点 | 验收标准（非同义测试） |
|---|---|---|---|---|
| **P0（必做）** | DuckDB 引擎硬锁（`enable_external_access=false` + `lock_configuration=true`）+ SQL 关系白名单 | `src/mcp/read-only-server.ts` | 无外部依赖；需核对 `@duckdb/node-api` 配置项传参方式 | `SELECT * FROM '/etc/hosts'`、`read_csv`、直查原表、改配置全部抛错拦截 |
| **P0（必做）** | 手机号列名/上下文消歧 + 身份证模 11 校验 + 银行卡 Luhn 校验 | `src/inspect/redaction.ts` | 纯确定性逻辑；重点防止放宽后漏脱真实手机号 | 11 位 `order_id` 不误报；伪造校验位身份证不误报；真实手机号/身份证准确命中 |
| **P0（必做）** | 出域包留档 `outbound_payload.json` + Fail-Closed 复检阻断 + 零原值报错 | `src/inspect/redaction.ts`、`src/rules/distill.ts` | 依赖上一步 PII 识别；需覆盖异常阻断路径 | 构造漏脱样本时阻止外发并报错；正常出域包中零明文 PII 且 `payload_sha256` 落账 |
| **P0（必做）** | 坐标 `"0.0"` 不误洗 + 100% 伪空值列 Bug 修复（继承自既定复盘） | `src/inspect/checks.ts`、`src/gate/dsl.ts` | 需拿真实停车场表重新跑通并核对 `gate_summary` | 停车场表经纬度 `0.0` 不被自动归一放行；全“暂无…”列不再以全 NULL 残留视图 |
| **P1（高收益）** | 带密钥 HMAC 确定性假名（`pseudonymize`）+ 已知敏感值跨列追踪 | `src/inspect/redaction.ts`、`src/gate/duckdb-compiler.ts` | 依赖 `column_privacy_policy` 决策路由与视图编译联动 | 同手机号跨行映射同一假名，DuckDB `COUNT(DISTINCT)` 结果与原表一致；备注列复现真值同步遮盖 |
| **P1（高收益）** | 规则 `escalate` / `enforce` 灰度字段 + 高风险确认绑定 `caseId`/`sourceSha256` | `src/rules/schema.ts`、`src/gate/state-machine.ts` | 需同步对齐 Local Studio API 校验与 CLI 参数 | 新规则默认 `escalate` 进待裁；错传 `sourceSha256` 拒绝提交 |
| **P1（顺手做）** | `gate_receipt.json` 预留 `anchor` 槽位 + `clinic.rules.json` 预留 ODCS 映射头 | `src/gate/duckdb-compiler.ts`、`src/rules/store.ts` | 仅扩展 JSON Schema 与 `verifier.ts` 校验字段 | `verify` 校验哈希链、行守恒与 receipt 一致；手动篡改任一行必返回非零退出码 |
| **v0.4（赛后）** | 可插拔本地轻量 NER 模型（AstrLink Guard 类）识别自由文本人名/地址 | `src/inspect/local-ner.ts` | 涉及模型权重下载、ONNX/CoreML 原生绑定与阈值调优，赛期环境风险高 | 仅留接口设计，赛期不引入模型权重与原生推理依赖 |
| **v0.4（赛后）** | `chain_head_hash` 外部见证锚定（Webhook / 飞书 / 独立只追加日志）+ 完整 ODCS v3.2 导出 | `src/gate/anchor.ts` | 涉及外部服务凭据与网络可达性 | 不阻塞赛期核心闭环 |
