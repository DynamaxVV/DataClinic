# DataClinic v0.3 接力状态板（HANDOFF）

> 用途：跨模型/跨会话断点续跑文件。任何模型接手时先读本文件与 `DECISIONS.md`，再看 `git log -n 8 --oneline`。
> 架构唯一事实源：`docs/architecture/GOLDEN_SKELETON.md`（冲突时优先于 `DESIGN.md`）。

## 1. 当前总进度（Wave 1–3 全链路加固、原生桌面工作台、现场主舞台与商业交付手册已落地 `master`）

- **时间点**：2026-12-06 12:02（EST）
- **本地归档分支**：`archive/v0.2-legacy` @ `5f1279a`（完整 v0.2 历史现场，严禁推远端）
- **当前主分支**：`master`（已依次合入 Wave 1 `W1-A`/`W1-B` + `e7aa8c4`、Wave 2 `W2-A`/`W2-B`、Wave 2.5 `W2.5-APP`/`W2.5-APP-POLISH`/`W2.5-STAGE` + Live Visual Gate `4032db6`、Wave 3 `W3-DOC` `f5a534f`，工作树均已随合入清理完毕）
- **当前实测基线**（Wave 2.5 合入 `b0d2a61` 后实跑通过）：
  - `source /Volumes/E/cache-env.sh && npm run desktop:build && codesign --verify --deep --strict dist/DataClinic.app && npm run contracts:check && npm run typecheck && DATACLINIC_COMPETITION_DATA_DIR=<COMPETITION_DATA_DIR> npm test && npm run eval`
  - **`desktop:build` & `codesign`**：`dist/DataClinic.app` 零警告编签通过。
  - **`contracts:check`**：通过（`docs/contracts.md is up to date`）。
  - **`typecheck`**：0 错误。
  - **`npm test`**：**223 / 223 通过**（19 套件，0 失败，0 跳过）。
  - **`npm run eval`**：**9 / 9 黄金场景通过**（`GC-001`..`GC-008` + 54 条对抗 SQL）。
  - **Live Visual Gate**：1280×900 浅色启动器、默认五步「现场主舞台」、三运营页签、暗色投屏模式、390×844 移动端（4 页签 `scrollWidth <= innerWidth` 横向零溢出）以及独立 `replay.html` 验真回放页均已实拍验收并合入 `docs/assets/`（0 Blocker / 0 Major）。
  - **路径与安全清洁度**：`src/` 与 `docs/commercial/`、`docs/showcase/submission-brief.md`、`README.md` 个人本机路径、外链、`innerHTML`/`document.write` 扫描清零。
- **尚未推送远端（待用户确认是否递增版本号）**：Push 至 GitHub 前需先询问用户是否将 `v0.3.0` 递增后再推。

## 2. 波次状态矩阵

| 波次 | 阶段内容 | 状态 | 合入说明 |
|---|---|---|---|
| Phase 0 – 早期基线 | `archive/v0.2-legacy`、黄金骨架 S0–S8、P0–P1 主链路、AstrLink ONNX、多格式与 Workbench | ✅ 已完成 | 详见第 3 节历史基线 |
| **Wave 1 (`W1-A` / `W1-B`)** | 内核安全/查询闸门/状态机加固、四层隐私链与 WPS/Excel `.xlsx` + `UTF-8-BOM .csv` 交付包 + 行业预置规则 | ✅ 已合入 `master` | `e7aa8c4` 含 R9 收口与 CDC 跨分支守卫 |
| **Wave 2 (`W2-A` / `W2-B`)** | Studio 后端 5 新端点/错误脱敏/`ALLOWED_TRANSITIONS` 驳回原子性、Swiss 3 页签重构与离线 `replay.html` | ✅ 已合入 `master` | `c07d6d3` / `ebcdf6f` |
| **Wave 2.5 (`W2.5-APP` / `W2.5-APP-POLISH` / `W2.5-STAGE`)** | 原生 macOS `DataClinic.app` + Windows 启动器、桌面壳安全性加固、暖色绘图纸视觉体系、1 键演示 + 5 步「现场主舞台」与视觉验收截图 | ✅ 已合入 `master` | `8fa9657` / `b0d2a61` / `4032db6` |
| **Wave 3 (`W3-DOC`)** | [CHINA_MONETIZATION_AND_DELIVERY_MANUAL.md](docs/commercial/CHINA_MONETIZATION_AND_DELIVERY_MANUAL.md) 与 [submission-brief.md](docs/showcase/submission-brief.md) / [README.md](README.md) 同步 | ✅ 已合入 `master` | `f5a534f` |

## 3. 历史分段基线与关键命令

> 说明：主工作区内另有用户独立并行的赛务文档与出域脱敏后端工作未提交改动，操作 Git 提交时务必按路径显式 `git add`，禁止 `git add -A`。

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
