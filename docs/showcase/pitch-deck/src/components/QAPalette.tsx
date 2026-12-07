import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { SLIDES } from '../data/slidesData';

interface QAPaletteProps {
  open: boolean;
  onClose: () => void;
  onSelect: (slideIdx: number) => void;
}

export const QAPalette: React.FC<QAPaletteProps> = ({ open, onClose, onSelect }) => {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return SLIDES.map((s, idx) => ({ slide: s, idx }));
    return SLIDES.map((s, idx) => ({ slide: s, idx })).filter(({ slide }) => {
      const judgeStr = (slide.judges ?? []).map((j) => `${j.judge} ${j.point}`).join(' ');
      return (
        slide.title.toLowerCase().includes(q) ||
        slide.kicker.toLowerCase().includes(q) ||
        slide.num.toLowerCase().includes(q) ||
        judgeStr.toLowerCase().includes(q) ||
        slide.qaTags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [query]);

  useEffect(() => {
    if (open) {
      setQuery('');
      setSelected(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  useEffect(() => {
    setSelected(0);
  }, [query]);

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelected((prev) => Math.min(prev + 1, Math.max(0, filtered.length - 1)));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelected((prev) => Math.max(prev - 1, 0));
    } else if (e.key === 'Enter' && filtered[selected]) {
      e.preventDefault();
      onSelect(filtered[selected].idx);
      onClose();
    }
  };

  return (
    <div className="palette-backdrop" onClick={onClose}>
      <div className="palette-modal" onClick={(e) => e.stopPropagation()} onKeyDown={handleKeyDown}>
        <div className="palette-input-row">
          <Search size={16} color="var(--muted)" />
          <input
            ref={inputRef}
            className="palette-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="秒跳页码或 Q&A（搜：侯振宇、郭宇、赵新华、胡雷、许崧、58表、97.5%、18组、按次MCP、2817）"
          />
          <span className="kbd">ESC</span>
        </div>

        <div className="palette-list">
          {filtered.map(({ slide, idx }, listIdx) => (
            <button
              key={slide.id}
              type="button"
              className={`palette-item ${listIdx === selected ? 'selected' : ''}`}
              onClick={() => {
                onSelect(idx);
                onClose();
              }}
              onMouseEnter={() => setSelected(listIdx)}
            >
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: '14px', fontWeight: 800, color: 'var(--ink)' }}>
                  {slide.title}
                </div>
                <div style={{ fontSize: '12px', color: 'var(--muted)', marginTop: '2px' }}>
                  {slide.kicker}
                  {slide.judges && slide.judges.length > 0
                    ? ` · [${slide.judges.map((j) => `${j.judge}: ${j.point}`).join(' / ')}]`
                    : ''}
                </div>
              </div>
              <span className="kbd">{slide.num}</span>
            </button>
          ))}
          {filtered.length === 0 && (
            <div style={{ padding: '24px', textAlign: 'center', fontSize: '13.5px', color: 'var(--muted)' }}>
              没有匹配的页面或评委关键词
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
