# Demo 2: 规则飞轮（实调国产 LLM 提炼 + 离线跨分片复诊）实测结果

- 复现命令：`source /Volumes/E/cache-env.sh && npx tsx demos/rule-flywheel/run.ts`
- 实测时间：`2026-12-05T08:02:15.845Z`
- 提炼模型：`auto/deepseek-v4.1-flash`（经 Magpie 本地网关，`redacted` 模式下仅传输脱敏列画像与人工中文业务理由，PII 列已屏蔽、零完整业务行）

## Track 1：Local Studio 驳回提炼 → 真快照回测 → 能力令牌生效 → 重编译验真

- 数据集：`数据集-民生-浙江省中外合作办学项目信息表.csv`（175 行）
- 目标案卷与病灶：`case-004-nonai-sentinel-外方英文名称` / `nonai-sentinel-外方英文名称`（列 `外方英文名称`，初始命中 **149** 行）
- 人工中文驳回理由（无任何英文规则名或字段提示）：「无」在「外方英文名称」列表示该项目没有单独对应的外方信息，是合法业务值而非缺失值，请保留原值不要转为空
- 实时提炼结果：`source=llm`，耗时 **2763 ms**，生成封闭规则 `rule-sentinel-override-mxa4jkxw`（类型 `sentinel_override`）
- 真快照 + `golden_regression.jsonl` 回测：`passed=1, failed=0, contradictions=0`
- 生命周期流转：`draft -> backtested -> canary -> enforced`（经一次性 `enforce_rule` 能力令牌签发核销）
- Studio 重编译 + 独立验真（`verifyGateSafe --receipt`）：`ok=true`，通过全部 **6** 项检查
- 生效前后病灶对比：**12 → 11**（目标伪空值误报已消除：**true**）
- 出域审计 `distill_outbound_payload.json`：SHA-256=`a756b25bc0e43acda10ba396eca5e4df746c78ad9adf4c8f0c9c334677a84480`，大小 34823 bytes，`zeroRawRowsAsserted=true`，手机号/身份证泄露=**0/0**（注：出域载荷仅含脱敏列元数据、非 PII 高频值与人工理由，不含完整业务行）

## Track 2：分片 01 真实 Studio 治理提炼 → 拔网线离线复诊分片 02（零 LLM Token）

- 训练分片：`数据集-招投标-公共资源交易工程招投标合同信息-01.csv`（50,000 行）｜真实案卷：`case-003-nonai-sentinel-质量要求`
- 复诊分片：`数据集-招投标-公共资源交易工程招投标合同信息-02.csv`（50,000 行）
- 人工中文驳回理由（无任何英文规则名或字段提示）：「无」在招投标合同表的「质量要求」列中表示合同未额外约定特殊质量条款，是合法业务取值而非缺失占位符，请保留原值不要转为空
- 分片 01 Studio 实时提炼与治理：`source=llm`，耗时 **2057 ms**，规则 `rule-sentinel-override-mxa4jr9a`（`sentinel_override`），真快照 + `golden_regression.jsonl` 回测 `passed=1, failed=0, contradictions=0`，经一次性 `enforce_rule` 能力令牌晋升至 `enforced`

| 指标项 | 分片 02（无规则离线扫描） | 分片 02（加载分片 01 规则离线复诊） |
| :--- | ---: | ---: |
| 模式 / 网络调用 / LLM Token | `offline` / 0 / 0 | `offline` / 0 / **0** |
| 病灶总数 | 5 | **4** |
| 「质量要求」伪空值误报行数 | 2,817 | **0**（已消除：`nonai-sentinel-质量要求`） |
| 离线扫描耗时 | 1664 ms | **1611 ms** |
