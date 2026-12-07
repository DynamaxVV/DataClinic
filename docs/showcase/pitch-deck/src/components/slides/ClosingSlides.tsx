import React, { useState } from 'react';
import { DataClinicPaperLogo } from '../paper/PaperElements';
import type { SlideRenderProps } from './MainSlides';

/** P06: Visual Climax 2 — Rule Flywheel (Offline 50k Retriage) */
export const Slide06RuleFlywheel: React.FC = () => (
  <div className="slide-stack" style={{ gap: '18px' }}>
    <div className="chain-strip">
      <div className="paper-card" style={{ padding: '15px 17px' }}>
        <div className="paper-tag amber">① 业务灰区人工拍板</div>
        <div style={{ fontSize: '15px', fontWeight: 850, marginTop: '8px' }}>
          中文一句说明理由
        </div>
        <div style={{ fontSize: '13px', color: 'var(--ink-2)', marginTop: '4px', lineHeight: 1.45 }}>
          “质量要求=无 代表无特殊条款，并非缺失值”
        </div>
      </div>
      <div className="chain-arrow">→</div>
      <div className="paper-card violet" style={{ padding: '15px 17px' }}>
        <div className="paper-tag violet">② AI 仅转译封闭规则</div>
        <div style={{ fontSize: '15px', fontWeight: 850, marginTop: '8px' }}>
          5 类固定结构（0 脚本）
        </div>
        <div style={{ fontSize: '13px', color: 'var(--ink-2)', marginTop: '4px', lineHeight: 1.45 }}>
          编译为确定性“伪空值豁免”规则，物理禁写自由代码
        </div>
      </div>
      <div className="chain-arrow">→</div>
      <div className="paper-card" style={{ padding: '15px 17px' }}>
        <div className="paper-tag">③ 历史回归账本回测</div>
        <div style={{ fontSize: '15px', fontWeight: 850, marginTop: '8px' }}>
          0 历史矛盾才晋升
        </div>
        <div style={{ fontSize: '13px', color: 'var(--ink-2)', marginTop: '4px', lineHeight: 1.45 }}>
          双锁校验源表指纹与并发版本，确认不打架才允许生效
        </div>
      </div>
      <div className="chain-arrow">→</div>
      <div className="paper-card teal" style={{ padding: '15px 17px' }}>
        <div className="paper-tag solid-teal">④ 拔网线离线复诊</div>
        <div style={{ fontSize: '15px', fontWeight: 850, marginTop: '8px' }}>
          纯本地 0 网络重跑
        </div>
        <div style={{ fontSize: '13px', color: 'var(--ink-2)', marginTop: '4px', lineHeight: 1.45 }}>
          新批次 5 万行同构分片直接跑通，0 网络 0 Token
        </div>
      </div>
    </div>

    <div className="slide-grid-2-asym">
      <div className="paper-card teal card-between" style={{ padding: '20px 22px' }}>
        <div className="card-col" style={{ gap: '12px' }}>
          <div className="card-head-row">
            <span className="paper-tag solid-teal">实测战绩：《招投标合同》分片 01 → 02</span>
            <span className="paper-tag teal">50,000 行同构新表</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: '28px' }}>
            <div>
              <div className="kpi-hero teal">2,817</div>
              <div style={{ fontSize: '14px', fontWeight: 800, color: 'var(--teal)' }}>个误报直接归零</div>
            </div>
            <div>
              <div className="kpi-hero">1.61 s</div>
              <div style={{ fontSize: '14px', fontWeight: 800, color: 'var(--ink-2)' }}>离线诊断耗时</div>
            </div>
            <div>
              <div className="kpi-hero teal">0</div>
              <div style={{ fontSize: '14px', fontWeight: 800, color: 'var(--teal)' }}>网络请求与 Token</div>
            </div>
          </div>

          <div className="tier-row">
            <span style={{ fontSize: '13.5px', fontWeight: 700 }}>分片 01（训练）→ 人工一句话裁决入库</span>
            <span className="paper-tag">2.06 s 转译 + 回测通过</span>
          </div>
          <div className="tier-row">
            <span style={{ fontSize: '13.5px', fontWeight: 700 }}>分片 02（复诊）→ 50,000 行纯离线重跑</span>
            <span className="paper-tag teal">病灶 5 → 4（消除 2,817 行）</span>
          </div>
        </div>

        <p className="card-desc" style={{ borderTop: '1px solid var(--teal-line)', paddingTop: '10px', fontSize: '14px' }}>
          规则以结构化清单留存本地，把模拟空间调好的封闭逻辑确定性下发生产空间执行。
        </p>
      </div>

      <div className="paper-card amber card-between" style={{ padding: '20px 22px' }}>
        <div className="card-col" style={{ gap: '10px' }}>
          <span className="paper-tag amber" style={{ alignSelf: 'flex-start' }}>诚实边界：绝不吹嘘跨企业盲目泛化</span>
          <h3 className="card-title-lg">为什么只承诺“同机构同构周期表 / 分片”？</h3>
          <ul className="clean-list">
            <li>
              <i className="bullet-dot amber" />
              <span>
                5 类规则里的绝大多数精确绑定原始列名（如质量要求列），不做黑盒跨表猜映射。
              </span>
            </li>
            <li>
              <i className="bullet-dot amber" />
              <span>
                仅豁免本轮认证过的确定性条件；所有规则草案须先在历史回归账本做到 0 隐性矛盾才晋升。
              </span>
            </li>
            <li>
              <i className="bullet-dot amber" />
              <span>正因边界诚实，企业月报、高校课题追踪与机构台账才能在断网后稳定零误杀复诊。</span>
            </li>
          </ul>
        </div>
        <div style={{ borderTop: '1px solid var(--amber-line)', paddingTop: '10px', fontSize: '13.5px', fontWeight: 800, color: 'var(--amber-deep)' }}>
          草案 → 历史回测 → 灰度试跑 → 正式生效 全周期可审计可回滚
        </div>
      </div>
    </div>
  </div>
);

