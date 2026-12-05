# DataClinic v0.3 接力状态板（HANDOFF）

> 用途：跨模型/跨会话断点续跑文件。任何模型接手时先读本文件与 `DECISIONS.md`，再看 `git log -n 5 --oneline` 和 `git worktree list`，无需重扫整仓。
> 架构唯一事实源：`docs/architecture/GOLDEN_SKELETON.md`（冲突时优先于 `DESIGN.md`）。

## 1. 当前进度（方案 A 续跑：Antigravity Neon + OpenCode DeepSeek V4.1 Flash）

- **时间点**：2026-12-04 23:15（EST）
- **模型路由更新（用户拍板）**：Codex Plus 额度于 `2026-12-05 01:06 AM` 重置前改走 **方案 A**：
  - `W4-A`（S6 后端）→ `opencode / opencode-go/deepseek-v4.1-flash`（`high`），复审 → `antigravity / gemini-4-neon`（`high`）；
  - `W4-B`（Local Studio + `replay.html`）→ `antigravity / gemini-4-neon`（`high`），代码复审 → `opencode / opencode-go/deepseek-v4.1-flash`（`high`）；
  - **视觉验收安排（用户明确指示）**：`W4-B` 编码和代码 Review 合入后，**等 Codex 额度恢复（01:06 AM）再由 `codex / gpt-6.1-terra` 过客观视觉闸口，再嵌图给用户拍板**。
- **当前活跃任务**（Wave 4 并行双路，2/2 满载）：
  1. **`W4-A`（DeepSeek V4.1 Flash `high`, 独立 Worktree）**：`[Wave 4-A (W4-A): S6 哈希链编译、独立验真与黄金总测](t3-thread://v2/bf8eb61e-b2c5-42b3-b9aa-84a6776ac579/thread:delegated-task:command%3Amcp%3A831bb61e-cde1-426c-8b88-e0adc4366d35%3Adelegate-task%3Adataclinic-v03-w4a-verify-eval-001)`
  2. **`W4-B`（Gemini 4 Neon `high`, 独立 Worktree）**：`[Wave 4-B (W4-B): S6 Local Studio 审查台与离线 replay.html](t3-thread://v2/bf8eb61e-b2c5-42b3-b9aa-84a6776ac579/thread:delegated-task:command%3Amcp%3A831bb61e-cde1-426c-8b88-e0adc4366d35%3Adelegate-task%3Adataclinic-v03-w4b-studio-replay-001)`
- **本地归档分支**：`archive/v0.2-legacy` @ `5f1279a`（严禁推远端）
- **当前主分支**：`master` @ `c1eabc1` + 本次检查点（Wave 1 + Wave 2 + Wave 3 全部过审合入，`89/89` 测试全绿）
- **盘上保留的两个 Wave 3 Worktree（未丢失任何一行代码）**：
  1. **`W3-A`（S4+S7 四层隐私与本地 NER）**：
     - Worktree：`/Users/vv/.t3/worktrees/DataClinic/t3-7cda3ee2-93e631bf591279b1`
     - 分支 & Commit：`t3/layered-privacy-and-local-ner` @ `97c4cd2`（69/69 通过）
     - 当前状态：已完成 Hydrogen 预筛（0 Blocker）与 **Neon `xhigh` 跨家族 Review**（裁决 `REQUEST_CHANGES`：4 Blocker + 7 Major，完整清单见下方第 3 节）。Round 1 返修已发给原 `codex/gpt-6-astra` 线程，受 Codex 额度限制可能失败或暂停。
     - 线程：`[Wave 3-A (W3-A): S4+S7 四层隐私与本地 NER](t3-thread://v2/bf8eb61e-b2c5-42b3-b9aa-84a6776ac579/thread:delegated-task:command%3Amcp%3A831bb61e-cde1-426c-8b88-e0adc4366d35%3Adelegate-task%3Adataclinic-v03-w3a-privacy-ner-001)`
  2. **`W3-B`（S5 规则飞轮与 Inspect 升级）**：
     - Worktree：`/Users/vv/.t3/worktrees/DataClinic/t3-56d5296a-3a27cf853d19a523`
     - 分支 & Commit：`t3/rule-flywheel-inspect-upgrade` @ `2087643`（73/73 通过）
     - 当前状态：已完成 Hydrogen 预筛（0 Blocker）；`codex/gpt-6.1-sol` 跨家族 Review 因额度触顶中断（中断前已发现 3 条有效线索，见下方第 3 节）。
     - 线程：`[Wave 3-B (W3-B): S5 规则飞轮与 Inspect 升级](t3-thread://v2/bf8eb61e-b2c5-42b3-b9aa-84a6776ac579/thread:delegated-task:command%3Amcp%3A831bb61e-cde1-426c-8b88-e0adc4366d35%3Adelegate-task%3Adataclinic-v03-w3b-rules-flywheel-001)`

