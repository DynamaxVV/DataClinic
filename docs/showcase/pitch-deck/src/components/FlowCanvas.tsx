import React, { useLayoutEffect, useState } from 'react';

export interface FlowWire {
  id: string;
  from: string;
  to: string;
  tone: 'idle' | 'info' | 'ok' | 'danger' | 'warn';
  animated?: boolean;
  blocked?: boolean;
  dashed?: boolean;
  label?: string;
  traced?: boolean;
}

interface ComputedWire extends FlowWire {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

interface FlowCanvasProps {
  containerRef: React.RefObject<HTMLDivElement | null>;
  wires: FlowWire[];
  layoutKey: string;
  printMode?: boolean;
}

const TONE_COLOR: Record<FlowWire['tone'], string> = {
  idle: '#cbc6b9',
  info: '#2352a1',
  ok: '#19714e',
  danger: '#c62828',
  warn: '#b4690e',
};

function estimateLabelWidth(text: string): number {
  let w = 0;
  for (const ch of text) {
    w += /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch) ? 11.5 : 6.8;
  }
  return Math.ceil(w) + 14;
}

export const FlowCanvas: React.FC<FlowCanvasProps> = ({
  containerRef,
  wires,
  layoutKey,
  printMode = false,
}) => {
  const [computed, setComputed] = useState<ComputedWire[]>([]);

  useLayoutEffect(() => {
    const measure = () => {
      const root = containerRef.current;
      if (!root) return;
      const rootRect = root.getBoundingClientRect();
      if (rootRect.width === 0 || rootRect.height === 0) return;

      const scaleX = root.offsetWidth / rootRect.width;
      const scaleY = root.offsetHeight / rootRect.height;

      const next: ComputedWire[] = [];
      for (const wire of wires) {
        const fromEl = root.querySelector(`[data-port="${wire.from}"]`) as HTMLElement | null;
        const toEl = root.querySelector(`[data-port="${wire.to}"]`) as HTMLElement | null;
        if (!fromEl || !toEl) continue;

        const r1 = fromEl.getBoundingClientRect();
        const r2 = toEl.getBoundingClientRect();

        const x1 = (r1.right - rootRect.left) * scaleX;
        const y1 = (r1.top + r1.height / 2 - rootRect.top) * scaleY;
        const x2 = (r2.left - rootRect.left) * scaleX;
        const y2 = (r2.top + r2.height / 2 - rootRect.top) * scaleY;

        next.push({ ...wire, x1, y1, x2, y2 });
      }
      setComputed(next);
    };

    measure();
    const raf1 = requestAnimationFrame(measure);
    const raf2 = requestAnimationFrame(() => requestAnimationFrame(measure));
    const timer = window.setTimeout(measure, 240);

    const observer = new ResizeObserver(measure);
    if (containerRef.current) {
      observer.observe(containerRef.current);
    }

    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      window.clearTimeout(timer);
      observer.disconnect();
    };
  }, [containerRef, wires, layoutKey]);

  return (
    <svg className="flow-svg-layer" aria-hidden="true">
      <defs>
        {(['idle', 'info', 'ok', 'danger', 'warn'] as const).map((tone) => (
          <marker
            key={tone}
            id={`arrow-${tone}`}
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill={TONE_COLOR[tone]} />
          </marker>
        ))}
      </defs>

      {computed.map((w) => {
        const dx = Math.max(30, Math.abs(w.x2 - w.x1) * 0.42);
        const endX = w.blocked ? w.x2 - 18 : w.x2;
        const d = `M ${w.x1} ${w.y1} C ${w.x1 + dx} ${w.y1}, ${endX - dx} ${w.y2}, ${endX} ${w.y2}`;
        const stroke = w.traced ? '#c85a32' : TONE_COLOR[w.tone];
        const strokeWidth = w.traced ? 3.2 : w.tone === 'idle' ? 1.5 : 2.3;
        const midX = w.blocked ? (w.x1 + endX - 10) / 2 : (w.x1 + endX) / 2;
        const midY = (w.y1 + w.y2) / 2;
        const pillW = w.label ? estimateLabelWidth(w.label) : 0;

        return (
          <g key={w.id}>
            <path
              d={d}
              fill="none"
              stroke={stroke}
              strokeWidth={strokeWidth}
              strokeDasharray={w.dashed || w.blocked ? '6 5' : undefined}
              strokeLinecap="round"
              opacity={w.tone === 'idle' && !w.traced ? 0.65 : 0.92}
              markerEnd={w.blocked ? undefined : `url(#arrow-${w.traced ? 'warn' : w.tone})`}
            />

            {/* Origin anchor dot */}
            <circle cx={w.x1} cy={w.y1} r={w.traced ? 4.5 : 3.2} fill={stroke} />

            {/* Blocked stop bar */}
            {w.blocked && (
              <g transform={`translate(${endX + 4}, ${w.y2})`}>
                <circle r="9" fill="#fdecec" stroke="#c62828" strokeWidth="2" />
                <line x1="-4" y1="-4" x2="4" y2="4" stroke="#c62828" strokeWidth="2" strokeLinecap="round" />
                <line x1="4" y1="-4" x2="-4" y2="4" stroke="#c62828" strokeWidth="2" strokeLinecap="round" />
              </g>
            )}

            {/* Animated pulse dot in live mode */}
            {w.animated && !printMode && (
              <circle r={w.traced ? 5 : 4} fill={stroke}>
                <animateMotion dur={w.blocked ? '1.2s' : '1.6s'} repeatCount="indefinite" path={d} />
              </circle>
            )}

            {/* Optional midpoint pill label */}
            {w.label && (
              <g transform={`translate(${midX}, ${midY - 16})`}>
                <rect
                  x={-pillW / 2}
                  y="-11"
                  width={pillW}
                  height="22"
                  rx="5"
                  fill="#ffffff"
                  stroke={stroke}
                  strokeWidth="1.2"
                />
                <text
                  textAnchor="middle"
                  y="3.8"
                  fill={stroke}
                  fontSize="11"
                  fontWeight="700"
                  fontFamily="var(--font-sans)"
                >
                  {w.label}
                </text>
              </g>
            )}
          </g>
        );
      })}
    </svg>
  );
};
