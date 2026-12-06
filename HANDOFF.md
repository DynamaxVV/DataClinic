# DataClinic v0.3 接力状态板（HANDOFF）

> 用途：跨模型/跨会话断点续跑文件。任何模型接手时先读本文件与 `DECISIONS.md`，再看 `git log -n 8 --oneline`。
> 架构唯一事实源：`docs/architecture/GOLDEN_SKELETON.md`（冲突时优先于 `DESIGN.md`）。

## 1. 当前总进度（v0.3.0 赛前冻结基线全绿收口）

- **时间点**：2026-12-06 18:50（EST）
- **本地归档分支**：`archive/v0.2-legacy` @ `5f1279a`（完整 v0.2 历史现场，严禁推远端）
- **当前主分支**：`master`（已完成冻结前 5 项安全/数据正确性加固、5 套核心演示产物重编与 10 项独立验真、全仓文档与 `pitch-deck` HTML/PDF 口径统一）
- **当前实测基线**（2026-12-06 冻结收口全量实跑通过）：
  - `source /Volumes/E/cache-env.sh && npm run contracts:check && npm run typecheck && npm test -- --test-concurrency=4 && npm run eval`
  - **`desktop:build` & `codesign`**：`dist/DataClinic.app` 零警告编签通过（依赖本机 Node >=22.5.0 与仓库目录）。
  - **`contracts:check`**：通过（`docs/contracts.md is up to date`）。
  - **`typecheck` & `build`**：0 错误（`npm test` 已内置 `"pretest": "npm run build"` 自动编译 `dist/src/cli.js`）。
  - **全量单测**：`--test-concurrency=4` 下 **267 / 267 通过**（21 文件 / 22 套件，0 失败，0 跳过；含冻结前 4 项硬核回归：JSONL 64 位整数无损、`DropRedundantColumns` 非空列拦截、`deliver` 导出前独立验真、MCP `AUDIT_META_COLS` 别名脱敏防护）。
  - **`npm run eval`**：**9 / 9 黄金场景通过**（`GC-001`..`GC-008` + 54 条正反 SQL 用例：35 条拒绝、19 条放行）。
  - **演示产物独立验真**：全部 5 套核心演示闸门（`runs/visual-gate-ui-parking`、`runs/demos/tamper-verify/step2-jiangshan-gate`、`runs/demos/ai-failure-vs-mcp/part-a-gate`、`runs/demos/rule-flywheel/track1-coop`、`runs/demos/rule-flywheel/track2-shard01-gate`）均以冻结版重编译并通过全部 **10 项**独立只读验真，`replay.html` 通过 `verify:export`，`demos/http-mcp-commerce/run.ts` 端到端跑通。
  - **路演交付包**：`docs/showcase/pitch-deck/` 已重新打包 `dataclinic-pitch-deck.html` 与 11 页矢量 `dataclinic-pitch-deck.pdf`（0 外网请求、0 报错、0 溢出）。
  - **稳妥边界约定**：Studio 与 `DataClinicEngine` 默认阻断未裁决案卷，CLI 保持兼容并在文档/演示中推荐 `--fail-on-pending` 且每次输出到全新目录整包验真；`raw` 守恒计数口径为成功解析入库的结构化记录数（坏行记于 `report.json` 与 `_malformed_rows`）。
- **尚未推送远端（待用户确认是否递增版本号后推送）**：Push 至 GitHub 前需先询问用户是否更新 `v0.3.0` 版本号。

## 2. 波次状态矩阵

