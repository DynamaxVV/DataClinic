# ADR 0007：统一契约与引擎门面

- 状态：已采纳（S0）
- 日期：2026-12-04

CLI 与 MCP 原先各自定义参数和错误，无法用同一边界测试检查。现在 `src/contracts/` 使用已安装的 `typebox` 定义命令、信封、11 个错误码、身份权限、案卷与迁移白名单、五类修复算子和守恒承诺、五类规则、隐私检测及回放载荷。`contracts:gen` 从这些 Schema 生成文档，`contracts:check` 检查漂移。

`DataClinicEngine.execute(command, principal)` 先校验输入与出口权限，再检查高风险能力，最后调用注册 handler。CLI 固定为 `human-operator`，MCP 固定为 `downstream-agent`。请求中不能传 principal。MCP 保留四个旧工具名，另提供只读证据工具名；`inspect_gate_schema` 使用独立的无参数契约，`get_case_evidence` 要求 caseId，预留案卷、版本与证据输出；真实证据读取等待存储模块接入，当前返回 ILLEGAL_TRANSITION。扫描 Agent 只允许 query 和 submit_finding，其发现提交 handler 待后续阶段安装。

成功与拒绝都返回 Envelope 并追加 SHA-256 链，链只保存请求摘要，不保存请求原文。CLI 写 `runs/engine_audit.jsonl`，MCP 默认写计量账本目录下的同名文件，也可显式指定 auditPath，以支持只读容器挂载；注册执行器也可选择内存审计供嵌入。一个审计文件由一个引擎会话持有，不提供跨进程写锁。打开已有链时重算并校验。文件写入失败直接失败，不返回无审计的成功响应。

`CapabilityAuthority` 只允许 human-operator 签发 `DC1.<payload>.<hmac>`；令牌绑定 purpose、caseId、sourceSha256、caseVersion、exp、jti，常量时间比对 HMAC，消费后记录 jti。恢复已有链时恢复消费集合。签发权是受信任出口的进程内 API，不向 MCP 暴露。密钥默认仅在会话中保留。规则强制提交与升级强制执行要求对应 purpose，隐私 allow_expose 要求独立 purpose。force 与 enforced 的组合直接拒绝，必须先强制提交到 canary，再用另一枚 enforce_rule 令牌升级。

旧 ingest 三文件搬到 `src/ingest/`，旧路径 re-export，SQL worker 仍从新位置按原方式启动。旧 CLI diagnose/gate/bench/mcp 参数保留，diagnose/gate 通过门面调用现有实现；新增 `execute '<Command JSON>'` 返回 JSON 信封。旧 gate 适配器生成源哈希及过渡版运行标识，不能视作 S2 的落盘乐观锁。新 compile 契约要求源哈希和案卷版本，并核对输入文件哈希；持久化版本校验、完整新状态机、残差证明、规则执行、独立验真、回放生成均未在 S0 安装。未安装 handler 返回 ILLEGAL_TRANSITION，不伪造成功。

MCP 仍使用现有 SQL 防护；S0 不修复或宣称替代词法扫描器的已知限制，AST 闸门由 S1 负责。契约测试覆盖输入拒绝、跨身份越权、令牌过期/篡改/错绑定/重放、拒绝审计、展示字段不改变 caseVersion，以及 CLI/MCP 相同非法查询的错误码一致性。

规则契约按 DESIGN.md 的五类原语收口：sentinel_override、numeric_guard、column_privacy_policy、conflict_routing_policy、metric_mix_guard。隐私假名后缀统一为小写 Base32。非 JSON 入参统一拒绝并以安全摘要入链，非法命令名只记录 invalid；截断或非 JSON 审计行统一报告 CHAIN_BROKEN。CLI 在分流 MCP、bench 和无效命令后才创建运行审计目录，并支持选项在输入路径前；execute 的空输入及非法 JSON 同样返回拒绝信封。
