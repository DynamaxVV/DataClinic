# ADR-0008：DuckDB 原生 AST 查询闸门与轻量语义层

- 状态：已实现
- 日期：2026-12-04
- 对应：GOLDEN_SKELETON 第 7、8、11 节（S1 / S8）

## 问题

词法扫描会跳过 SQL 字符串，无法识别 DuckDB 的路径表引用，也难以覆盖新增读文件函数。单列混放户数和同比百分比时，合法的只读 SUM 仍可能给出错误业务答案。

## 决策

src/query-gate 使用已安装的 @duckdb/node-api，按以下顺序执行：

1. extractStatements 必须恰好返回一条语句。
2. 参数绑定调用 json_serialize_sql($1)；引擎只序列化 SELECT，其他语句或解析错误转换为带 stage/detail 的 QUERY_REJECTED。
3. 显式 AST 节点和函数白名单递归检查全部子树。BASE_TABLE 仅允许三个安全视图及当前可见 CTE；仅接受空 catalog、空或 main schema。CTE 按词法嵌套作用域传递，内层声明不能授权外层表访问。TABLE_FUNCTION 仅允许 range / generate_series。标量函数同样白名单，防止动态 SQL、外部访问或扩展入口。
4. 检查语义维度，外层硬截断最多 50 行；默认 5 秒超时，最大可配置 30 秒，通过 connection.interrupt 真正中断，等待中断完成后清理计时器。原生 JSON SQL 往返生成包装 SQL，避免尾部分号和注释干扰。
5. 只读容器连接在任何用户 SQL 前关闭 enable_external_access 并锁定 lock_configuration。runQueryGate 也核对配置锁，未锁连接先加锁。

MCP 引擎串行执行查询，避免一个查询的连接级中断取消另一个查询。来源放在 metering_receipt.provenance 中，保持既有封闭输出契约；不修改 src/contracts。账本为旧库迁移新增 provenance 列，历史调用归为 free_sql，汇总和最近调用均保留来源。

## 语义配置与调用

容器旁可放 clinic.semantic.yaml，也可由 OpenGateEngineOptions.semanticPath 明确指定；明确指定但缺失、或内容无效时拒绝打开。配置只从本地受信文件加载，不接受查询端提供的 SQL 模板。

格式见 golden/cases/GC-005-metric-mix/clinic.semantic.yaml：

- metrics：键为指标名，column 为数值列，dimensions 为全部必填维度；filters 为指标固定的维度值。
- templates：键为审核模板名，sql 使用命名 $参数，parameters 列出允许的参数。
- YAML 仅支持缩进映射、标量列表、普通/引号标量和 JSON 流值；JSON 也可直接使用。没有新增依赖，不支持锚点、标签和多行块。
- queryVerifiedSql({metric, filters}) 编译登记指标，来源 metric。
- queryVerifiedSql({template, parameters}) 选择已审核 SQL，来源 verified。
- 字符串 SQL 来源 free_sql。三类输入全部通过五道关；值由 DuckDB prepared binding 作为标量传入，不替换 SQL 文本。

现有 MCP query 命令保持 sql/limit 契约；指标与模板的结构化调用由 TypeScript 引擎接口提供，尚未扩展公共命令输入。

维度必须在当前 SELECT 的 WHERE 中等于非空常量/绑定值，或在所有 GROUPING SETS 中按直接维度列拆分。OR 每个分支都必须满足过滤。配置指标的表暂时禁止派生表、CTE 和 JOIN，避免未实现列血缘时的别名绕过；对所有数值聚合保守要求维度，而不尝试猜测表达式的数据来源。窗口聚合也受此护栏约束。此限制可能拒绝部分安全复杂 SQL，可通过直接安全视图查询表达；未来扩展必须先补血缘契约与对抗案例。

QueryFeedback 只在内存按来源记录赞/踩，返回统计副本；更正只返回 pending_review 草稿，不写配置、数据或自动发布规则。

## 验证与边界

tests/query-gate.test.ts 实跑 adversarial YAML 全集、路径与扩展/动态查询拒绝、CTE 作用域、合法 CTE/UNION/子查询对照、配置锁、外部读取硬拒绝、实际昂贵聚合超时与连接恢复、GC-005 混指标聚合、模板字面量注入、真实引擎来源回执和账本重开。输入 CSV 是四行人工合成数据。

AST 结构以 DuckDB 1.5.2 系列实测为准，未知节点或函数 fail closed；升级引擎须运行本对抗集。超时是执行成本护栏，并非精确的扫描量计费；rows_scanned 仍为估算。反馈目前不持久化。配置文件由本地操作者维护，其审核授权流程不在本 ADR 范围内。
