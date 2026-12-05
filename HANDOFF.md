# DataClinic v0.3 接力状态板（HANDOFF）

> 用途：跨模型/跨会话断点续跑文件。任何模型接手时先读本文件与 `DECISIONS.md`，再看 `git log -n 8 --oneline`。
> 架构唯一事实源：`docs/architecture/GOLDEN_SKELETON.md`（冲突时优先于 `DESIGN.md`）。

## 1. 当前总进度（全部编码与跨家族代码审查已收官，仅余 UI 视觉验收）

- **时间点**：2026-12-05 00:00（EST）
- **本地归档分支**：`archive/v0.2-legacy` @ `5f1279a`（完整 v0.2 历史现场，严禁推远端）
- **当前主分支**：`master`（所有 4 个 Wave 全部过跨家族 Review 并合入，Worktree 清零）
- **实测验证基线**：
  - `source /Volumes/E/cache-env.sh && npm run contracts:check && npm run typecheck && npm test && npm run eval`
  - **`contracts:check`**：通过（`docs/contracts.md` 同步）
  - **`typecheck`**：0 错误
  - **`npm test`**：**105 / 105 通过**（12 套件，约 2.9s）
  - **`npm run eval`**：**9 / 9 黄金场景通过**（`GC-001`..`GC-008` + 54 条对抗 SQL）
- **唯一待办项（按用户明确指令）**：
  - **等待 Codex Plus 额度于 `2026-12-05 01:06 AM` 恢复后，执行 `W4-B` 视觉验收闸口**：
    1. 独立端口启动 `Local Studio`（`src/surfaces/studio/`）并打开生成的离线 `replay.html`；
    2. 抓取桌面全宽（1280px）+ 手机窄屏（390px）+ 暗/亮主题 + 核心交互（单键裁决、驳回提炼规则回测、`replay.html` 正常验真与篡改标红）截图与 Console 日志；
    3. 派 `codex / gpt-6.1-terra`（`reasoningEffort: "medium"`, `serviceTier: "default"`）过客观界面缺陷清单；
    4. 客观项全过后，将 2–4 张关键截图直接嵌入对话交用户拍板主观视觉，并停掉临时服务与关闭预览 tab。

## 2. 波次状态矩阵

| 波次 | 阶段内容 | 状态 | Builder | 跨家族 Review | 合入 Commit |
|---|---|---|---|---|---|
| Phase 0 | 归档 `archive/v0.2-legacy` + 清理旧 UI/Critic | ✅ 已完成 | Lead (`gemini-4-neon`) | — | `f226e7b` |
| **Wave 1 (`W1`)** | **S0**：TypeBox 唯一契约、`engine.ts`、权限 & `DC1.*` 能力令牌、`ingest/`、`contracts:check`、ADR 0007 | ✅ 已完成 | `codex/gpt-6.1-sol` | `gemini-4-neon` (2 轮过审) | `dd67e4a` / `a794eb3` |
| **Wave 2 (`W2-A`)** | **S1+S8**：DuckDB 原生 AST 五道关查询闸门 + 语义层（`clinic.semantic.yaml` + 模板 + `provenance`）+ 54 条对抗 SQL + ADR 0008 | ✅ 已完成 | `codex/gpt-6.1-sol` | `gemini-4-neon` (3 轮过审) | `63a4681` |
| **Wave 2 (`W2-B`)** | **S2+S3**：状态机白名单 + `caseVersion` 乐观锁 + 守恒残差证明闸门 + `ambiguous_tie` + Playbook + BM25 + ADR 0009 | ✅ 已完成 | `codex/gpt-6-astra` | `gemini-4-neon xhigh` (2 轮+收口) | `e86e8e2` |
| **Wave 3 (`W3-A`)** | **S4+S7**：四层隐私检测 + 已知值追踪 + HMAC 假名 + Fail-Closed 出域闸门 + AstrLink Guard ONNX 框架 + ADR 0010 | ✅ 已完成 | `codex/gpt-6-astra` + `gemini-4-neon` | `gemini-4-neon xhigh` + `deepseek-v4.1-flash` (2 轮过审) | `bbd9a3a` |
| **Wave 3 (`W3-B`)** | **S5+Inspect**：探针修复 + 单 Agent 安全加固 + 5 类规则飞轮（`distill`/`backtest`/`store`）+ GC-001/002/007 + ADR 0011 | ✅ 已完成 | `gemini-4-neon` | `deepseek-v4.1-flash` (2 轮过审) | `c1eabc1` |
| **Wave 4 (`W4-A`)** | **S6 后端**：流式表内容哈希链编译 + 物理隔离 `verify`/`verify-export` + `GC-008` + `npm run eval` + ADR 0012 | ✅ 已完成 | `deepseek-v4.1-flash` | `gemini-4-neon` (2 轮过审+O(N)流式收口) | `ed257d5` / `7b52d26` |
| **Wave 4 (`W4-B`)** | **S6 前端**：零依赖 Local Studio HTTP+SSE 审查台 + 单文件离线 `replay.html`（WebCrypto 重算 + 尾截断锚定）+ ADR 0013 | ✅ 代码已合入 | `gemini-4-neon` | `deepseek-v4.1-flash` (2 轮过审+收口) | `c826407` |
| **Visual Gate** | Studio & `replay.html` 客观视觉验收 + 关键截图交用户拍板 | ⏸️ 待 Codex 01:06 AM 恢复 | `codex/gpt-6.1-terra` | Lead 采图 + 用户终审 | — |

## 3. 赛方 `hzdata` 标靶实表端到端验证记录（只读，未改源表）

1. **魔数拦截**：`镇海区全域旅游系统城市公厕信息.csv` → `npm run diagnose` 统一审计信封拦下 `SCHEMA_INVALID`（OLE2 `.xls` 伪装），拒绝事件写入审计哈希链。
2. **GB18030 自动回退 + 编译 + 独立验真**：`江山市城市公厕信息.csv` → `npm run gate` 编译 56=56+0，`npm run verify -- --receipt` 6 项独立验真全绿（哈希链、`_gate_metadata`、行守恒、三表内容哈希、视图剥离、receipt）。
3. **自动脱敏 + 冗余列剔除 + 独立验真**：`浙江省中外合作办学项目信息表.csv`（175 行）→ `npm run gate` 自动物理剥离 `法定代表人` 与全空/未命名列 `更新时间`、`Unnamed_26`，`npm run verify -- --receipt` 6 项独立验真全绿。
4. **阴性防误杀对照**：`临平区知识产权专利公共开放信息-01.csv`（50,000 行，抽样 2,000 行）→ 四层隐私检测链实测 **`phoneHits: 0, idHits: 0, bankHits: 0, otherHits: 0`**（零误报）。
5. **跨模块离线回放互通**：`W4-B` 生成的单文件 `runs/v03-real-eval/sample_replay.html` → 经 `W4-A` 独立 CLI `npm run verify:export` 离线重算通过（`ok: true`, `schema: "dataclinic.replay/v1"`）。

## 4. 下次续跑命令（01:06 AM 后视觉验收）

```bash
source /Volumes/E/cache-env.sh
npm run contracts:check && npm run typecheck && npm test && npm run eval
# 已有实表样例产物可用于启动 Studio 与验证 replay.html：
# - runs/v03-real-eval/sino-edu/
# - runs/v03-real-eval/sample_replay.html
```
