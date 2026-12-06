# DataClinic v0.3 接力状态板（HANDOFF）

> 用途：跨模型/跨会话断点续跑文件。任何模型接手时先读本文件与 `DECISIONS.md`，再看 `git log -n 8 --oneline`。
> 架构唯一事实源：`docs/architecture/GOLDEN_SKELETON.md`（冲突时优先于 `DESIGN.md`）。

## 1. 当前总进度（v0.3 黄金骨架 + P0–P1 主链路 + 多格式接入与零参 Studio Workbench 全部收官）

- **时间点**：2026-12-06 02:28（EST）
- **本地归档分支**：`archive/v0.2-legacy` @ `5f1279a`（完整 v0.2 历史现场，严禁推远端）
- **当前主分支**：`master`（Wave 1–4、P0 主链路接线 W-A、AstrLink ONNX 真机推理 W-B、P1 实表 Demo W-C、Studio 演播室与离线 SHA-256 升级 W-UI、多格式 `.xlsx`/`.tsv`/`.parquet` 接入 + 零参 Workbench + 即贴即用 `mcp.json` 升级 W-WB，以及未见真实表误报清零与 141 表防漏检加固均已落地，Worktree 清零，未动 `zj-opendata-hub`）
- **实测验证基线**：
  - `source /Volumes/E/cache-env.sh && npm run contracts:check && npm run typecheck && npm test && npm run eval`
  - **`contracts:check`**：通过（`docs/contracts.md` 同步）
  - **`typecheck`**：0 错误（含 3 份 `demos/*/run.ts` 严格检查 0 错误）
  - **`npm test`**：**157 / 157 通过**（14 套件，0 跳过，含多格式 `.xlsx`/`.tsv`/`.parquet` 13 项单测、Workbench 零参启动与多工作表隔离、跨目录 `StdioClientTransport` 实跑、狗食飞轮原子性/零值哨兵/灰度标签、误报收紧与 6 类防漏检正反向回归）
  - **`npm run eval`**：**9 / 9 黄金场景通过**（`GC-001`..`GC-008` + 54 条对抗 SQL）
  - **141 张去重真实表漏检审计 + 全链路压测**：跨 `data_b_to_a`、`data_incremental`（省/市/杭湖抽样）、`data_extra`、`data_poster`、`data` 共 145 张去重表（4 份伪装 `.xls` 正常拦截，**141/141 有效表独立验真全绿**，0 明文手机/身份证/邮箱泄漏，跨量纲《统计指标数据信息》实测触发 `metric_mix_guard` 硬拦截）+ 11 组多格式压测（`TOTAL_ISSUES=0`）+ 7 组端到端工作台/飞轮/跨目录 MCP 场景 100% 通过。
  - **路径清洁度**：`src/`、`scripts/`、`tests/`、`demos/`、`examples/` 个人绝对路径扫描清零；`GET /api/state` 全程保持 `<DATACLINIC_ROOT>` / `<GATE_DB>` 脱敏占位。
  - **AstrLink Guard ONNX 真机 CPU 推理**：模型已验证落盘至 `/Volumes/E/cache/dataclinic/models/astrlink-guard`（单次 `O_NOFOLLOW` 内存字节加载零 TOCTOU）；《衢州招投标》30 行（210 格）命中 `ADDRESS: 121, NAME: 56`（0.22 ms/cell），《临平专利》阴性对照 50 行（250 格）**0 误杀**。
  - **Magpie 国产模型实表 Demo（`demos/`）**：3 套端到端脚本（`ai-failure-vs-mcp`、`rule-flywheel`、`tamper-verify`）与跨目录 `examples/mcp-configs/` 模板全部实跑通过且经隐私扫描 0 手机号/身份证泄漏。
  - **视觉验收闸口（`codex / gpt-6.1-terra`, `max`）**：**PASS**（覆盖零参启动页 1280×900 / 390×844、多 Sheet `.xlsx` 活跃工作台桌面与移动端、顶部「打开 / 切换表」弹窗及暗色 Step-3 信任交付与红盾 `QUERY_REJECTED` 共 6 张实拍图，横向零溢出、0 Blocker / 0 Major，2 项 Minor 排版细节已顺手收口）。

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
| **Wave 4 (`W4-B`)** | **S6 前端**：零依赖 Local Studio HTTP+SSE 审查台 + 单文件离线 `replay.html`（WebCrypto 重算 + 尾截断锚定）+ ADR 0013 | ✅ 已完成 | `gemini-4-neon` | `deepseek-v4.1-flash` (2 轮过审+收口) | `c826407` |
| **Visual Gate** | Studio & `replay.html` 客观视觉验收 + Minor 排版闭环 + 关键截图交用户终审 | ✅ 客观项 PASS | `codex/gpt-6.1-terra` | 2 轮 Terra 复核 PASS | `e5cb2ed` |
| **P0–P1 (`W-A/B/C`)** | CLI/Studio 主链路接线 + AstrLink Guard CPU ONNX 推理 + 3 套 Magpie 国产模型实表 Demo + MCP 模板 | ✅ 已完成 | `gemini-4-neon` / `gemini-4-hydrogen` | `codex/gpt-6.1-terra max` 过审 + Visual Gate PASS | `e12882a` |
| **UI 升级 (`W-UI`)** | `replay.html` 纯 JS SHA-256 兜底 + Studio Step-3 信任交付与 MCP 试探 + P1–P99 SVG 直方图叠加 + 投屏/浅色高对比度 + 个人路径清理 | ✅ 已完成 | `gemini-4-neon` | `codex/gpt-6.1-terra max` 3 轮代码审查 + 2 轮视觉验收 PASS | `ce675c0`+ |
| **Workbench 升级 (`W-WB`)** | 零依赖 `.xlsx`/`.tsv`/`.parquet` 接入 + `npm start` 零参 Workbench（浏览器上传/直开/切表/历史任务）+ 即贴即用 `mcp.json` | ✅ 已完成 | `codex/gpt-6.1-terra max` (A) + `gemini-4-neon` (B) | A: `gemini-4-neon` R2 PASS；B: `codex/gpt-6.1-terra max` R1–R4 收口 + Visual Gate PASS | `ea45fe3`+ |

