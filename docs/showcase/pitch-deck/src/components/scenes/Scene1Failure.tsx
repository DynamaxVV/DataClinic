import React, { useMemo, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { AlertTriangle, Cpu, Database, ShieldAlert, ShieldCheck, Table2 } from 'lucide-react';
import { DataTableCard, type TableRowData } from '../DataTableCard';
import { FlowCanvas, type FlowWire } from '../FlowCanvas';

interface SceneProps {
  stepIdx: number;
  printMode?: boolean;
}

export const Scene1Failure: React.FC<SceneProps> = ({ stepIdx, printMode = false }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [trace, setTrace] = useState<string | null>(null);

  const industryRows: TableRowData[] = [
    {
      id: 'r1',
      portId: 's1-row-abs1',
      traceGroup: 'mix-abs',
      rowTone: stepIdx >= 1 ? 'info' : 'none',
      cells: {
        period: { text: '2024Q1' },
        kind: { text: '累计户数', tone: 'info' },
        val: { text: '42,180', mono: true },
      },
    },
    {
      id: 'r2',
      portId: 's1-row-pct1',
      traceGroup: 'mix-pct',
      rowTone: stepIdx >= 1 ? 'danger' : 'warn',
      cells: {
        period: { text: '2024Q1' },
        kind: { text: '同比增幅(%)', tone: 'danger' },
        val: { text: '12.4', mono: true, tone: 'danger' },
      },
    },
    {
      id: 'r3',
      portId: 's1-row-abs2',
      traceGroup: 'mix-abs',
      rowTone: stepIdx >= 1 ? 'info' : 'none',
      cells: {
        period: { text: '2024Q2' },
        kind: { text: '累计户数', tone: 'info' },
        val: { text: '46,890', mono: true },
      },
    },
    {
      id: 'r4',
      portId: 's1-row-pct2',
      traceGroup: 'mix-pct',
      rowTone: stepIdx >= 1 ? 'danger' : 'warn',
      cells: {
        period: { text: '2024Q2' },
        kind: { text: '同比增幅(%)', tone: 'danger' },
        val: { text: '9.8', mono: true, tone: 'danger' },
      },
    },
  ];

  const piiRows: TableRowData[] = [
    {
      id: 'p1',
      portId: 's1-row-pii',
      traceGroup: 'pii-leak',
      rowTone: stepIdx === 2 ? 'danger' : 'warn',
      cells: {
        ent: { text: '某医疗器械经营部' },
        addr: { text: '西湖区… 3301061988****1234', mono: true, tone: 'danger' },
      },
    },
    {
      id: 'p2',
      traceGroup: 'pii-leak',
      rowTone: stepIdx === 2 ? 'danger' : 'none',
      cells: {
        ent: { text: '某招标公告自由文本' },
        addr: { text: '联系人: 张* 138****6621', mono: true, tone: 'warn' },
      },
    },
  ];

  const wires = useMemo<FlowWire[]>(() => {
    const list: FlowWire[] = [
      {
        id: 'w-abs',
        from: 's1-row-abs1',
        to: 's1-mid-pipe',
        tone: stepIdx >= 1 ? 'info' : 'idle',
        animated: stepIdx === 1,
        traced: trace === 'mix-abs',
      },
      {
        id: 'w-pct',
        from: 's1-row-pct1',
        to: 's1-mid-pipe',
        tone: stepIdx >= 1 ? 'danger' : 'idle',
        animated: stepIdx === 1,
        label: stepIdx === 1 ? '混口径' : undefined,
        traced: trace === 'mix-pct',
      },
      {
        id: 'w-out-sql',
        from: 's1-mid-pipe',
        to: 's1-out-sql',
        tone: stepIdx === 2 ? 'ok' : stepIdx === 1 ? 'danger' : 'idle',
        animated: stepIdx >= 1,
        label: stepIdx === 1 ? '0 报错' : stepIdx === 2 ? '受控MCP' : undefined,
      },
      {
        id: 'w-pii-mid',
        from: 's1-row-pii',
        to: 's1-mid-pii',
        tone: stepIdx === 2 ? 'danger' : 'idle',
        animated: stepIdx === 2,
        dashed: stepIdx === 2,
        traced: trace === 'pii-leak',
      },
      {
        id: 'w-pii-out',
        from: 's1-mid-pii',
        to: 's1-out-pii',
        tone: stepIdx === 2 ? 'danger' : 'idle',
        animated: stepIdx === 2,
        blocked: false,
        label: stepIdx === 2 ? '明文出域' : undefined,
        traced: trace === 'pii-leak',
      },
    ];
    return list;
  }, [stepIdx, trace]);

  return (
    <div ref={containerRef} className="three-col-grid">
      <FlowCanvas
        containerRef={containerRef}
        wires={wires}
        layoutKey={`s1-${stepIdx}-${trace ?? ''}`}
        printMode={printMode}
      />

      {/* Left: Raw Source Tables */}
      <div className="col-stack">
        <div className="col-label">
          <span>原始业务 / 开放表</span>
          <span className="col-label-meta">悬停行可追踪流向</span>
        </div>

        <DataTableCard
          title="第三产业行业分布.csv"
          meta="10,599 行 · 5,286 同比%"
          icon={<Table2 size={14} />}
          columns={[
            { key: 'period', label: '期次', mono: true },
            { key: 'kind', label: '统计类型' },
            { key: 'val', label: '指标数值', mono: true, align: 'right' },
          ]}
          rows={industryRows}
          panelTone={stepIdx === 1 ? 'danger' : 'none'}
          activeTrace={trace}
          onHoverTrace={setTrace}
        />

        <DataTableCard
          title="医疗器械备案 / 招投标文本"
          meta="结构示例（已脱敏）"
          icon={<Database size={14} />}
          columns={[
            { key: 'ent', label: '主体 / 字段' },
            { key: 'addr', label: '自由文本内容', mono: true },
          ]}
          rows={piiRows}
          panelTone={stepIdx === 2 ? 'danger' : 'none'}
          activeTrace={trace}
          onHoverTrace={setTrace}
        />
      </div>

      {/* Center: No Gate vs DataClinic Gate */}
      <div className="col-stack">
        <div className="col-label">
          <span>{stepIdx === 2 ? '缺口与破局：本地可信数据闸门' : '当前现状：无闸门裸通道'}</span>
          <span className="col-label-meta">{stepIdx === 2 ? 'DataClinic Gate' : 'BYPASS'}</span>
        </div>

        <motion.div
          className={`panel ${stepIdx === 1 ? 'tone-danger' : stepIdx === 2 ? 'tone-ok' : ''}`}
          data-port="s1-mid-pipe"
          initial={false}
          animate={{ scale: stepIdx >= 1 ? 1 : 0.99 }}
          transition={{ duration: 0.25 }}
        >
          <div className="panel-head">
            <div className="panel-head-title">
              {stepIdx === 2 ? (
                <ShieldCheck size={15} color="var(--ok)" />
              ) : (
                <AlertTriangle size={15} color={stepIdx === 1 ? 'var(--danger)' : 'var(--warn)'} />
              )}
              <span>{stepIdx === 2 ? 'DataClinic 本地体检台 + 保险丝' : '直连 SQL / Python 执行器'}</span>
            </div>
            <span className={`status-pill ${stepIdx === 2 ? 'ok' : stepIdx === 1 ? 'danger' : 'warn'}`}>
              {stepIdx === 2 ? 'LOCAL GATE' : 'NO GUARD'}
            </span>
          </div>
          <div style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
            {stepIdx < 2 ? (
              <>
                <div style={{ fontSize: '14px', fontWeight: 700, color: 'var(--ink-primary)' }}>
                  只校验语法合法，不管业务口径与跨列守恒
                </div>
                <div style={{ fontSize: '13px', color: 'var(--ink-secondary)', lineHeight: 1.55 }}>
                  当「累计户数」与「同比 %」落在同一数值列时，直接 <code className="cell-mono">SUM()</code>{' '}
                  不会抛出任何异常，模型会自信地把错误结果写进结论。
                </div>
              </>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', fontSize: '13px' }}>
                <div style={{ padding: '8px 10px', background: 'var(--ok-soft)', borderRadius: '6px', border: '1px solid var(--ok-border)' }}>
                  <div style={{ fontWeight: 700, color: 'var(--ok)' }}>1. 体检 + 封闭算子</div>
                  <div style={{ color: 'var(--ink-secondary)', fontSize: '12px', marginTop: '2px' }}>确定性自动清理，冲突绝不猜值</div>
                </div>
                <div style={{ padding: '8px 10px', background: 'var(--ok-soft)', borderRadius: '6px', border: '1px solid var(--ok-border)' }}>
                  <div style={{ fontWeight: 700, color: 'var(--ok)' }}>2. 四层隐私物理剥离</div>
                  <div style={{ color: 'var(--ink-secondary)', fontSize: '12px', marginTop: '2px' }}>默认 offline 零出网，HMAC 假名化</div>
                </div>
                <div style={{ padding: '8px 10px', background: 'var(--info-soft)', borderRadius: '6px', border: '1px solid var(--info-border)' }}>
                  <div style={{ fontWeight: 700, color: 'var(--info)' }}>3. AST 五道关 MCP</div>
                  <div style={{ color: 'var(--ink-secondary)', fontSize: '12px', marginTop: '2px' }}>拦截越权读盘与混指标求和</div>
                </div>
                <div style={{ padding: '8px 10px', background: 'var(--info-soft)', borderRadius: '6px', border: '1px solid var(--info-border)' }}>
                  <div style={{ fontWeight: 700, color: 'var(--info)' }}>4. 哈希链独立验真</div>
                  <div style={{ color: 'var(--ink-secondary)', fontSize: '12px', marginTop: '2px' }}>改 1 格炸红，断网 replay 自验</div>
                </div>
              </div>
            )}
          </div>
        </motion.div>

        <div
          className={`panel ${stepIdx === 2 ? 'tone-danger' : ''}`}
          data-port="s1-mid-pii"
          style={{ padding: '12px 16px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <ShieldAlert size={18} color={stepIdx === 2 ? 'var(--danger)' : 'var(--ink-muted)'} />
            <div>
              <div style={{ fontSize: '13.5px', fontWeight: 700, color: 'var(--ink-primary)' }}>
                {stepIdx === 2 ? '无脱敏整表直发公网 API' : '《上市企业科技投入》实测盲区'}
              </div>
              <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)', marginTop: '2px' }}>
                {stepIdx === 2
                  ? '自由文本里的身份证号与联系人电话随 CSV 上下文直接出域'
                  : '6,067 行中 4,962 行（81.8%）跨列算术矛盾，最高达 217,348%'}
              </div>
            </div>
          </div>
          <span className={`status-pill ${stepIdx === 2 ? 'danger' : 'warn'}`}>
            {stepIdx === 2 ? 'PII EXPOSED' : '81.8% 矛盾'}
          </span>
        </div>
      </div>

      {/* Right: Downstream AI Outputs */}
      <div className="col-stack">
        <div className="col-label">
          <span>下游 AI / Agent 输出</span>
          <span className="col-label-meta">LLM RESPONSE</span>
        </div>

        <motion.div
          className={`panel ${stepIdx === 1 ? 'tone-danger' : stepIdx === 2 ? 'tone-ok' : ''}`}
          data-port="s1-out-sql"
          initial={false}
          animate={{ opacity: stepIdx >= 1 ? 1 : 0.65 }}
          transition={{ duration: 0.25 }}
        >
          <div className="panel-head">
            <div className="panel-head-title">
              <Cpu size={14} />
              <span>AI 分析回答面板</span>
            </div>
            <span className={`status-pill ${stepIdx === 1 ? 'danger' : stepIdx === 2 ? 'ok' : 'neutral'}`}>
              {stepIdx === 0 ? '等待查询' : stepIdx === 1 ? '静默放大十几倍' : '需先过本地闸门'}
            </span>
          </div>
          <div style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
            {stepIdx === 0 && (
              <div style={{ fontSize: '13.5px', color: 'var(--ink-muted)' }}>
                按 → 观察下游 AI 直接对脏表执行聚合查询后的静默失真结果…
              </div>
            )}
            {stepIdx === 1 && (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
                  <span style={{ fontSize: '13px', color: 'var(--ink-secondary)' }}>AI 返回「累计户数总计」</span>
                  <span className="cell-mono cell-danger" style={{ fontSize: '20px' }}>
                    偏高 10x+
                  </span>
                </div>
                <div
                  style={{
                    padding: '9px 11px',
                    background: 'var(--danger-soft)',
                    border: '1px solid var(--danger-border)',
                    borderRadius: '7px',
                    fontSize: '12.5px',
                    color: 'var(--danger)',
                    lineHeight: 1.5,
                  }}
                >
                  SQL 执行状态：<strong>OK（0 语法错误）</strong><br />
                  实测另案：16 行原表直喂模型，12 个整数心算得 <span className="cell-mono">863,818</span>（真值 <span className="cell-mono">751,716</span>）
                </div>
              </>
            )}
            {stepIdx === 2 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <div style={{ fontSize: '14px', fontWeight: 700, color: 'var(--ok)' }}>
                  核心定位：给 AI 装上体检台 + 保险丝
                </div>
                <div style={{ fontSize: '13px', color: 'var(--ink-secondary)', lineHeight: 1.55 }}>
                  不让生成式模型直接改写原表；先在本地完成诊断、脱敏、守恒试算与人工拍板，再让下游 AI 通过只读受控 MCP 取数。
                </div>
              </div>
            )}
          </div>
        </motion.div>

        <motion.div
          className={`panel ${stepIdx === 2 ? 'tone-danger' : ''}`}
          data-port="s1-out-pii"
          initial={false}
          animate={{ opacity: stepIdx === 2 ? 1 : 0.55 }}
          transition={{ duration: 0.25 }}
        >
          <div className="panel-head">
            <div className="panel-head-title">
              <ShieldAlert size={14} color={stepIdx === 2 ? 'var(--danger)' : undefined} />
              <span>外部云端模型上下文</span>
            </div>
            <span className={`status-pill ${stepIdx === 2 ? 'danger' : 'neutral'}`}>
              {stepIdx === 2 ? '合规红线触发' : '未发送'}
            </span>
          </div>
          <div style={{ padding: '12px 16px', fontSize: '12.5px', color: 'var(--ink-secondary)', lineHeight: 1.55 }}>
            {stepIdx === 2 ? (
              <div>
                <div className="cell-mono cell-danger">prompt_ctx: "... 3301061988****1234, 张* 138****6621 ..."</div>
                <div style={{ marginTop: '4px' }}>
                  整表上传直接违反数据不出域红线，且无审计留痕证明发出了什么。
                </div>
              </div>
            ) : (
              '若直接将未脱敏 CSV 片段拼入 Prompt，会造成个人敏感信息随上下文外泄。'
            )}
          </div>
        </motion.div>
      </div>
    </div>
  );
};
