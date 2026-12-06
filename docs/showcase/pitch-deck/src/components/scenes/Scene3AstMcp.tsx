import React, { useMemo, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { Database, Lock, ShieldAlert, ShieldCheck, Terminal } from 'lucide-react';
import { DataTableCard, type TableRowData } from '../DataTableCard';
import { FlowCanvas, type FlowWire } from '../FlowCanvas';

interface SceneProps {
  stepIdx: number;
  printMode?: boolean;
}

export const Scene3AstMcp: React.FC<SceneProps> = ({ stepIdx, printMode = false }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [trace, setTrace] = useState<string | null>(null);

  const dbObjects: TableRowData[] = [
    {
      id: 'obj-raw',
      portId: 's3-db-raw',
      traceGroup: 'blocked-raw',
      rowTone: stepIdx === 1 ? 'danger' : 'none',
      cells: {
        name: { text: 'raw_immutable_snapshot', mono: true },
        access: { text: 'LOCKED', mono: true, tone: 'danger' },
      },
    },
    {
      id: 'obj-quar',
      portId: 's3-db-quar',
      rowTone: 'none',
      dimmed: stepIdx === 2,
      cells: {
        name: { text: 'quarantine_conflicts', mono: true },
        access: { text: 'ISOLATED', mono: true, tone: 'warn' },
      },
    },
    {
      id: 'obj-audit',
      portId: 's3-db-audit',
      rowTone: 'none',
      dimmed: stepIdx === 2,
      cells: {
        name: { text: 'audit_lineage_log', mono: true },
        access: { text: 'HASH CHAIN', mono: true, tone: 'info' },
      },
    },
    {
      id: 'obj-clean',
      portId: 's3-db-clean',
      traceGroup: 'clean-pass',
      rowTone: stepIdx === 2 ? 'ok' : stepIdx === 0 ? 'ok' : 'none',
      cells: {
        name: { text: 'clean_verified_view', mono: true, tone: 'ok' },
        access: { text: 'EXCLUDE PII', mono: true, tone: 'ok' },
      },
    },
  ];

  const cleanResultRows: TableRowData[] = [
    {
      id: 'res-1',
      portId: 's3-res-1',
      traceGroup: 'clean-pass',
      rowTone: stepIdx === 2 ? 'ok' : 'none',
      cells: {
        kind: { text: '累计户数（按期分组）' },
        val: { text: '751,716', mono: true, tone: 'ok' },
      },
    },
    {
      id: 'res-2',
      traceGroup: 'clean-pass',
      rowTone: stepIdx === 2 ? 'ok' : 'none',
      cells: {
        kind: { text: '同比增幅均值（%）' },
        val: { text: '11.20%', mono: true, tone: 'ok' },
      },
    },
  ];

  const astChecks = [
    { id: 'c1', label: '1. 单语句白名单（禁多语句堆叠）', status: stepIdx === 1 ? 'pass' : stepIdx === 2 ? 'ok' : 'idle' },
    { id: 'c2', label: '2. 仅允许只读 SELECT AST', status: stepIdx === 1 ? 'pass' : stepIdx === 2 ? 'ok' : 'idle' },
    { id: 'c3', label: '3. 仅允许查 clean_verified_view', status: stepIdx === 1 ? 'fail' : stepIdx === 2 ? 'ok' : 'idle' },
    { id: 'c4', label: '4. 禁 read_csv / 外部访问硬锁', status: stepIdx === 1 ? 'fail' : stepIdx === 2 ? 'ok' : 'idle' },
    { id: 'c5', label: '5. clinic.semantic.yaml 混指标护栏', status: stepIdx === 1 ? 'fail' : stepIdx === 2 ? 'ok' : 'idle' },
  ];

  const wires = useMemo<FlowWire[]>(() => {
    if (stepIdx === 0) {
      return [
        { id: 'w-init', from: 's3-db-clean', to: 's3-gate-box', tone: 'info', animated: true },
        { id: 'w-init2', from: 's3-gate-box', to: 's3-right-mcp', tone: 'idle' },
      ];
    }
    if (stepIdx === 1) {
      return [
        {
          id: 'w-block-raw',
          from: 's3-db-raw',
          to: 's3-gate-box',
          tone: 'danger',
          blocked: true,
          animated: true,
          label: '禁查原表',
          traced: trace === 'blocked-raw',
        },
        {
          id: 'w-block-out',
          from: 's3-gate-box',
          to: 's3-right-reject',
          tone: 'danger',
          animated: true,
          dashed: true,
          label: '已拦截',
        },
      ];
    }
    return [
      {
        id: 'w-pass-clean',
        from: 's3-db-clean',
        to: 's3-gate-box',
        tone: 'ok',
        animated: true,
        traced: trace === 'clean-pass',
      },
      {
        id: 'w-pass-out',
        from: 's3-gate-box',
        to: 's3-right-mcp',
        tone: 'ok',
        animated: true,
        label: '7ms 放行',
        traced: trace === 'clean-pass',
      },
    ];
  }, [stepIdx, trace]);

  return (
    <div ref={containerRef} className="three-col-grid wide-center">
      <FlowCanvas
        containerRef={containerRef}
        wires={wires}
        layoutKey={`s3-${stepIdx}-${trace ?? ''}`}
        printMode={printMode}
      />

      {/* Left: DuckDB Container */}
      <div className="col-stack">
        <div className="col-label">
          <span>单文件只读数据容器</span>
          <span className="col-label-meta">verified_gate.duckdb</span>
        </div>

        <DataTableCard
          title="verified_gate.duckdb"
          meta="READ_ONLY · 外部访问=false"
          icon={<Database size={14} />}
          columns={[
            { key: 'name', label: '容器对象', mono: true },
            { key: 'access', label: '访问契约', mono: true, align: 'right' },
          ]}
          rows={dbObjects}
          panelTone={stepIdx === 0 ? 'info' : stepIdx === 2 ? 'ok' : 'none'}
          activeTrace={trace}
          onHoverTrace={setTrace}
          footer={
            <div style={{ padding: '9px 12px', background: '#faf8f3', borderTop: '1px solid var(--border-hairline)', fontSize: '12px', color: 'var(--ink-secondary)', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Lock size={13} color="var(--info)" />
              <span>物理剥离敏感列：</span>
              <code className="cell-mono">SELECT * EXCLUDE (...)</code>
            </div>
          }
        />
      </div>

      {/* Center: 5-Layer AST Gate */}
      <div className="col-stack">
        <div className="col-label">
          <span>DuckDB 原生 AST 五道关 + 语义护栏</span>
          <span className="col-label-meta">54 条正反 SQL 用例全通过（35 拦 19 放）</span>
        </div>

        <motion.div
          className={`panel ${stepIdx === 1 ? 'tone-danger' : stepIdx === 2 ? 'tone-ok' : 'tone-info'}`}
          data-port="s3-gate-box"
          initial={false}
          animate={{ scale: stepIdx >= 1 ? 1.01 : 1 }}
          transition={{ duration: 0.22 }}
        >
          <div className="panel-head">
            <div className="panel-head-title">
              {stepIdx === 1 ? (
                <ShieldAlert size={16} color="var(--danger)" />
              ) : (
                <ShieldCheck size={16} color={stepIdx === 2 ? 'var(--ok)' : 'var(--info)'} />
              )}
              <span>Query-Gate · json_serialize_sql AST</span>
            </div>
            <span className={`status-pill ${stepIdx === 1 ? 'danger' : stepIdx === 2 ? 'ok' : 'info'}`}>
              {stepIdx === 1 ? '红盾拦截' : stepIdx === 2 ? '绿盾放行' : '就绪'}
            </span>
          </div>

          <div style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {astChecks.map((item) => {
              const bg =
                item.status === 'fail'
                  ? 'var(--danger-soft)'
                  : item.status === 'ok'
                    ? 'var(--ok-soft)'
                    : 'var(--bg-subtle)';
              const border =
                item.status === 'fail'
                  ? 'var(--danger-border)'
                  : item.status === 'ok'
                    ? 'var(--ok-border)'
                    : 'var(--border-hairline)';
              const color =
                item.status === 'fail'
                  ? 'var(--danger)'
                  : item.status === 'ok'
                    ? 'var(--ok)'
                    : 'var(--ink-primary)';
              return (
                <div
                  key={item.id}
                  style={{
                    padding: '7px 11px',
                    borderRadius: '7px',
                    background: bg,
                    border: `1px solid ${border}`,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    fontSize: '13px',
                    fontWeight: 600,
                    color,
                  }}
                >
                  <span>{item.label}</span>
                  <span className="cell-mono" style={{ fontSize: '11.5px' }}>
                    {item.status === 'fail' ? 'BLOCKED' : item.status === 'ok' ? 'PASS' : 'ARMED'}
                  </span>
                </div>
              );
            })}
          </div>
        </motion.div>
      </div>

      {/* Right: Red Shield vs Green Shield MCP Response */}
      <div className="col-stack">
        <div className="col-label">
          <span>下游 MCP 试探响应</span>
          <span className="col-label-meta">STDIO METERING MCP</span>
        </div>

        <motion.div
          className={`panel ${stepIdx === 1 ? 'tone-danger' : ''}`}
          data-port="s3-right-reject"
          initial={false}
          animate={{ opacity: stepIdx === 1 ? 1 : 0.45 }}
          transition={{ duration: 0.22 }}
        >
          <div className="panel-head">
            <div className="panel-head-title">
              <ShieldAlert size={14} color="var(--danger)" />
              <span>越权 / 混指标探测</span>
            </div>
            <span className="status-pill danger">QUERY_REJECTED</span>
          </div>
          <div style={{ padding: '10px 14px', display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '12.5px' }}>
            <div className="cell-mono cell-danger">✕ SELECT * FROM raw_immutable_snapshot</div>
            <div className="cell-mono cell-danger">✕ SELECT * FROM read_csv(&apos;/etc/passwd&apos;)</div>
            <div className="cell-mono cell-danger">✕ SELECT SUM(指标数值)  -- 缺 GROUP BY 统计类型</div>
          </div>
        </motion.div>

        <motion.div
          className={`panel ${stepIdx === 2 ? 'tone-ok' : ''}`}
          data-port="s3-right-mcp"
          initial={false}
          animate={{ opacity: stepIdx === 2 ? 1 : 0.55 }}
          transition={{ duration: 0.22 }}
        >
          <div className="panel-head">
            <div className="panel-head-title">
              <Terminal size={14} color="var(--ok)" />
              <span>合规只读查询回执</span>
            </div>
            <span className="status-pill ok">7 ms</span>
          </div>
          <table className="data-table">
            <thead>
              <tr>
                <th>统计类型</th>
                <th style={{ textAlign: 'right' }}>精确聚合值</th>
              </tr>
            </thead>
            <tbody>
              {cleanResultRows.map((r) => (
                <tr
                  key={r.id}
                  className={`data-row interactive ${trace === 'clean-pass' ? 'traced' : ''} ${stepIdx === 2 ? 'tone-ok' : ''}`}
                  onMouseEnter={() => setTrace('clean-pass')}
                  onMouseLeave={() => setTrace(null)}
                >
                  <td>{r.cells.kind.text}</td>
                  <td className="cell-mono cell-ok" style={{ textAlign: 'right' }}>
                    {r.cells.val.text}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div
            style={{
              padding: '9px 14px',
              background: stepIdx === 2 ? 'var(--ok-soft)' : '#faf8f3',
              borderTop: '1px solid var(--border-hairline)',
              display: 'flex',
              justifyContent: 'space-between',
              fontSize: '12.5px',
              fontWeight: 700,
              color: stepIdx === 2 ? 'var(--ok)' : 'var(--ink-secondary)',
            }}
          >
            <span>单次估算节省上下文 Token</span>
            <span className="cell-mono">349,141 Token</span>
          </div>
        </motion.div>
      </div>
    </div>
  );
};
