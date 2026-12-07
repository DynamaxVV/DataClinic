import React, { useState } from 'react';
import { DataClinicPaperLogo } from '../paper/PaperElements';

export interface SlideRenderProps {
  printMode: boolean;
}

/** P01: Clean Typographic Cover */
export const Slide01Cover: React.FC = () => (
  <div className="cover-center">
    <div className="cover-brand-row">
      <DataClinicPaperLogo size={64} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
        <span style={{ fontSize: '26px', fontWeight: 900, letterSpacing: '-0.02em' }}>
          DataClinic · 数诊
        </span>
        <span className="paper-tag teal" style={{ alignSelf: 'flex-start' }}>
          49 号 · 雾之湖湖畔工坊｜赛道三：AI 基础设施与可信数据
        </span>
      </div>
    </div>

    <div>
      <h1 className="cover-h1">
        挡在业务表格与 AI 之间的
        <br />
        <span style={{ color: 'var(--teal)' }}>本地安检门与保险丝</span>
      </h1>
      <p className="cover-lead" style={{ marginTop: '14px' }}>
        原始明文绝不离开客户本机：先离线完成体检、分级脱敏与确定性锁闸，
        再通过带红绿盾的受控只读接口让下游 AI 精准算对，支持断网独立验真。
      </p>
    </div>

    <div className="cover-pillars">
      <div className="paper-card card-col">
        <span className="paper-tag teal" style={{ alignSelf: 'flex-start' }}>01 · 确定性兜底</span>
        <div className="card-title">90%+ 规则本地确定拦截</div>
        <p className="card-desc">
          不把概率模型当安全底线；冲突只隔离、绝不替业务猜真值，原文件物理零改写。
        </p>
      </div>
      <div className="paper-card card-col">
        <span className="paper-tag violet" style={{ alignSelf: 'flex-start' }}>02 · 脱敏不打废</span>
        <div className="card-title">58 表 3 轮红队 0 高敏漏出</div>
        <p className="card-desc">
          可关联假名与局部掩码保留正常业务列 97.5%–100%，37 MB 纯离线模型 0 误杀专利。
        </p>
      </div>
      <div className="paper-card card-col">
        <span className="paper-tag red" style={{ alignSelf: 'flex-start' }}>03 · 可验可计量</span>
        <div className="card-title">红绿盾锁闸 + 零原行验真单</div>
        <p className="card-desc">
          合规查询 7 ms 穿透省 34.9 万 Token，偷改 1 格立刻抓现行，内置按次收费供数接口。
        </p>
      </div>
    </div>
  </div>
);

/** P02: Pain Points — 4 crisp evidence cards */
export const Slide02Pain: React.FC = () => {
  const cases = [
    {
      num: '2,562',
      unit: '行整列贴反',
      dataset: '《药品抽查》2,564 行',
      tag: '列级语义错位',
      aiSays: 'AI 跑查询 0 报错，直接把《中国药典》排成“头号不合格药源”。',
      reality: '「检品来源」与「检验依据」整列贴反，但单元格文字自身完全合法。',
    },
    {
      num: '102.68',
      unit: '元 / ㎡',
      dataset: '《统计指标》7,086 行',
      tag: '混量纲算术翻车',
      aiSays: 'AI 直接求均值，算出“杭州新房均价 102.68 元/㎡”的假结论。',
      reality: '数字不带 % 号，但属性列注明实为“定基指数”，物理单价与指数混同列。',
    },
    {
      num: '+14.9%',
      unit: '心算偏高',
      dataset: '《第三产业》10,599 行',
      tag: '同列混口径误叠',
      aiSays: '整表直接求和放大十几倍；只喂 16 行原文给模型仍错算成 863,818。',
      reality: '同列混排多期累计户数与 5,286 行同比 %，16 行真值应为 751,716。',
    },
    {
      num: '1,599',
      unit: '处隐式信息',
      dataset: '二次融合 / 长文本外喂',
      tag: '谁使用谁负责风险',
      aiSays: '结构化姓名列虽已打码，把地址与备注直接喂给外网模型仍会带出明文。',
      reality: '离线实扫 5 张长文本揪出 1,599 处人名与地址线索，须在使用方本机兜底。',
    },
  ];

  return (
    <div className="slide-grid-2x2">
      {cases.map((c) => (
        <div key={c.dataset} className="paper-card card-between" style={{ padding: '20px 24px' }}>
          <div className="card-head-row">
            <span className="paper-tag">{c.dataset}</span>
            <span className="paper-tag red">{c.tag}</span>
          </div>
          <div className="kpi-hero red">
            {c.num}
            <span className="kpi-unit">{c.unit}</span>
          </div>
          <div className="card-col" style={{ gap: '6px' }}>
            <p className="card-desc">
              <strong style={{ color: 'var(--ink)' }}>AI 表现：</strong>
              {c.aiSays}
            </p>
            <p className="card-desc">
              <strong style={{ color: 'var(--terracotta)' }}>真实坑点：</strong>
              {c.reality}
            </p>
          </div>
        </div>
      ))}
    </div>
  );
};