/** P07: Visual Climax 3 — Hash-Chain & Independent Option */
export const Slide07TamperVerify: React.FC<SlideRenderProps> = ({ printMode }) => {
  const [sim, setSim] = useState<'cell' | 'row' | 'clean'>('cell');

  return (
    <div className="slide-stack" style={{ gap: '16px' }}>
      <div className="chain-strip">
        <div className="paper-card" style={{ padding: '14px 16px' }}>
          <div className="paper-tag">#1 源指纹锁定</div>
          <div style={{ fontSize: '15px', fontWeight: 850, marginTop: '8px' }}>输入文件原指纹</div>
          <div style={{ fontSize: '12.5px', color: 'var(--muted)', marginTop: '3px' }}>源表只读且不可掉包</div>
        </div>
        <div className="chain-arrow">→</div>
        <div className={`paper-card ${sim === 'cell' ? 'red' : ''}`} style={{ padding: '14px 16px' }}>
          <div className={`paper-tag ${sim === 'cell' ? 'solid-red' : ''}`}>#2 三表流式内容摘要</div>
          <div style={{ fontSize: '15px', fontWeight: 850, marginTop: '8px' }}>原表 + 隔离区 + 洁净视图</div>
          <div style={{ fontSize: '12.5px', color: sim === 'cell' ? 'var(--red-core)' : 'var(--muted)', marginTop: '3px' }}>
            {sim === 'cell' ? '改 1 格即断链 CHAIN_BROKEN' : '任意单元格改动立刻失配'}
          </div>
        </div>
        <div className="chain-arrow">→</div>
        <div className={`paper-card ${sim === 'row' ? 'red' : ''}`} style={{ padding: '14px 16px' }}>
          <div className={`paper-tag ${sim === 'row' ? 'solid-red' : ''}`}>#3 行守恒四元组</div>
          <div style={{ fontSize: '15px', fontWeight: 850, marginTop: '8px' }}>原始 = 洁净 + 隔离 + 去重</div>
          <div style={{ fontSize: '12.5px', color: sim === 'row' ? 'var(--red-core)' : 'var(--muted)', marginTop: '3px' }}>
            {sim === 'row' ? '删 1 行报 CONSERVATION_VIOLATED' : '多 1 行少 1 行当场抓现行'}
          </div>
        </div>
        <div className="chain-arrow">→</div>
        <div className="paper-card teal" style={{ padding: '14px 16px' }}>
          <div className="paper-tag teal">#4 零共享独立核验</div>
          <div style={{ fontSize: '15px', fontWeight: 850, marginTop: '8px' }}>10 项只读校验凭单</div>
          <div style={{ fontSize: '12.5px', color: 'var(--teal)', marginTop: '3px' }}>把独立验真权交给第三方</div>
        </div>
      </div>

      {!printMode && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span style={{ fontSize: '13px', fontWeight: 800, color: 'var(--muted)' }}>现场验真演练：</span>
          <button type="button" className={`paper-btn ${sim === 'cell' ? 'is-red' : ''}`} onClick={() => setSim('cell')}>
            偷改 #2 一格 (+1)
          </button>
          <button type="button" className={`paper-btn ${sim === 'row' ? 'is-amber' : ''}`} onClick={() => setSim('row')}>
            偷偷删 1 行记录
          </button>
          <button type="button" className={`paper-btn ${sim === 'clean' ? 'is-teal' : ''}`} onClick={() => setSim('clean')}>
            复原 10/10 PASS
          </button>
        </div>
      )}

      <div className="slide-grid-2">
        <div className="paper-card red card-between" style={{ padding: '20px 22px' }}>
          <div className="card-col" style={{ gap: '10px' }}>
            <div className="card-head-row">
              <span className="paper-tag solid-red">破坏测试：独立验真当场抓现行</span>
              <span className="paper-tag red">141 张有效真实表 100% 过检</span>
            </div>
            <pre className="code-block">
{sim === 'row'
  ? `[FAIL] CONSERVATION_VIOLATED\n       expected raw(56) == clean(56) + quar(0) + dedup(0)\n       actual   clean = 55  ->  export & MCP BLOCKED`
  : `[FAIL] CHAIN_BROKEN at audit_lineage_log #2\n       stored_hash:  9f4b...c12e\n       actual_hash:  3a08...e77a  ->  tamper detected`}
            </pre>
            <p className="card-desc">
              文件导出与 AI 供数前一律<strong>前置强制独立验真</strong>，验真不过物理拒出任何交付包。
            </p>
          </div>
          <div style={{ borderTop: '1px solid var(--red-line)', paddingTop: '10px', fontSize: '13.5px', fontWeight: 800, color: 'var(--red-core)' }}>
            全库 267 项自动化测试通过 · 《镇海公厕》伪装 .xls 魔数拒收 · 《江山公厕》自动转码全绿
          </div>
        </div>

        <div className="paper-card teal card-between" style={{ padding: '20px 22px' }}>
          <div className="card-col" style={{ gap: '10px' }}>
            <div className="card-head-row">
              <span className="paper-tag solid-teal">原库锁死本机 · 对外只交零原行凭单</span>
              <span className="paper-tag teal">46.8 KB · 零外链</span>
            </div>
            <div className="kpi-hero teal">
              replay.html
              <span className="kpi-unit">断网双击独立重算核验</span>
            </div>
            <ul className="clean-list">
              <li>
                <i className="bullet-dot" />
                <span>
                  含原始快照的数据容器<strong>锁死客户本机</strong>，审计摘要同步抹除敏感列明文，堵住侧信道反查。
                </span>
              </li>
              <li>
                <i className="bullet-dot" />
                <span>
                  跨主体送审仅交付 <code className="inline-code">replay.html</code> 与摘要凭单，第三方无需装软件、拔网线也能独立重算全链。
                </span>
              </li>
            </ul>
          </div>
          <div style={{ borderTop: '1px solid var(--teal-line)', paddingTop: '10px', fontSize: '13.5px', fontWeight: 800, color: 'var(--teal)' }}>
            配齐 macOS / Windows 桌面端与 WPS 三表工作簿一键导出
          </div>
        </div>
      </div>
    </div>
  );
};

