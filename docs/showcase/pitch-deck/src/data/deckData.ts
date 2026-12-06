export type HighlightTone = 'none' | 'info' | 'danger' | 'ok' | 'warn';

export interface CodeLineDef {
  text: string;
  hl?: HighlightTone;
}

export interface StepDef {
  id: string;
  title: string;
  description: string;
  codeTitle: string;
  codeBadge: string;
  codeBadgeTone: 'danger' | 'ok' | 'warn' | 'info' | 'neutral';
  codeLines: CodeLineDef[];
  qaTags?: string[];
}

export interface SceneDef {
  id: string;
  index: number;
  shortLabel: string;
  title: string;
  subtitle: string;
  steps: StepDef[];
}

export const SCENES: SceneDef[] = [
  {
    id: 'failure',
    index: 1,
    shortLabel: '翻车现场',
    title: '裸表直喂 AI：零报错，却静默混口径放大并泄隐私',
    subtitle: '真实业务与开放表进模型前，缺的是确定性体检台与保险丝',
    steps: [
      {
        id: '1.1',
        title: '真实业务表藏着隐式口径混写与自由文本隐私',
        description:
          '以《第三产业行业分布信息》（10,599 行）为例：同一数值列混放累计户数与 5,286 行同比增幅%；《医疗器械备案》住所列则混入有效身份证号。',
        codeTitle: '原始输入样本 · 只读巡检',
        codeBadge: 'RAW CSV',
        codeBadgeTone: 'neutral',
        codeLines: [
          { text: '-- 第三产业行业分布信息.csv (10,599 行)' },
          { text: '同列混放: 累计户数(绝对值) + 同比增幅(%) 共 5,286 行', hl: 'warn' },
          { text: '-- 第二类医疗器械经营备案.csv' },
          { text: '自由文本住所列检出有效校验位身份证号与联系人电话', hl: 'danger' },
        ],
        qaTags: ['混指标', '第三产业', '脏数据'],
      },
      {
        id: '1.2',
        title: '裸 SQL 混口径放大十几倍，直喂 16 行样本亦算错 14.9%',
        description:
          '无闸门时，AI 直接执行 SELECT SUM(数值) 语法完全通过，但把多期累计与同比百分比混加导致口径放大十几倍（16 行原表直喂模型亦将 751,716 算成 863,818）；《上市企业科技投入》中 81.8%（4,962 行）也存在裸 SQL 静默算错的跨列矛盾。',
        codeTitle: '无闸门 AI 自动生成的查询',
        codeBadge: '0 报错 · 静默算错',
        codeBadgeTone: 'danger',
        codeLines: [
          { text: 'SELECT 行业门类, SUM(指标数值) AS 总计', hl: 'danger' },
          { text: 'FROM 第三产业行业分布信息' },
          { text: 'GROUP BY 行业门类;  -- 未按「统计类型」拆口径', hl: 'danger' },
          { text: '-- 另案实测: 《上市企业》4,962/6,067 行(81.8%) 跨列矛盾，最高 217,348%', hl: 'warn' },
        ],
        qaTags: ['算错十几倍', '上市企业', '81.8%', 'SQL 零报错'],
      },
      {
        id: '1.3',
        title: '整表上云触发隐私出域，DataClinic 挡在表格与 AI 之间',
        description:
          '直接把原表发给外部模型会把敏感字段一起带出域。DataClinic 作为本地可信数据闸门，先在本机完成只读体检、四层脱敏与守恒编译，再通过只读受控 MCP 对外供数。',
        codeTitle: 'DataClinic 本地闸门定位',
        codeBadge: 'LOCAL GATE',
        codeBadgeTone: 'info',
        codeLines: [
          { text: '原始表格(只读) ──▶ [ 本地体检台 + 四层脱敏 + 封闭算子 ]', hl: 'info' },
          { text: '                 ──▶ verified_gate.duckdb (哈希链 + 敏感列剥离)', hl: 'ok' },
          { text: '                 ──▶ AST 五道关只读 MCP ──▶ 下游 AI Agent', hl: 'ok' },
          { text: '-- 默认 --mode offline 物理零出网，原始数据不离本机' },
        ],
        qaTags: ['定位', '隐私出域', '数据闸门'],
      },
    ],
  },
  {
    id: 'triage',
    index: 2,
    shortLabel: '体检与脱敏',
    title: '本地体检、四层隐私与「不猜真值」二八分工',
    subtitle: '确定性铁律自动处理，业务灰区与冲突强拦截交人工',
    steps: [
      {
        id: '2.1',
        title: '无歧义结构问题走 5 类封闭算子 SAVEPOINT 守恒试算',
        description:
          '对《拱墅区城管局停车场基本信息》（2,479 行），全伪空列、完全重复行与纯整型 .0 漂移由确定性探针直接命中，在内存 SQLite SAVEPOINT 中试算并核验行守恒。',
        codeTitle: 'src/dsl · SAVEPOINT 封闭算子沙盒试算',
        codeBadge: 'SAVEPOINT OK',
        codeBadgeTone: 'ok',
        codeLines: [
          { text: 'ops: [DropRedundantColumns, NormalizeColumnFormat, DeduplicateExactRows]', hl: 'ok' },
          { text: 'conservation: raw(2479) == clean + quarantined + deduplicated', hl: 'ok' },
          { text: 'invariant: 真小数列自动豁免 .0 归一，杜绝破坏合法坐标精度' },
          { text: 'source_csv: READ_ONLY (源表一字不改)' },
        ],
        qaTags: ['封闭算子', '停车场', 'SAVEPOINT', '行守恒'],
      },
      {
        id: '2.2',
        title: '6 个经纬度列大面积零占位：硬拦 AWAITING_HUMAN 不猜真值',
        description:
          '高德经度坐标等 6 个坐标列各有 2,041–2,453 行字面量 0 占位。DataClinic 严禁替用户猜值补数或覆盖冲突，强制路由至高危待裁（AWAITING_HUMAN）或物理隔离表。',
        codeTitle: 'src/cases · 状态机高危拦截',
        codeBadge: 'AWAITING_HUMAN',
        codeBadgeTone: 'warn',
        codeLines: [
          { text: 'probe: nonai-zero-sentinel -> 高德经度坐标 (2,041~2,453 行字面量 0)', hl: 'warn' },
          { text: 'routingGate: "hold_for_human"  # 禁止自动批准或猜值覆盖', hl: 'warn' },
          { text: 'tie_policy: ambiguous_tie -> QuarantineRows(quarantine_conflicts)' },
          { text: 'human_actions: [A 批准] [Q 隔离] [R 驳回沉淀规则]' },
        ],
        qaTags: ['不猜真值', '经纬度', 'AWAITING_HUMAN', '冲突隔离'],
      },
      {
        id: '2.3',
        title: '四层隐私检测 + 37MB 离线 CPU 模型，出域留档 0 泄漏',
        description:
          '列级校验位、上下文消歧、<8B 传染追踪与 37MB 本地 ONNX NER（专利阴性对照抽样 1,200 格 0 误杀）层层把关。--mode redacted 全量落盘 outbound_payload.json，实测泄漏 0 / 0。',
        codeTitle: 'src/privacy · 四层脱敏与 Fail-Closed 出域闸门',
        codeBadge: 'PII 泄漏 0 / 0',
        codeBadgeTone: 'ok',
        codeLines: [
          { text: 'L1 强校验位(Mod-11/Luhn) -> L2 上下文消歧 -> L3 <8B 已知值追踪', hl: 'info' },
          { text: 'L4 本地 CPU ONNX NER (37MB, 专利阴性抽样 1,200格/2,000行 0 误杀)', hl: 'ok' },
          { text: 'gate_mode: --mode offline (零网) | local-llm (内网) | redacted (HMAC假名)' },
          { text: 'audit: outbound_payload.json SHA-256 上链 · 手机/身份证泄漏 0 / 0', hl: 'ok' },
        ],
        qaTags: ['隐私脱敏', '37MB', 'ONNX', 'outbound_payload', '0误杀'],
      },
    ],
  },
  {
    id: 'ast-mcp',
    index: 3,
    shortLabel: 'AST 红绿盾',
    title: 'AST 五道关 + 语义护栏：带红绿灯的 AI 保险锁',
    subtitle: '把下游 AI 锁死在脱敏洁净视图内，越权与混指标 0 穿透',
    steps: [
      {
        id: '3.1',
        title: '编译单文件 verified_gate.duckdb，物理剥离敏感列',
        description:
          '所有治理与裁决落地为单文件只读 DuckDB 容器：clean_verified_view 使用 DuckDB 原生 SELECT * EXCLUDE 物理剥离敏感与冗余列，并与原始备份和冲突隔离表彻底分表。',
        codeTitle: 'verified_gate.duckdb · 四大契约对象',
        codeBadge: 'READ_ONLY LOCKED',
        codeBadgeTone: 'info',
        codeLines: [
          { text: 'PRAGMA enable_external_access = false;  -- 锁死宿主机文件读取', hl: 'info' },
          { text: 'PRAGMA lock_configuration = true;       -- 禁止运行时篡改配置', hl: 'info' },
          { text: 'CREATE VIEW clean_verified_view AS', hl: 'ok' },
          { text: '  SELECT * EXCLUDE (身份证号, 手机号, _cdc_op) FROM ...;' },
        ],
        qaTags: ['DuckDB', 'EXCLUDE', '只读容器'],
      },
      {
        id: '3.2',
        title: '红盾拦截：越权查原表、read_csv 穿透、未分组 SUM 全部拦死',
        description:
          '下游 AI 发出的每条 SQL 先过 DuckDB 原生 extractStatements / json_serialize_sql AST 五道关与 clinic.semantic.yaml 混指标护栏，54 条正反 SQL 用例 100% 按预期判定（35 条拦截、19 条放行）。',
        codeTitle: 'AST 五道关 + 语义护栏实时拦截',
        codeBadge: 'QUERY_REJECTED',
        codeBadgeTone: 'danger',
        codeLines: [
          { text: '✕ SELECT * FROM raw_immutable_snapshot       -> 表白名单拦截', hl: 'danger' },
          { text: "✕ SELECT * FROM read_csv('/etc/passwd')      -> 外部函数/读盘拦截", hl: 'danger' },
          { text: '✕ SELECT SUM(指标数值) FROM clean_verified_view -> 混指标护栏拦截', hl: 'danger' },
          { text: 'audit: 全部被拒请求写入哈希审计链，且不落敏感原文' },
        ],
        qaTags: ['红盾', 'QUERY_REJECTED', 'read_csv', '54条用例'],
      },
      {
        id: '3.3',
        title: '绿盾放行：7ms 精确返回，单次估算省 349,141 Token',
        description:
          'AI 改发带 GROUP BY 统计类型 的合规只读查询，通过 AST 与语义检查后 7 ms 返回洁净聚合结果，硬截断 ≤ 50 行，并同步出具带 provenance 分档与估算节省 Token 的计量回执。',
        codeTitle: '合规 MCP 放行与计量回执',
        codeBadge: '7 ms · 估省 349,141 Token',
        codeBadgeTone: 'ok',
        codeLines: [
          { text: '✓ SELECT 统计类型, ROUND(SUM(指标数值), 2) FROM clean_verified_view', hl: 'ok' },
          { text: '  GROUP BY 统计类型 LIMIT 50;', hl: 'ok' },
          { text: 'metering: { elapsed_ms: 7, est_saved_tokens: 349141, max_rows: 50 }', hl: 'info' },
          { text: 'config: 3 行 mcp.json 即插即用接入主流 AI 客户端' },
        ],
        qaTags: ['绿盾', '7ms', 'Token', 'MCP'],
      },
    ],
  },
  {
    id: 'flywheel',
    index: 4,
    shortLabel: '规则飞轮',
    title: '错题本规则飞轮：一句中文定规矩，拔网线 0 成本防复发',
    subtitle: 'AI 只做中文到封闭声明式规则的转译，绝不生成任意可执行代码',
    steps: [
      {
        id: '4.1',
        title: '真实业务灰区：「无」在合同质量要求列不是缺失值',
        description:
          '在《招投标合同》分片 01 中，质量要求列的「无」代表未约定额外条款。审核员点击驳回，用一句大白话写明业务口径，触发规则提炼流程。',
        codeTitle: '审核员中文驳回理由（零原始行出域）',
        codeBadge: 'HUMAN REJECT',
        codeBadgeTone: 'warn',
        codeLines: [
          { text: 'column: "质量要求"  |  suspect_value: "无" (2,817 行)' },
          { text: 'decision: REJECT_AUTO_NULL', hl: 'warn' },
          { text: 'reason: "‘无’在合同质量要求列代表未约定特殊条款，并非缺失值"', hl: 'info' },
          { text: 'privacy: 提炼请求仅传列名与理由摘要，0 原始业务行出域' },
        ],
        qaTags: ['招投标', '灰区', '无', '人工驳回'],
      },
      {
        id: '4.2',
        title: '编译进 5 类封闭声明式规则 + 回归账本 0 矛盾回测',
        description:
          '模型仅输出受 TypeBox 严格校验的 sentinel_override 草案，绝不输出 Python/SQL。引擎在当前快照与 golden_regression.jsonl 回归账本跑回测，确认 0 矛盾后凭一次性 DC1.* 令牌晋升。',
        codeTitle: 'clinic.rules.json · 封闭规则与回测门禁',
        codeBadge: 'BACKTEST 0 矛盾',
        codeBadgeTone: 'info',
        codeLines: [
          { text: 'kind: "sentinel_override"   # 仅限 5 类封闭规则，物理杜绝任意代码', hl: 'info' },
          { text: 'target: { column: "质量要求", literal: "无", action: "keep_valid" }' },
          { text: 'lifecycle: draft -> backtested (0 regressions) -> canary -> enforced', hl: 'ok' },
          { text: 'auth: 一次性能力令牌 DC1.<payload>.<hmac> + caseVersion 乐观锁' },
        ],
        qaTags: ['5类规则', 'sentinel_override', '回测', '能力令牌'],
      },
      {
        id: '4.3',
        title: '新批次 50,000 行同构分片拔网线复诊：1.6 秒离线诊断消除 2,817 行误报',
        description:
          '同构分片 02（50,000 行合同表）接入后，开启 --mode offline 本地复诊诊断：0 网络、0 Token、约 1.6 秒自动命中已生效规则，2,817 行历史同类误报直接归零。',
        codeTitle: '离线复诊诊断实测 · 招投标分片 01 -> 02',
        codeBadge: 'OFFLINE · 0 TOKEN · 1.6s 诊断',
        codeBadgeTone: 'ok',
        codeLines: [
          { text: '$ npm run diagnose -- 分片02_50000行.csv --mode offline --rules clinic.rules.json', hl: 'info' },
          { text: 'network_calls: 0  |  llm_tokens: 0  |  diagnose_elapsed: 1.6s', hl: 'ok' },
          { text: 'false_positives: 2,817 -> 0  (精准绑定同机构同构分片/周期表)', hl: 'ok' },
          { text: 'boundary: 不夸大跨企业零成本复用，聚焦同机构周期表与同构分片' },
        ],
        qaTags: ['拔网线', '50000行', '2817', '1.6秒', '离线复诊'],
      },
    ],
  },
  {
    id: 'verify',
    index: 5,
    shortLabel: '防篡改验真',
    title: '对账封条与独立验真：偷改 1 格，当场炸红',
    subtitle: '物理零共享验真器校验三表流式哈希、四元组行守恒与断网自验',
    steps: [
      {
        id: '5.1',
        title: '流式表内容哈希上链，141 张去重真实表 10 项独立验真全绿',
        description:
          '编译器将三张核心表流式内容 SHA-256、视图 DDL 与行守恒四元组锚入 audit_lineage_log，并签发 gate_receipt.json。零共享代码的 npm run verify 10 项全绿通过（且 deliver 导出前置强制验真）。',
        codeTitle: 'npm run verify · 独立物理隔离验真',
        codeBadge: '10 / 10 PASS',
        codeBadgeTone: 'ok',
        codeLines: [
          { text: '✓ source_sha256 & gate_receipt 哈希链对账通过', hl: 'ok' },
          { text: '✓ raw(2479) == clean(2455) + quarantined(0) + deduplicated(24)  # 停车场守恒快照', hl: 'ok' },
          { text: '✓ 三表流式内容 SHA-256 与 audit_lineage_log 全链连续一致', hl: 'ok' },
          { text: 'baseline: 267/267 单测 · 54 条正反 SQL (35拦19放) · 141 张真实表全绿' },
        ],
        qaTags: ['141张表', '267单测', '四元组守恒', '独立验真'],
      },
      {
        id: '5.2',
        title: '破坏测试：偷偷改大库内 1 个单元格，全链立刻炸红 CHAIN_BROKEN',
        description:
          '模拟绕过闸门偷偷修改副本库中的 1 个数值单元格（+1），再次执行 npm run verify，内容哈希与链头当场失配，终端立刻报错 CHAIN_BROKEN 抓现行。',
        codeTitle: '现场破坏测试 · 篡改 1 格即刻暴露',
        codeBadge: 'CHAIN_BROKEN',
        codeBadgeTone: 'danger',
        codeLines: [
          { text: 'tamper: UPDATE snapshot SET 泊位数 = 泊位数 + 1 WHERE rowid = 2;', hl: 'warn' },
          { text: '✗ expected table_sha256: 9f4c...a81e  !=  actual: 3b02...d94c', hl: 'danger' },
          { text: '✗ ERROR [CHAIN_BROKEN]: audit_lineage_log 哈希链断裂 (entry #4)', hl: 'danger' },
          { text: 'result: exit code 1 (拒绝签发可信放行结论)' },
        ],
        qaTags: ['CHAIN_BROKEN', '篡改测试', '防篡改'],
      },
      {
        id: '5.3',
        title: '对外交付零外链单文件 replay.html：拔网线双击一键自验',
        description:
          '含原表的 .duckdb 留在可信本机，跨主体审计交付仅输出无原始明文行的 gate_receipt.json 与零外链 replay.html，内置纯 JS SHA-256 断网双击即可重算整条哈希链。',
        codeTitle: '零外链离线交付 · 审计方独立复验',
        codeBadge: 'OFFLINE VERIFIED',
        codeBadgeTone: 'ok',
        codeLines: [
          { text: 'deliverables: [replay.html (零外链单文件), gate_receipt.json]', hl: 'ok' },
          { text: 'isolation: raw_immutable_snapshot 不随对外凭证流出客户本机', hl: 'info' },
          { text: 'verify_cmd: npm run verify:export -- replay.html (零 DuckDB 依赖)' },
          { text: 'browser: WebCrypto + FIPS 180-4 纯 JS SHA-256 双兜底断网重算', hl: 'ok' },
        ],
        qaTags: ['replay.html', '离线自验', '交付物'],
      },
    ],
  },
  {
    id: 'opc-close',
    index: 6,
    shortLabel: '边界与路径',
    title: '三条诚实边界与一人 OPC 两步走现实路径',
    subtitle: '不画虚饼、不代客托管原表，先本地进场造血再封装买断软件',
    steps: [
      {
        id: '6.1',
        title: '三条工程与合规硬底线，台上如实交代不夸大',
        description:
          '明确划清能力与责任边界：不替人猜真值、不替代官方发证测评，同时主动坦诚当前本地哈希链与全表 NER 的两项技术边界及赛后首周补齐项。',
        codeTitle: '合规与技术边界声明',
        codeBadge: 'HONEST BOUNDARIES',
        codeBadgeTone: 'info',
        codeLines: [
          { text: '1. 不猜业务真值: 实体冲突与打平候选一律隔离或人工裁决', hl: 'info' },
          { text: '2. 不替官方发证: data_health_index 仅本地排障，严守所商分离、不卖数据' },
          { text: '3. 哈希链边界: 防事后单点篡改，赛后第 1 周补外部时间戳锚定防重算整库', hl: 'warn' },
          { text: '4. 全表 NER 边界: 全表跑确定性规则，自由文本裸人名配抽样提示与强制排除兜底' },
        ],
        qaTags: ['诚实边界', '外部时间戳', '所商分离', 'data_health_index'],
      },
      {
        id: '6.2',
        title: '一人 OPC 两步走：开源建信任 → 国内迷你 FDE → 出海买断 Pro',
        description:
          '免费开源底座解决隐私工具信任门槛；第一步在国内以数据 0 离机的 2–4 天「迷你 FDE」配置交付拿现金流；第二步封装零命令行桌面买断版推向欧美强合规市场，设 90 天止损线。',
        codeTitle: 'OPC 演进路线与 90 天验证协议',
        codeBadge: '90-DAY PROTOCOL',
        codeBadgeTone: 'ok',
        codeLines: [
          { text: '底座 (Day 0): CLI + 四层隐私链(含 37MB ONNX) + AST MCP 永久开源免费', hl: 'ok' },
          { text: 'Phase 1 (M1-3): 国内「迷你 FDE」进客户本机 2-4 天交付，数据 0 离机先造血', hl: 'info' },
          { text: 'Phase 2 (M3-12): 欧美 Local-First 桌面买断 Pro ($49-$149)，破单人天花板', hl: 'ok' },
          { text: 'Stop-Loss: 90 天跑不出付费单与海外买断意向即止损，保留为开源公共物品', hl: 'warn' },
        ],
        qaTags: ['OPC', '迷你FDE', '出海买断', '90天止损'],
      },
      {
        id: '6.3',
        title: '49 号 · 雾之湖湖畔工坊｜DataClinic：现场欢迎随时免费体检',
        description:
          '同步提交基于 23,897 条目录与 47 套公开原表实测的《公共数据质量改进建议》。如果现场团队有脏表算错或脱敏痛点，欢迎找 49 号「雾之湖湖畔工坊」DataClinic 现场带表免费体检。',
        codeTitle: '路演收口与现场核验总览',
        codeBadge: '49 号 · 雾之湖湖畔工坊',
        codeBadgeTone: 'ok',
        codeLines: [
          { text: 'team: 49 号 · 雾之湖湖畔工坊｜DataClinic (赛道三: AI 基础设施与可信数据)', hl: 'ok' },
          { text: 'verified: 267/267 单测基线 · 54 条正反 SQL (35拦19放) · 141 张真实表独立验真全绿', hl: 'info' },
          { text: 'bonus: 同步提交《公共数据开放可用性与 AI 适配质量改进建议》' },
          { text: 'cta: 欢迎评委提问，也欢迎现场各队带表来免费跑一次本地体检' },
        ],
        qaTags: ['49号', '雾之湖湖畔工坊', '收口', '公共数据建议'],
      },
    ],
  },
];

