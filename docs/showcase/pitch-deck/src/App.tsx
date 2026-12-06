import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  RotateCcw,
  Search,
} from 'lucide-react';
import { CommandPalette } from './components/CommandPalette';
import { Scene1Failure } from './components/scenes/Scene1Failure';
import { Scene2TriagePrivacy } from './components/scenes/Scene2TriagePrivacy';
import { Scene3AstMcp } from './components/scenes/Scene3AstMcp';
import { Scene4RuleFlywheel } from './components/scenes/Scene4RuleFlywheel';
import { Scene5TamperVerify } from './components/scenes/Scene5TamperVerify';
import { Scene6BoundariesOpc } from './components/scenes/Scene6BoundariesOpc';
import { PDF_EXPORT_FRAMES, SCENES } from './data/deckData';

declare global {
  interface Window {
    __DATACLINIC_DECK__?: {
      goTo: (sceneIdx: number, stepIdx: number) => void;
      totalScenes: number;
      pdfFrames: typeof PDF_EXPORT_FRAMES;
    };
  }
}

function parseHashState(): { sceneIdx: number; stepIdx: number } {
  const raw = window.location.hash.replace(/^#\/?/, '');
  const parts = raw.split('/').map((n) => Number.parseInt(n, 10));
  if (parts.length === 2 && !Number.isNaN(parts[0]) && !Number.isNaN(parts[1])) {
    const sceneIdx = Math.max(0, Math.min(SCENES.length - 1, parts[0] - 1));
    const maxStep = SCENES[sceneIdx].steps.length - 1;
    const stepIdx = Math.max(0, Math.min(maxStep, parts[1] - 1));
    return { sceneIdx, stepIdx };
  }
  return { sceneIdx: 0, stepIdx: 0 };
}

function renderSceneBody(sceneId: string, stepIdx: number, printMode: boolean) {
  switch (sceneId) {
    case 'failure':
      return <Scene1Failure stepIdx={stepIdx} printMode={printMode} />;
    case 'triage':
      return <Scene2TriagePrivacy stepIdx={stepIdx} printMode={printMode} />;
    case 'ast-mcp':
      return <Scene3AstMcp stepIdx={stepIdx} printMode={printMode} />;
    case 'flywheel':
      return <Scene4RuleFlywheel stepIdx={stepIdx} printMode={printMode} />;
    case 'verify':
      return <Scene5TamperVerify stepIdx={stepIdx} printMode={printMode} />;
    case 'opc-close':
      return <Scene6BoundariesOpc stepIdx={stepIdx} printMode={printMode} />;
    default:
      return null;
  }
}

interface StageSlideProps {
  sceneIdx: number;
  stepIdx: number;
  replayNonce: number;
  printMode: boolean;
  autoplay?: boolean;
  isFullscreen?: boolean;
  onSelectScene?: (idx: number) => void;
  onSelectStep?: (idx: number) => void;
  onPrev?: () => void;
  onNext?: () => void;
  onReplay?: () => void;
  onToggleAutoplay?: () => void;
  onToggleFullscreen?: () => void;
  onOpenPalette?: () => void;
  canPrev?: boolean;
  canNext?: boolean;
  pageBadge?: string;
}

const StageSlide: React.FC<StageSlideProps> = ({
  sceneIdx,
  stepIdx,
  replayNonce,
  printMode,
  autoplay = false,
  isFullscreen = false,
  onSelectScene,
  onSelectStep,
  onPrev,
  onNext,
  onReplay,
  onToggleAutoplay,
  onToggleFullscreen,
  onOpenPalette,
  canPrev = false,
  canNext = false,
  pageBadge,
}) => {
  const scene = SCENES[sceneIdx];
  const step = scene.steps[stepIdx];

  return (
    <div className="stage-frame">
      {/* Topbar */}
      <header className="topbar">
        <div className="brand-mark">
          <span className="brand-badge">49 号 · 雾之湖湖畔工坊</span>
          <span className="brand-name">DataClinic</span>
        </div>

        <nav className="scene-tabs" aria-label="演示章节">
          {SCENES.map((s, idx) => (
            <button
              key={s.id}
              type="button"
              className={`scene-tab ${idx === sceneIdx ? 'active' : ''}`}
              onClick={() => onSelectScene?.(idx)}
            >
              <span className="scene-tab-num">0{s.index}</span>
              <span>{s.shortLabel}</span>
            </button>
          ))}
        </nav>

        <div className="topbar-tools">
          {!printMode ? (
            <>
              <button type="button" className="tool-btn" onClick={onOpenPalette} title="搜索跳转 (⌘K / /)">
                <Search size={13} />
                <span>跳转</span>
                <span className="kbd">⌘K</span>
              </button>
              <button type="button" className="tool-btn" onClick={onReplay} title="重播当前步动画 (R)">
                <RotateCcw size={13} />
                <span>重播</span>
              </button>
              <button
                type="button"
                className={`tool-btn ${autoplay ? 'active' : ''}`}
                onClick={onToggleAutoplay}
                title="自动推进 (P)"
              >
                {autoplay ? <Pause size={13} /> : <Play size={13} />}
                <span>{autoplay ? '暂停' : '自动'}</span>
              </button>
              <button type="button" className="tool-btn" onClick={onToggleFullscreen} title="全屏演示 (F)">
                {isFullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
              </button>
            </>
          ) : (
            <span className="status-pill neutral">{pageBadge ?? `Step ${step.id}`}</span>
          )}
        </div>
      </header>

      {/* Scene Title Header */}
      <div className="scene-header">
        <h1 className="scene-title">{scene.title}</h1>
        <p className="scene-subtitle">{scene.subtitle}</p>
      </div>

      {/* Center Interactive Canvas */}
      <main className="canvas-stage" key={`${scene.id}-${replayNonce}`}>
        {renderSceneBody(scene.id, stepIdx, printMode)}
      </main>

      {/* Bottom Synchronized Inspector */}
      <footer className="inspector-bar">
        <div className="step-card">
          <div className="step-header-row">
            <h2 className="step-title">
              <span className="step-counter">STEP {step.id}</span>
              <span>{step.title}</span>
            </h2>
          </div>

          <p className="step-desc">{step.description}</p>

          <div className="step-controls">
            <div className="step-dots" role="tablist" aria-label="步骤进度">
              {scene.steps.map((st, idx) => (
                <button
                  key={st.id}
                  type="button"
                  className={`step-dot ${idx === stepIdx ? 'active' : ''}`}
                  onClick={() => onSelectStep?.(idx)}
                  aria-label={`跳到步骤 ${st.id}`}
                />
              ))}
            </div>

            {!printMode ? (
              <div className="nav-btn-group">
                <button type="button" className="nav-btn" onClick={onPrev} disabled={!canPrev}>
                  <ChevronLeft size={14} />
                  <span>上一步</span>
                </button>
                <button type="button" className="nav-btn primary" onClick={onNext} disabled={!canNext}>
                  <span>下一步</span>
                  <ChevronRight size={14} />
                </button>
              </div>
            ) : (
              <span className="col-label-meta">DataClinic · Local Trusted Data Gate</span>
            )}
          </div>
        </div>

        <div className="code-card">
          <div className="code-card-head">
            <span>{step.codeTitle}</span>
            <span className={`status-pill ${step.codeBadgeTone}`}>{step.codeBadge}</span>
          </div>
          <div className="code-lines">
            {step.codeLines.map((line, i) => (
              <div key={i} className={`code-line ${line.hl && line.hl !== 'none' ? `hl-${line.hl}` : ''}`}>
                {line.text}
              </div>
            ))}
          </div>
        </div>
      </footer>
    </div>
  );
};

export const App: React.FC = () => {
  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const printParam = params.get('print');
  const isPrintAll = printParam === 'all';
  const isPrintSingle = printParam === '1';

  const initial = useMemo(() => parseHashState(), []);
  const [sceneIdx, setSceneIdx] = useState(initial.sceneIdx);
  const [stepIdx, setStepIdx] = useState(initial.stepIdx);
  const [replayNonce, setReplayNonce] = useState(0);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [autoplay, setAutoplay] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [scale, setScale] = useState(1);

  const goTo = useCallback((nextScene: number, nextStep: number) => {
    const clampedScene = Math.max(0, Math.min(SCENES.length - 1, nextScene));
    const maxStep = SCENES[clampedScene].steps.length - 1;
    const clampedStep = Math.max(0, Math.min(maxStep, nextStep));
    setSceneIdx(clampedScene);
    setStepIdx(clampedStep);
    window.history.replaceState(null, '', `#${clampedScene + 1}/${clampedStep + 1}`);
  }, []);

  const canPrev = sceneIdx > 0 || stepIdx > 0;
  const canNext =
    sceneIdx < SCENES.length - 1 || stepIdx < SCENES[sceneIdx].steps.length - 1;

  const handleNext = useCallback(() => {
    if (stepIdx < SCENES[sceneIdx].steps.length - 1) {
      goTo(sceneIdx, stepIdx + 1);
    } else if (sceneIdx < SCENES.length - 1) {
      goTo(sceneIdx + 1, 0);
    }
  }, [sceneIdx, stepIdx, goTo]);

  const handlePrev = useCallback(() => {
    if (stepIdx > 0) {
      goTo(sceneIdx, stepIdx - 1);
    } else if (sceneIdx > 0) {
      const prevScene = sceneIdx - 1;
      goTo(prevScene, SCENES[prevScene].steps.length - 1);
    }
  }, [sceneIdx, stepIdx, goTo]);

  const toggleFullscreen = useCallback(() => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => undefined);
    } else {
      document.exitFullscreen?.().catch(() => undefined);
    }
  }, []);

  useEffect(() => {
    window.__DATACLINIC_DECK__ = {
      goTo,
      totalScenes: SCENES.length,
      pdfFrames: PDF_EXPORT_FRAMES,
    };
  }, [goTo]);

  useEffect(() => {
    if (isPrintAll || isPrintSingle) {
      setScale(1);
      return;
    }
    const updateScale = () => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      setScale(Math.min(vw / 1440, vh / 810));
    };
    updateScale();
    window.addEventListener('resize', updateScale);
    return () => window.removeEventListener('resize', updateScale);
  }, [isPrintAll, isPrintSingle]);

  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  useEffect(() => {
    const onHashChange = () => {
      const parsed = parseHashState();
      setSceneIdx(parsed.sceneIdx);
      setStepIdx(parsed.stepIdx);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  useEffect(() => {
    if (!autoplay) return;
    const timer = window.setInterval(() => {
      if (canNext) {
        handleNext();
      } else {
        setAutoplay(false);
      }
    }, 4500);
    return () => window.clearInterval(timer);
  }, [autoplay, canNext, handleNext]);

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
      } else if (e.key.toLowerCase() === 'r') {
        e.preventDefault();
        setReplayNonce((n) => n + 1);
      } else if (e.key.toLowerCase() === 'p') {
        e.preventDefault();
        setAutoplay((a) => !a);
      } else if (e.key.toLowerCase() === 'f') {
        e.preventDefault();
        toggleFullscreen();
      } else if (e.key >= '1' && e.key <= String(SCENES.length)) {
        e.preventDefault();
        goTo(Number(e.key) - 1, 0);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isPrintAll, paletteOpen, handleNext, handlePrev, toggleFullscreen, goTo]);

  if (isPrintAll) {
    return (
      <div className="print-all-stack print-mode">
        {PDF_EXPORT_FRAMES.map((frame, i) => (
          <section key={`${frame.sceneIdx}-${frame.stepIdx}`} className="print-page">
            <StageSlide
              sceneIdx={frame.sceneIdx}
              stepIdx={frame.stepIdx}
              replayNonce={0}
              printMode
              pageBadge={`${i + 1} / ${PDF_EXPORT_FRAMES.length}`}
            />
          </section>
        ))}
      </div>
    );
  }

  return (
    <div className={`viewport-shell ${isPrintSingle ? 'print-mode' : ''}`}>
      <div
        style={{
          transform: `scale(${scale})`,
          transformOrigin: 'center center',
          position: 'relative',
        }}
      >
        <StageSlide
          sceneIdx={sceneIdx}
          stepIdx={stepIdx}
          replayNonce={replayNonce}
          printMode={isPrintSingle}
          autoplay={autoplay}
          isFullscreen={isFullscreen}
          onSelectScene={(idx) => goTo(idx, 0)}
          onSelectStep={(idx) => goTo(sceneIdx, idx)}
          onPrev={handlePrev}
          onNext={handleNext}
          onReplay={() => setReplayNonce((n) => n + 1)}
          onToggleAutoplay={() => setAutoplay((a) => !a)}
          onToggleFullscreen={toggleFullscreen}
          onOpenPalette={() => setPaletteOpen(true)}
          canPrev={canPrev}
          canNext={canNext}
        />

        <CommandPalette
          open={paletteOpen}
          onClose={() => setPaletteOpen(false)}
          onSelect={(s, st) => goTo(s, st)}
        />
      </div>
    </div>
  );
};
