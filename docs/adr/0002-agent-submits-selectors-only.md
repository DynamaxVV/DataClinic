# ADR-0002：模型只交选择器，数字由引擎回算

- 状态：已采纳
- 日期：2026-12-04

## 背景

让模型自己报告"有 48 行重复"，数字可能是编的。模型直接改表则无法复现。同时，确定性规则覆盖不了跨行语义矛盾，Yamibo 黄金集上 `non-ai` 召回只有 33.3%。

## 决策

- 模型通过只读的 `query_sql` / `sample_rows` 探查，提交病灶时只给 `SELECT <主键>` 选择器（或主键列表）和根因说明。
- 受影响行数、占比和样本行，全部由引擎执行选择器后计算。选择器命中 0 行或 SQL 非法，直接拒收。
- 只保留单 Agent。多视角和 Critic 在同一黄金集上没有提升召回，Token 消耗却高出一个数量级，已从主线移除。

## 实现与验证

- [src/workspace.ts](../../src/workspace.ts)：`submit_finding` 工具执行选择器并回算；0 行时拒收（约第 388 行）。
- [src/strategies/single-agent.ts](../../src/strategies/single-agent.ts)：单 Agent 策略。
- [tests/workspace.test.ts](../../tests/workspace.test.ts)："blocks writes, Cartesian self-joins ... and rejects 0-row findings"。
- 实测：README「数据集 2」表格，`single:deepseek` 召回 53.3%，`non-ai` 33.3%，精确率均为 100%。
