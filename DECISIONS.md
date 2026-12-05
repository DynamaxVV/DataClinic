# DataClinic v0.3 工程决策记录（DECISIONS）

本文件记录 v0.3 黄金骨架重构过程中已拍板的跨波次工程决策，避免后续波次或接手模型重复讨论。

1. **归档分支**：完整 v0.2 历史现场已保留在本地分支 `archive/v0.2-legacy`（commit `5f1279a`，绝不推送远端）。
2. **基线清场**：`master` 移除 Observable 静态站（`ui/`、`src/ui-data.ts`、`observablehq.config.js`、`scripts/prepare-ui-cache.ts`）与负收益多 Agent 实验（`ma-lenses.ts`、`with-critic.ts`），仅保留 `non-ai` 与 `single` 策略及全部确定性闸门底座。
3. **ADR 编号续接**：`docs/adr/0001`–`0006` 已记录 v0.2 已实现能力；v0.3 新落地阶段（S0–S8）的 ADR 从 `0007` 起顺延编号，只记已进代码和测试的能力。
4. **TypeBox 导入约定**：项目已安装 `typebox@^1.1.24`（非旧包 `@sinclair/typebox`），契约模块统一从 `typebox` / `typebox/value` 导入并核验类型。
5. **共享缓存前置**：所有运行测试与生成工作区的命令必须先执行 `source /Volumes/E/cache-env.sh` 挂载 `/Volumes/ECache`，不得绕过共享缓存校验。
6. **兼容过渡策略**：S0 在新建 `src/contracts/`、`src/engine.ts`、`src/ingest/`、`src/surfaces/cli.ts` 时，保留现有 `src/csv-loader.ts`、`src/workspace.ts`、`src/sqlite-worker.ts`、`src/types.ts` 的兼容导出（re-export），确保既有 `tests/*.test.ts` 与后续未迁移模块在每个波次合入后始终全绿，等对应波次完成后再逐步收口。
7. **断点留痕机制**：每个波次派单前、Review 后、合入后立即更新 `HANDOFF.md` 并 commit，确保任何模型额度耗尽或会话切换时可直接从 `HANDOFF.md` 续跑。