| 波次 | 阶段内容 | 状态 | 合入说明 |
|---|---|---|---|
| Phase 0 – 早期基线 | `archive/v0.2-legacy`、黄金骨架 S0–S8、P0–P1 主链路、AstrLink ONNX、多格式与 Workbench | ✅ 已完成 | 详见第 3 节历史基线 |
| **Wave 1 (`W1-A` / `W1-B`)** | 内核安全/查询闸门/状态机加固、四层隐私链与 WPS/Excel `.xlsx` + `UTF-8-BOM .csv` 交付包 + 行业预置规则 | ✅ 已合入 `master` | `e7aa8c4` 含 R9 收口与 CDC 跨分支守卫 |
| **Wave 2 (`W2-A` / `W2-B`)** | Studio 后端 5 新端点/错误脱敏/`ALLOWED_TRANSITIONS` 驳回原子性、Swiss 3 页签重构与离线 `replay.html` | ✅ 已合入 `master` | `c07d6d3` / `ebcdf6f` |
| **Wave 2.5 (`W2.5-APP` / `W2.5-APP-POLISH` / `W2.5-STAGE`)** | 原生 macOS `DataClinic.app` + Windows 启动器、桌面壳安全性加固、暖色绘图纸视觉体系、1 键演示 + 5 步「现场主舞台」与视觉验收截图 | ✅ 已合入 `master` | `8fa9657` / `b0d2a61` / `4032db6` |
| **Wave 3 (`W3-DOC`)** | [CHINA_MONETIZATION_AND_DELIVERY_MANUAL.md](docs/commercial/CHINA_MONETIZATION_AND_DELIVERY_MANUAL.md) 与 [submission-brief.md](docs/showcase/submission-brief.md) / [README.md](README.md) 同步 | ✅ 已合入 `master` | `f5a534f` |
| **Post-W3（多维语义、隐私变换、HTTP MCP 与冻结加固）** | 多维等价组/`nonAdditive`、跨表 `ref_1..ref_10`、分级保留脱敏、`local-llm` & Studio 设置、Streamable HTTP MCP 与冻结前 5 项安全/正确性加固 + 演示重编与全仓文档校准 | ✅ 已验并收口 | 见 [ADR-0014](docs/adr/0014-multi-dim-semantic-guard-and-reference-tables.md)、[CHANGELOG.md](CHANGELOG.md) |

## 3. 历史分段基线与关键命令

> 说明：主工作区内另有用户独立并行的赛务文档与出域脱敏后端工作未提交改动，操作 Git 提交时务必按路径显式 `git add`，禁止 `git add -A`。

1. **魔数拦截**：`镇海区全域旅游系统城市公厕信息.csv` → `npm run diagnose` 统一审计信封拦下 `SCHEMA_INVALID`（OLE2 `.xls` 伪装），拒绝事件写入审计哈希链。
2. **GB18030 自动回退 + 编译 + 独立验真**：`江山市城市公厕信息.csv` → `npm run gate` 编译 56=56+0，`npm run verify -- --receipt` 6 项独立验真全绿（哈希链、`_gate_metadata`、行守恒、三表内容哈希、视图剥离、receipt）。
3. **自动脱敏 + 冗余列剔除 + 独立验真**：`浙江省中外合作办学项目信息表.csv`（175 行）→ `npm run gate` 自动物理剥离 `法定代表人` 与全空/未命名列 `更新时间`、`Unnamed_26`，`npm run verify -- --receipt` 6 项独立验真全绿。
4. **阴性防误杀对照**：`临平区知识产权专利公共开放信息-01.csv`（50,000 行，抽样 2,000 行）→ 四层隐私检测链实测 **`phoneHits: 0, idHits: 0, bankHits: 0, otherHits: 0`**（零误报）。
5. **跨模块离线回放互通**：`W4-B` 生成的单文件 `runs/v03-real-eval/sample_replay.html` → 经 `W4-A` 独立 CLI `npm run verify:export` 离线重算通过（`ok: true`, `schema: "dataclinic.replay/v1"`）。
6. **多维等价组 + 不可加守卫实表核验**：`数据集-省级-统计指标数据信息（对内）.csv`（7,086×20）→ 自动生成 `指标 / 分组项 / 计量单位 / 属性` 4 组代码/名称等价组并剪枝 `报表名称`，`nonAdditive` 拦截 `%`、`元/平方米` 与等价代码 `8d20ebb8904a4d7aab0d4fb938edfde4` 的 `SUM`、放行 4 维 `AVG` 与加和过滤 `SUM`（`599.14`），`npm run verify` 通过。
7. **跨表状态矛盾实表核验**：`数据集-处罚跨表-省生态环境严重失信名单信息.csv` + `...修复记录信息.csv`（`--ref`）→ `joinKeys[0]` 优先锁定 `统一信用代码 ↔ 统一社会信用代码`，检出精确 43 行 `nonai-xtab-status-conflict-ref_1`（`hold_for_human`），独立编译与 `npm run verify` 通过。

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
