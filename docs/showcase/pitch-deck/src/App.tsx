import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { MAIN_SLIDES, SLIDES, type SlideDef } from './data/slidesData';
import { SlideTopBar } from './components/paper/PaperElements';
import { PresenterDrawer } from './components/PresenterDrawer';
import { QAPalette } from './components/QAPalette';
import {
  Slide01Cover,
  Slide02Pain,
  Slide03AiBoundary,
  Slide04PrivacyUsability,
  Slide05AstShield,
} from './components/slides/MainSlides';
import {
  Slide06RuleFlywheel,
  Slide07TamperVerify,
  Slide08AblationProof,
  Slide09BoundariesOpc,
  Slide10Closing,
} from './components/slides/ClosingSlides';
import { SlideQABackup } from './components/slides/QASlides';

declare global {
  interface Window {
    __DATACLINIC_DECK__?: {
      goTo: (slideIdx: number) => void;
      totalSlides: number;
      mainSlideCount: number;
      setTheme: (theme: 'light' | 'dark') => void;
      setPlanB: (v: boolean) => void;
      setNotesOpen: (v: boolean) => void;
    };
  }
}

function parseHashSlideIdx(): number {
  const raw = window.location.hash.replace(/^#\/?/, '').trim();
  const n = Number.parseInt(raw, 10);
  if (!Number.isNaN(n) && n >= 1 && n <= SLIDES.length) {
    return n - 1;
  }
  return 0;
}

function renderSlideBody(slide: SlideDef, printMode: boolean): React.ReactNode {
  switch (slide.id) {
    case 'cover':
      return <Slide01Cover />;
    case 'pain':
      return <Slide02Pain />;
    case 'ai-boundary':
      return <Slide03AiBoundary />;
    case 'privacy-usability':
      return <Slide04PrivacyUsability />;
    case 'ast-shield':
      return <Slide05AstShield printMode={printMode} />;
    case 'rule-flywheel':
      return <Slide06RuleFlywheel />;
    case 'tamper-verify':
      return <Slide07TamperVerify printMode={printMode} />;
    case 'ablation-proof':
      return <Slide08AblationProof />;
    case 'boundaries-opc':
      return <Slide09BoundariesOpc />;
    case 'closing':
      return <Slide10Closing />;
    default:
      return <SlideQABackup slideId={slide.id} />;
  }
}

const SlideCanvas: React.FC<{
  slideIdx: number;
  planB: boolean;
  printMode: boolean;
  onJumpSlide?: (idx: number) => void;
  onOpenNotes?: () => void;
}> = ({ slideIdx, planB, printMode, onJumpSlide, onOpenNotes }) => {
  const slide = SLIDES[slideIdx];
  const isCover = slide.id === 'cover';

  return (
    <section className="ppt-slide" aria-label={`第 ${slide.num} 页：${slide.title}`}>
      <SlideTopBar
        tone={slide.tone}
        slideNum={slide.num}
        kicker={slide.kicker}
        inPlanB={slide.inPlanB}
        planBActive={planB}
        isQA={slide.isQA}
      />

      <main className="ppt-body">
        {!isCover && (
          <div className="ppt-header">
            <h1 className="ppt-title">{slide.title}</h1>
            <p className="ppt-subtitle">{slide.subtitle}</p>
          </div>
        )}

        <div key={slide.id} className="ppt-stage">
          {renderSlideBody(slide, printMode)}
        </div>
      </main>

      <footer className="ppt-footer">
        <div className="ppt-progress-dots">
          {MAIN_SLIDES.map((s, idx) => {
            const isActive = idx === slideIdx;
            const dimmed = planB && !s.inPlanB;
            return (
              <button
                key={s.id}
                type="button"
                className={`ppt-dot-btn ${isActive ? 'active' : ''} ${dimmed ? 'dimmed' : ''}`}
                onClick={() => onJumpSlide?.(idx)}
                title={`${s.num} · ${s.kicker}`}
                aria-label={`跳至第 ${s.num} 页`}
              />
            );
          })}
        </div>

        {!printMode ? (
          <span className="ppt-nav-whisper">
            ← / → 翻页 · 1–9/0 直跳 · N 备忘 · ⌘K Q&amp;A
          </span>
        ) : (
          <span className="ppt-nav-whisper">DataClinic 可信数据闸门 · 路演文稿</span>
        )}

        <span className="ppt-page-stamp">
          {slide.isQA ? `Q&A ${slide.num}` : `${slideIdx + 1} / ${MAIN_SLIDES.length}`}
        </span>
      </footer>

      {!printMode && onOpenNotes && (
        <button
          type="button"
          className="ppt-edge-tab"
          onClick={onOpenNotes}
          title="展开讲者备忘与计时器 (N)"
        >
          备忘
        </button>
      )}
    </section>
  );
};

export const App: React.FC = () => {
  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const printParam = params.get('print');
  const isPrintAll = printParam === 'all';
  const isPrintSingle = printParam === '1';

  const [slideIdx, setSlideIdx] = useState<number>(() => parseHashSlideIdx());
  const [planB, setPlanB] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [scale, setScale] = useState(1);
  const [theme, setTheme] = useState<'light' | 'dark'>(() =>
    document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
  );
  const [timerSeconds, setTimerSeconds] = useState(300);
  const [timerRunning, setTimerRunning] = useState(false);

  const applyTheme = useCallback((next: 'light' | 'dark') => {
    setTheme(next);
    if (next === 'dark') {
      document.documentElement.dataset.theme = 'dark';
    } else {
      delete document.documentElement.dataset.theme;
    }
    try {
      localStorage.setItem('dataclinic:deck-theme', next);
    } catch {
      // ignore storage errors in strict file:// context
    }
  }, []);

  const goTo = useCallback((idx: number) => {
    const clamped = Math.max(0, Math.min(SLIDES.length - 1, idx));
    setSlideIdx(clamped);
    window.history.replaceState(null, '', `#${clamped + 1}`);
  }, []);

  const navSequence = useMemo(() => {
    return SLIDES.map((s, idx) => ({ s, idx }))
      .filter(({ s }) => !s.isQA && (!planB || s.inPlanB))
      .map(({ idx }) => idx);
  }, [planB]);

  const handleNext = useCallback(() => {
    const pos = navSequence.indexOf(slideIdx);
    if (pos >= 0) {
      if (pos < navSequence.length - 1) goTo(navSequence[pos + 1]);
      return;
    }
    if (slideIdx < SLIDES.length - 1) goTo(slideIdx + 1);
  }, [navSequence, slideIdx, goTo]);

  const handlePrev = useCallback(() => {
    const pos = navSequence.indexOf(slideIdx);
    if (pos > 0) {
      goTo(navSequence[pos - 1]);
      return;
    }
    if (slideIdx > 0) goTo(slideIdx - 1);
  }, [navSequence, slideIdx, goTo]);

  const togglePlanB = useCallback(() => {
    setPlanB((prev) => {
      const next = !prev;
      setTimerRunning(false);
      setTimerSeconds(next ? 180 : 300);
      if (next && !SLIDES[slideIdx].inPlanB) {
        goTo(0);
      }
      return next;
    });
  }, [slideIdx, goTo]);

  useEffect(() => {
    window.__DATACLINIC_DECK__ = {
      goTo,
      totalSlides: SLIDES.length,
      mainSlideCount: MAIN_SLIDES.length,
      setTheme: applyTheme,
      setPlanB,
      setNotesOpen,
    };
  }, [goTo, applyTheme]);

  useEffect(() => {
    if (isPrintAll || isPrintSingle) {
      setScale(1);
      return;
    }
    const updateScale = () => {
      setScale(Math.min(window.innerWidth / 1440, window.innerHeight / 810));
    };
    updateScale();
    window.addEventListener('resize', updateScale);
    return () => window.removeEventListener('resize', updateScale);
  }, [isPrintAll, isPrintSingle]);

  useEffect(() => {
    const onHashChange = () => setSlideIdx(parseHashSlideIdx());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  useEffect(() => {
    if (!timerRunning) return;
    const id = window.setInterval(() => {
      setTimerSeconds((s) => (s > 0 ? s - 1 : 0));
    }, 1000);
    return () => window.clearInterval(id);
  }, [timerRunning]);

  useEffect(() => {
    if (isPrintAll) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      if (paletteOpen) return;

      if (e.key === '/') {
        e.preventDefault();
        setPaletteOpen(true);
      } else if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.key === ' ') {
        e.preventDefault();
        handleNext();
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault();
        handlePrev();
      } else if (e.key.toLowerCase() === 'n') {
        e.preventDefault();
        setNotesOpen((v) => !v);
      } else if (e.key.toLowerCase() === 'p') {
        e.preventDefault();
        togglePlanB();
      } else if (e.key.toLowerCase() === 't') {
        e.preventDefault();
        setTimerRunning((r) => !r);
      } else if (e.key.toLowerCase() === 'd') {
        e.preventDefault();
        applyTheme(theme === 'dark' ? 'light' : 'dark');
      } else if (e.key >= '1' && e.key <= '9') {
        e.preventDefault();
        goTo(Number(e.key) - 1);
      } else if (e.key === '0') {
        e.preventDefault();
        goTo(9);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isPrintAll, paletteOpen, handleNext, handlePrev, togglePlanB, applyTheme, theme, goTo]);

  if (isPrintAll) {
    return (
      <div className="print-all-stack print-mode">
        {SLIDES.map((s, idx) => (
          <div key={s.id} className="print-page">
            <SlideCanvas slideIdx={idx} planB={false} printMode />
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className={`ppt-viewport ${isPrintSingle ? 'print-mode' : ''}`}>
      <div
        style={{
          transform: `scale(${scale})`,
          transformOrigin: 'center center',
          position: 'relative',
        }}
      >
        <SlideCanvas
          slideIdx={slideIdx}
          planB={planB}
          printMode={isPrintSingle}
          onJumpSlide={goTo}
          onOpenNotes={() => setNotesOpen((v) => !v)}
        />

        {!isPrintSingle && (
          <PresenterDrawer
            open={notesOpen}
            slide={SLIDES[slideIdx]}
            slideIdx={slideIdx}
            totalSlides={SLIDES.length}
            planB={planB}
            timerSeconds={timerSeconds}
            timerRunning={timerRunning}
            theme={theme}
            onClose={() => setNotesOpen(false)}
            onTogglePlanB={togglePlanB}
            onToggleTimer={() => setTimerRunning((r) => !r)}
            onToggleTheme={() => applyTheme(theme === 'dark' ? 'light' : 'dark')}
            onOpenPalette={() => setPaletteOpen(true)}
            onPrev={handlePrev}
            onNext={handleNext}
          />
        )}

        <QAPalette
          open={paletteOpen}
          onClose={() => setPaletteOpen(false)}
          onSelect={(idx) => goTo(idx)}
        />
      </div>
    </div>
  );
};