## 2. 波次状态矩阵

| 波次 | 阶段内容 | 状态 | Builder | 跨家族 Review | 合入 Commit |
|---|---|---|---|---|---|
| Phase 0 | 归档 `archive/v0.2-legacy` + 清理旧 UI/Critic | ✅ 已完成 | Lead (`gemini-4-neon`) | — | `f226e7b` |
| **Wave 1 (`W1`)** | **S0**：`src/contracts/*`、`src/engine.ts`、`src/ingest/*`、`src/surfaces/cli.ts`、`contracts:check`、ADR 0007 | ✅ 已完成 | `codex/gpt-6.1-sol` | `gemini-4-neon`（2 轮过审） | `dd67e4a` / `a794eb3` |
| **Wave 2 (`W2-A`)** | **S1+S8**：DuckDB 原生 AST 五道关查询闸门 + 语义层（`clinic.semantic.yaml` + 已审核模板 + `provenance`）+ 54+ 对抗用例 + ADR 0008 | ✅ 已完成 | `codex/gpt-6.1-sol` | `gemini-4-neon`（3 轮过审） | `63a4681` |
| **Wave 2 (`W2-B`)** | **S2+S3**：状态机白名单 + `caseVersion` 乐观锁 + 守恒残差证明闸门 + `ambiguous_tie` + `clinic.playbook.yaml` + BM25 手册 + ADR 0009 | ✅ 已完成 | `codex/gpt-6-astra` | `gemini-4-neon xhigh`（2 轮+收口） | `e86e8e2` |
| **Wave 3 (`W3-A`)** | **S4+S7**：四层隐私 + 已知值追踪 + HMAC 假名 + Fail-Closed 出域闸门 + AstrLink Guard ONNX 框架 + ADR 0010 | ✅ 已完成 | `codex/gpt-6-astra` + `gemini-4-neon` | `gemini-4-neon xhigh` + `deepseek-v4.1-flash` (2 轮过审) | `bbd9a3a` |
| **Wave 3 (`W3-B`)** | **S5+Inspect**：全空列修复 + 实战探针 + 单 Agent 接出域钩子 + 5 类规则 Schema/`distill`/`backtest`/灰度 + GC-001/002/007 + ADR 0011 | ✅ 已完成 | `gemini-4-neon`（`8a0f65c`） | `deepseek-v4.1-flash` (`high`, 2 轮过审) | `c1eabc1` |
| **Wave 4 (`W4-A`)** | **S6 后端**：哈希链编译 + 独立只读 `verify` / `verify-export` + `golden/run.ts`（`npm run eval`）+ GC-008 + ADR 0012 | 🔄 运行中 | `opencode-go/deepseek-v4.1-flash` (`high`) | `gemini-4-neon` (`high`) | — |
| **Wave 4 (`W4-B`)** | **S6 前端**：Local Studio 零依赖 HTTP+SSE 单页审查台 + 离线 `replay.html`（WebCrypto 断网重算哈希链）+ ADR 0013 | 🔄 运行中 | `gemini-4-neon` (`high`) | `deepseek-v4.1-flash` (`high`) + 等 Codex 恢复后 `gpt-6.1-terra` 视觉验收 | — |

## 3. 精确断点接手清单（供恢复或切模型直接续跑）

