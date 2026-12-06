# 本机多数据集 Streamable HTTP MCP 供数演示（`http-mcp-commerce`）

本演示在本机回环地址（`127.0.0.1`）拉起多数据集只读 Streamable HTTP MCP 网关，串通以下能力：

1. **动态 `2+1` 工具暴露**：普通表（`orders_plain`）仅暴露 `inspect_data_contract` + `query_verified_sql`；带语义配置文件 `clinic.semantic.yaml` 的表（`clinic_metrics`）自动增加 `query_verified_metric`。
2. **先验货、再买数**：调用免费的 `inspect_data_contract` 查看字段结构、健康分、行守恒、剥离敏感列、哈希链锚点与可用指标目录，再调用计费的 `query_verified_metric` / `query_verified_sql`。
3. **防拖库与沙箱拦截**：拦下 `read_csv('/etc/passwd')`、超过 `maxOffset=100` 的深分页枚举（`OFFSET 200`）以及触发单日返回行封顶的连续拉取，且被拦截请求不扣计费额度。
4. **分调用方/分数据集计量**：在共享 `gate_metering.sqlite` 中按 `caller_id` 与 `dataset_id` 独立落账。

## 运行命令

```bash
source /Volumes/E/cache-env.sh
npx tsx demos/http-mcp-commerce/run.ts
```