/** P03: AI Necessity, Cuts & Anti-Scaffold Boundary */
export const Slide03AiBoundary: React.FC = () => (
  <div className="slide-stack" style={{ gap: '16px' }}>
    <div className="slide-grid-2-asym">
      <div className="paper-card card-between" style={{ padding: '20px 24px' }}>
        <div className="card-col" style={{ gap: '10px' }}>
          <div className="card-head-row">
            <span className="paper-tag red">真 AI 价值：规则必漏的语义隐疾</span>
            <span className="paper-tag">《上市企业科技投入》6,067 行</span>
          </div>
          <div className="kpi-hero red">
            81.8%
            <span className="kpi-unit">（4,962 行跨列矛盾）</span>
          </div>
          <p className="card-desc">
            三列全为合法非负整数，固定规则只能找到 1 个全空列。受限单 Agent 读脱敏画像写出只读查询，一眼揪出算术悖论：
          </p>
          <div className="tier-row" style={{ padding: '9px 12px' }}>
            <span style={{ fontSize: '13.5px', fontWeight: 700 }}>有效发明专利 = 0 却写着非零占比</span>
            <span className="paper-tag red">4,500 行（74.2%）· 最高 217,348%</span>
          </div>
          <div className="tier-row" style={{ padding: '9px 12px' }}>
            <span style={{ fontSize: '13.5px', fontWeight: 700 }}>命中行数 100% 由本地数据库回算</span>
            <span className="paper-tag">0 行假设自动拒收 · 全交人工裁决</span>
          </div>
        </div>

        <div style={{ borderTop: '1px solid var(--line)', paddingTop: '10px', fontSize: '13.5px', fontWeight: 800, color: 'var(--ink-2)' }}>
          第二处必要 AI：把人话驳回理由转译为封闭规则（学一次，后续 0 Token 跑）
        </div>
      </div>

      <div className="paper-card teal card-between" style={{ padding: '20px 24px' }}>
        <div className="card-col" style={{ gap: '11px' }}>
          <span className="paper-tag solid-teal" style={{ alignSelf: 'flex-start' }}>为什么强模型拆不掉，还要做减法？</span>

          <div className="tier-row" style={{ padding: '10px 12px' }}>
            <div style={{ display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
              <span className="step-badge red">砍</span>
              <div>
                <div style={{ fontSize: '15.5px', fontWeight: 850 }}>主动砍掉多 Agent 自由辩论</div>
                <div style={{ fontSize: '13.5px', color: 'var(--ink-2)', marginTop: '2px', lineHeight: 1.48 }}>
                  v0.2 实测耗掉 <strong>124 万输入 Token</strong> 召回率反而从 53.3% 跌回 33.3%，直接裁剪并留单 Agent + 确定性引擎。
                </div>
              </div>
            </div>
          </div>

          <div className="tier-row" style={{ padding: '10px 12px' }}>
            <div style={{ display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
              <span className="step-badge teal">守</span>
              <div>
                <div style={{ fontSize: '15.5px', fontWeight: 850 }}>模型再强，也不能既改表又签字</div>
                <div style={{ fontSize: '13.5px', color: 'var(--ink-2)', marginTop: '2px', lineHeight: 1.48 }}>
                  教 AI 干活的脚手架会被模型能力吸收，但面向客户与审计的<strong>确定性验货账本与责任边界</strong>永远不会被拆。
                </div>
              </div>
            </div>
          </div>

          <div className="tier-row" style={{ padding: '10px 12px' }}>
            <div style={{ display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
              <span className="step-badge amber">隔</span>
              <div>
                <div style={{ fontSize: '15.5px', fontWeight: 850 }}>打架冲突物理隔离，绝不猜真值</div>
                <div style={{ fontSize: '13.5px', color: 'var(--ink-2)', marginTop: '2px', lineHeight: 1.48 }}>
                  《拱墅停车场》2,041 行零占位坐标、《生态失信×修复》41 对双向状态矛盾一律隔离待裁。
                </div>
              </div>
            </div>
          </div>
        </div>

        <div style={{ borderTop: '1px solid var(--teal-line)', paddingTop: '10px', fontSize: '13.5px', fontWeight: 800, color: 'var(--teal)' }}>
          原表 100% 只读 · 自动识别伪装后缀与 GB18030 乱码 · 5 类封闭算子守恒试算
        </div>
      </div>
    </div>

    <div className="paper-card muted" style={{ padding: '13px 22px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '16px' }}>
      <div style={{ fontSize: '15.5px', fontWeight: 800, color: 'var(--ink)' }}>
        90/10 分流铁律：90%+ 明确病灶由确定性代码零误杀拦截，&lt;10% 语义长尾交给受限 AI 写查询与编规则
      </div>
      <span className="paper-tag teal">绝不允许模型直改原表或吐任意脚本</span>
    </div>
  </div>
);

/** P04: Privacy & Usability Balance (58 Tables x 3 Red-Team Rounds) */
export const Slide04PrivacyUsability: React.FC = () => (
  <div className="slide-grid-2-asym">
    <div className="paper-card teal card-between" style={{ padding: '20px 24px' }}>
      <div className="card-col" style={{ gap: '12px' }}>
        <div className="card-head-row">
          <span className="paper-tag solid-teal">58 表 × 3 轮实弹红队压测</span>
          <span className="paper-tag teal">0 明文公民 PII 上云</span>
        </div>

        <div style={{ display: 'flex', alignItems: 'baseline', gap: '26px' }}>
          <div>
            <div className="kpi-hero teal">0 起</div>
            <div style={{ fontSize: '13.5px', fontWeight: 800, color: 'var(--teal)' }}>三轮攻防高敏漏出</div>
          </div>
          <div>
            <div className="kpi-hero">97.5–100%</div>
            <div style={{ fontSize: '13.5px', fontWeight: 800, color: 'var(--ink-2)' }}>正常业务字段留存</div>
          </div>
        </div>

        <p className="card-desc">
          解决“公开或授权表一刀切全打成 <code className="inline-code">XXX</code> 没法做二次开发”的痛点，兼顾安全与统计效用：
        </p>

        <div className="slide-stack" style={{ gap: '8px' }}>
          <div className="tier-row" style={{ padding: '9px 12px' }}>
            <span style={{ fontSize: '13.5px', fontWeight: 800 }}>可跨表关联的无反表假名</span>
            <span className="paper-tag teal">保持分组统计与 JOIN</span>
          </div>
          <div className="tier-row" style={{ padding: '9px 12px' }}>
            <span style={{ fontSize: '13.5px', fontWeight: 800 }}>保留号段与前 6 位区划局部掩码</span>
            <span className="paper-tag">保留地区与运营商分析特征</span>
          </div>
          <div className="tier-row" style={{ padding: '9px 12px' }}>
            <span style={{ fontSize: '13.5px', fontWeight: 800 }}>源表已预脱敏列自动识别保护</span>
            <span className="paper-tag">不误判、不重复损伤可用字段</span>
          </div>
        </div>
      </div>

      <div style={{ borderTop: '1px solid var(--teal-line)', paddingTop: '10px', fontSize: '13.5px', fontWeight: 800, color: 'var(--teal)' }}>
        堵死编码还原、强转数值与排序探测十余种绕过手段，防线全留本机
      </div>
    </div>

    <div className="paper-card violet card-between" style={{ padding: '20px 24px' }}>
      <div className="card-col" style={{ gap: '12px' }}>
        <div className="card-head-row">
          <span className="card-title-lg">守住「不出境 ≠ 不出域」</span>
          <span className="paper-tag violet">使用方本地自保兜底</span>
        </div>

        <div className="slide-stack" style={{ gap: '9px' }}>
          <div className="tier-row">
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <span className="step-badge violet">域</span>
              <div>
                <div style={{ fontSize: '14.5px', fontWeight: 800 }}>三档物理控域边界（默认纯离线）</div>
                <div style={{ fontSize: '13px', color: 'var(--ink-2)' }}>纯离线零网络 / 内网私有模型 / 脱敏境内合规端点，高敏绝不上公网</div>
              </div>
            </div>
            <span className="paper-tag violet">物理隔离</span>
          </div>

          <div className="tier-row">
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <span className="step-badge violet">辨</span>
              <div>
                <div style={{ fontSize: '14.5px', fontWeight: 800 }}>强校验位 + 上下文消歧防误杀</div>
                <div style={{ fontSize: '13px', color: 'var(--ink-2)' }}>精准区别身份证/银行卡与 11 位订单、证书及招标编码</div>
              </div>
            </div>
            <span className="paper-tag teal">0 / 1,200 专利误报</span>
          </div>

          <div className="tier-row">
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <span className="step-badge violet">追</span>
              <div>
                <div style={{ fontSize: '14.5px', fontWeight: 800 }}>已知值跨列传染追踪（≥8 字节下限）</div>
                <div style={{ fontSize: '13px', color: 'var(--ink-2)' }}>拦截“主列已遮但备注与地址带出同一电话/证件”</div>
              </div>
            </div>
            <span className="paper-tag">0 误撞短词</span>
          </div>

          <div className="tier-row">
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <span className="step-badge violet">端</span>
              <div>
                <div style={{ fontSize: '14.5px', fontWeight: 800 }}>37 MB 纯离线 CPU 文本模型</div>
                <div style={{ fontSize: '13px', color: 'var(--ink-2)' }}>普通笔记本 6–13 ms/格识别长文本隐式人名地址，不联网</div>
              </div>
            </div>
            <span className="paper-tag teal">5 表扫出 1,599 处</span>
          </div>
        </div>
      </div>

      <div style={{ borderTop: '1px solid var(--violet-line)', paddingTop: '10px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px' }}>
        <span style={{ fontSize: '13.5px', fontWeight: 800 }}>
          外发模式必过逐字段 + 全包双重熔断，外发文本全量透明留档可查
        </span>
        <span className="paper-tag solid-teal">实测泄漏 0 / 0</span>
      </div>
    </div>
  </div>
);

/** P05: Visual Climax 1 — Red/Green AI Safety Lock */
export const Slide05AstShield: React.FC<SlideRenderProps> = ({ printMode }) => {
  const [probe, setProbe] = useState<'raw' | 'disk' | 'cast' | 'sum' | 'ok'>('raw');

  const blockedSnippet =
    probe === 'disk'
      ? `[QUERY_REJECTED] 越权读取宿主机外部文件已被引擎物理阻断\n  请求: "SELECT * FROM read_csv('/etc/passwd')"\n  说明: 沙盒硬锁禁止外部文件函数`
      : probe === 'cast'
        ? `[QUERY_REJECTED] 企图将自由文本强转数值绕过输出脱敏\n  请求: "SELECT TRY_CAST(备注 AS BIGINT) FROM clean_verified_view"\n  说明: 污点保护阻断对非结构化文本列的数值转换探测`
        : probe === 'sum'
          ? `[QUERY_REJECTED] 语义护栏拦截：禁止对混口径列直接求总和\n  请求: "SELECT SUM(指标值) FROM clean_verified_view"\n  说明: 列内混排绝对数与指数/同比%，须先按统计类型分组`
          : `[QUERY_REJECTED] 禁止绕过洁净视图直查原始快照表\n  请求: "SELECT * FROM raw_immutable_snapshot"\n  说明: 原始快照与敏感明文已物理隔离，下游 AI 不可见`;

  return (
    <div className="slide-stack" style={{ gap: '14px' }}>
      {!printMode && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <span style={{ fontSize: '13px', fontWeight: 800, color: 'var(--muted)' }}>现场点选试探：</span>
          <button type="button" className={`paper-btn ${probe === 'raw' ? 'is-red' : ''}`} onClick={() => setProbe('raw')}>
            直查原始快照表
          </button>
          <button type="button" className={`paper-btn ${probe === 'disk' ? 'is-red' : ''}`} onClick={() => setProbe('disk')}>
            越权读宿主机文件
          </button>
          <button type="button" className={`paper-btn ${probe === 'cast' ? 'is-red' : ''}`} onClick={() => setProbe('cast')}>
            强转数字绕过脱敏
          </button>
          <button type="button" className={`paper-btn ${probe === 'sum' ? 'is-red' : ''}`} onClick={() => setProbe('sum')}>
            混口径直接求和
          </button>
          <button type="button" className={`paper-btn ${probe === 'ok' ? 'is-teal' : ''}`} onClick={() => setProbe('ok')}>
            合规按口径分组查询 ✓
          </button>
        </div>
      )}

      <div className="slide-grid-2">
        <div className="paper-card red card-between" style={{ padding: '20px 22px' }}>
          <div className="card-col" style={{ gap: '10px' }}>
            <div className="card-head-row">
              <span className="paper-tag solid-red">红盾拦截 · QUERY_REJECTED</span>
              <span className="paper-tag red">54 条对抗 SQL：35 拦 19 放全命中</span>
            </div>

            <div className="kpi-hero red">
              35 / 35
              <span className="kpi-unit">越权、绕过与混口径全部弹飞</span>
            </div>

            <ul className="clean-list">
              <li style={{ opacity: !printMode && probe === 'ok' ? 0.55 : 1 }}>
                <i className="bullet-dot red" />
                <span>
                  <strong>禁直查原始表与宿主机盘</strong>：普通只读视图挡不住 <code className="inline-code">read_csv</code> 翻读目录，引擎五道白名单当场阻断
                </span>
              </li>
              <li style={{ opacity: !printMode && probe === 'ok' ? 0.55 : 1 }}>
                <i className="bullet-dot red" />
                <span>
                  <strong>禁强转类型与别名侧信道</strong>：堵死自由文本转数值、审计摘要列套原值等十余种变相套取手法
                </span>
              </li>
              <li style={{ opacity: !printMode && probe === 'ok' ? 0.55 : 1 }}>
                <i className="bullet-dot red" />
                <span>
                  <strong>禁混口径求和</strong>：语义护栏自动拦下未先分组的不可加汇总，防止 AI 静默算错
                </span>
              </li>
            </ul>

            <pre className="code-block">{blockedSnippet}</pre>
          </div>

          <div style={{ borderTop: '1px solid var(--red-line)', paddingTop: '10px', fontSize: '13.5px', fontWeight: 800, color: 'var(--red-core)' }}>
            被拒请求不回吐原值，同步记录审计摘要便于复盘追责
          </div>
        </div>

        <div className="paper-card teal card-between" style={{ padding: '20px 22px' }}>
          <div className="card-col" style={{ gap: '10px' }}>
            <div className="card-head-row">
              <span className="paper-tag solid-teal">绿盾放行 · 合规穿透供数</span>
              <span className="paper-tag teal">《第三产业》10,599 行实测</span>
            </div>

            <div className="kpi-hero teal">
              7 ms
              <span className="kpi-unit">估算省 349,141 Token</span>
            </div>

            <ul className="clean-list">
              <li>
                <i className="bullet-dot" />
                <span>
                  按「统计类型」拆维合规聚合直接穿透，精确还原真值 <strong>751,716</strong>（零误差）
                </span>
              </li>
              <li>
                <i className="bullet-dot" />
                <span>
                  强制剥离敏感列并限制单次最多返回 50 行，防一次性全库拖库外泄
                </span>
              </li>
              <li>
                <i className="bullet-dot" />
                <span>每次调用自动输出计量凭据，天然支持商业接口按次计费与审计对账</span>
              </li>
            </ul>

            <pre className="code-block">{`// 本地桌面端与 HTTP 供数服务共用同一套安全闸门
"dataclinic-gate": {
  "command": "node",
  "args": ["dist/src/cli.js", "mcp", "--gate", "verified_gate.duckdb"]
}`}</pre>
          </div>

          <div style={{ borderTop: '1px solid var(--teal-line)', paddingTop: '10px', fontSize: '13.5px', fontWeight: 800, color: 'var(--teal)' }}>
            支持标准本地接入与 <code className="inline-code">mcp-http</code> 网关，原生双端开箱可用
          </div>
        </div>
      </div>
    </div>
  );
};
