# DataClinic v0.3 接力状态板（HANDOFF）

> 用途：跨模型/跨会话断点续跑文件。任何模型接手时先读本文件与 `DECISIONS.md`，再看 `git log -n 5 --oneline`，无需重扫整仓。
> 架构唯一事实源：`docs/architecture/GOLDEN_SKELETON.md`（冲突时优先于 `DESIGN.md`）。

## 1. 当前总进度

- **当前阶段**：**Wave 3 并行双路运行中**（`W3-A`: S4+S7 四层隐私与本地 NER & `W3-B`: S5 规则飞轮与 Inspect 升级）
- **本地归档分支**：`archive/v0.2-legacy` @ `5f1279a`（禁止推远端）
- **当前主分支**：`master` @ `a2a3657`（Wave 1 + Wave 2 全部过审合入）
- **活跃子任务**（2/2 满载上限）：
  - `W3-A`：`codex/gpt-6-astra` (`reasoningEffort: "high"`, `serviceTier: "default"`, `isolation: "worktree"`)
    - Thread: `[Wave 3-A (W3-A): S4+S7 四层隐私与本地 NER](t3-thread://v2/bf8eb61e-b2c5-42b3-b9aa-84a6776ac579/thread:delegated-task:command%3Amcp%3A831bb61e-cde1-426c-8b88-e0adc4366d35%3Adelegate-task%3Adataclinic-v03-w3a-privacy-ner-001)`
  - `W3-B`：`antigravity/gemini-4-neon` (`thought_level: "high"`, `isolation: "worktree"`)
    - Thread: `[Wave 3-B (W3-B): S5 规则飞轮与 Inspect 升级](t3-thread://v2/bf8eb61e-b2c5-42b3-b9aa-84a6776ac579/thread:delegated-task:command%3Amcp%3A831bb61e-cde1-426c-8b88-e0adc4366d35%3Adelegate-task%3Adataclinic-v03-w3b-rules-flywheel-001)`
- **测试基线**：`source /Volumes/E/cache-env.sh && npm run contracts:check && npm run typecheck && npm test` → 60/60 通过

## 2. 波次状态矩阵

| 波次 | 阶段内容 | 状态 | Builder（默认方案） | 跨家族 Review | 合入 Commit |
|---|---|---|---|---|---|
| Phase 0 | 归档 `archive/v0.2-legacy` + 清理旧 UI/Critic | ✅ 已完成 | Lead (`gemini-4-neon`) | — | `f226e7b` |
| **Wave 1 (`W1`)** | **S0**：`src/contracts/*`、`src/engine.ts`、`src/ingest/*`、`src/surfaces/cli.ts`、`contracts:check`、ADR 0007 | ✅ 已完成 | `codex/gpt-6.1-sol` (`high`, `default`) | `antigravity/gemini-4-neon` (`high`, 2 轮过审) | `dd67e4a` / `a794eb3` |
| **Wave 2 (`W2-A`)** | **S1+S8**：DuckDB 原生 AST 五道关查询闸门 + 语义层（`clinic.semantic.yaml` + 已审核模板 + `provenance`）+ 对抗用例 + ADR 0008 | ✅ 已完成 | `codex/gpt-6.1-sol` (`high`, `default`) | `antigravity/gemini-4-neon` (`high`, 3 轮过审) | `63a4681` |
| **Wave 2 (`W2-B`)** | **S2+S3**：状态机白名单 + `caseVersion` 乐观锁 + 守恒量残差证明闸门 + `ambiguous_tie` + `clinic.playbook.yaml` + BM25 手册 + ADR 0009 | ✅ 已完成 | `codex/gpt-6-astra` (`high`, `default`) | `antigravity/gemini-4-neon` (`xhigh`, 2 轮过审+主线程收口) | `e86e8e2` |
| **Wave 3 (`W3-A`)** | **S4+S7**：四层隐私检测 + 已知值追踪 + HMAC 假名 + Fail-Closed 出域闸门 + AstrLink Guard 37MB ONNX 本地 NER + ADR 0010 | 🔄 运行中 | `codex/gpt-6-astra` (`high`, `default`) | `antigravity/gemini-4-neon` (`xhigh`) | — |
| **Wave 3 (`W3-B`)** | **S5+Inspect**：探针修复 + 单 Agent 接出域闸门 + 5 类规则 Schema / `distill` / `backtest` / 灰度强制 + ADR 0011 | 🔄 运行中 | `antigravity/gemini-4-neon` (`high`) | `codex/gpt-6.1-sol` (`high`, `default`) | — |
| **Wave 4 (`W4-A`)** | **S6 后端**：哈希链编译 + 独立只读 `verify` / `verify-export` + `golden/run.ts`（`npm run eval`）+ ADR 0012 | 未开始 | `codex/gpt-6.1-sol` (`high`, `default`) | `antigravity/gemini-4-neon` (`high`) | — |
| **Wave 4 (`W4-B`)** | **S6 前端**：Local Studio 零依赖 HTTP+SSE 单页审查台 + 离线 `replay.html`（WebCrypto 哈希链重算） | 未开始 | `antigravity/gemini-4-neon` (`high`) | `codex/gpt-6.1-sol` (`high`, `default`) + `codex/gpt-6.1-terra` 视觉闸口 | — |

## 3. 额度不足时的降载 / 接手规则

- 若 `codex` 触发限流或额度耗尽：
  - 优先保证已完成 Worktree 的代码 commit 不丢失，将当前状态写回本文件；
  - 可征得用户确认后，将非高危编码或 Review 临时改派 `antigravity/gemini-4-neon`（`high`）或 `antigravity/gemini-4-hydrogen`（`xhigh`），或等待 Codex 窗口恢复后从本表下一个「未开始」波次继续。
- 单机并发上限：同时最多 **2 个活跃编码 Worktree**，合入后立即清理。

## 4. 赛方标靶实测样本清单（只读，严禁改写）

用于波次合入后的端到端真表回放（全部位于只读目录 `/Users/vv/Code/第五元素创新赛/` 且精确命中 `hzdata` `sourceCode`）：
- 语义盲区：`上市企业科技投入信息` (`S330000TAB0220211129000029`, 6,067 行)、`高速公路桥梁信息` (`S330000TAB0220200424000030`)
- 四层隐私+NER：`衢州市公共资源交易工程招投标招标公告信息` (`330801_10909`, `gb18030`)、`第二类医疗器械经营备案信息` (`S330000TAB0220181030000949`)
- 阴性防误杀：`临平区知识产权专利公共开放信息` (`7Br6F/20210926140725939761`)
- 规则飞轮：`公共资源交易工程招投标合同信息` (`S330000TAB0220221209000003`, 分片 01→02)、`浙江省中外合作办学项目信息表` (`S330000TAB0220230531000004`)
- 单列混指标：`第三产业行业分布信息` (`S330000TAB0220230316000033`)
- 魔数/编码：`镇海区全域旅游系统城市公厕信息` (`S330200TAB01020OPEN2500810`)、`江山市城市公厕信息` (`330801_99433`)

## 5. 常用验证命令

```bash
source /Volumes/E/cache-env.sh
npm run typecheck
npm test
# S0 落地后新增：
npm run contracts:check
# S6 落地后新增：
npm run eval
```
