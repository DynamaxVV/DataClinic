import React, { useMemo, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { BookCheck, CheckCircle2, FileCode2, MessageSquareWarning, Table2, WifiOff } from 'lucide-react';
import { DataTableCard, type TableRowData } from '../DataTableCard';
import { FlowCanvas, type FlowWire } from '../FlowCanvas';

interface SceneProps {
  stepIdx: number;
  printMode?: boolean;
}

export const Scene4RuleFlywheel: React.FC<SceneProps> = ({ stepIdx, printMode = false }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [trace, setTrace] = useState<string | null>(null);

  const isBatch2 = stepIdx === 2;

  const contractRows: TableRowData[] = [
    {
      id: 'c1',
      portId: 's4-row-1',
      traceGroup: 'wu-rule',
      rowTone: isBatch2 ? 'ok' : 'warn',
      cells: {
        id: { text: isBatch2 ? 'B02-1041' : 'B01-0018', mono: true },
        col: { text: '质量要求' },
        val: { text: '无', mono: true, tone: isBatch2 ? 'ok' : 'warn' },
        flag: { text: isBatch2 ? '规则放行' : '疑似伪空值', tone: isBatch2 ? 'ok' : 'warn' },
      },
    },
    {
      id: 'c2',
      portId: 's4-row-2',
      traceGroup: 'wu-rule',
      rowTone: isBatch2 ? 'ok' : 'warn',
      cells: {
        id: { text: isBatch2 ? 'B02-2893' : 'B01-0142', mono: true },
        col: { text: '质量要求' },
        val: { text: '无', mono: true, tone: isBatch2 ? 'ok' : 'warn' },
        flag: { text: isBatch2 ? '规则放行' : '疑似伪空值', tone: isBatch2 ? 'ok' : 'warn' },
      },
    },
    {
      id: 'c3',
      rowTone: 'none',
      dimmed: true,
      cells: {
        id: { text: isBatch2 ? 'B02-4910' : 'B01-0299', mono: true },
        col: { text: '质量要求' },
        val: { text: '合格' },
        flag: { text: '正常值' },
      },
    },
  ];

  const lifecycle = [
    { id: 'draft', label: 'draft', desc: '仅转译封闭规则草案', active: stepIdx >= 1 },
    { id: 'backtested', label: 'backtested', desc: '快照+账本 0 矛盾', active: stepIdx >= 1 },
    { id: 'canary', label: 'canary', desc: '灰度试跑核对', active: stepIdx >= 1 },
    { id: 'enforced', label: 'enforced', desc: 'DC1 令牌晋升生效', active: stepIdx === 2 },
  ];

  const wires = useMemo<FlowWire[]>(() => {
    if (stepIdx === 0) {
      return [
        {
          id: 'w4-1',
          from: 's4-row-1',
          to: 's4-mid-human',
          tone: 'warn',
          animated: true,
          label: '业务灰区',
          traced: trace === 'wu-rule',
        },
        { id: 'w4-2', from: 's4-mid-human', to: 's4-right-card', tone: 'idle' },
      ];
    }
    if (stepIdx === 1) {
      return [
        {
          id: 'w4-1',
          from: 's4-row-1',
          to: 's4-mid-compile',
          tone: 'info',
          animated: true,
          label: '0 行出域',
          traced: trace === 'wu-rule',
        },
        {
          id: 'w4-2',
          from: 's4-mid-compile',
          to: 's4-right-card',
          tone: 'info',
          animated: true,
          label: '0 矛盾',
        },
      ];
    }
    return [
      {
        id: 'w4-1',
        from: 's4-row-1',
        to: 's4-mid-compile',
        tone: 'ok',
        animated: true,
        label: '离线复诊',
        traced: trace === 'wu-rule',
      },
      {
        id: 'w4-2',
        from: 's4-mid-compile',
        to: 's4-right-card',
        tone: 'ok',
        animated: true,
        label: '1.6s',
        traced: trace === 'wu-rule',
      },
    ];
  }, [stepIdx, trace]);

  return (
    <div ref={containerRef} className="three-col-grid wide-center">
      <FlowCanvas
        containerRef={containerRef}
        wires={wires}
        layoutKey={`s4-${stepIdx}-${trace ?? ''}`}
        printMode={printMode}
      />

      {/* Left: Batch 01 -> Batch 02 */}
      <div className="col-stack">
        <div className="col-label">
          <span>{isBatch2 ? '新批次同构分片 02（50,000 行）' : '首批次分片 01（招投标合同）'}</span>
          <span className="col-label-meta">{isBatch2 ? 'BATCH 02' : 'BATCH 01'}</span>
        </div>

        <DataTableCard
          title={isBatch2 ? '招投标_分片02.csv' : '招投标_分片01.csv'}
          meta={isBatch2 ? '50,000 行 · offline' : '2,817 行“无”灰区'}
          icon={<Table2 size={14} />}
          columns={[
            { key: 'id', label: '合同号', mono: true },
            { key: 'col', label: '列名' },
            { key: 'val', label: '原值', mono: true },
            { key: 'flag', label: '诊断态', align: 'right' },
          ]}
          rows={contractRows}
          panelTone={isBatch2 ? 'ok' : 'warn'}
          activeTrace={trace}
          onHoverTrace={setTrace}
        />
      </div>

      {/* Center: Human Reason -> Closed Rule Compiler */}
      <div className="col-stack">
        <div className="col-label">
          <span>人工驳回 → 封闭规则编译器</span>
          <span className="col-label-meta">严禁生成任意代码</span>
        </div>

        <div
          className={`panel ${stepIdx === 0 ? 'tone-warn' : ''}`}
          data-port="s4-mid-human"
          style={{ padding: '12px 14px' }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '13.5px', fontWeight: 700 }}>
              <MessageSquareWarning size={15} color="var(--warn)" />
              <span>审核员中文驳回理由</span>
            </div>
            <span className="status-pill warn">REJECT</span>
          </div>
          <div
            style={{
              padding: '8px 10px',
              background: 'var(--warn-soft)',
              borderRadius: '6px',
              border: '1px solid var(--warn-border)',
              fontSize: '13px',
              color: 'var(--ink-primary)',
              fontWeight: 600,
            }}
          >
            “「无」在质量要求列代表未约定额外条款，不是缺失值。”
          </div>
        </div>

        <motion.div
          className={`panel ${stepIdx === 1 ? 'tone-info' : stepIdx === 2 ? 'tone-ok' : ''}`}
          data-port="s4-mid-compile"
          initial={false}
          animate={{ scale: stepIdx >= 1 ? 1.01 : 1 }}
          transition={{ duration: 0.22 }}
        >
          <div className="panel-head">
            <div className="panel-head-title">
              <FileCode2 size={15} color={stepIdx === 2 ? 'var(--ok)' : 'var(--info)'} />
              <span>5 类封闭声明式规则 + 回测门禁</span>
            </div>
            <span className={`status-pill ${stepIdx === 2 ? 'ok' : 'info'}`}>sentinel_override</span>
          </div>
          <div style={{ padding: '10px 14px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', fontFamily: 'var(--font-mono)' }}>
              仅限：sentinel_override · numeric_guard · column_privacy_policy · conflict_routing_policy · metric_mix_guard
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '6px' }}>
              {lifecycle.map((st) => (
                <div
                  key={st.id}
                  style={{
                    padding: '6px 7px',
                    borderRadius: '6px',
                    background: st.active ? (st.id === 'enforced' ? 'var(--ok-soft)' : 'var(--info-soft)') : 'var(--bg-subtle)',
                    border: `1px solid ${st.active ? (st.id === 'enforced' ? 'var(--ok-border)' : 'var(--info-border)') : 'var(--border-hairline)'}`,
                    textAlign: 'center',
                  }}
                >
                  <div className="cell-mono" style={{ fontSize: '11.5px', fontWeight: 700, color: st.active ? (st.id === 'enforced' ? 'var(--ok)' : 'var(--info)') : 'var(--ink-muted)' }}>
                    {st.label}
                  </div>
                  <div style={{ fontSize: '10.5px', color: 'var(--ink-secondary)', marginTop: '2px' }}>{st.desc}</div>
                </div>
              ))}
            </div>
          </div>
        </motion.div>
      </div>

      {/* Right: Regression Ledger & Offline Re-run */}
      <div className="col-stack">
        <div className="col-label">
          <span>回测与拔网线复诊结果</span>
          <span className="col-label-meta">ZERO-COST REPLAY</span>
        </div>

        <motion.div
          className={`panel ${stepIdx === 2 ? 'tone-ok' : stepIdx === 1 ? 'tone-info' : ''}`}
          data-port="s4-right-card"
          initial={false}
          animate={{ scale: stepIdx === 2 ? 1.015 : 1 }}
          transition={{ duration: 0.24 }}
        >
          <div className="panel-head">
            <div className="panel-head-title">
              {isBatch2 ? <WifiOff size={15} color="var(--ok)" /> : <BookCheck size={15} color="var(--info)" />}
              <span>{isBatch2 ? '拔网线离线复诊实测' : 'golden_regression.jsonl 回测'}</span>
            </div>
            <span className={`status-pill ${isBatch2 ? 'ok' : stepIdx === 1 ? 'info' : 'neutral'}`}>
              {isBatch2 ? 'OFFLINE' : stepIdx === 1 ? '0 历史矛盾' : '待编译'}
            </span>
          </div>

          <div style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: '1fr 1fr',
                gap: '10px',
              }}
            >
              <div style={{ padding: '10px 12px', background: isBatch2 ? 'var(--ok-soft)' : 'var(--bg-subtle)', borderRadius: '8px', border: `1px solid ${isBatch2 ? 'var(--ok-border)' : 'var(--border-hairline)'}` }}>
                <div style={{ fontSize: '12px', color: 'var(--ink-secondary)' }}>历史同类误报</div>
                <div className="cell-mono" style={{ fontSize: '20px', fontWeight: 700, color: isBatch2 ? 'var(--ok)' : 'var(--warn)', marginTop: '4px' }}>
                  {isBatch2 ? '2,817 → 0' : '2,817 行'}
                </div>
              </div>
              <div style={{ padding: '10px 12px', background: isBatch2 ? 'var(--ok-soft)' : 'var(--bg-subtle)', borderRadius: '8px', border: `1px solid ${isBatch2 ? 'var(--ok-border)' : 'var(--border-hairline)'}` }}>
                <div style={{ fontSize: '12px', color: 'var(--ink-secondary)' }}>复诊耗时 / 外网消耗</div>
                <div className="cell-mono" style={{ fontSize: '15.5px', fontWeight: 700, color: isBatch2 ? 'var(--ok)' : 'var(--ink-muted)', marginTop: '6px', whiteSpace: 'nowrap' }}>
                  {isBatch2 ? '1.6s · 0 Token' : '待触发'}
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12.5px', color: 'var(--ink-secondary)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <CheckCircle2 size={14} color={isBatch2 ? 'var(--ok)' : 'var(--info)'} />
                <span>规则精确绑定同机构同构周期表与跨月分片</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <CheckCircle2 size={14} color={isBatch2 ? 'var(--ok)' : 'var(--info)'} />
                <span>不夸大跨公司自动复用，先稳吃周期导出高频刚需</span>
              </div>
            </div>
          </div>
        </motion.div>
      </div>
    </div>
  );
};
