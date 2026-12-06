import React, { useMemo, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { CheckCircle2, Cpu, FileLock2, Hand, Layers, ShieldCheck, Table2 } from 'lucide-react';
import { DataTableCard, type TableRowData } from '../DataTableCard';
import { FlowCanvas, type FlowWire } from '../FlowCanvas';

interface SceneProps {
  stepIdx: number;
  printMode?: boolean;
}

export const Scene2TriagePrivacy: React.FC<SceneProps> = ({ stepIdx, printMode = false }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [trace, setTrace] = useState<string | null>(null);

  const sourceRows: TableRowData[] = [
    {
      id: 'p1',
      portId: 's2-row-auto1',
      traceGroup: 'auto-clean',
      rowTone: stepIdx >= 0 ? 'ok' : 'none',
      cells: {
        col: { text: '总泊位数', mono: true },
        sample: { text: '120.0 → 120', mono: true, tone: 'ok' },
        issue: { text: '纯整型 .0 漂移' },
      },
    },
    {
      id: 'p2',
      portId: 's2-row-auto2',
      traceGroup: 'auto-clean',
      rowTone: stepIdx >= 0 ? 'ok' : 'none',
      cells: {
        col: { text: '完全重复行', mono: true },
        sample: { text: '12 行精确重复', mono: true, tone: 'ok' },
        issue: { text: '确定性去重' },
      },
    },
    {
      id: 'p3',
      portId: 's2-row-human',
      traceGroup: 'human-gate',
      rowTone: stepIdx >= 1 ? 'warn' : 'none',
      cells: {
        col: { text: '高德经度坐标', mono: true, tone: stepIdx >= 1 ? 'warn' : 'default' },
        sample: { text: '0.0 (2,453 行)', mono: true, tone: stepIdx >= 1 ? 'warn' : 'default' },
        issue: { text: '6 列零占位缺失' },
      },
    },
    {
      id: 'p4',
      portId: 's2-row-pii',
      traceGroup: 'pii-mask',
      rowTone: stepIdx === 2 ? 'info' : 'none',
      cells: {
        col: { text: '备注 / 住所', mono: true },
        sample: { text: '含身份证与人名', mono: true, tone: stepIdx === 2 ? 'info' : 'default' },
        issue: { text: '敏感 PII 风险' },
      },
    },
  ];

  const privacyLayers = [
    { id: 'L1', name: 'L1 列级强校验位', detail: '身份证 Mod-11 / 银行卡 Luhn / 号段', active: stepIdx === 2 },
    { id: 'L2', name: 'L2 值级上下文消歧', detail: '区分 11 位订单/证书号与手机号', active: stepIdx === 2 },
    { id: 'L3', name: 'L3 <8B 已知值追踪', detail: '阻断脱敏后跨列残留传染', active: stepIdx === 2 },
    { id: 'L4', name: 'L4 37MB 离线 CPU NER', detail: '0.2ms/格 · 临平 5 万行阴性 0 误杀', active: stepIdx === 2 },
  ];

  const wires = useMemo<FlowWire[]>(() => {
    return [
      {
        id: 'w-auto',
        from: 's2-row-auto1',
        to: 's2-mid-auto',
        tone: 'ok',
        animated: stepIdx === 0,
        traced: trace === 'auto-clean',
      },
      {
        id: 'w-human',
        from: 's2-row-human',
        to: 's2-mid-human',
        tone: stepIdx >= 1 ? 'warn' : 'idle',
        animated: stepIdx === 1,
        label: stepIdx === 1 ? '禁猜值' : undefined,
        traced: trace === 'human-gate',
      },
      {
        id: 'w-pii',
        from: 's2-row-pii',
        to: 's2-mid-pii',
        tone: stepIdx === 2 ? 'info' : 'idle',
        animated: stepIdx === 2,
        traced: trace === 'pii-mask',
      },
      {
        id: 'w-mid-right-1',
        from: 's2-mid-auto',
        to: 's2-right-save',
        tone: stepIdx === 0 ? 'ok' : 'idle',
        animated: stepIdx === 0,
      },
      {
        id: 'w-mid-right-2',
        from: 's2-mid-human',
        to: 's2-right-human',
        tone: stepIdx === 1 ? 'warn' : 'idle',
        animated: stepIdx === 1,
        traced: trace === 'human-gate',
      },
      {
        id: 'w-mid-right-3',
        from: 's2-mid-pii',
        to: 's2-right-audit',
        tone: stepIdx === 2 ? 'ok' : 'idle',
        animated: stepIdx === 2,
        label: stepIdx === 2 ? '0 泄漏' : undefined,
        traced: trace === 'pii-mask',
      },
    ];
  }, [stepIdx, trace]);

  return (
    <div ref={containerRef} className="three-col-grid wide-center">
      <FlowCanvas
        containerRef={containerRef}
        wires={wires}
        layoutKey={`s2-${stepIdx}-${trace ?? ''}`}
        printMode={printMode}
      />

      {/* Left: Source table */}
      <div className="col-stack">
        <div className="col-label">
          <span>只读体检样本</span>
          <span className="col-label-meta">拱墅停车场 2,479 行</span>
        </div>

        <DataTableCard
          title="拱墅停车场基本信息.csv"
          meta="2,479 行 · 确定性体检"
          icon={<Table2 size={14} />}
          columns={[
            { key: 'col', label: '列 / 病灶' },
            { key: 'sample', label: '实测特征', mono: true },
            { key: 'issue', label: '判定类型' },
          ]}
          rows={sourceRows}
          activeTrace={trace}
          onHoverTrace={setTrace}
          footer={
            <div style={{ padding: '8px 12px', background: '#faf8f3', borderTop: '1px solid var(--border-hairline)', fontSize: '12px', color: 'var(--ink-secondary)' }}>
              原则：<strong>绝对确定才自动，沾业务语义一律交人</strong>
            </div>
          }
        />
      </div>

      {/* Center: Three routing lanes */}
      <div className="col-stack">
        <div className="col-label">
          <span>本地闸门分流与四层隐私链</span>
          <span className="col-label-meta">src/prove · src/privacy</span>
        </div>

        <div className={`panel ${stepIdx === 0 ? 'tone-ok' : ''}`} data-port="s2-mid-auto" style={{ padding: '11px 14px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '7px', fontWeight: 700, fontSize: '13.5px' }}>
              <CheckCircle2 size={16} color="var(--ok)" />
              <span>5 类封闭算子 · SAVEPOINT 试算</span>
            </div>
            <span className="status-pill ok">AUTO_APPROVED</span>
          </div>
          <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)', marginTop: '5px' }}>
            DropRedundant · NormalizeFormat · MapDict · DeduplicateExact · QuarantineRows
          </div>
        </div>

        <motion.div
          className={`panel ${stepIdx === 1 ? 'tone-warn' : ''}`}
          data-port="s2-mid-human"
          initial={false}
          animate={{ scale: stepIdx === 1 ? 1.015 : 1 }}
          transition={{ duration: 0.24 }}
          style={{ padding: '12px 14px' }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '7px', fontWeight: 700, fontSize: '13.5px', color: stepIdx === 1 ? 'var(--warn)' : 'var(--ink-primary)' }}>
              <Hand size={16} color="var(--warn)" />
              <span>高危待裁闸口（YOUR CALL）</span>
            </div>
            <span className="status-pill warn">AWAITING_HUMAN</span>
          </div>
          <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)', marginTop: '6px', lineHeight: 1.5 }}>
            6 个经纬度坐标列大量 <code className="cell-mono">0</code> 占位、主键打平冲突（<code className="cell-mono">ambiguous_tie</code>）强制拦截，绝不自动覆盖真值。
          </div>
        </motion.div>

        <div className={`panel ${stepIdx === 2 ? 'tone-info' : ''}`} data-port="s2-mid-pii">
          <div className="panel-head">
            <div className="panel-head-title">
              <Layers size={14} color="var(--info)" />
              <span>四层本地隐私检测链</span>
            </div>
            <span className="status-pill info">HMAC Base32</span>
          </div>
          <div style={{ padding: '8px 12px', display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px' }}>
            {privacyLayers.map((layer) => (
              <div
                key={layer.id}
                style={{
                  padding: '6px 8px',
                  borderRadius: '6px',
                  background: layer.active ? 'var(--info-soft)' : 'var(--bg-subtle)',
                  border: `1px solid ${layer.active ? 'var(--info-border)' : 'var(--border-hairline)'}`,
                }}
              >
                <div style={{ fontSize: '12px', fontWeight: 700, color: layer.active ? 'var(--info)' : 'var(--ink-primary)' }}>
                  {layer.name}
                </div>
                <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginTop: '2px' }}>
                  {layer.detail}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Right: Output proofs */}
      <div className="col-stack">
        <div className="col-label">
          <span>状态结果与出域留档</span>
          <span className="col-label-meta">LOCAL AUDIT</span>
        </div>

        <div
          className={`panel ${stepIdx === 0 ? 'tone-ok' : ''}`}
          data-port="s2-right-save"
          style={{ padding: '11px 14px', opacity: stepIdx === 0 ? 1 : 0.72 }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: '13.5px', fontWeight: 700 }}>行守恒四元组校验</span>
            <span className="status-pill ok">0 丢行</span>
          </div>
          <div className="cell-mono" style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginTop: '6px' }}>
            raw == clean + quarantined + deduplicated
          </div>
        </div>

        <div
          className={`panel ${stepIdx === 1 ? 'tone-warn' : ''}`}
          data-port="s2-right-human"
          style={{ padding: '12px 14px', opacity: stepIdx >= 1 ? 1 : 0.6 }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: '13.5px', fontWeight: 700 }}>Local Studio 人工裁决</span>
            <span className="status-pill warn">A / Q / R 单键</span>
          </div>
          <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)', marginTop: '6px', lineHeight: 1.5 }}>
            同屏展示 P1–P99 分布直方图与病灶样本列，由业务员拍板批准、隔离或驳回沉淀规则。
          </div>
        </div>

        <motion.div
          className={`panel ${stepIdx === 2 ? 'tone-ok' : ''}`}
          data-port="s2-right-audit"
          initial={false}
          animate={{ opacity: stepIdx === 2 ? 1 : 0.6 }}
          transition={{ duration: 0.24 }}
        >
          <div className="panel-head">
            <div className="panel-head-title">
              <FileLock2 size={14} color="var(--ok)" />
              <span>outbound_payload.json</span>
            </div>
            <span className="status-pill ok">Fail-Closed</span>
          </div>
          <div style={{ padding: '11px 14px', display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12.5px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span style={{ color: 'var(--ink-secondary)' }}>手机 / 身份证实测外泄</span>
              <span className="cell-mono cell-ok" style={{ fontSize: '15px' }}>0 / 0</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span style={{ color: 'var(--ink-secondary)' }}>高敏模式物理断网</span>
              <span className="cell-mono cell-info">--mode offline</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', color: 'var(--ink-secondary)', marginTop: '2px' }}>
              <Cpu size={13} color="var(--ok)" />
              <span>37MB ONNX 跑纯本机 CPU，不依赖外部云接口</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', color: 'var(--ok)', fontWeight: 600 }}>
              <ShieldCheck size={13} />
              <span>严分「不出境」与「不出域」，全包留档上链</span>
            </div>
          </div>
        </motion.div>
      </div>
    </div>
  );
};
