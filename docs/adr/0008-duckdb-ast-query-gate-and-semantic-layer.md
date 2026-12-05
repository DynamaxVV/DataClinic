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

## Round 1 安全复核修正

CTE 现在按定义顺序校验：当前定义名称在自身定义中不可见，校验后才向后续定义和主查询开放。递归 CTE 的名称仅在递归分支可见，基例及内部 CTE 定义不得借此访问同名物理表。对抗数据库实际包含私有原表，拒绝断言还要求发生在执行之前，避免将缺表错误误当作安全拦截。

窗口聚合与普通函数采用相同的函数及 schema/catalog 白名单。原生 CAST 的 OPERATOR_CAST / TYPE 节点经本机实测后纳入白名单，类型仅接受列出的内置标量类型。

混指标检查仅约束涉及 clean_verified_view 的查询作用域。维度列比较忽略大小写，WHERE 的 OR 分支必须全部约束到同一个值；按维度 GROUP BY 时可查询多种指标。审计和隔离摘要的聚合及派生查询不受该指标配置误伤，标量子查询的聚合也在其自身 SELECT 中检查。

配置解析对完整 JSON、内联 JSON 和 YAML 映射均拒绝重复键，JSON 转义后的同名键同样拒绝；支持中文 YAML 键。指标及模板查询仅查自身属性；调用过滤与固定维度值冲突时显式拒绝。

schema、隔离摘要和自由查询共享连接队列。超时计时器不保持进程存活，每个引擎操作前检查截止标记，防止两次 await 之间的中断落空后继续执行。SQL 中的 NUL 字节在解析前拒绝。元信息工具以 verified 来源记录，并单独按工具汇总，不宣称替代原始 CSV 所节省的 Token。

## Round 2 窗口语义边界

普通聚合可通过 WHERE 单指标约束或完整 GROUP BY 维度保护；窗口计算发生在分组之后，不能沿用 GROUP BY 作为保护条件。每个窗口必须自身按全部必填维度 PARTITION BY，或由 WHERE 将输入约束为单指标。多个窗口逐个检查，防止一个合法分区为另一个跨组窗口背书。

启用混指标配置时，clean_verified_view 的 BASE_TABLE 列别名列表也被视为未支持的列血缘变换并拒绝。所有 WINDOW 类节点禁止 catalog/schema 限定；NULL_LITERAL 不作为有效维度值；配置 filters 非空时必须为非数组对象。这些边界均由真实 DuckDB 正反例覆盖。