## 3. 赛方 `hzdata` 标靶实表端到端验证记录（只读，未改源表）

1. **魔数拦截**：`镇海区全域旅游系统城市公厕信息.csv` → `npm run diagnose` 统一审计信封拦下 `SCHEMA_INVALID`（OLE2 `.xls` 伪装），拒绝事件写入审计哈希链。
2. **GB18030 自动回退 + 编译 + 独立验真**：`江山市城市公厕信息.csv` → `npm run gate` 编译 56=56+0，`npm run verify -- --receipt` 6 项独立验真全绿（哈希链、`_gate_metadata`、行守恒、三表内容哈希、视图剥离、receipt）。
3. **自动脱敏 + 冗余列剔除 + 独立验真**：`浙江省中外合作办学项目信息表.csv`（175 行）→ `npm run gate` 自动物理剥离 `法定代表人` 与全空/未命名列 `更新时间`、`Unnamed_26`，`npm run verify -- --receipt` 6 项独立验真全绿。
4. **阴性防误杀对照**：`临平区知识产权专利公共开放信息-01.csv`（50,000 行，抽样 2,000 行）→ 四层隐私检测链实测 **`phoneHits: 0, idHits: 0, bankHits: 0, otherHits: 0`**（零误报）。
5. **跨模块离线回放互通**：`W4-B` 生成的单文件 `runs/v03-real-eval/sample_replay.html` → 经 `W4-A` 独立 CLI `npm run verify:export` 离线重算通过（`ok: true`, `schema: "dataclinic.replay/v1"`）。

## 4. 一键回归命令

```bash
source /Volumes/E/cache-env.sh
npm run contracts:check && npm run typecheck && npm test && npm run eval
# 实表样例产物可用于随时复现 Studio 与 replay.html：
# - runs/v03-real-eval/sino-edu/
# - runs/v03-real-eval/sample_replay.html
```

## 5. 40+ 实表全链路只读审计遗留排雷清单（2026-12-06）

- **P0-A 默认 `autoQuarantine` 越权隔离（`metric-mix` 已在工作区封堵，余留外键与熔断）**：当前工作区 `src/state-machine.ts` 已阻止 `nonai-metric-mix-*`/`rule-metric-mix-*` 生成 `QuarantineRows` 或自动隔离，但仍未尊重探针默认 `routingGate = "hold_for_human"` 且无比例熔断，叠加 `nonai-dup-pk-*` 对 `主键`/`id` 缺少唯一率门槛（实测《数字社会》《招商楼宇层》误隔 >99.9%）；需收紧 `dup-pk` 唯一率门槛、尊重 `hold_for_human` 并设比例熔断。
- **P0-B 高歧义 `"无"` 自动清洗与驳回锁死**：`src/dsl.ts` 默认把 `"无"`/`"-"`/`"/"` 与 `暂无*`/`未知` 同等走 `AUTO_APPROVED`，且 `src/contracts/case.ts` / Studio 锁死 `AUTO_APPROVED` 与 `QUARANTINED` 不可转 `REJECTED`；需将高歧义占位词降为 `hold_for_human` 并放开人工驳回提炼规则。
- **P1-C 执行/证明/探针与展示脱节（5 项）**：① `sentinel_override` 豁免/扩展词表贯通 `src/dsl.ts`；② `src/prove/`（`trialCandidate` / `computeResidual`）与 `src/dsl.ts` 口径对齐并接入编译期核验；③ `nonai-exposed-cdc-cols` 增软删除/旧镜像值域检查并去重空列；④ `nonai-time-inversion-*` 增 10/13 位 Epoch 时间戳及同前缀配对约束；⑤ CLI 透传 `trialDiffs` 至 manifest 并修正 Studio 回退 `computeConservation` 去重口径。
- 详细论证与分层原则见 [DECISIONS.md](./DECISIONS.md) 第 9 条及 [docs/showcase/READINESS_AUDIT.md](./docs/showcase/READINESS_AUDIT.md)。