export interface PdfFrameSpec {
  sceneIdx: number;
  stepIdx: number;
  label: string;
}

/** Curated 10-page submission PDF capturing every key visual climax without empty frames */
export const PDF_EXPORT_FRAMES: PdfFrameSpec[] = [
  { sceneIdx: 0, stepIdx: 1, label: '01-裸表直喂AI静默算错' },
  { sceneIdx: 0, stepIdx: 2, label: '02-隐私出域与DataClinic定位' },
  { sceneIdx: 1, stepIdx: 1, label: '03-不猜真值AWAITING_HUMAN拦截' },
  { sceneIdx: 1, stepIdx: 2, label: '04-四层隐私链与37MB离线模型' },
  { sceneIdx: 2, stepIdx: 1, label: '05-AST五道关红盾拦截' },
  { sceneIdx: 2, stepIdx: 2, label: '06-合规MCP绿盾7ms出数' },
  { sceneIdx: 3, stepIdx: 2, label: '07-错题本规则飞轮离线5万行复诊' },
  { sceneIdx: 4, stepIdx: 1, label: '08-改1格炸红CHAIN_BROKEN' },
  { sceneIdx: 4, stepIdx: 2, label: '09-零外链replay离线交付' },
  { sceneIdx: 5, stepIdx: 1, label: '10-诚实边界与OPC两步走' },
  { sceneIdx: 5, stepIdx: 2, label: '11-49号雾之湖湖畔工坊收口总览' },
];
