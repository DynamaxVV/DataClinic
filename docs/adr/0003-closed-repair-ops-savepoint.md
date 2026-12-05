# ADR-0003：封闭修复算子与 SAVEPOINT 行守恒

- 状态：已采纳
- 日期：2026-12-04

## 背景

允许自由 SQL 修复，等于允许任意改写数据，事后也说不清改了什么。跨行冲突（同一停车场两套坐标）没有权威真值，任何"合并"都是猜。

## 决策

- 只允许四个封闭算子：`DropRedundantColumns`、`NormalizeColumnFormat`、`MapDictionaryValue`、`QuarantineRows`。
- 所有算子先复制快照，进内存 SQLite 的 `SAVEPOINT` 试算，校验 `原始行数 = 洁净行数 + 隔离行数`，抽取单元格变更样本，然后回滚。
- 跨行实体冲突和约束冲突只能走 `QuarantineRows`，不覆盖任何值。

## 实现与验证

- [src/types.ts](../../src/types.ts)：`RepairOp` 联合类型。
- [src/dsl.ts](../../src/dsl.ts)：SAVEPOINT 试算，行守恒违例时抛出 `Row conservation invariant violated`。
- [tests/duckdb-mcp-gate.test.ts](../../tests/duckdb-mcp-gate.test.ts)："validates RepairOps in a SAVEPOINT sandbox without mutating snapshot"。
- 实测：停车场表 2,479 = 2,421 + 58（`runs/parking-lot-gate/gate_summary.md`）。
