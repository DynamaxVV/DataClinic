import React from 'react';

export const PAPER_INK = '#4A2C22';

/** Clean layered cut-paper DataClinic emblem (no pure black/white). */
export const DataClinicPaperLogo: React.FC<{ size?: number }> = ({ size = 44 }) => (
  <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" style={{ flexShrink: 0 }}>
    <rect x="4" y="5" width="56" height="56" rx="11" fill="#18443E" />
    <rect x="3" y="3" width="56" height="56" rx="11" fill="#235E56" stroke={PAPER_INK} strokeWidth="2.2" />
    <rect x="9" y="17" width="11" height="6" rx="1.5" fill="#F5EFE3" />
    <rect x="22" y="17" width="4" height="6" rx="1.2" fill="#F5EFE3" opacity="0.82" />
    <rect x="9" y="29" width="7" height="6" rx="1.5" fill="#F5EFE3" />
    <rect x="18" y="29" width="7" height="6" rx="1.5" fill="#F5EFE3" opacity="0.76" />
    <rect x="9" y="41" width="12" height="6" rx="1.5" fill="#F5EFE3" />
    <rect x="23" y="41" width="3" height="6" rx="1.2" fill="#F5EFE3" opacity="0.7" />
    <rect x="39" y="17" width="16" height="6" rx="1.5" fill="#F5EFE3" />
    <rect x="39" y="29" width="16" height="6" rx="1.5" fill="#F5EFE3" />
    <rect x="39" y="41" width="16" height="6" rx="1.5" fill="#F5EFE3" />
    <path
      d="M 28.5 15.5 H 37.5 V 28.5 H 50.5 V 37.5 H 37.5 V 50.5 H 28.5 V 37.5 H 15.5 V 28.5 H 28.5 Z"
      fill="#1A120E"
      opacity="0.28"
    />
    <path
      d="M 27.5 14 H 36.5 V 27 H 49.5 V 36 H 36.5 V 49 H 27.5 V 36 H 14.5 V 27 H 27.5 Z"
      fill="#B9482E"
      stroke={PAPER_INK}
      strokeWidth="2"
      strokeLinejoin="round"
    />
  </svg>
);

/** Clean, minimal cut-paper top bar for every slide (zero jagged visual noise). */
export const SlideTopBar: React.FC<{
  tone?: 'teal' | 'terracotta' | 'amber' | 'violet';
  slideNum: string;
  kicker: string;
  inPlanB?: boolean;
  planBActive?: boolean;
  isQA?: boolean;
}> = ({
  tone = 'teal',
  slideNum,
  kicker,
  inPlanB = false,
  planBActive = false,
  isQA = false,
}) => (
  <header className={`ppt-topbar tone-${tone}`}>
    <div className="ppt-topbar-left">
      <span className="ppt-num-badge">{slideNum}</span>
      <span className="ppt-kicker">{kicker}</span>
      {isQA && <span className="ppt-mode-pill qa">Q&amp;A 备查</span>}
      {planBActive && inPlanB && !isQA && (
        <span className="ppt-mode-pill planb">3 分钟必讲</span>
      )}
    </div>

    <div className="ppt-topbar-right">
      <span className="ppt-team-badge">
        <i className="ppt-team-dot" />
        <span>49 号 · 雾之湖湖畔工坊｜DataClinic</span>
      </span>
    </div>
  </header>
);
