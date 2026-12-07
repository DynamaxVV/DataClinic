import React from 'react';
import { Clock, Moon, Search, Sun, X, Zap } from 'lucide-react';
import type { SlideDef } from '../data/slidesData';

interface PresenterDrawerProps {
  open: boolean;
  slide: SlideDef;
  slideIdx: number;
  totalSlides: number;
  planB: boolean;
  timerSeconds: number;
  timerRunning: boolean;
  theme: 'light' | 'dark';
  onClose: () => void;
  onTogglePlanB: () => void;
  onToggleTimer: () => void;
  onToggleTheme: () => void;
  onOpenPalette: () => void;
  onPrev: () => void;
  onNext: () => void;
}

function formatClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

export const PresenterDrawer: React.FC<PresenterDrawerProps> = ({
  open,
  slide,
  slideIdx,
  totalSlides,
  planB,
  timerSeconds,
  timerRunning,
  theme,
  onClose,
  onTogglePlanB,
  onToggleTimer,
  onToggleTheme,
  onOpenPalette,
  onPrev,
  onNext,
}) => {
  if (!open) return null;

  return (
    <aside className="presenter-sheet" aria-label="讲者私密备忘与控制台">
      <div className="presenter-head">
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <span className="paper-tag teal">
            P{slide.num} · {slideIdx + 1}/{totalSlides}
          </span>
          <span className="paper-tag">{slide.timeSlot}</span>
          {slide.liveCue && <span className="paper-tag red">{slide.liveCue}</span>}
        </div>

        <div className="presenter-tools">
          <button type="button" className="paper-btn" onClick={onPrev}>
            ← 上一页
          </button>
          <button type="button" className="paper-btn" onClick={onNext}>
            下一页 →
          </button>
          <button
            type="button"
            className={`paper-btn ${planB ? 'is-amber' : ''}`}
            onClick={onTogglePlanB}
            title="切换 3 分钟 Plan B 快车道 (P)"
          >
            <Zap size={13} />
            <span>{planB ? '3分快车道' : '5分标准'}</span>
          </button>
          <button
            type="button"
            className={`paper-btn ${timerSeconds <= 30 ? 'is-red' : ''}`}
            onClick={onToggleTimer}
            title="启停路演倒计时 (T)"
          >
            <Clock size={13} />
            <span>{formatClock(timerSeconds)}</span>
            <span>{timerRunning ? '⏸' : '▶'}</span>
          </button>
          <button type="button" className="paper-btn" onClick={onOpenPalette} title="Q&A 搜索 (⌘K)">
            <Search size={13} />
            <span>跳页 / Q&amp;A</span>
          </button>
          <button type="button" className="paper-btn" onClick={onToggleTheme} title="切换浅暖/深色灯台 (D)">
            {theme === 'dark' ? <Sun size={13} /> : <Moon size={13} />}
          </button>
          <button type="button" className="paper-btn" onClick={onClose} title="收起备忘 (N)">
            <X size={13} />
          </button>
        </div>
      </div>

      <p className="presenter-spoken">{slide.spoken}</p>

      <div className="presenter-meta-row">
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          {(slide.judges ?? []).map((j) => (
            <span key={j.judge} className="paper-tag">
              <strong>{j.judge}：</strong>
              {j.point}
            </span>
          ))}
        </div>
        <span className="ppt-nav-whisper">
          快捷键：←/→ 翻页 · 1–9/0 跳页 · N 收放备忘 · P 切3分 · T 计时 · ⌘K Q&amp;A · D 深色
        </span>
      </div>
    </aside>
  );
};
