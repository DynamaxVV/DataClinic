# ADR-0005：DuckDB 闸门物理剥离与只读计量 MCP

- 状态：已采纳（查询闸门部分已由 [ADR-0008](0008-duckdb-ast-query-gate-and-semantic-layer.md) 取代）
- 日期：2026-12-04（2026-12-05 补注：原词法检查缺口已由 ADR-0008 关闭）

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

## 已知缺口（已由 ADR-0008 关闭）

原实现中的手写词法扫描与黑名单存在字符串字面量与 DuckDB replacement scan 绕过风险；该部分已在 [ADR-0008](0008-duckdb-ast-query-gate-and-semantic-layer.md) 中替换为 `extractStatements` + `json_serialize_sql` AST 五道关白名单与 `enable_external_access=false` / `lock_configuration=true` 引擎硬锁。
