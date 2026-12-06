import React, { useMemo, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { AlertOctagon, CheckCircle2, FileCheck2, Link2, ShieldAlert, ShieldCheck, Terminal } from 'lucide-react';
import { DataTableCard, type TableRowData } from '../DataTableCard';
import { FlowCanvas, type FlowWire } from '../FlowCanvas';

interface SceneProps {
  stepIdx: number;
  printMode?: boolean;
}

export const Scene5TamperVerify: React.FC<SceneProps> = ({ stepIdx, printMode = false }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [trace, setTrace] = useState<string | null>(null);

  const isTampered = stepIdx === 1;
  const isReplay = stepIdx === 2;

  const snapRows: TableRowData[] = [
    {
      id: 't1',
      portId: 's5-row-1',
      rowTone: 'none',
      cells: {
        id: { text: '#001', mono: true },
        name: { text: '武林广场地下车库' },
        slots: { text: '320', mono: true },
      },
    },
    {
      id: 't2',
      portId: 's5-row-2',
      traceGroup: 'tamper-cell',
      rowTone: isTampered ? 'danger' : 'ok',
      cells: {
        id: { text: '#002', mono: true },
        name: { text: '湖墅南路公共泊位' },
        slots: {
          text: isTampered ? '121 (+1 偷改)' : '120',
          mono: true,
          tone: isTampered ? 'danger' : 'ok',
        },
      },
    },
    {
      id: 't3',
      rowTone: 'none',
      cells: {
        id: { text: '#003', mono: true },
        name: { text: '运河广场地面车场' },
        slots: { text: '88', mono: true },
      },
    },
  ];

  const blocks = [
    { id: '#1', label: 'source_ingest', hash: 'a41e…8c20', broken: false },
    { id: '#2', label: 'table_stream_sha256', hash: isTampered ? '3b02…d94c ≠ 9f4c…a81e' : '9f4c…a81e', broken: isTampered },
    { id: '#3', label: 'conservation_quad', hash: isTampered ? 'CHAIN_BROKEN' : '7e11…40b2', broken: isTampered },
    { id: '#4', label: 'gate_receipt_head', hash: isTampered ? 'MISMATCH' : 'c02f…e719', broken: isTampered },
  ];

  const wires = useMemo<FlowWire[]>(() => {
    if (isTampered) {
      return [
        {
          id: 'w5-1',
          from: 's5-row-2',
          to: 's5-mid-chain',
          tone: 'danger',
          animated: true,
          label: '改 1 格',
          traced: trace === 'tamper-cell',
        },
        {
          id: 'w5-2',
          from: 's5-mid-chain',
          to: 's5-right-verify',
          tone: 'danger',
          animated: true,
          blocked: true,
          label: '哈希断链',
        },
      ];
    }
    return [
      {
        id: 'w5-1',
        from: 's5-row-2',
        to: 's5-mid-chain',
        tone: 'ok',
        animated: true,
        label: 'SHA-256',
        traced: trace === 'tamper-cell',
      },
      {
        id: 'w5-2',
        from: 's5-mid-chain',
        to: isReplay ? 's5-right-replay' : 's5-right-verify',
        tone: 'ok',
        animated: true,
        label: isReplay ? '离线交付' : '6/6 全绿',
      },
    ];
  }, [isTampered, isReplay, trace]);

  return (
    <div ref={containerRef} className="three-col-grid wide-center">
      <FlowCanvas
        containerRef={containerRef}
        wires={wires}
        layoutKey={`s5-${stepIdx}-${trace ?? ''}`}
        printMode={printMode}
      />

      {/* Left: Snapshot & Conservation */}
      <div className="col-stack">
        <div className="col-label">
          <span>库内表内容与行守恒</span>
          <span className="col-label-meta">{isTampered ? '副本篡改演示' : 'verified_gate.duckdb'}</span>
        </div>

        <DataTableCard
          title="verified_gate.duckdb"
          meta={isTampered ? 'Row #002 泊位数 +1' : '三表流式内容哈希'}
          columns={[
            { key: 'id', label: '行号', mono: true },
            { key: 'name', label: '业务实体' },
            { key: 'slots', label: '泊位数', mono: true, align: 'right' },
          ]}
          rows={snapRows}
          panelTone={isTampered ? 'danger' : 'ok'}
          activeTrace={trace}
          onHoverTrace={setTrace}
        />

        <div className={`panel ${isTampered ? 'tone-danger' : 'tone-ok'}`} style={{ padding: '11px 14px' }}>
          <div style={{ fontSize: '12px', fontWeight: 700, color: 'var(--ink-secondary)', marginBottom: '6px' }}>
            四元组行守恒公式（零丢行验证）
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontFamily: 'var(--font-mono)', fontSize: '13px', fontWeight: 700 }}>
            <span>raw(2479)</span>
            <span>==</span>
            <span className="cell-ok">clean(2415)</span>
            <span>+</span>
            <span className="cell-warn">quar(52)</span>
            <span>+</span>
            <span className="cell-info">dedup(12)</span>
          </div>
        </div>
      </div>

      {/* Center: Hash Chain */}
      <div className="col-stack">
        <div className="col-label">
          <span>audit_lineage_log 哈希链</span>
          <span className="col-label-meta">prev_hash → entry_hash</span>
        </div>

        <motion.div
          className={`panel ${isTampered ? 'tone-danger' : 'tone-ok'}`}
          data-port="s5-mid-chain"
          initial={false}
          animate={{ scale: isTampered ? 1.015 : 1 }}
          transition={{ duration: 0.22 }}
        >
          <div className="panel-head">
            <div className="panel-head-title">
              <Link2 size={15} color={isTampered ? 'var(--danger)' : 'var(--ok)'} />
              <span>SHA-256 连续链式存证</span>
            </div>
            <span className={`status-pill ${isTampered ? 'danger' : 'ok'}`}>
              {isTampered ? '链路断裂' : '全链一致'}
            </span>
          </div>
          <div style={{ padding: '11px 14px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {blocks.map((blk) => (
              <div
                key={blk.id}
                style={{
                  padding: '8px 11px',
                  borderRadius: '7px',
                  background: blk.broken ? 'var(--danger-soft)' : 'var(--ok-soft)',
                  border: `1px solid ${blk.broken ? 'var(--danger-border)' : 'var(--ok-border)'}`,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '10px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  {blk.broken ? (
                    <AlertOctagon size={14} color="var(--danger)" />
                  ) : (
                    <CheckCircle2 size={14} color="var(--ok)" />
                  )}
                  <span className="cell-mono" style={{ fontSize: '12.5px', fontWeight: 700, color: blk.broken ? 'var(--danger)' : 'var(--ink-primary)' }}>
                    {blk.id} {blk.label}
                  </span>
                </div>
                <span className="cell-mono" style={{ fontSize: '11.5px', fontWeight: 700, color: blk.broken ? 'var(--danger)' : 'var(--ok)' }}>
                  {blk.hash}
                </span>
              </div>
            ))}
          </div>
        </motion.div>
      </div>

      {/* Right: Independent Verifier + Offline replay.html */}
      <div className="col-stack">
        <div className="col-label">
          <span>物理零共享独立验真</span>
          <span className="col-label-meta">src/verify/</span>
        </div>

        <motion.div
          className={`panel ${isTampered ? 'tone-danger' : !isReplay ? 'tone-ok' : ''}`}
          data-port="s5-right-verify"
          initial={false}
          animate={{ opacity: isReplay ? 0.55 : 1 }}
          transition={{ duration: 0.22 }}
        >
          <div className="panel-head">
            <div className="panel-head-title">
              <Terminal size={14} color={isTampered ? 'var(--danger)' : 'var(--ok)'} />
              <span>npm run verify</span>
            </div>
            <span className={`status-pill ${isTampered ? 'danger' : 'ok'}`}>
              {isTampered ? 'CHAIN_BROKEN' : '6 / 6 PASS'}
            </span>
          </div>
          <div style={{ padding: '12px 14px', fontSize: '12.5px', lineHeight: 1.55 }}>
            {isTampered ? (
              <div style={{ color: 'var(--danger)', fontWeight: 600 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '4px' }}>
                  <ShieldAlert size={15} />
                  <span>当场捕获单格篡改（Exit Code 1）</span>
                </div>
                <div className="cell-mono" style={{ fontSize: '12px' }}>
                  table_content_sha256 mismatch at entry #2 → 拒绝放行
                </div>
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', color: 'var(--ink-secondary)' }}>
                <div style={{ color: 'var(--ok)', fontWeight: 700, display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <ShieldCheck size={15} />
                  <span>141 张去重真实表全绿 · 267/267 单测通过</span>
                </div>
                <div>与编译模块物理零代码共享，杜绝“既当运动员又当裁判”。</div>
              </div>
            )}
          </div>
        </motion.div>

        <motion.div
          className={`panel ${isReplay ? 'tone-ok' : ''}`}
          data-port="s5-right-replay"
          initial={false}
          animate={{ opacity: isReplay ? 1 : 0.6 }}
          transition={{ duration: 0.22 }}
        >
          <div className="panel-head">
            <div className="panel-head-title">
              <FileCheck2 size={14} color="var(--ok)" />
              <span>replay.html（零外链离线交付）</span>
            </div>
            <span className={`status-pill ${isReplay ? 'ok' : 'neutral'}`}>
              {isReplay ? '断网自验' : '交付物'}
            </span>
          </div>
          <div style={{ padding: '12px 14px', fontSize: '12.5px', color: 'var(--ink-secondary)', lineHeight: 1.55 }}>
            <div>
              <strong>不对外裸发含原表的 .duckdb</strong>：只交付脱敏后的单文件 <code className="cell-mono">replay.html</code> +{' '}
              <code className="cell-mono">gate_receipt.json</code>。
            </div>
            <div style={{ marginTop: '5px', color: 'var(--ok)', fontWeight: 600 }}>
              内置 WebCrypto + 纯 JS FIPS 180-4 SHA-256，拔网线双击一键重算验真。
            </div>
          </div>
        </motion.div>
      </div>
    </div>
  );
};
