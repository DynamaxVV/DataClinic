import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { SCENES } from '../data/deckData';

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onSelect: (sceneIdx: number, stepIdx: number) => void;
}

interface PaletteEntry {
  sceneIdx: number;
  stepIdx: number;
  sceneLabel: string;
  stepId: string;
  title: string;
  tags: string[];
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({ open, onClose, onSelect }) => {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const entries = useMemo<PaletteEntry[]>(() => {
    const out: PaletteEntry[] = [];
    SCENES.forEach((scene, sIdx) => {
      scene.steps.forEach((step, stIdx) => {
        out.push({
          sceneIdx: sIdx,
          stepIdx: stIdx,
          sceneLabel: `0${scene.index} ${scene.shortLabel}`,
          stepId: step.id,
          title: step.title,
          tags: step.qaTags ?? [],
        });
      });
    });
    return out;
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(
      (e) =>
        e.title.toLowerCase().includes(q) ||
        e.sceneLabel.toLowerCase().includes(q) ||
        e.stepId.includes(q) ||
        e.tags.some((t) => t.toLowerCase().includes(q)),
    );
  }, [entries, query]);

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
      const target = filtered[selected];
      onSelect(target.sceneIdx, target.stepIdx);
      onClose();
    }
  };

  return (
    <div className="palette-backdrop" onClick={onClose}>
      <div className="palette-modal" onClick={(e) => e.stopPropagation()} onKeyDown={handleKeyDown}>
        <div className="palette-input-row">
          <Search size={16} color="var(--ink-muted)" />
          <input
            ref={inputRef}
            className="palette-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="快速跳转任意幕/Q&A 证据（如：红盾、37MB、50000行、CHAIN_BROKEN、OPC）"
          />
          <span className="kbd">ESC</span>
        </div>

        <div className="palette-list">
          {filtered.map((item, idx) => (
            <button
              key={item.stepId}
              type="button"
              className={`palette-item ${idx === selected ? 'selected' : ''}`}
              onClick={() => {
                onSelect(item.sceneIdx, item.stepIdx);
                onClose();
              }}
              onMouseEnter={() => setSelected(idx)}
            >
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: '13.5px', fontWeight: 700, color: 'var(--ink-primary)' }}>
                  {item.title}
                </div>
                <div style={{ fontSize: '12px', color: 'var(--ink-muted)', marginTop: '2px' }}>
                  {item.sceneLabel}
                  {item.tags.length > 0 ? ` · ${item.tags.join(' / ')}` : ''}
                </div>
              </div>
              <span className="kbd">{item.stepId}</span>
            </button>
          ))}
          {filtered.length === 0 && (
            <div style={{ padding: '20px', textAlign: 'center', fontSize: '13px', color: 'var(--ink-muted)' }}>
              没有匹配的演示步骤
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
