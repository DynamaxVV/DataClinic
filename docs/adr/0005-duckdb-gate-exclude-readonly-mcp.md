# ADR-0005：DuckDB 闸门物理剥离与只读计量 MCP

- 状态：已采纳（含已知缺口）
- 日期：2026-12-04

## 背景

如果只在提示词里写"不要看手机号列"，下游 Agent 仍然查得到。把整张原表交给下游，Token 和隐私两头吃亏。

## 决策

- 编译出单文件 `verified_gate.duckdb`，内含 `raw_immutable_snapshot`、`quarantine_conflicts`、`audit_lineage_log` 和 `clean_verified_view`。
- `clean_verified_view` 用 DuckDB 原生 `SELECT * EXCLUDE (...)` 物理剥离敏感列和已删冗余列，并剔除隔离行。
- MCP 服务以 `READ_ONLY` 打开，单次最多返回 50 行。每次响应携带 `data_gate_meta` 和计量回执，回执落盘到 `gate_metering.sqlite`。

## 实现与验证

- [src/gate/duckdb-compiler.ts](../../src/gate/duckdb-compiler.ts)：四表编译与 `EXCLUDE` 视图。
- [src/mcp/read-only-server.ts](../../src/mcp/read-only-server.ts)、[src/mcp/metering.ts](../../src/mcp/metering.ts)。
- [tests/duckdb-mcp-gate.test.ts](../../tests/duckdb-mcp-gate.test.ts)："compiles Verified DuckDB 4-table contract with native EXCLUDE and enforces Read-Only + MAX_ROWS=50 + Metering over MCP"。

## 已知缺口

SQL 检查是手写的词法扫描加黑名单，会跳过字符串字面量。连接也没有关闭外部文件访问。因此 `SELECT * FROM '/etc/passwd'` 这类 DuckDB replacement scan 写法可以绕过。修复方案见黄金骨架第 7.1 节（`extractStatements` + `json_serialize_sql` AST 白名单 + 引擎硬锁），落地后另写 ADR 取代本条的查询部分。
