# DataClinic v0.3 工程决策记录（DECISIONS）

本文件记录 v0.3 黄金骨架重构过程中已拍板的跨波次工程决策，避免后续波次或接手模型重复讨论。

1. **归档分支**：完整 v0.2 历史现场已保留在本地分支 `archive/v0.2-legacy`（commit `5f1279a`，绝不推送远端）。
2. **基线清场**：`master` 移除 Observable 静态站（`ui/`、`src/ui-data.ts`、`observablehq.config.js`、`scripts/prepare-ui-cache.ts`）与负收益多 Agent 实验（`ma-lenses.ts`、`with-critic.ts`），仅保留 `non-ai` 与 `single` 策略及全部确定性闸门底座。
3. **ADR 编号续接**：`docs/adr/0001`–`0006` 已记录 v0.2 已实现能力；v0.3 新落地阶段（S0–S8）的 ADR 从 `0007` 起顺延编号，只记已进代码和测试的能力。
4. **TypeBox 导入约定**：项目已安装 `typebox@^1.1.24`（非旧包 `@sinclair/typebox`），契约模块统一从 `typebox` / `typebox/value` 导入并核验类型。
5. **共享缓存前置**：所有运行测试与生成工作区的命令必须先执行 `source /Volumes/E/cache-env.sh` 挂载 `/Volumes/ECache`，不得绕过共享缓存校验。
6. **兼容过渡策略**：S0 在新建 `src/contracts/`、`src/engine.ts`、`src/ingest/`、`src/surfaces/cli.ts` 时，保留现有 `src/csv-loader.ts`、`src/workspace.ts`、`src/sqlite-worker.ts`、`src/types.ts` 的兼容导出（re-export），确保既有 `tests/*.test.ts` 与后续未迁移模块在每个波次合入后始终全绿，等对应波次完成后再逐步收口。
7. **断点留痕机制**：每个波次派单前、Review 后、合入后立即更新 `HANDOFF.md` 并 commit，确保任何模型额度耗尽或会话切换时可直接从 `HANDOFF.md` 续跑。
8. **多格式接入、工作台无参启动与 MCP 开箱即用（方案一）**：`src/ingest/` 支持 `.xlsx`（纯 Node 零依赖多 Sheet OOXML 解析 + 防 Zip 炸弹）、`.tsv`、`.parquet`（复用 `@duckdb/node-api` 内置 parquet 扩展）与现有 `.csv`/`.jsonl`，并保留按声明扩展名校验魔数的防伪装铁律（伪装成 `.csv` 的 `.xls`/`.xlsx` 仍按 `GC-001` 严格拦截；正规 `.xls` 给出清晰转存提示而不引入带旧 CVE 的 `xlsx@0.18.5`）；Local Studio 支持无参一键启动（`npm run studio` / `npm start`）、网页拖拽/本机路径/历史任务开表与多 Sheet 切换；MCP 配置统一经 `src/mcp/config-snippet.ts` 使用 `<repo>/node_modules/.bin/tsx` 生成跨目录即贴即用 JSON，同时保持 `GET /api/state` 脱敏占位并新增受 `X-Studio-Token` 保护的 `GET /api/mcp-config`。
9. **确定性探针的保守自动化边界与两层治理分层**：
   - **两层切分**：数据异常按确定性切为两层——① **无歧义结构与数学铁律**（总量仅 8–10 类：文件魔数、编码回退、全空列、全业务列精确重复、无真小数且含非零整数的 `.0` 归一、校验位硬核验），通过严密前置条件与真实脏表回归压测做到 Day 1 接近 0 误杀，方可发 `AUTO_APPROVED` 通行证；② **带业务语义的灰区**（高歧义单字 `"无"`/`"-"`/`"/"`、连续列 `0` 占位、疑似主键与外键/复合键粒度、查询期混指标 `metric-mix`、含多值状态的软删除/CDC 列），事前穷举或黑盒后训练均不可靠，Day 1 一律退回 `hold_for_human`（只取证告警，绝不自动改表或大比例自动隔离），并允许人工在 Studio 中覆写机器默认决策。
   - **AI 受控定位**：大模型不直接改表，仅承担两项任务——脱敏单 Agent 发现固定探针覆盖不到的长尾跨列隐式约束（只输出 SQL 选择器交人工复核）；规则飞轮 `distill` 将一句自然语言驳回理由转译为封闭规则草案，经历史账本回测 0 矛盾后入库，从第 2 批/第 2 分片起 0 Token 自动复诊。
   - **常规回归护栏**：探针或状态机改动后须加跑多套真实开放表只读全量扫描，防止玩具测试漏出的边界假设演变为实际数据误杀。
