# DataClinic 只读 MCP 客户端接入配置（`examples/mcp-configs/`）

将 `verified_gate.duckdb` 编译产物接入支持 stdio MCP 的客户端时，复制对应模板并替换两个绝对路径：
1. `/ABS/PATH/TO/DataClinic` → 本仓库根目录的绝对路径（直接调用 `node_modules/.bin/tsx`，避免客户端在 `$HOME` 或 `/tmp` 启动时因 `node --import tsx/esm` 找不到模块而报 `ERR_MODULE_NOT_FOUND`）；
2. `/ABS/PATH/TO/verified_gate.duckdb` → `npm run gate` 编译产出的 `verified_gate.duckdb` 绝对路径。

| 客户端 | 模板文件 | 配置位置 |
| :--- | :--- | :--- |
| Cursor | [`cursor.mcp.json`](./cursor.mcp.json) | 项目根 `.cursor/mcp.json` 或全局 `~/.cursor/mcp.json` |
| Claude Desktop | [`claude-desktop.mcp.json`](./claude-desktop.mcp.json) | macOS: `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Cherry Studio | [`cherry-studio.mcp.json`](./cherry-studio.mcp.json) | 设置 → MCP 服务器 → 从 JSON 导入 |
| Codex | [`codex.config.toml`](./codex.config.toml) | 合并到 `~/.codex/config.toml` 的 `mcp_servers` 表 |
| VS Code | [`vscode.mcp.json`](./vscode.mcp.json) | 工作区 `.vscode/mcp.json` |

Local Studio 的“查询与交付 → 交付输出”会根据当前已编译闸门直接生成以上格式，可在页面内切换后预览、复制，不需要手工替换路径。

Cherry Studio 若采用手动填写，`command` 只放 Node 可执行文件，`args` 必须保持四个独立项：

```text
/ABS/PATH/TO/DataClinic/dist/src/cli.js
mcp
--db
/ABS/PATH/TO/verified_gate.duckdb
```

不要把包含 `"mcpServers"` 的整段 JSON 粘贴到参数框，否则 Node 会把 `{` 当成脚本路径并立即退出。

## 运行时安全与计量行为

- **引擎硬锁只读**：以 DuckDB `READ_ONLY` 打开，强制 `enable_external_access=false` 与 `lock_configuration=true`，拒绝 `COPY`、外部文件函数、`ATTACH` 及任意写操作。
- **AST 五道关 + 语义护栏**：仅允许查询 `clean_verified_view`、`quarantine_summary_view`、`audit_lineage_log`；存在 `clinic.semantic.yaml` 时自动拦截跨量纲混指标的无分组/无过滤聚合。
- **单次上限 `MAX_ROWS=50`**：所有查询结果硬截断至 50 行，防止上下文撑爆与整表拖库。
- **分档计量凭单**：每次调用在返回体中附带 `data_gate_meta` 与 `metering_receipt`（含 `provenance` 来源分档、延迟及估算节省的原始 CSV Token 数），并记录于同目录 `gate_metering.sqlite`。
