# 工程演示与对比验证（`demos/`）

本目录沉淀了三条基于真实政务/科创公共数据表的端到端复现演示（临时 DuckDB 与运行产物统一写入 gitignored 的 `runs/demos/`，提交物仅含脱敏汇总与脚本）。

## 运行前置条件

- 共享缓存：`source /Volumes/E/cache-env.sh`（导出 `CRAFT_CACHE_ROOT=/Volumes/E/cache`）
- 赛事只读数据目录：默认相对仓库根目录的 `../第五元素创新赛`，可通过 `DATACLINIC_COMPETITION_DATA_DIR=/path/to/data` 覆盖（脚本全程只读，严禁修改原表）
- 合规模型网关（仅重跑 Demo 1 / Demo 2 在线 LLM 环节时需要；Demo 3 / Demo 4 与规则离线复诊全流程零网可跑）：通过环境变量指定任意 OpenAI 兼容本地/国产合规端点（如 `DATACLINIC_BASE_URL=https://api.deepseek.com/v1`、`DATACLINIC_API_KEY=<key>`、`DATACLINIC_DEMO_MODEL=deepseek-flash`）
- 本地 ONNX NER 权重目录：默认 `/Volumes/E/cache/dataclinic/models/astrlink-guard`，可通过 `DATACLINIC_NER_MODEL_DIR` 覆盖

## 演示总览与实测指标

| 目录 | 演示主题 | 一键复现命令 | 实测关键指标 |
| :--- | :--- | :--- | :--- |
| [`ai-failure-vs-mcp/`](./ai-failure-vs-mcp/RESULTS.md) | **AI 翻车对比 + 单 Agent 语义发现 + ONNX NER** | `source /Volumes/E/cache-env.sh && npx tsx demos/ai-failure-vs-mcp/run.ts` | 第三产业表零手动规则自动生成 `clinic.semantic.yaml`（受护 8 列）；同口径 16 行片段过 `PrivacyChain` 出域守卫后直喂模型将真值 751,716 算错为 863,818（3017ms）；全表 MCP 拦截未分组 `SUM`（`QUERY_REJECTED [semantic]`），绝对量纲分组 7ms 返回并节省 349,141 tokens，5,286 行同比增幅仅做 AVG/MIN/MAX 统计（6ms）。上市企业科技投入表单 Agent 发现 5 项跨列语义病灶（敏感列已屏蔽且 `outbound_payload.json` 无手机号/身份证命中）。AstrLink CPU ONNX NER 衢州 30 行（210 单元格）命中 `ADDRESS:121, NAME:56`（0.20 ms/cell），临平专利阴性对照 50 行（250 单元格）**0 误报**（0.17 ms/cell）。 |
| [`rule-flywheel/`](./rule-flywheel/RESULTS.md) | **错题本实调提炼 + 跨分片离线复诊** | `source /Volumes/E/cache-env.sh && npx tsx demos/rule-flywheel/run.ts` | Track 1 中外合作办学表（`外方英文名称` 列）经 Studio 纯中文理由实调 LLM 提炼 `sentinel_override`、真快照与 `golden_regression.jsonl` 回测 `passed=1, contradictions=0`、一次性能力令牌生效并重编译 10 项验真通过；Track 2 招投标分片 01 走完整 Studio 治理流程（`passed=1, contradictions=0`）后，同构分片 02 纯离线诊断（0 网络 / 0 LLM Token）消除 `nonai-sentinel-质量要求`（冻结前基准 `2817→0`、病灶 `5→4`；v0.3.0 校准长编码探针并更新伪空词命中后实测 `2913→0`、病灶 `3→2`）。 |
| [`tamper-verify/`](./tamper-verify/RESULTS.md) | **魔数拦截 + 哈希链防篡改 + 离线 `replay.html`** | `source /Volumes/E/cache-env.sh && npx tsx demos/tamper-verify/run.ts` | 镇海区伪装 `.xls` 被拦截返回 `SCHEMA_INVALID` 并写入审计链；江山市 GB18030 表 10 项独立验真通过（`56 = 56 + 0 + 0`）；单单元格篡改报 `CHAIN_BROKEN`、删 1 行报 `CONSERVATION_VIOLATED`；零外链 `replay.html`（46,800 bytes）原件验真通过，篡改 1 字节报 `CHAIN_BROKEN`。 |
| [`http-mcp-commerce/`](./http-mcp-commerce/README.md) | **多数据集 Streamable HTTP MCP + `2+1` 工具 + 防拖库熔断** | `source /Volumes/E/cache-env.sh && npx tsx demos/http-mcp-commerce/run.ts` | 本机 `127.0.0.1` 挂载普通表（2 工具）与语义表（2+1 工具），免费 `inspect_data_contract` 验货后调用 `query_verified_metric` / `query_verified_sql`，拦阻 `read_csv` 与 `OFFSET 200` 且触发单日行封顶熔断，分调用方/分数据集落账 `gate_metering.sqlite`。 |
| `clinic-cases/` | **现场「数据门诊」真实案例** | （预留，待赛期现场案例脱敏归档） | 就绪 |

> 约束：所有演示输入必须保持对原始数据源只读，提交到 Git 的案例文件严禁包含任何未脱敏的真实个人敏感信息。