/** P08: 18-Group Model Ablation Proof */
export const Slide08AblationProof: React.FC = () => (
  <div className="slide-grid-2-wide">
    <div className="slide-stack" style={{ gap: '14px', justifyContent: 'space-between' }}>
      <div className="paper-card card-between" style={{ padding: '20px 22px' }}>
        <div className="card-col" style={{ gap: '10px' }}>
          <span className="paper-tag teal" style={{ alignSelf: 'flex-start' }}>消融带来的三条工程决断</span>
          <h3 className="card-title-lg">什么地方靠强模型，什么地方本地小卡就能跑？</h3>
          <ul className="clean-list">
            <li>
              <i className="bullet-dot" />
              <span>
                <strong>跨列深层语义排障看强模型</strong>：脱敏云端配合官方字段字典 <strong>7/7 全过（均 F1 0.999）</strong>；本地 30B 达 3/7，适合强内网隔离场景。
              </span>
            </li>
            <li>
              <i className="bullet-dot" />
              <span>
                <strong>封闭规则提炼本地小卡全平替</strong>：收窄进 5 类固定模板后，<strong>8B、14B 与 30B 4-bit 量化全部拿到 15/15</strong>，24GB 消费卡即可跑通。
              </span>
            </li>
            <li>
              <i className="bullet-dot red" />
              <span>
                <strong>垂域微调 7B 反而掉队</strong>：SQL/法律/金融微调破坏了通用工具调用与输出格式协议，全面落后同量级通用基座。
              </span>
            </li>
          </ul>
        </div>
        <div style={{ borderTop: '1px solid var(--line)', paddingTop: '10px', fontSize: '13.5px', fontWeight: 800, color: 'var(--teal)' }}>
          直接决定：确定性底座（90%+）+ 通用底座受限调优，不盲目训垂域小模型
        </div>
      </div>

      <div className="paper-card amber card-between" style={{ padding: '16px 22px' }}>
        <div className="card-head-row">
          <span className="paper-tag amber">7/7 成对一致收益</span>
          <span className="paper-tag">零泄题官方字段目录</span>
        </div>
        <p className="card-desc" style={{ fontSize: '14px' }}>
          注入纯官方字段说明与公开国标后，7 对模型全部单调提分且大幅拉低对健康表的误报（如 14B-AWQ 与 30B-Int4 误报归零）。
        </p>
      </div>
    </div>

    <div className="paper-card violet card-between" style={{ padding: '20px 24px' }}>
      <div className="card-col" style={{ gap: '12px' }}>
        <div className="card-head-row">
          <span className="card-title-lg">5 域 29 张公开表 · 18 组对照实测</span>
          <span className="paper-tag violet">实跑本地 SQL 回算 + 第三方盲评</span>
        </div>

        <div className="slide-stack" style={{ gap: '12px' }}>
          <div className="bar-row">
            <div className="bar-head">
              <span>封闭规则提炼（8B / 14B 量化 / 30B 量化 / 云端）</span>
              <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--teal)' }}>15 / 15（100% 持平）</span>
            </div>
            <div className="bar-track">
              <div className="bar-fill" style={{ width: '100%' }} />
            </div>
          </div>

          <div className="bar-row">
            <div className="bar-head">
              <span>多轮跨列深排障：脱敏云端 + 官方字段目录</span>
              <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--violet)' }}>7 / 7（均 F1 0.999）</span>
            </div>
            <div className="bar-track">
              <div className="bar-fill violet" style={{ width: '100%' }} />
            </div>
          </div>

          <div className="bar-row">
            <div className="bar-head">
              <span>多轮跨列深排障：本地最强 Qwen3-30B-A3B</span>
              <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--amber-deep)' }}>3 / 7（均 F1 0.389）</span>
            </div>
            <div className="bar-track">
              <div className="bar-fill amber" style={{ width: '43%' }} />
            </div>
          </div>

          <div className="bar-row">
            <div className="bar-head">
              <span>垂域 / Text2SQL 微调 7B（工具协议失效或格式崩坏）</span>
              <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--red-core)' }}>规则仅 1/6 · 盲评垫底</span>
            </div>
            <div className="bar-track">
              <div className="bar-fill red" style={{ width: '17%' }} />
            </div>
          </div>
        </div>

        <div className="slide-grid-2" style={{ gap: '10px', marginTop: '4px' }}>
          <div className="tier-row" style={{ padding: '9px 12px' }}>
            <span style={{ fontSize: '13px', fontWeight: 800 }}>72 列超宽表上下文防爆</span>
            <span className="paper-tag teal">0/11 → 14/14 过关</span>
          </div>
          <div className="tier-row" style={{ padding: '9px 12px' }}>
            <span style={{ fontSize: '13px', fontWeight: 800 }}>24GB 单卡可装权重</span>
            <span className="paper-tag violet">30B-Int4 仅 15.68G</span>
          </div>
          <div className="tier-row" style={{ padding: '9px 12px' }}>
            <span style={{ fontSize: '13px', fontWeight: 800 }}>37MB 纯 CPU 阴性对照</span>
            <span className="paper-tag teal">0 / 1,200 误报</span>
          </div>
          <div className="tier-row" style={{ padding: '9px 12px' }}>
            <span style={{ fontSize: '13px', fontWeight: 800 }}>全套单表压测完跑率</span>
            <span className="paper-tag">135 / 140（32K 全过）</span>
          </div>
        </div>
      </div>

      <div style={{ borderTop: '1px solid var(--violet-line)', paddingTop: '9px', fontSize: '13px', fontWeight: 800, color: 'var(--violet)' }}>
        公开评测边界：明确标注云端与内网差异，不宣称全量任务都能用极小离线模型替代
      </div>
    </div>
  </div>
);

