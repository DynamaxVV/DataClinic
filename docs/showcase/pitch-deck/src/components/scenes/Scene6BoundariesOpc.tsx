import React from 'react';
import { motion } from 'framer-motion';
import { ArrowRight, CheckCircle2, Compass, Globe, Lock, ShieldCheck, Wrench } from 'lucide-react';

interface SceneProps {
  stepIdx: number;
  printMode?: boolean;
}

export const Scene6BoundariesOpc: React.FC<SceneProps> = ({ stepIdx }) => {
  const boundaries = [
    {
      title: '1. 绝不替人猜业务真值',
      detail: '跨行实体矛盾、主键打平（ambiguous_tie）与经纬度大面积零占位，一律隔离或交人工裁决，宁拦不错改。',
      tag: 'NO GUESSING',
      tone: 'warn' as const,
    },
    {
      title: '2. 不替官方发证，不倒卖清洗数据',
      detail: 'data_health_index 仅为使用方本机前置排障指数，不替代国标测评或三证背书；严守所商分离，原始数据不离客户机。',
      tag: 'COMPLIANCE',
      tone: 'info' as const,
    },
    {
      title: '3. 坦诚两项当前技术边界与补齐计划',
      detail: '① 本地哈希链防事后单点篡改，赛后第 1 周补外部时间戳锚定防运行者重算整库；② 编译期全表跑确定性规则，自由文本裸人名配抽样提示与强制排除兜底。',
      tag: 'TRANSPARENT',
      tone: 'ok' as const,
    },
  ];

  const phases = [
    {
      stage: '底座 · Day 0',
      title: '永久免费开源底座',
      icon: <Lock size={16} color="var(--ok)" />,
      points: [
        'CLI 内核 + 四层隐私链（含 37MB ONNX NER）',
        '基础 AST 只读 MCP + 独立验真器 verify',
        '解决隐私工具“敢不敢装进本地”的信任门槛',
      ],
      tone: 'ok' as const,
    },
    {
      stage: '第一阶段 · Month 1–3',
      title: '国内「迷你 FDE」造血',
      icon: <Wrench size={16} color="var(--info)" />,
      points: [
        '人带工具进客户本机，原始数据 0 离机',
        '2–4 天配通临床科研 / 垂类 AI / 财务对账规则与只读 MCP',
        '决策链短、不卡大招投标，先拿真实正向现金流',
      ],
      tone: 'info' as const,
    },
    {
      stage: '第二阶段 · Month 3–12',
      title: '欧美 Local-First 买断 Pro',
      icon: <Globe size={16} color="var(--accent)" />,
      points: [
        '把高频刚需封装为零命令行双击桌面软件（$49–$149 买断）',
        '打欧美 GDPR / HIPAA 强合规与成熟付费市场，破单人上限',
        '硬设 90 天验证止损线：跑不通即保留为开源公共物品',
      ],
      tone: 'warn' as const,
    },
  ];

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '16px', justifyContent: 'center' }}>
      {stepIdx === 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '18px' }}>
          {boundaries.map((b) => (
            <motion.div
              key={b.title}
              className={`panel tone-${b.tone}`}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.28 }}
              style={{ padding: '20px', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: '14px', minHeight: '300px' }}
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <ShieldCheck size={20} color={`var(--${b.tone})`} />
                  <span className={`status-pill ${b.tone}`}>{b.tag}</span>
                </div>
                <div style={{ fontSize: '18px', fontWeight: 700, color: 'var(--ink-primary)', lineHeight: 1.35 }}>
                  {b.title}
                </div>
                <div style={{ fontSize: '14.5px', color: 'var(--ink-secondary)', lineHeight: 1.65 }}>
                  {b.detail}
                </div>
              </div>
              <div style={{ fontSize: '12px', fontFamily: 'var(--font-mono)', color: 'var(--ink-muted)', borderTop: '1px solid var(--border-hairline)', paddingTop: '10px' }}>
                克制即信任 · 可现场核验
              </div>
            </motion.div>
          ))}
        </div>
      )}

      {stepIdx === 1 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 28px 1fr 28px 1fr', alignItems: 'stretch', gap: '8px' }}>
            {phases.map((p, idx) => (
              <React.Fragment key={p.stage}>
                <motion.div
                  className={`panel tone-${p.tone}`}
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.25, delay: idx * 0.06 }}
                  style={{ padding: '18px', display: 'flex', flexDirection: 'column', gap: '12px' }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <span className={`status-pill ${p.tone}`}>{p.stage}</span>
                    {p.icon}
                  </div>
                  <div style={{ fontSize: '18px', fontWeight: 700, color: 'var(--ink-primary)' }}>{p.title}</div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '9px', fontSize: '13.5px', color: 'var(--ink-secondary)', lineHeight: 1.5 }}>
                    {p.points.map((pt) => (
                      <div key={pt} style={{ display: 'flex', alignItems: 'flex-start', gap: '7px' }}>
                        <CheckCircle2 size={14} color={`var(--${p.tone})`} style={{ marginTop: '3px', flexShrink: 0 }} />
                        <span>{pt}</span>
                      </div>
                    ))}
                  </div>
                </motion.div>
                {idx < 2 && (
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--ink-muted)' }}>
                    <ArrowRight size={20} />
                  </div>
                )}
              </React.Fragment>
            ))}
          </div>

          <div
            className="panel"
            style={{
              padding: '12px 18px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              background: '#f5f2ea',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', fontSize: '14px', fontWeight: 700 }}>
              <Compass size={17} color="var(--accent)" />
              <span>为什么不卖“代客洗表外包”也不卖“国内散户高价软件”？</span>
            </div>
            <div style={{ fontSize: '13.5px', color: 'var(--ink-secondary)' }}>
              拷走原表违背数据不出域红线；先用「迷你 FDE」拿真样本与现金流，再用海外买断版破单人天花板。
            </div>
          </div>
        </div>
      )}

      {stepIdx === 2 && (
        <motion.div
          className="panel tone-ok"
          initial={{ opacity: 0, scale: 0.99 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ duration: 0.25 }}
          style={{
            padding: '32px 36px',
            display: 'grid',
            gridTemplateColumns: '1.3fr 1fr',
            gap: '32px',
            alignItems: 'center',
            minHeight: '340px',
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <span className="brand-badge" style={{ height: '32px', fontSize: '15px', padding: '0 14px' }}>
                49 号 · 雾之湖湖畔工坊
              </span>
              <span className="status-pill ok">赛道三 · AI 基础设施与可信数据</span>
            </div>
            <div style={{ fontSize: '34px', fontWeight: 800, letterSpacing: '-0.03em', color: 'var(--ink-primary)', lineHeight: 1.15 }}>
              DataClinic（数诊）
            </div>
            <div style={{ fontSize: '17px', color: 'var(--ink-secondary)', lineHeight: 1.6 }}>
              挡在原始表格与下游 AI 之间的<strong>本地体检台 + 保险丝</strong>。
              <br />
              现场任何团队有脏表算错或脱敏痛点，欢迎带表来找 49 号免费跑一次体检。
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <div style={{ padding: '12px 16px', background: 'var(--ok-soft)', border: '1px solid var(--ok-border)', borderRadius: '8px' }}>
              <div style={{ fontSize: '12px', color: 'var(--ok)', fontWeight: 700 }}>工程核验基线</div>
              <div className="cell-mono" style={{ fontSize: '15px', fontWeight: 700, color: 'var(--ink-primary)', marginTop: '4px' }}>
                267/267 单测 · 54 正反 SQL (35拦19放) · 141 实表全绿
              </div>
            </div>
            <div style={{ padding: '12px 16px', background: 'var(--info-soft)', border: '1px solid var(--info-border)', borderRadius: '8px' }}>
              <div style={{ fontSize: '12px', color: 'var(--info)', fontWeight: 700 }}>三场现场可验证硬指标</div>
              <div className="cell-mono" style={{ fontSize: '14px', fontWeight: 700, color: 'var(--ink-primary)', marginTop: '4px' }}>
                7ms MCP 估省 349k Token · 离线 1.6s 诊断消 2,817 误报 · 改 1 格炸红
              </div>
            </div>
            <div style={{ padding: '12px 16px', background: 'var(--bg-subtle)', border: '1px solid var(--border-hairline)', borderRadius: '8px' }}>
              <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', fontWeight: 700 }}>同步提交 · 特别建议奖</div>
              <div style={{ fontSize: '13.5px', color: 'var(--ink-primary)', marginTop: '4px' }}>
                基于 23,897 条目录与 47 套原表实测的《公共数据质量改进建议》
              </div>
            </div>
          </div>
        </motion.div>
      )}
    </div>
  );
};