### 3.1 `W3-A` (`t3/layered-privacy-and-local-ner` @ `97c4cd2`) 待修项（来自 Neon `xhigh` Review）
- **B1**：`columnKind()` 优先匹配显式 PII 列名（修复 `身份证编号`/`银行卡编号`/`手机号编号`/`订单联系人姓名` 被 `nonPiiColumn` 跳过）；`valueRules()` 不对强校验位 `ID_CARD` 做 `nonPiiColumn` 豁免；`contextOK` 去掉 `"` 且不套用 `ID_CARD`。
- **B2**：`value-rules.ts` 改用 1:1 等长 ASCII 小写转换消除 `\u0130`（`İ`）引起的索引漂移绕过；`new RegExp(...)` 提至循环外；拒绝空 `marker`。
- **B3**：`contextOK` 英文排除词加 `\b`（修 `valid`/`said`/`phone no.`）；URL `/` 排除不误杀 `张三/138...`；`quantityUnits` 排除 `个人|人员|人次|次日` 且不作用于身份证；`PHONE` 补 `+86`/`86-`/`138-0013-8000`/`138 0013 8000` 支持。
- **B4**：`PrivacyChain.detect()` 禁止把 `by === 'ner'` 写入 `KnownValues`；`outbound.ts` 整 JSON 复检改 `freeText = false`（自由文本 NER 仅由 `verify(JSON.parse(json))` 带列上下文执行）。
- **M1**：`columnRules` 占位符豁免前先 `trim()` 并限定合法 `PiiKind`。
- **M2**：`KnownValues.detect` 加 ASCII/数字词边界并跳过 `PlaceholderSchema` 区间（防篡改 `GC-006` 哈希列和自熔断）。
- **M3**：对齐 `nonPiiColumn` 负例在出域校验不自熔断；固话区号收紧 `0(?:10|2\d|[3-9]\d{2})`（防 `0000000000`）；`BANK_CARD` 补 `back` 窗口与 `卡号` 标记。
- **M4**：`NerCache.set` 改 `tmp(0600) + rename` 原子写。
- **M5**：`ner/runtime.ts` 中 `wordPiece` 用 `Object.hasOwn`；`aggregateBio` 按原始 `label.slice(2)` 续接；滑窗去重并参数化/绑定阈值缓存。
- **M6**：`manifest.ts` 防 `x/..` 路径逃逸、校验固定 revision、离线门禁改 `mode !== 'online'`。
- **M7**：区分 `RuntimeDetection` 与 `toContractDetection()` 通过 `DetectionSchema`；修 `GC-006/input.csv` 负例同值矛盾并真跑 `input.csv` 验 `expected.json`；把 `'2048 位'` 改为 `'13800138000 位'` 并补齐假名碰撞/闰年/`outbound_audit.json`/symlink 单测。

### 3.2 `W3-B` (`t3/rule-flywheel-inspect-upgrade` @ `2087643`) 待审要点
- 重新跑一次跨家族只读 Review（`codex/gpt-6.1-sol` 恢复后，或经用户批准切 `opencode/opencode-go/deepseek-v4-pro`），重点核查 Codex Sol 中断前已点出的 3 条线索：
  1. `GC-007` 测试是否只断言了探针命中与 `auto_recommend`，未验证实际隔离/行守恒或洁净视图；
  2. 灰度规则（`canary`）是否影响了正式探针结果（应仅观测不改正式判定）；
  3. 历史回测账本（`golden_regression.jsonl`）是否缺少严格字段校验。

## 4. 赛方标靶实测样本清单（只读，严禁改写）

用于 Wave 4 完成后端到端真表回放（位于 `/Users/vv/Code/第五元素创新赛/`，全部精确命中 `hzdata` `sourceCode`）：
- 语义盲区：`上市企业科技投入信息` (`S330000TAB0220211129000029`, 6,067 行)、`高速公路桥梁信息` (`S330000TAB0220200424000030`)
- 四层隐私+NER：`衢州市公共资源交易工程招投标招标公告信息` (`330801_10909`, `gb18030`)、`第二类医疗器械经营备案信息` (`S330000TAB0220181030000949`)
- 阴性防误杀：`临平区知识产权专利公共开放信息` (`7Br6F/20210926140725939761`)
- 规则飞轮：`公共资源交易工程招投标合同信息` (`S330000TAB0220221209000003`, 分片 01→02)、`浙江省中外合作办学项目信息表` (`S330000TAB0220230531000004`)
- 单列混指标：`第三产业行业分布信息` (`S330000TAB0220230316000033`)
- 魔数/编码：`镇海区全域旅游系统城市公厕信息` (`S330200TAB01020OPEN2500810`)、`江山市城市公厕信息` (`330801_99433`)

## 5. 常用验证命令

```bash
source /Volumes/E/cache-env.sh
npm run contracts:check && npm run typecheck && npm test
# S6 落地后：
npm run eval
```