/** P09: 4 Honest Boundaries + 4-Step OPC Commercial Path */
export const Slide09BoundariesOpc: React.FC = () => (
  <div className="slide-grid-2">
    <div className="paper-card red card-between" style={{ padding: '18px 22px' }}>
      <div className="card-col" style={{ gap: '9px' }}>
        <span className="paper-tag solid-red" style={{ alignSelf: 'flex-start' }}>四条主动划死的诚实边界</span>

        <div className="tier-row" style={{ padding: '8px 12px' }}>
          <div style={{ display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
            <span className="step-badge red">01</span>
            <div>
              <div style={{ fontSize: '15px', fontWeight: 850 }}>冲突不猜业务真值</div>
              <div style={{ fontSize: '13px', color: 'var(--ink-2)', marginTop: '2px', lineHeight: 1.45 }}>
                坐标零占位、跨表状态矛盾一律隔离待裁，绝不替业务伪造数据。
              </div>
            </div>
          </div>
        </div>

        <div className="tier-row" style={{ padding: '8px 12px' }}>
          <div style={{ display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
            <span className="step-badge red">02</span>
            <div>
              <div style={{ fontSize: '15px', fontWeight: 850 }}>严守所商分离，不替官方发“三证”</div>
              <div style={{ fontSize: '13px', color: 'var(--ink-2)', marginTop: '2px', lineHeight: 1.45 }}>
                健康度指数只是本地工程体检分，不替代产权、知产、入表登记与官方测评。
              </div>
            </div>
          </div>
        </div>

        <div className="tier-row" style={{ padding: '8px 12px' }}>
          <div style={{ display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
            <span className="step-badge red">03</span>
            <div>
              <div style={{ fontSize: '15px', fontWeight: 850 }}>原表绝不离机，不倒卖清洗原表</div>
              <div style={{ fontSize: '13px', color: 'var(--ink-2)', marginTop: '2px', lineHeight: 1.45 }}>
                不做把涉敏原表拷走代洗的外包；只在客户本地跑，保留全部归属权给持有方。
              </div>
            </div>
          </div>
        </div>

        <div className="tier-row" style={{ padding: '8px 12px' }}>
          <div style={{ display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
            <span className="step-badge red">04</span>
            <div>
              <div style={{ fontSize: '15px', fontWeight: 850 }}>坦诚本地哈希链与全表扫描边界</div>
              <div style={{ fontSize: '13px', color: 'var(--ink-2)', marginTop: '2px', lineHeight: 1.45 }}>
                本地链防单点暗改，第 1 周补外部只追加时间戳；编译期跑硬规则+抽样自由文本提示。
              </div>
            </div>
          </div>
        </div>
      </div>

      <div style={{ borderTop: '1px solid var(--red-line)', paddingTop: '9px', fontSize: '13px', fontWeight: 800, color: 'var(--red-core)' }}>
        至今尚未收取商业款项，照实汇报——不给一人 OPC 画百万政企总包虚饼
      </div>
    </div>

    <div className="paper-card teal card-between" style={{ padding: '18px 22px' }}>
      <div className="card-col" style={{ gap: '9px' }}>
        <span className="paper-tag solid-teal" style={{ alignSelf: 'flex-start' }}>4 步 OPC 现实变现路径（从信任走到按次供数）</span>

        <div className="tier-row" style={{ padding: '8px 12px' }}>
          <div style={{ display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
            <span className="step-badge teal">01</span>
            <div>
              <div style={{ fontSize: '15px', fontWeight: 850 }}>开源信任底座（永久免费）</div>
              <div style={{ fontSize: '13px', color: 'var(--ink-2)', marginTop: '2px', lineHeight: 1.42 }}>
                内核、四层脱敏（含 37MB 模型）与独立验真开源透明，先打消“敢不敢装进电脑”的门槛。
              </div>
            </div>
          </div>
        </div>

        <div className="tier-row" style={{ padding: '8px 12px' }}>
          <div style={{ display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
            <span className="step-badge teal">02</span>
            <div>
              <div style={{ fontSize: '15px', fontWeight: 850 }}>国内「迷你 FDE」进场交付（先拿现金流）</div>
              <div style={{ fontSize: '13px', color: 'var(--ink-2)', marginTop: '2px', lineHeight: 1.42 }}>
                人带工具进临床科研、垂类 AI 与对账团队本机 2–4 天配通规则与只读接口，数据 0 离机。
              </div>
            </div>
          </div>
        </div>

        <div className="tier-row" style={{ padding: '8px 12px' }}>
          <div style={{ display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
            <span className="step-badge teal">03</span>
            <div>
              <div style={{ fontSize: '15px', fontWeight: 850 }}>国内按次计费 HTTP MCP 供数出口</div>
              <div style={{ fontSize: '13px', color: 'var(--ink-2)', marginTop: '2px', lineHeight: 1.42 }}>
                已内置多表计量与按次扩展口（对接魔搭 / 支付宝 A402 / 百炼），帮数商和 OPC 不交原表按次收钱。
              </div>
            </div>
          </div>
        </div>

        <div className="tier-row" style={{ padding: '8px 12px' }}>
          <div style={{ display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
            <span className="step-badge violet">04</span>
            <div>
              <div style={{ fontSize: '15px', fontWeight: 850 }}>出海 Local-First 双击桌面买断 Pro 版</div>
              <div style={{ fontSize: '13px', color: 'var(--ink-2)', marginTop: '2px', lineHeight: 1.42 }}>
                封装免命令行桌面软件（批处理 + 外部时间戳 + GDPR 识别），用一次性买断制破单人上限。
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="paper-card amber" style={{ padding: '9px 12px', boxShadow: '0 0 0 1px var(--amber-line)' }}>
        <div style={{ fontSize: '13px', fontWeight: 850, color: 'var(--amber-deep)' }}>
          90 天止损协议：3 个月内跑不出真实 FDE 付费单、按次调用收入或出海买断意向，即停商业扩张留作开源公共物品。
        </div>
      </div>
    </div>
  </div>
);

/** P10: Minimalist Closing & Peer-Vote Call to Action */
export const Slide10Closing: React.FC = () => (
  <div className="slide-stack" style={{ gap: '20px' }}>
    <div className="paper-card teal" style={{ padding: '30px 34px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '24px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '20px' }}>
        <DataClinicPaperLogo size={70} />
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <div style={{ fontSize: '33px', fontWeight: 900, letterSpacing: '-0.02em', color: 'var(--ink)' }}>
            49 号 · 雾之湖湖畔工坊｜DataClinic
          </div>
          <div style={{ fontSize: '18px', fontWeight: 700, color: 'var(--teal)' }}>
            装在业务表格与 AI 之间的本地安检门与保险丝 · 欢迎会后带表免费体检
          </div>
        </div>
      </div>
      <span className="paper-tag solid-teal" style={{ fontSize: '14.5px', padding: '8px 16px' }}>
        全场第 48 位 · 欢迎提问与互投
      </span>
    </div>

    <div className="slide-grid-2">
      <div className="paper-card card-between" style={{ padding: '24px 26px' }}>
        <div className="card-col" style={{ gap: '10px' }}>
          <span className="paper-tag violet" style={{ alignSelf: 'flex-start' }}>特别建议奖同步递交</span>
          <h3 className="card-title-lg">《关于提升公共数据开放可用性与 AI 适配质量的改进建议》</h3>
          <p className="card-desc">
            从开发者与 AI 消费视角梳理出目录编码路由修复、元数据行数对账、分页重片清理、轻量语义描述与分级假名化等{' '}
            <strong>6 条可量化工程改造建议</strong>，助力从“找得到表”迈向“AI 能直接算对”。
          </p>
        </div>
        <div style={{ borderTop: '1px solid var(--line)', paddingTop: '10px', fontSize: '14px', fontWeight: 800, color: 'var(--violet)' }}>
          聚焦面向 AI 消费的工程易用性提升
        </div>
      </div>

      <div className="paper-card card-between" style={{ padding: '24px 26px' }}>
        <div className="card-col" style={{ gap: '10px' }}>
          <span className="paper-tag teal" style={{ alignSelf: 'flex-start' }}>全场兄弟队伍现场互助</span>
          <h3 className="card-title-lg">手头的表清洗耗时、算不准或担心二次融合漏隐私？</h3>
          <p className="card-desc">
            会后把表样带到 <strong>49 号工坊</strong>：30 秒纯离线只读过一遍（0 改原表、0 出网），当场帮你出好洁净只读数据库、WPS 三表工作簿与即插即用的 AI 接口配置。
          </p>
        </div>
        <div style={{ borderTop: '1px solid var(--line)', paddingTop: '10px', fontSize: '14px', fontWeight: 800, color: 'var(--teal)' }}>
          58 表 3 轮红队 0 漏 · 18 组消融 · 141 真实表全绿 · 267 项自动化回归
        </div>
      </div>
    </div>
  </div>
);
