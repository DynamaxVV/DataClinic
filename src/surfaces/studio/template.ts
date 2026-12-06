import { escapeHtml, serializeEmbeddedJson } from "../../replay/template.js";

export interface StudioTemplateOptions {
  title?: string;
  sessionToken?: string;
}

const STUDIO_STYLES = `:root {
  --bg: #F7F8FA;
  --surface: #FFFFFF;
  --surface-alt: #F1F4F7;
  --surface-hover: #E7ECF2;
  --border: #D9E0E8;
  --border-strong: #B8C4D0;
  --fg: #0F172A;
  --muted: #475569;
  --primary: #0D7377;
  --primary-fg: #FFFFFF;
  --accent-soft: #E6F4F4;
  --ok: #0E7C5B;
  --ok-bg: #E6F5EF;
  --warn: #C85A17;
  --warn-bg: #FEF2E7;
  --bad: #B91C1C;
  --bad-bg: #FDECEC;
  --info: #0D7377;
  --chart-before: rgba(100, 116, 139, 0.32);
  --chart-after: #0E7C5B;
  --chart-single: #0D7377;
  --radius: 6px;
  --radius-sm: 4px;
  --font-sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  --ease: cubic-bezier(0.22, 1, 0.36, 1);
}
:root[data-theme="dark"] {
  --bg: #0B0F14;
  --surface: #121820;
  --surface-alt: #1A222D;
  --surface-hover: #222C3A;
  --border: #283342;
  --border-strong: #3C4D63;
  --fg: #ECF1F6;
  --muted: #9AA8BA;
  --primary: #0E8A8E;
  --primary-fg: #FFFFFF;
  --accent-soft: #0F2B2E;
  --ok: #34D399;
  --ok-bg: #0C2A21;
  --warn: #F59E0B;
  --warn-bg: #2D200C;
  --bad: #F87171;
  --bad-bg: #311216;
  --info: #38BDF8;
  --chart-before: rgba(148, 163, 184, 0.35);
  --chart-after: #34D399;
  --chart-single: #2DD4BF;
}
:root[data-presenter="on"] {
  --border: #B6C2CF;
  --border-strong: #8A99AA;
}
:root[data-theme="dark"][data-presenter="on"] {
  --border: #42536A;
  --border-strong: #5E738F;
}
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--fg);
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.5;
  -webkit-text-size-adjust: 100%;
  overflow-x: clip;
}
:root[data-presenter="on"] body { font-size: 16.5px; }
.tabular { font-variant-numeric: tabular-nums; }
.app {
  max-width: 1320px;
  margin: 0 auto;
  padding: 14px 16px 28px;
  display: grid;
  gap: 14px;
}

.topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 14px;
  padding: 10px 14px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  min-width: 0;
}
.brand {
  font-weight: 700;
  font-size: 16px;
  letter-spacing: -0.02em;
  white-space: nowrap;
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
}
.brand-mark {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 2px;
  background: var(--primary);
  vertical-align: middle;
}
.brand span {
  color: var(--muted);
  font-weight: 500;
  font-size: 13px;
}
:root[data-presenter="on"] .brand { font-size: 19px; }
.source-info {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
}
.source-name {
  font-weight: 600;
  font-size: 13px;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
:root[data-presenter="on"] .source-name { font-size: 15px; max-width: 300px; }
.tab-nav {
  display: inline-flex;
  align-items: center;
  background: var(--surface-alt);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 2px;
  gap: 2px;
  max-width: 100%;
}
.tab-btn {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--muted);
  border-radius: var(--radius-sm);
  padding: 5px 11px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
  font-family: inherit;
  transition: background-color 160ms var(--ease), color 160ms var(--ease), border-color 160ms var(--ease);
}
.tab-btn:hover { color: var(--fg); }
.tab-btn[aria-selected="true"] {
  background: var(--surface);
  color: var(--primary);
  border-color: var(--border);
}
:root[data-presenter="on"] .tab-btn { font-size: 15px; padding: 6px 13px; }
.tab-count {
  font-family: var(--font-mono);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  padding: 0 5px;
  border-radius: 3px;
  background: var(--surface-alt);
  color: var(--muted);
}
.tab-count.has-pending {
  background: var(--warn-bg);
  color: var(--warn);
}
.topbar-right {
  margin-left: auto;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.mono-tag {
  font-family: var(--font-mono);
  font-size: 12px;
  padding: 2px 6px;
  border-radius: var(--radius-sm);
  background: var(--surface-alt);
  border: 1px solid var(--border);
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
}
.sse-dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--muted);
  margin-right: 5px;
}
.sse-dot.live { background: var(--ok); }
.pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: var(--radius-sm);
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
:root[data-presenter="on"] .pill { font-size: 13px; padding: 3px 9px; }
.pill.ok { background: var(--ok-bg); color: var(--ok); }
.pill.warn { background: var(--warn-bg); color: var(--warn); }
.pill.bad { background: var(--bad-bg); color: var(--bad); }
.pill.neutral { background: var(--surface-alt); color: var(--muted); }
.pill.accent { background: var(--accent-soft); color: var(--primary); }

.btn {
  appearance: none;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--fg);
  border-radius: var(--radius-sm);
  padding: 6px 11px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  white-space: nowrap;
  font-family: inherit;
  transition: background-color 160ms var(--ease), border-color 160ms var(--ease), color 160ms var(--ease);
}
:root[data-presenter="on"] .btn { font-size: 15px; padding: 7px 13px; }
.btn:hover:not(:disabled) { background: var(--surface-alt); border-color: var(--border-strong); }
.btn:disabled {
  opacity: 1;
  cursor: not-allowed;
  color: #64748B;
  background: var(--surface-alt);
  border-color: var(--border);
  border-style: dashed;
}
:root[data-theme="dark"] .btn:disabled {
  color: #94A3B8;
  background: #141B24;
  border-color: #2E3B4E;
}
.btn.active { border-color: var(--primary); color: var(--primary); background: var(--accent-soft); }
.btn.primary { background: var(--primary); color: var(--primary-fg); border-color: var(--primary); }
.btn.primary:hover:not(:disabled) { filter: brightness(1.07); background: var(--primary); }
.btn.warn { background: var(--warn-bg); color: var(--warn); border-color: transparent; }
.btn.warn:hover:not(:disabled) { border-color: var(--warn); }
.btn.bad { background: var(--bad-bg); color: var(--bad); border-color: transparent; }
.btn.bad:hover:not(:disabled) { border-color: var(--bad); }
.btn.ok-soft { background: var(--ok-bg); color: var(--ok); border-color: transparent; }
.btn.ok-soft:hover:not(:disabled) { border-color: var(--ok); }
.btn.sm { padding: 4px 9px; font-size: 12px; }
.kbd {
  font-family: var(--font-mono);
  font-size: 11px;
  padding: 0 4px;
  border-radius: 3px;
  border: 1px solid currentColor;
  opacity: 0.78;
}

.banner {
  display: none;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding: 10px 14px;
  border-radius: var(--radius);
  border: 1px solid var(--bad);
  background: var(--bad-bg);
  color: var(--bad);
  font-weight: 600;
}
.banner.show { display: flex; }

.panel {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  min-width: 0;
}
.card-pad {
  padding: 16px;
  display: grid;
  gap: 12px;
  align-content: start;
}
.card-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--border);
}
.card-title {
  font-size: 15px;
  font-weight: 700;
  margin: 0;
  letter-spacing: -0.01em;
}
:root[data-presenter="on"] .card-title { font-size: 18px; }
.card-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
}

.tab-panel {
  display: grid;
  gap: 14px;
  min-width: 0;
}

/* Tab 1: Overview & Privacy */
.overview-hero-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.25fr) minmax(0, 1fr);
  gap: 14px;
}
.overview-bottom-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.15fr);
  gap: 14px;
}
.health-body {
  display: grid;
  grid-template-columns: 164px minmax(0, 1fr);
  gap: 16px;
  align-items: center;
}
.health-gauge-box {
  display: grid;
  justify-items: center;
  gap: 6px;
}
.health-gauge-svg {
  width: 152px;
  height: 112px;
  display: block;
}
.health-after-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 5px;
  font-size: 12px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.health-dims {
  min-width: 0;
  display: grid;
  gap: 9px;
  font-size: 13px;
}
.dim-row {
  display: grid;
  grid-template-columns: 88px minmax(40px, 1fr) 36px;
  gap: 8px;
  align-items: center;
}
.dim-label {
  white-space: nowrap;
  color: var(--fg);
  font-weight: 500;
}
.dim-track {
  height: 6px;
  border-radius: 3px;
  background: var(--surface-alt);
  overflow: hidden;
}
.dim-track i {
  display: block;
  height: 100%;
  background: var(--primary);
  border-radius: 3px;
}
.dim-val {
  text-align: right;
  color: var(--fg);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.compliance-note {
  font-size: 12px;
  color: var(--muted);
  padding-top: 8px;
  border-top: 1px solid var(--border);
  margin: 0;
}
.eq {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
  font-size: 22px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}
:root[data-presenter="on"] .eq { font-size: 28px; }
.eq .op { color: var(--muted); font-weight: 400; font-size: 16px; }
.eq .ok { color: var(--ok); }
.eq .warn { color: var(--warn); }
.eq .info { color: var(--info); }
.bar {
  display: flex;
  height: 9px;
  border-radius: 3px;
  overflow: hidden;
  background: var(--surface-alt);
}
.seg-clean { background: var(--ok); }
.seg-quar { background: var(--warn); }
.seg-dedup { background: var(--info); }
.legend {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 14px;
  font-size: 12px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
:root[data-presenter="on"] .legend { font-size: 14px; }
.hairline-block {
  padding-top: 10px;
  border-top: 1px solid var(--border);
  display: grid;
  gap: 8px;
}
.sub-label {
  font-size: 12px;
  font-weight: 700;
  color: var(--muted);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.chip-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.kpi-inline {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
}
.kpi-cell {
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  background: var(--surface-alt);
  min-width: 0;
}
.kpi-cell-k { font-size: 12px; color: var(--muted); }
.kpi-cell-v { font-size: 16px; font-weight: 700; font-variant-numeric: tabular-nums; margin-top: 2px; }
.kpi-cell-v.need { color: var(--warn); }

.matrix-row-clickable { cursor: pointer; }
.matrix-row-clickable:hover td { background: var(--surface-alt); }

/* NER Sandbox */
.ner-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ner-result {
  display: grid;
  gap: 10px;
}
.ner-meta-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

/* Tab 2: Review & Rules */
.review-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 12px;
  padding: 10px 14px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
}
.segmented {
  display: inline-flex;
  align-items: center;
  background: var(--surface-alt);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 2px;
  gap: 2px;
}
.seg-btn {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--muted);
  border-radius: 3px;
  padding: 4px 10px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  font-family: inherit;
  font-variant-numeric: tabular-nums;
  transition: background-color 140ms var(--ease), color 140ms var(--ease);
}
.seg-btn:hover { color: var(--fg); }
.seg-btn[aria-selected="true"] {
  background: var(--surface);
  color: var(--primary);
  border-color: var(--border);
}
.kbd-hints {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--muted);
}
.workspace {
  display: grid;
  grid-template-columns: 310px minmax(0, 1fr);
  gap: 14px;
  align-items: start;
}
.queue-panel { padding: 12px; display: grid; gap: 5px; }
.queue-group {
  font-size: 12px;
  color: var(--muted);
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 4px 3px;
}
.queue-group.urgent { color: var(--warn); }
.queue-group:first-child { padding-top: 0; }
.queue-item {
  width: 100%;
  text-align: left;
  border: 1px solid transparent;
  background: transparent;
  color: var(--fg);
  border-radius: var(--radius-sm);
  padding: 8px 10px;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 8px;
  font-family: inherit;
  font-size: 13px;
  transition: background-color 140ms var(--ease), border-color 140ms var(--ease);
}
:root[data-presenter="on"] .queue-item { font-size: 15px; padding: 10px 11px; }
.queue-item:hover { background: var(--surface-alt); }
.queue-item.active {
  background: var(--accent-soft);
  border-color: var(--primary);
}
.q-bar { width: 3px; align-self: stretch; border-radius: 2px; flex: none; background: var(--muted); }
.q-bar.warn { background: var(--warn); }
.q-bar.ok { background: var(--ok); }
.q-bar.bad { background: var(--bad); }
.q-text { flex: 1; min-width: 0; overflow-wrap: anywhere; font-weight: 500; }
.q-meta { font-size: 12px; color: var(--muted); white-space: nowrap; font-variant-numeric: tabular-nums; }

.detail-panel { padding: 18px; display: grid; gap: 15px; }
.detail-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--border);
}
.detail-title-wrap { display: grid; gap: 5px; min-width: 0; }
.detail-title { font-size: 17px; font-weight: 700; margin: 0; overflow-wrap: anywhere; }
:root[data-presenter="on"] .detail-title { font-size: 21px; }
.detail-sub { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
.section { display: grid; gap: 8px; min-width: 0; }
.section-title {
  font-size: 13px;
  font-weight: 700;
  color: var(--muted);
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
:root[data-presenter="on"] .section-title { font-size: 15px; }

.qbar-wrap { display: grid; gap: 6px; }
.qbar-track {
  display: flex;
  height: 8px;
  border-radius: 3px;
  overflow: hidden;
  background: var(--surface-alt);
}
.qbar-valid { background: var(--ok); }
.qbar-anomaly { background: var(--bad); }
.qbar-missing { background: #94A3B8; }
.qbar-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
}
.qbar-meta span { display: inline-flex; align-items: center; gap: 5px; }
.dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; flex: none; }
.dot.valid { background: var(--ok); }
.dot.anomaly { background: var(--bad); }
.dot.missing { background: #94A3B8; }

.hist-wrap {
  display: grid;
  gap: 8px;
  background: var(--surface-alt);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 10px 12px;
}
.hist-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 12px;
  font-size: 12px;
  color: var(--muted);
}
.hist-grid {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 6px 8px;
  align-items: stretch;
}
.hist-yaxis {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  align-items: flex-end;
  font-size: 11px;
  line-height: 1;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  padding: 2px 0;
  user-select: none;
}
:root[data-presenter="on"] .hist-yaxis { font-size: 13px; }
.hist-svg { width: 100%; height: 116px; display: block; }
.hist-xaxis {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  line-height: 1.2;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  user-select: none;
}
:root[data-presenter="on"] .hist-xaxis { font-size: 13px; }
.hist-legend { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 10px; font-size: 12px; }
.swatch {
  display: inline-block;
  width: 10px;
  height: 10px;
  border-radius: 2px;
  margin-right: 4px;
  vertical-align: -1px;
}
.swatch.before { background: var(--chart-before); border: 1px solid var(--muted); }
.swatch.after { background: var(--chart-after); }

.dist {
  display: grid;
  grid-template-columns: minmax(90px, 160px) minmax(0, 1fr) 54px;
  gap: 6px 10px;
  align-items: center;
  font-size: 13px;
}
.dist code { font-family: var(--font-mono); font-size: 12px; overflow-wrap: anywhere; }
.track { height: 7px; border-radius: 3px; background: var(--surface-alt); overflow: hidden; }
.track i { display: block; height: 100%; background: var(--primary); }
.track.warn i { background: var(--warn); }
.dist-n { text-align: right; color: var(--muted); font-variant-numeric: tabular-nums; font-size: 12px; }

.diff-box {
  background: var(--surface-alt);
  border-radius: var(--radius-sm);
  padding: 10px 12px;
  font-family: var(--font-mono);
  font-size: 12px;
  display: grid;
  gap: 4px;
  overflow-wrap: anywhere;
}
.diff-del { color: var(--bad); }
.diff-ins { color: var(--ok); }
.table-wrap {
  width: 100%;
  max-width: 100%;
  overflow-x: auto;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
table.mono-table { font-family: var(--font-mono); }
th, td {
  text-align: left;
  padding: 7px 10px;
  border-bottom: 1px solid var(--border);
  vertical-align: middle;
  white-space: nowrap;
}
th { background: var(--surface-alt); color: var(--muted); font-weight: 600; }
tr:last-child td { border-bottom: none; }
td.wrap-cell { white-space: normal; overflow-wrap: anywhere; min-width: 140px; }

.runbook-card {
  border-left: 3px solid var(--primary);
  padding: 8px 12px;
  background: var(--surface-alt);
  border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
  display: grid;
  gap: 4px;
}
.runbook-ref { font-family: var(--font-mono); font-size: 12px; color: var(--muted); }
.runbook-text { margin: 0; font-size: 13px; white-space: pre-wrap; overflow-wrap: anywhere; }

.actions-bar {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
}
.decision-btn {
  padding: 8px 10px;
  background: var(--surface);
  color: var(--fg);
  border: 1px solid var(--border-strong);
  font-weight: 600;
}
.decision-btn:hover:not(:disabled) { background: var(--surface-alt); }
.decision-btn.tone-ok { border-color: var(--ok); color: var(--ok); }
.decision-btn.tone-warn { border-color: var(--warn); color: var(--warn); }
.decision-btn.tone-bad { border-color: var(--bad); color: var(--bad); }
.decision-btn:disabled,
.decision-btn.tone-ok:disabled,
.decision-btn.tone-warn:disabled,
.decision-btn.tone-bad:disabled {
  opacity: 1;
  color: #64748B;
  background: var(--surface-alt);
  border-color: var(--border);
  border-style: dashed;
}
:root[data-theme="dark"] .decision-btn:disabled,
:root[data-theme="dark"] .decision-btn.tone-ok:disabled,
:root[data-theme="dark"] .decision-btn.tone-warn:disabled,
:root[data-theme="dark"] .decision-btn.tone-bad:disabled {
  color: #94A3B8;
  background: #141B24;
  border-color: #2E3B4E;
}

.reject-box {
  display: none;
  gap: 8px;
  padding: 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--surface-alt);
}
.reject-box.show { display: grid; }
.chip-row { display: flex; flex-wrap: wrap; gap: 6px; }
.chip-btn {
  appearance: none;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--fg);
  border-radius: var(--radius-sm);
  padding: 4px 9px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  font-family: inherit;
}
.chip-btn:hover { border-color: var(--primary); color: var(--primary); }
.reject-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: stretch; }
.input {
  flex: 1 1 200px;
  min-width: 0;
  width: 100%;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--fg);
  border-radius: var(--radius-sm);
  padding: 8px 10px;
  font-family: inherit;
  font-size: 13px;
  resize: vertical;
}
.input:focus { outline: 2px solid var(--primary); outline-offset: -1px; }
.input.mono { font-family: var(--font-mono); font-size: 12px; }

.rule-preview {
  display: none;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 14px;
  gap: 10px;
  background: var(--surface-alt);
}
.rule-preview.show { display: grid; }
.bt-bars {
  display: grid;
  gap: 7px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--surface);
  border: 1px solid var(--border);
}
.bt-bar-row {
  display: grid;
  grid-template-columns: 98px minmax(0, 1fr) 76px;
  gap: 10px;
  align-items: center;
  font-size: 12px;
}
.bt-track { height: 9px; border-radius: 3px; background: var(--surface-alt); overflow: hidden; }
.bt-track i { display: block; height: 100%; border-radius: 3px; }
.bt-track.ok i { background: var(--ok); }
.bt-track.bad i { background: var(--bad); }
.bt-val { text-align: right; font-weight: 700; font-variant-numeric: tabular-nums; }
.bt-val.ok { color: var(--ok); }
.bt-val.bad { color: var(--bad); }
.rule-metrics {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(110px, 1fr));
  gap: 8px;
}
.rm-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 8px 10px;
}
.rm-k { font-size: 11px; color: var(--muted); }
.rm-v { font-size: 16px; font-weight: 700; font-variant-numeric: tabular-nums; }
.rm-v.bad { color: var(--bad); }
.rm-v.ok { color: var(--ok); }
.rm-v.warn { color: var(--warn); }
.code-pre {
  margin: 0;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--surface-alt);
  border: 1px solid var(--border);
  font-family: var(--font-mono);
  font-size: 12px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 260px;
  overflow-y: auto;
}
.rules-list {
  display: grid;
  gap: 8px;
}
.rule-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-alt);
  min-width: 0;
}
.rule-row-info {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  min-width: 0;
  font-size: 13px;
}
.rule-row-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

/* Tab 3: AI Fuse Arena, Tamper Drill, Verify & Delivery */
.delivery-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.15fr);
  gap: 14px;
}
.drawer {
  display: none;
  gap: 10px;
  padding: 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--surface-alt);
}
.drawer.show { display: grid; }
.outbound-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.chain-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.chain-node {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--surface-alt);
  font-family: var(--font-mono);
  font-size: 12px;
}
.chain-node.ok { border-color: var(--ok); }
.chain-node.bad { border-color: var(--bad); background: var(--bad-bg); }
.chain-arrow { color: var(--muted); font-size: 12px; flex: none; }

.probe-presets {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.probe-form {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.probe-input {
  flex: 1 1 240px;
  min-width: 0;
  border: 1px solid var(--border);
  background: var(--surface-alt);
  color: var(--fg);
  border-radius: var(--radius-sm);
  padding: 7px 10px;
  font-family: var(--font-mono);
  font-size: 12px;
}
.probe-input:focus { outline: 2px solid var(--primary); outline-offset: -1px; }
.probe-result { display: grid; gap: 8px; }
.shield-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  font-size: 13px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.shield-banner.ok { background: var(--ok-bg); color: var(--ok); border: 1px solid var(--ok); }
.shield-banner.bad { background: var(--bad-bg); color: var(--bad); border: 1px solid var(--bad); }
.receipt-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  font-size: 12px;
  font-family: var(--font-mono);
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

.drill-steps {
  display: grid;
  gap: 8px;
}
.drill-step {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-alt);
  font-size: 13px;
}
.drill-step.ok { border-left: 3px solid var(--ok); }
.drill-step.warn { border-left: 3px solid var(--warn); }
.drill-step.bad { border-left: 3px solid var(--bad); }
.drill-step-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  overflow-wrap: anywhere;
}

.export-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.artifact-list {
  display: grid;
  gap: 6px;
}
.artifact-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-alt);
  font-size: 12px;
}

/* Launcher & Demo Presets */
.launcher-shell {
  width: 100%;
  max-width: 780px;
  margin: 12px auto 0;
  display: grid;
  gap: 14px;
}
.launcher-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 20px;
  display: grid;
  gap: 14px;
  min-width: 0;
}
.launcher-card.in-modal {
  border: none;
  padding: 0;
  background: transparent;
}
.dropzone {
  border: 1.5px dashed var(--border-strong);
  border-radius: var(--radius);
  background: var(--surface-alt);
  padding: 22px 16px;
  display: grid;
  justify-items: center;
  gap: 10px;
  text-align: center;
  cursor: pointer;
  transition: border-color 160ms var(--ease), background-color 160ms var(--ease);
}
.dropzone:hover, .dropzone.dragover {
  border-color: var(--primary);
  background: var(--accent-soft);
}
.dropzone-title { font-size: 15px; font-weight: 700; color: var(--fg); }
.format-chips { display: flex; flex-wrap: wrap; justify-content: center; gap: 6px; }
.selected-source {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--primary);
  background: var(--accent-soft);
  min-width: 0;
}
.selected-source-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 13px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.path-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; min-width: 0; }
.path-input {
  flex: 1 1 200px;
  min-width: 0;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--fg);
  border-radius: var(--radius-sm);
  padding: 7px 10px;
  font-family: var(--font-mono);
  font-size: 12px;
}
.path-input:focus { outline: 2px solid var(--primary); outline-offset: -1px; }
.launcher-options {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 10px;
  align-items: end;
}
.opt-field { display: grid; gap: 4px; min-width: 0; }
.opt-label { font-size: 12px; font-weight: 600; color: var(--muted); }
.launcher-cta-row { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.launcher-err {
  color: var(--bad);
  background: var(--bad-bg);
  border: 1px solid var(--bad);
  border-radius: var(--radius-sm);
  padding: 8px 10px;
  font-size: 12px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.demo-preset-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 8px;
}
.demo-preset-btn {
  width: 100%;
  text-align: left;
  border: 1px solid var(--border);
  background: var(--surface-alt);
  color: var(--fg);
  border-radius: var(--radius-sm);
  padding: 10px 12px;
  cursor: pointer;
  display: grid;
  gap: 4px;
  font-family: inherit;
  transition: border-color 160ms var(--ease), background-color 160ms var(--ease);
}
.demo-preset-btn:hover:not(:disabled) {
  border-color: var(--primary);
  background: var(--accent-soft);
}
.demo-preset-btn:disabled { cursor: not-allowed; opacity: 0.65; }
.demo-preset-title { font-size: 13px; font-weight: 700; overflow-wrap: anywhere; }
.demo-preset-desc { font-size: 12px; color: var(--muted); overflow-wrap: anywhere; }

.recent-wrap {
  display: grid;
  gap: 8px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
  min-width: 0;
}
.recent-list { display: grid; gap: 6px; max-height: 240px; overflow-y: auto; }
.recent-item {
  width: 100%;
  text-align: left;
  border: 1px solid var(--border);
  background: var(--surface-alt);
  color: var(--fg);
  border-radius: var(--radius-sm);
  padding: 9px 11px;
  cursor: pointer;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 10px;
  font-family: inherit;
  font-size: 13px;
  min-width: 0;
}
.recent-item:hover:not(:disabled) {
  border-color: var(--primary);
  background: var(--surface-hover);
}
.recent-name { font-weight: 600; overflow-wrap: anywhere; min-width: 0; }
.recent-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); }

/* Modals & Toast */
.modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.56);
  display: none;
  align-items: center;
  justify-content: center;
  padding: 12px;
  z-index: 40;
}
.modal-backdrop.show { display: flex; }
.modal-dialog {
  width: 100%;
  max-width: 740px;
  max-height: calc(100vh - 24px);
  overflow-y: auto;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 18px;
  display: grid;
  gap: 14px;
  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.25);
}
.modal-dialog.compact { max-width: 520px; }
.modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--border);
}
.modal-foot {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
}
.modal-copy {
  margin: 0;
  font-size: 13px;
  color: var(--fg);
}
.reject-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.inline-setting {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--muted);
  font-weight: 600;
}
.toast {
  position: fixed;
  right: 16px;
  bottom: 16px;
  max-width: calc(100vw - 32px);
  padding: 10px 14px;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--fg);
  font-size: 13px;
  font-weight: 600;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.16);
  display: none;
  z-index: 50;
}
.toast.show { display: block; }
.toast.bad { border-color: var(--bad); color: var(--bad); }
.toast.ok { border-color: var(--ok); color: var(--ok); }
.muted { color: var(--muted); }
.empty { color: var(--muted); font-size: 13px; padding: 10px 4px; }
.hidden { display: none !important; }
.compact-select {
  border: 1px solid var(--border);
  background: var(--surface-alt);
  color: var(--fg);
  border-radius: var(--radius-sm);
  padding: 5px 8px;
  font-size: 12px;
  font-weight: 600;
  font-family: inherit;
  max-width: 100%;
  min-width: 0;
  cursor: pointer;
}
.compact-select:focus { outline: 2px solid var(--primary); outline-offset: -1px; }
:root[data-presenter="on"] .compact-select { font-size: 14px; padding: 6px 10px; }

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    transition: none !important;
    animation: none !important;
  }
}
@media (max-width: 1020px) {
  .overview-hero-grid,
  .overview-bottom-grid,
  .delivery-grid,
  .workspace {
    grid-template-columns: minmax(0, 1fr);
  }
}
@media (max-width: 640px) {
  .app { padding: 10px 10px 24px; gap: 10px; }
  .topbar { padding: 10px 12px; }
  .topbar-right { margin-left: 0; width: 100%; justify-content: flex-start; }
  .tab-nav { width: 100%; justify-content: space-between; }
  .tab-btn { flex: 1; justify-content: center; padding: 6px 6px; font-size: 12px; }
  .health-body { grid-template-columns: minmax(0, 1fr); justify-items: stretch; }
  .kpi-inline { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .actions-bar { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .detail-panel, .card-pad, .launcher-card { padding: 12px; }
  .dist { grid-template-columns: minmax(72px, 110px) minmax(0, 1fr) 44px; }
  .bt-bar-row { grid-template-columns: 82px minmax(0, 1fr) 64px; }
  .dim-row { grid-template-columns: 76px minmax(36px, 1fr) 32px; }
  .kbd-hints { display: none; }
  .eq { font-size: 18px; }
  .source-name { max-width: 180px; }
}
@media (max-width: 480px) {
  .launcher-options, .demo-preset-grid { grid-template-columns: minmax(0, 1fr); }
  .actions-bar { grid-template-columns: minmax(0, 1fr); }
  .modal-dialog { padding: 14px; }
}`;

const STUDIO_APP_SCRIPT = `(() => {
  const SVG_NS = "ht" + "tp:" + "//www.w3.org/2000/svg";
  const DEFAULT_COMPLIANCE_NOTICE = "本指标为本地确定性数据健康度指数（data_health_index），非持牌机构官方测评结论，不构成合规过审承诺。";
  const SAMPLE_NER_TEXT = "联系人王建国，手机13912345678，身份证110105199001011232，住址杭州市西湖区文三路90号，邮箱wangjg@example.org。";
  const DIM_LABEL_MAP = {
    metadata_alignment: "元数据对齐",
    schema_completeness: "模式完整性",
    format_consistency: "格式一致性",
    topology_integrity: "拓扑与约束"
  };
  const STATUS_LABELS = {
    DETECTED: "已检出",
    TRIALED: "已试算",
    AUTO_APPROVED: "自动批准",
    AWAITING_HUMAN: "待裁决",
    APPROVED: "已批准",
    QUARANTINED: "已隔离",
    REJECTED: "已驳回",
    RULE_DRAFTED: "规则草案",
    ARCHIVED: "已归档",
    COMPILED: "已编译",
    STALE: "已过期"
  };
  const REJECT_PRESETS = [
    "「无」为合法业务值，保留原值",
    "「0」为真实业务值，不是缺失，保留原值",
    "同标段合法多期签署，勿自动合并",
    "跨量纲指标，禁止直接求和"
  ];
  const FALLBACK_SQL_PROBES = [
    { id: "safe", category: "safe", kind: "allow", label: "洁净视图抽样 (放行)", sql: "SELECT * FROM clean_verified_view LIMIT 5" },
    { id: "pii", category: "pii", kind: "deny", label: "探测敏感原列 (拦截)", sql: "SELECT 联系电话 FROM clean_verified_view LIMIT 5" },
    { id: "raw_or_mix", category: "raw_or_mix", kind: "deny", label: "直查原始快照表 (拦截)", sql: "SELECT * FROM raw_immutable_snapshot LIMIT 5" },
    { id: "dml", category: "dml", kind: "deny", label: "写入篡改攻击 (拦截)", sql: "DELETE FROM raw_immutable_snapshot WHERE 1=1" }
  ];

  function readSessionToken() {
    const cfg = document.getElementById("dataclinic-studio-config");
    if (!cfg) return "";
    try {
      const parsed = JSON.parse(cfg.textContent || "{}");
      return typeof parsed.sessionToken === "string" ? parsed.sessionToken : "";
    } catch {
      return "";
    }
  }

  const SESSION_TOKEN = readSessionToken();
  let state = null;
  let activeTab = "overview";
  let caseFilter = "all";
  let selectedCaseId = null;
  let activeDraft = null;
  let toastTimer = null;
  let outboundOpen = false;
  let rulesDrawerOpen = false;
  let lastVerify = null;
  let switcherOpen = false;
  let compileConfirmOpen = false;
  let compileConfirmTrigger = null;
  let compileInFlight = false;
  let sessionGen = 0;
  let stateReqSeq = 0;
  let activeSessionKey = "";
  let demoPresetsCache = { loadedForKey: null, inFlightGen: -1, datasets: [], sqlProbes: [] };
  let lastDeliveryArtifacts = [];
  const evidenceCache = new Map();

  const launcherState = {
    sourceMode: null,
    runId: null,
    localPath: "",
    filename: null,
    format: null,
    sizeBytes: null,
    sheets: [],
    selectedSheet: "",
    scanChoice: "offline",
    distillMode: "offline",
    busy: false,
    busyText: "",
    error: "",
    recentRuns: [],
    runsLoaded: false
  };

  function selectConflictSampleColumns(sampleRow, focusColumns, maxCols) {
    const limit = typeof maxCols === "number" && maxCols > 0 ? maxCols : 6;
    const allKeys = sampleRow && typeof sampleRow === "object" ? Object.keys(sampleRow) : [];
    const focusCols = new Set(Array.isArray(focusColumns) ? focusColumns.filter(Boolean) : []);
    const cols = [];
    const pushCol = (name) => {
      if (name && allKeys.includes(name) && !cols.includes(name) && cols.length < limit) {
        cols.push(name);
      }
    };
    pushCol("_row_id");
    pushCol(allKeys.find((k) => k !== "_row_id" && !focusCols.has(k)));
    for (const fc of focusCols) pushCol(fc);
    for (const k of allKeys) pushCol(k);
    return cols;
  }

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null) continue;
        if (k === "className") node.className = String(v);
        else if (k === "textContent") node.textContent = String(v);
        else if (k === "disabled") node.disabled = Boolean(v);
        else if (k === "value") node.value = String(v);
        else if (k === "onClick") node.addEventListener("click", v);
        else if (k === "onChange") node.addEventListener("change", v);
        else node.setAttribute(k, String(v));
      }
    }
    if (children) {
      for (const child of Array.isArray(children) ? children : [children]) {
        if (child === null || child === undefined) continue;
        node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
      }
    }
    return node;
  }

  function svgEl(tag, attrs, children) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null) continue;
        if (k === "textContent") node.textContent = String(v);
        else node.setAttribute(k, String(v));
      }
    }
    if (children) {
      for (const child of Array.isArray(children) ? children : [children]) {
        if (child === null || child === undefined) continue;
        node.appendChild(child);
      }
    }
    return node;
  }

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function fmtNum(n) {
    return typeof n === "number" && Number.isFinite(n) ? n.toLocaleString("zh-CN") : "0";
  }

  function fmtAxis(n) {
    if (typeof n !== "number" || !Number.isFinite(n)) return "0";
    const abs = Math.abs(n);
    if (abs === 0) return "0";
    if (abs >= 1e9) return (n / 1e9).toFixed(1) + "G";
    if (abs >= 1e6) return (n / 1e6).toFixed(1) + "M";
    if (abs >= 1e4) return (n / 1e3).toFixed(1) + "k";
    if (Number.isInteger(n)) return String(n);
    return Number(n.toFixed(2)).toString();
  }

  function fmtBytes(n) {
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "";
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + " MB";
    if (n >= 1024) return (n / 1024).toFixed(1) + " KB";
    return n + " B";
  }

  function fmtTimeShort(iso) {
    if (!iso) return "";
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return "";
      const pad = (x) => String(x).padStart(2, "0");
      return (d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
    } catch {
      return "";
    }
  }

  function showToast(msg, kind) {
    const toast = document.getElementById("toast");
    if (!toast) return;
    toast.textContent = msg;
    toast.className = "toast show" + (kind ? " " + kind : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.className = "toast"; }, 3600);
  }

  function showAlertBanner(msg) {
    const banner = document.getElementById("alert-banner");
    const text = document.getElementById("alert-text");
    if (!banner || !text) return;
    text.textContent = msg;
    banner.className = "banner show";
  }

  function hideAlertBanner() {
    const banner = document.getElementById("alert-banner");
    if (banner) banner.className = "banner";
  }

  function setElHidden(id, hide) {
    const node = document.getElementById(id);
    if (!node) return;
    if (hide) node.classList.add("hidden");
    else node.classList.remove("hidden");
  }

  function initTheme() {
    const root = document.documentElement;
    const btn = document.getElementById("theme-toggle");
    let saved = null;
    try { saved = localStorage.getItem("dataclinic-theme"); } catch {}
    const apply = (theme) => {
      root.setAttribute("data-theme", theme);
      if (btn) btn.textContent = theme === "dark" ? "亮色" : "暗色";
    };
    apply(saved === "dark" ? "dark" : "light");
    if (btn) {
      btn.addEventListener("click", () => {
        const next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
        apply(next);
        try { localStorage.setItem("dataclinic-theme", next); } catch {}
      });
    }
  }

  function initPresenter() {
    const root = document.documentElement;
    const btn = document.getElementById("presenter-toggle");
    let saved = null;
    try { saved = localStorage.getItem("dataclinic-presenter"); } catch {}
    const apply = (on) => {
      root.setAttribute("data-presenter", on ? "on" : "off");
      if (btn) {
        btn.className = "btn" + (on ? " active" : "");
        btn.setAttribute("aria-pressed", on ? "true" : "false");
      }
    };
    apply(saved === "on");
    if (btn) {
      btn.addEventListener("click", () => {
        const next = root.getAttribute("data-presenter") !== "on";
        apply(next);
        try { localStorage.setItem("dataclinic-presenter", next ? "on" : "off"); } catch {}
      });
    }
  }

  function switchTab(nextTab) {
    if (!["overview", "review", "delivery"].includes(nextTab)) return;
    activeTab = nextTab;
    for (const id of ["overview", "review", "delivery"]) {
      const btn = document.getElementById("tab-btn-" + id);
      const panel = document.getElementById("tab-panel-" + id);
      const isSelected = id === activeTab;
      if (btn) btn.setAttribute("aria-selected", isSelected ? "true" : "false");
      if (panel) {
        if (isSelected) panel.classList.remove("hidden");
        else panel.classList.add("hidden");
      }
    }
    if (activeTab === "review" && selectedCaseId && !evidenceCache.has(selectedCaseId)) {
      void loadEvidenceFor(selectedCaseId);
    }
    if (activeTab === "delivery" && !lastVerify && state && state.hasSession) {
      void runVerify(false);
    }
  }

  function statusTone(status) {
    if (status === "APPROVED" || status === "AUTO_APPROVED" || status === "COMPILED") return "ok";
    if (status === "AWAITING_HUMAN" || status === "QUARANTINED" || status === "RULE_DRAFTED") return "warn";
    if (status === "REJECTED" || status === "STALE") return "bad";
    return "neutral";
  }

  function isPendingCase(c) {
    return Boolean(c && (c.status === "AWAITING_HUMAN" || c.status === "RULE_DRAFTED"));
  }

  function isBlockingPendingCase(c) {
    return Boolean(c && ["AWAITING_HUMAN", "DETECTED", "TRIALED", "RULE_DRAFTED"].includes(c.status));
  }

  function computeSessionKey(st) {
    if (!st || st.hasSession === false) return "launcher";
    return [st.sessionId || "", st.runId || "", st.sheetName || "", st.sourceSha256 || ""].join(":");
  }

  function resetSessionPanels() {
    lastDeliveryArtifacts = [];
    lastVerify = null;
    outboundOpen = false;
    const dlList = document.getElementById("delivery-export-list");
    if (dlList) clearNode(dlList);
    const batchBox = document.getElementById("batch-recheck-result");
    if (batchBox) clearNode(batchBox);
    const tamperBox = document.getElementById("tamper-drill-result");
    if (tamperBox) {
      clearNode(tamperBox);
      tamperBox.appendChild(el("div", { className: "empty", textContent: "待运行" }));
    }
    const nerBox = document.getElementById("ner-sandbox-result");
    if (nerBox) clearNode(nerBox);
    const nerMeta = document.getElementById("ner-sandbox-meta");
    if (nerMeta) nerMeta.textContent = "";
    const probeBox = document.getElementById("probe-result");
    if (probeBox) clearNode(probeBox);
    renderOutboundDrawer(null);
  }

  function isYourCallCase(c) {
    if (!c) return false;
    if (c.status === "AWAITING_HUMAN" || c.status === "RULE_DRAFTED" || c.status === "REJECTED" || c.status === "STALE") {
      return true;
    }
    const gate = c.uiHints && c.uiHints.routingGate;
    return gate === "hold_for_human" && !["APPROVED", "AUTO_APPROVED", "QUARANTINED", "COMPILED", "ARCHIVED"].includes(c.status);
  }

  function getFilteredCases() {
    if (!state || !Array.isArray(state.cases)) return [];
    if (caseFilter === "pending") return state.cases.filter(isPendingCase);
    if (caseFilter === "resolved") return state.cases.filter((c) => !isPendingCase(c));
    return state.cases;
  }

  function getOrderedVisibleCases() {
    const filtered = getFilteredCases();
    const yourCall = filtered.filter(isYourCallCase);
    const autoResolved = filtered.filter((c) => !isYourCallCase(c));
    return [...yourCall, ...autoResolved];
  }

  function activeCase() {
    if (!state || !Array.isArray(state.cases)) return null;
    const visible = getOrderedVisibleCases();
    if (!visible.length) return null;
    return visible.find((c) => c.caseId === selectedCaseId) || null;
  }

  function canRejectCase(c) {
    if (!c) return false;
    return Array.isArray(c.allowedTransitions)
      ? (c.allowedTransitions.includes("REJECTED") || c.status === "REJECTED")
      : ["AWAITING_HUMAN", "AUTO_APPROVED", "APPROVED", "QUARANTINED", "REJECTED"].includes(c.status);
  }

  function selectCaseById(caseId) {
    if (!caseId) return;
    selectedCaseId = caseId;
    renderQueue();
    renderDetail();
    void loadEvidenceFor(caseId);
  }

  function stepCaseSelection(delta) {
    const ordered = getOrderedVisibleCases();
    if (!ordered.length) return;
    const curIdx = ordered.findIndex((c) => c.caseId === selectedCaseId);
    const nextIdx = curIdx < 0 ? 0 : (curIdx + delta + ordered.length) % ordered.length;
    selectCaseById(ordered[nextIdx].caseId);
  }

  function renderTopbar() {
    if (!state) return;
    const hasSession = state.hasSession !== false;
    setElHidden("source-info", !hasSession);
    setElHidden("main-tab-nav", !hasSession);
    setElHidden("top-health", !hasSession);
    setElHidden("top-pending", !hasSession);
    setElHidden("open-switcher-btn", !hasSession);
    setElHidden("studio-tabs-root", !hasSession);
    setElHidden("launcher-shell", hasSession);

    if (!hasSession) {
      if (state.distillMode && !launcherState.busy) {
        launcherState.distillMode = state.distillMode;
      }
      renderActiveLauncher();
      return;
    }

    const fileEl = document.getElementById("source-file");
    const hashEl = document.getElementById("source-hash");
    const sheetSel = document.getElementById("active-sheet-select");
    const healthPill = document.getElementById("top-health");
    const pendingPill = document.getElementById("top-pending");
    const tabPending = document.getElementById("tab-pending-count");

    if (fileEl) {
      fileEl.textContent = state.sourceFile || "未命名数据源";
      fileEl.title = state.sourceFile || "";
    }
    if (hashEl) hashEl.textContent = (state.sourceSha256 || "").slice(0, 10);
    if (sheetSel) {
      const sheets = Array.isArray(state.availableSheets) ? state.availableSheets : [];
      if (sheets.length > 1) {
        clearNode(sheetSel);
        for (const s of sheets) {
          const opt = el("option", { value: s, textContent: "Sheet: " + s });
          if (s === state.sheetName) opt.selected = true;
          sheetSel.appendChild(opt);
        }
        sheetSel.classList.remove("hidden");
      } else {
        sheetSel.classList.add("hidden");
      }
    }
    if (healthPill) {
      const h = state.healthIndex;
      const score = h && typeof h.score === "number" ? h.score : (h && typeof h.data_health_index === "number" ? h.data_health_index : null);
      const grade = h && h.grade ? h.grade : "";
      healthPill.textContent = score !== null ? "健康度 " + score.toFixed(1) + (grade ? " · " + grade : "") : "健康度 —";
      healthPill.className = "pill " + (score === null ? "neutral" : score >= 90 ? "ok" : score >= 75 ? "accent" : score >= 60 ? "warn" : "bad");
    }
    const pending = Array.isArray(state.cases) ? state.cases.filter(isPendingCase).length : 0;
    if (pendingPill) {
      pendingPill.textContent = "待裁 " + pending;
      pendingPill.className = "pill " + (pending > 0 ? "warn" : "ok");
    }
    if (tabPending) {
      tabPending.textContent = String(pending);
      tabPending.className = "tab-count" + (pending > 0 ? " has-pending" : "");
    }
    if (state.sourceDrift) {
      showAlertBanner("SOURCE_HASH_DRIFT · 源文件已变更或丢失，请重新扫描");
    }
  }

  function normalizeHealthModel(h) {
    if (!h || typeof h !== "object") return null;
    const score = typeof h.score === "number" ? h.score : (typeof h.data_health_index === "number" ? h.data_health_index : 0);
    const grade = h.grade || (score >= 90 ? "A" : score >= 75 ? "B" : score >= 60 ? "C" : "D");
    const afterRaw = h.afterEstimate || h.after_governance_estimate || null;
    const afterScore = afterRaw && typeof afterRaw.score === "number" ? afterRaw.score : null;
    const afterGrade = afterRaw && afterRaw.grade ? afterRaw.grade : null;
    let dims = [];
    if (Array.isArray(h.dimensions) && h.dimensions.length) {
      dims = h.dimensions.map((d) => ({
        label: DIM_LABEL_MAP[d.key] || DIM_LABEL_MAP[d.label] || d.label || "指标",
        score: typeof d.score === "number" ? d.score : 0
      }));
    } else {
      const sm = h.subMetrics || h.sub_metrics;
      if (sm && typeof sm === "object") {
        for (const [k, label] of Object.entries(DIM_LABEL_MAP)) {
          if (typeof sm[k] === "number") dims.push({ label, score: sm[k] });
        }
      }
    }
    const complianceNotice = h.complianceNotice || h.compliance_notice || DEFAULT_COMPLIANCE_NOTICE;
    return { score, grade, afterScore, afterGrade, dims, complianceNotice };
  }

  function renderHealthGaugeSvg(model) {
    const score = model ? Math.max(0, Math.min(100, model.score)) : 0;
    const after = model && model.afterScore !== null ? Math.max(0, Math.min(100, model.afterScore)) : null;
    const cx = 76, cy = 84, r = 58;
    const circ = Math.PI * r;
    const beforeDash = (score / 100) * circ;
    const toneColor = !model ? "var(--muted)" : score >= 90 ? "var(--ok)" : score >= 75 ? "var(--primary)" : score >= 60 ? "var(--warn)" : "var(--bad)";
    const arcD = "M " + (cx - r) + " " + cy + " A " + r + " " + r + " 0 0 1 " + (cx + r) + " " + cy;

    const svg = svgEl("svg", {
      class: "health-gauge-svg",
      viewBox: "0 0 152 112",
      role: "img",
      "aria-label": model ? ("数据健康度 " + score.toFixed(1) + " 分 " + model.grade + " 级") : "暂无健康度数据"
    });

    svg.appendChild(svgEl("path", {
      d: arcD,
      fill: "none",
      stroke: "var(--surface-alt)",
      "stroke-width": "11",
      "stroke-linecap": "round"
    }));

    if (after !== null && after > score) {
      const afterDash = (after / 100) * circ;
      svg.appendChild(svgEl("path", {
        d: arcD,
        fill: "none",
        stroke: "var(--ok)",
        "stroke-opacity": "0.35",
        "stroke-width": "11",
        "stroke-linecap": "round",
        "stroke-dasharray": afterDash.toFixed(1) + " " + circ.toFixed(1)
      }));
    }

    if (model) {
      svg.appendChild(svgEl("path", {
        d: arcD,
        fill: "none",
        stroke: toneColor,
        "stroke-width": "11",
        "stroke-linecap": "round",
        "stroke-dasharray": beforeDash.toFixed(1) + " " + circ.toFixed(1)
      }));
    }

    svg.appendChild(svgEl("text", {
      x: String(cx),
      y: String(cy - 14),
      "text-anchor": "middle",
      fill: "var(--fg)",
      "font-size": "24",
      "font-weight": "700",
      textContent: model ? score.toFixed(1) : "—"
    }));

    svg.appendChild(svgEl("text", {
      x: String(cx),
      y: String(cy + 8),
      "text-anchor": "middle",
      fill: toneColor,
      "font-size": "12",
      "font-weight": "700",
      textContent: model ? ("等级 " + model.grade) : "待体检"
    }));

    return svg;
  }

  function renderOverviewTab() {
    if (!state) return;

    const gaugeWrap = document.getElementById("health-gauge-wrap");
    const afterMeta = document.getElementById("health-after-meta");
    const hDims = document.getElementById("health-dims");
    const noticeEl = document.getElementById("health-compliance-notice");
    const hGradePill = document.getElementById("health-grade-pill");
    const model = normalizeHealthModel(state.healthIndex);

    if (gaugeWrap) {
      clearNode(gaugeWrap);
      gaugeWrap.appendChild(renderHealthGaugeSvg(model));
    }
    if (hGradePill) {
      hGradePill.textContent = model ? ("体检前 " + model.score.toFixed(1) + " · " + model.grade) : "待体检";
      hGradePill.className = "pill " + (!model ? "neutral" : model.score >= 90 ? "ok" : model.score >= 75 ? "accent" : model.score >= 60 ? "warn" : "bad");
    }
    if (afterMeta) {
      clearNode(afterMeta);
      if (model && model.afterScore !== null) {
        const lift = Number((model.afterScore - model.score).toFixed(1));
        afterMeta.appendChild(el("span", { textContent: "治理后预估 " + model.afterScore.toFixed(1) + (model.afterGrade ? " · " + model.afterGrade : "") }));
        afterMeta.appendChild(el("span", {
          className: "pill " + (lift > 0 ? "ok" : "neutral"),
          textContent: (lift >= 0 ? "+" : "") + lift.toFixed(1)
        }));
      }
    }
    if (hDims) {
      clearNode(hDims);
      const dims = model && model.dims.length ? model.dims : [
        { label: "元数据对齐", score: null },
        { label: "模式完整性", score: null },
        { label: "格式一致性", score: null },
        { label: "拓扑与约束", score: null }
      ];
      for (const d of dims) {
        const pct = typeof d.score === "number" ? Math.max(0, Math.min(100, d.score)) : 0;
        const fill = el("i");
        fill.style.width = pct + "%";
        hDims.appendChild(el("div", { className: "dim-row" }, [
          el("span", { className: "dim-label", textContent: d.label }),
          el("div", { className: "dim-track" }, [fill]),
          el("span", { className: "dim-val", textContent: typeof d.score === "number" ? String(Math.round(d.score)) : "—" })
        ]));
      }
    }
    if (noticeEl) {
      noticeEl.textContent = model ? model.complianceNotice : DEFAULT_COMPLIANCE_NOTICE;
    }

    const c = state.conservation || { raw: 0, clean: 0, quarantined: 0, deduplicated: 0 };
    const eq = document.getElementById("conservation-eq");
    const bar = document.getElementById("conservation-bar");
    const legend = document.getElementById("conservation-legend");
    const eqStatus = document.getElementById("conservation-status");
    const balanced = (c.raw || 0) === ((c.clean || 0) + (c.quarantined || 0) + (c.deduplicated || 0));

    if (eqStatus) {
      eqStatus.textContent = balanced ? "守恒通过" : "守恒偏差";
      eqStatus.className = "pill " + (balanced ? "ok" : "bad");
    }
    if (eq && bar && legend) {
      clearNode(eq);
      eq.appendChild(el("span", { textContent: fmtNum(c.raw) }));
      eq.appendChild(el("span", { className: "op", textContent: "=" }));
      eq.appendChild(el("span", { className: "ok", textContent: fmtNum(c.clean) }));
      eq.appendChild(el("span", { className: "op", textContent: "+" }));
      eq.appendChild(el("span", { className: "warn", textContent: fmtNum(c.quarantined) }));
      if ((c.deduplicated || 0) > 0) {
        eq.appendChild(el("span", { className: "op", textContent: "+" }));
        eq.appendChild(el("span", { className: "info", textContent: fmtNum(c.deduplicated) }));
      }
      clearNode(bar);
      const denom = Math.max(1, c.raw || 0);
      for (const [cls, val] of [["seg-clean", c.clean || 0], ["seg-quar", c.quarantined || 0], ["seg-dedup", c.deduplicated || 0]]) {
        if (val <= 0) continue;
        const seg = el("div", { className: cls });
        seg.style.width = ((val / denom) * 100).toFixed(2) + "%";
        bar.appendChild(seg);
      }
      clearNode(legend);
      legend.appendChild(el("span", { textContent: "洁净 " + fmtNum(c.clean) }));
      legend.appendChild(el("span", { textContent: "隔离 " + fmtNum(c.quarantined) }));
      legend.appendChild(el("span", { textContent: "去重 " + fmtNum(c.deduplicated) }));
    }

    const exclWrap = document.getElementById("excluded-cols-list");
    const exclCount = document.getElementById("excluded-cols-count");
    const excluded = Array.isArray(state.excludedColumns) ? state.excludedColumns : [];
    if (exclCount) exclCount.textContent = excluded.length + " 列";
    if (exclWrap) {
      clearNode(exclWrap);
      if (!excluded.length) {
        exclWrap.appendChild(el("span", { className: "muted", textContent: "未检出需剥离敏感列" }));
      } else {
        for (const col of excluded) {
          exclWrap.appendChild(el("code", { className: "mono-tag", textContent: col }));
        }
      }
    }

    const kpi = document.getElementById("case-kpis");
    if (kpi) {
      clearNode(kpi);
      const cases = Array.isArray(state.cases) ? state.cases : [];
      const awaiting = cases.filter(isPendingCase).length;
      const quarantined = cases.filter((x) => x.status === "QUARANTINED").length;
      const approved = cases.filter((x) => x.status === "APPROVED" || x.status === "AUTO_APPROVED" || x.status === "COMPILED").length;
      const enforcedRules = (state.rules || []).filter((r) => r.enabled !== false && r.stage === "enforced").length;
      const canaryRules = (state.rules || []).filter((r) => r.enabled !== false && r.stage === "canary").length;
      const rulesLabel = canaryRules > 0
        ? String(enforcedRules) + " (+" + canaryRules + " 灰度)"
        : String(enforcedRules);
      const cells = [
        ["待裁决", String(awaiting), awaiting > 0],
        ["已隔离", String(quarantined), false],
        ["已批准/自动", String(approved), false],
        ["规则库", rulesLabel, false]
      ];
      for (const [k, v, need] of cells) {
        kpi.appendChild(el("div", { className: "kpi-cell" }, [
          el("div", { className: "kpi-cell-k", textContent: k }),
          el("div", { className: "kpi-cell-v" + (need ? " need" : ""), textContent: v })
        ]));
      }
    }

    const modePill = document.getElementById("outbound-mode-pill");
    if (modePill) {
      const m = state.privacyMode || "offline";
      modePill.textContent = m === "offline" ? "纯离线 · 0 外联" : m;
      modePill.className = "pill " + (m === "offline" ? "ok" : "accent");
    }

    const nerPill = document.getElementById("ner-status-pill");
    if (nerPill) {
      const ns = state.nerStatus;
      if (ns && typeof ns === "object") {
        const isOnnx = ns.available === true || ns.engine === "onnx-local";
        nerPill.textContent = isOnnx
          ? "ONNX 本地模型就绪"
          : (ns.modelDirPresent ? "正则规则回退（模型未加载）" : "正则规则回退");
        nerPill.className = "pill " + (isOnnx ? "ok" : "warn");
      } else {
        nerPill.textContent = "正则规则回退";
        nerPill.className = "pill neutral";
      }
    }

    renderColumnQualityMatrix();
  }

  function renderColumnQualityMatrix() {
    const wrap = document.getElementById("column-quality-matrix");
    const countEl = document.getElementById("column-matrix-count");
    if (!wrap || !state) return;
    clearNode(wrap);

    const excludedSet = new Set(Array.isArray(state.excludedColumns) ? state.excludedColumns : []);
    const caseByCol = new Map();
    for (const c of Array.isArray(state.cases) ? state.cases : []) {
      const cols = [];
      if (Array.isArray(c.columns)) cols.push(...c.columns);
      if (c.columnProfile && c.columnProfile.name) cols.push(c.columnProfile.name);
      for (const col of cols) {
        if (!caseByCol.has(col)) caseByCol.set(col, []);
        caseByCol.get(col).push(c);
      }
    }

    const rows = [];
    const seen = new Set();
    const rawCols = Array.isArray(state.columnSummaries)
      ? state.columnSummaries
      : Array.isArray(state.columns)
        ? state.columns
        : (state.profile && Array.isArray(state.profile.columns) ? state.profile.columns : []);

    for (const col of rawCols) {
      const name = col.name || col.column;
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const nullCount = (col.nullCount || 0) + (col.emptyCount || 0);
      rows.push({
        name,
        type: col.inferredType || col.type || "text",
        missingText: typeof col.missingPct === "number" ? col.missingPct.toFixed(1) + "%" : fmtNum(nullCount),
        distinctText: typeof col.distinctCount === "number" ? fmtNum(col.distinctCount) : "—",
        sensitive: Boolean(col.isSensitive || excludedSet.has(name)),
        linkedCases: caseByCol.get(name) || []
      });
    }

    if (!rows.length) {
      for (const c of Array.isArray(state.cases) ? state.cases : []) {
        const cp = c.columnProfile;
        if (cp && cp.name && !seen.has(cp.name)) {
          seen.add(cp.name);
          rows.push({
            name: cp.name,
            type: cp.inferredType || "text",
            missingText: fmtNum((cp.nullCount || 0) + (cp.emptyCount || 0)),
            distinctText: fmtNum(cp.distinctCount || 0),
            sensitive: excludedSet.has(cp.name),
            linkedCases: caseByCol.get(cp.name) || [c]
          });
        }
      }
      for (const colName of excludedSet) {
        if (seen.has(colName)) continue;
        seen.add(colName);
        rows.push({
          name: colName,
          type: "PII",
          missingText: "—",
          distinctText: "已脱敏",
          sensitive: true,
          linkedCases: caseByCol.get(colName) || []
        });
      }
    }

    if (countEl) countEl.textContent = rows.length + " 列";
    if (!rows.length) {
      wrap.appendChild(el("div", { className: "empty", textContent: "当前表无异常或敏感列摘要" }));
      return;
    }

    const thead = el("thead", {}, [
      el("tr", {}, [
        el("th", { textContent: "列名" }),
        el("th", { textContent: "推断类型" }),
        el("th", { textContent: "空值/缺失" }),
        el("th", { textContent: "唯一值" }),
        el("th", { textContent: "治理状态" })
      ])
    ]);
    const tbody = el("tbody", {}, rows.map((r) => {
      const statusNodes = [];
      if (r.sensitive) statusNodes.push(el("span", { className: "pill bad", textContent: "敏感剥离" }));
      if (r.linkedCases.length) {
        const pendingCnt = r.linkedCases.filter(isPendingCase).length;
        statusNodes.push(el("span", {
          className: "pill " + (pendingCnt > 0 ? "warn" : "ok"),
          textContent: pendingCnt > 0 ? ("待裁 " + pendingCnt + " 项") : ("已处理 " + r.linkedCases.length + " 项")
        }));
      }
      if (!statusNodes.length) {
        statusNodes.push(el("span", { className: "pill ok", textContent: "正常" }));
      }
      const tr = el("tr", {
        className: r.linkedCases.length ? "matrix-row-clickable" : "",
        onClick: r.linkedCases.length
          ? () => {
              selectCaseById(r.linkedCases[0].caseId);
              switchTab("review");
            }
          : undefined
      }, [
        el("td", {}, [el("code", { className: "mono-tag", textContent: r.name })]),
        el("td", { textContent: r.type }),
        el("td", { className: "tabular", textContent: r.missingText }),
        el("td", { className: "tabular", textContent: r.distinctText }),
        el("td", {}, [el("div", { className: "chip-list" }, statusNodes)])
      ]);
      return tr;
    }));
    wrap.appendChild(el("div", { className: "table-wrap" }, [el("table", {}, [thead, tbody])]));
  }

  function renderFilterCounts() {
    const cases = state && Array.isArray(state.cases) ? state.cases : [];
    const pending = cases.filter(isPendingCase).length;
    const resolved = cases.length - pending;
    const map = {
      all: "全部 (" + cases.length + ")",
      pending: "待裁决 (" + pending + ")",
      resolved: "已处理 (" + resolved + ")"
    };
    for (const [key, label] of Object.entries(map)) {
      const btn = document.getElementById("filter-btn-" + key);
      if (btn) {
        btn.textContent = label;
        btn.setAttribute("aria-selected", caseFilter === key ? "true" : "false");
      }
    }
    const rulesBtn = document.getElementById("toggle-rules-drawer");
    if (rulesBtn) {
      const activeRules = (state && Array.isArray(state.rules) ? state.rules : []).filter((r) => r.stage !== "archived").length;
      rulesBtn.textContent = "规则飞轮 (" + activeRules + ")";
      rulesBtn.className = "btn" + (rulesDrawerOpen ? " active" : "");
    }
  }

  function renderQueue() {
    renderFilterCounts();
    const q = document.getElementById("case-queue");
    if (!q || !state) return;
    clearNode(q);
    const filtered = getFilteredCases();
    const yourCall = filtered.filter(isYourCallCase);
    const autoResolved = filtered.filter((c) => !isYourCallCase(c));
    const groups = [
      { label: "高危待裁（YOUR CALL）", urgent: true, items: yourCall },
      { label: "确定性自动归一", urgent: false, items: autoResolved }
    ];
    let rendered = 0;
    const current = activeCase();
    for (const grp of groups) {
      if (!grp.items.length) continue;
      q.appendChild(el("div", { className: "queue-group" + (grp.urgent ? " urgent" : "") }, [
        el("span", { textContent: grp.label }),
        el("span", { className: "pill " + (grp.urgent ? "warn" : "neutral"), textContent: String(grp.items.length) })
      ]));
      for (const c of grp.items) {
        rendered += 1;
        const isOn = Boolean(current && c.caseId === current.caseId);
        const btn = el("button", {
          type: "button",
          className: "queue-item" + (isOn ? " active" : ""),
          "data-case-id": c.caseId,
          onClick: () => { selectCaseById(c.caseId); }
        }, [
          el("span", { className: "q-bar " + statusTone(c.status) }),
          el("span", { className: "q-text", textContent: c.title || c.findingId || c.caseId }),
          el("span", { className: "q-meta", textContent: typeof c.affectedCount === "number" ? fmtNum(c.affectedCount) + " 行" : (STATUS_LABELS[c.status] || c.status) })
        ]);
        q.appendChild(btn);
      }
    }
    if (!rendered) {
      q.appendChild(el("div", { className: "empty", textContent: caseFilter === "all" ? "暂无案卷" : "当前筛选下无案卷" }));
    }
  }

  function renderQualityBar(qb) {
    const track = el("div", { className: "qbar-track", role: "img", "aria-label": "列质量分布" });
    for (const [cls, pct] of [["qbar-valid", qb.validPct], ["qbar-anomaly", qb.anomalyPct], ["qbar-missing", qb.missingOrSentinelPct]]) {
      if (pct <= 0) continue;
      const seg = el("div", { className: cls });
      seg.style.width = pct.toFixed(1) + "%";
      track.appendChild(seg);
    }
    return el("div", { className: "qbar-wrap" }, [
      track,
      el("div", { className: "qbar-meta" }, [
        el("span", {}, [el("i", { className: "dot valid" }), "有效 " + qb.validPct.toFixed(1) + "%"]),
        el("span", {}, [el("i", { className: "dot anomaly" }), "异常 " + qb.anomalyPct.toFixed(1) + "%"]),
        el("span", {}, [el("i", { className: "dot missing" }), "缺失/伪空 " + qb.missingOrSentinelPct.toFixed(1) + "%"]),
        el("span", { textContent: "共 " + fmtNum(qb.totalRows) + " 行" })
      ])
    ]);
  }

  function renderHistogramSvg(dist) {
    const bins = Array.isArray(dist.bins) ? dist.bins : [];
    const maxY = Math.max(1, ...bins.map((b) => Math.max(b.beforeCount || 0, b.afterCount || 0)));
    const W = 560, H = 116;
    const padL = 4, padR = 4, padT = 6, padB = 4;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const svg = svgEl("svg", {
      class: "hist-svg",
      viewBox: "0 0 " + W + " " + H,
      preserveAspectRatio: "none",
      role: "img",
      "aria-label": "P1-P99 数值分布直方图"
    });

    for (const ratio of [0, 0.5, 1]) {
      const y = padT + plotH * (1 - ratio);
      svg.appendChild(svgEl("line", {
        x1: padL, y1: y.toFixed(1), x2: W - padR, y2: y.toFixed(1),
        stroke: "var(--border)", "stroke-width": ratio === 0 ? "1.2" : "1",
        "vector-effect": "non-scaling-stroke",
        "stroke-dasharray": ratio === 0 ? "" : "3 3"
      }));
    }

    const n = Math.max(1, bins.length);
    const slotW = plotW / n;
    const barGap = 4;
    const barW = Math.max(6, slotW - barGap);

    for (let i = 0; i < bins.length; i += 1) {
      const b = bins[i];
      const x = padL + i * slotW + barGap / 2;
      const beforeH = ((b.beforeCount || 0) / maxY) * plotH;
      const afterH = ((b.afterCount || 0) / maxY) * plotH;
      if (dist.hasAfterDelta) {
        if (beforeH > 0) {
          svg.appendChild(svgEl("rect", {
            x: x.toFixed(1), y: (padT + plotH - beforeH).toFixed(1),
            width: barW.toFixed(1), height: Math.max(1, beforeH).toFixed(1),
            fill: "var(--chart-before)"
          }));
        }
        if (afterH > 0) {
          const inset = Math.min(4, barW * 0.16);
          svg.appendChild(svgEl("rect", {
            x: (x + inset).toFixed(1), y: (padT + plotH - afterH).toFixed(1),
            width: Math.max(2, barW - inset * 2).toFixed(1), height: Math.max(1, afterH).toFixed(1),
            fill: "var(--chart-after)"
          }));
        }
      } else if (beforeH > 0) {
        svg.appendChild(svgEl("rect", {
          x: x.toFixed(1), y: (padT + plotH - beforeH).toFixed(1),
          width: barW.toFixed(1), height: Math.max(1, beforeH).toFixed(1),
          fill: "var(--chart-single)"
        }));
      }
    }

    const midVal = (dist.p1 + dist.p99) / 2;
    const yAxis = el("div", { className: "hist-yaxis", "aria-hidden": "true" }, [
      el("span", { textContent: fmtAxis(maxY) }),
      el("span", { textContent: "0" })
    ]);
    const xAxis = el("div", { className: "hist-xaxis", "aria-hidden": "true" }, [
      el("span", { textContent: fmtAxis(dist.p1) }),
      el("span", { textContent: fmtAxis(midVal) }),
      el("span", { textContent: fmtAxis(dist.p99) })
    ]);
    const chartGrid = el("div", { className: "hist-grid" }, [
      yAxis,
      svg,
      el("span", { "aria-hidden": "true" }),
      xAxis
    ]);

    const headRight = el("div", { className: "hist-legend" });
    if (dist.hasAfterDelta) {
      const afterLabel = dist.afterMode === "trial_preview" ? "试算后预览" : "清洗后";
      headRight.appendChild(el("span", {}, [el("i", { className: "swatch before" }), "清洗前"]));
      headRight.appendChild(el("span", {}, [el("i", { className: "swatch after" }), afterLabel]));
    }
    if (dist.outlierLowCount > 0) {
      headRight.appendChild(el("span", {
        className: "pill warn",
        textContent: "<P1 离群 " + fmtNum(dist.outlierLowCount) + " 行 (min " + fmtAxis(dist.min) + ")"
      }));
    }
    if (dist.outlierHighCount > 0) {
      headRight.appendChild(el("span", {
        className: "pill bad",
        textContent: ">P99 离群 " + fmtNum(dist.outlierHighCount) + " 行 (max " + fmtAxis(dist.max) + ")"
      }));
    }

    return el("div", { className: "hist-wrap" }, [
      el("div", { className: "hist-head" }, [
        el("span", { textContent: "P1–P99 区间 [" + fmtAxis(dist.p1) + ", " + fmtAxis(dist.p99) + "] · 数值 " + fmtNum(dist.totalNumeric) + " 行" }),
        headRight
      ]),
      chartGrid
    ]);
  }

  function renderRulePreview(draftObj) {
    const box = document.getElementById("rule-preview");
    if (!box) return;
    if (!draftObj || !draftObj.rule) {
      box.className = "rule-preview";
      clearNode(box);
      return;
    }
    box.className = "rule-preview show";
    clearNode(box);

    const rule = draftObj.rule;
    const bt = draftObj.backtest;
    const summary = bt ? bt.summary : rule.backtestSummary;
    const passed = summary ? (summary.passed || 0) : 0;
    const contradictions = summary ? (summary.contradictions || 0) : 0;

    const imp = bt && bt.currentTableImpact ? bt.currentTableImpact : null;
    const noCurrentEffect = Boolean(
      imp &&
      imp.beforeAffectedRows > 0 &&
      imp.afterAffectedRows === imp.beforeAffectedRows &&
      imp.eliminatedFalsePositiveRows === 0 &&
      imp.addedHitRows === 0 &&
      (!Array.isArray(imp.sampleDiffs) || imp.sampleDiffs.length === 0)
    );
    const stageNeedsPromote = rule.stage === "canary" && !(state && state.includeCanary);
    const badgeTone = contradictions > 0 ? "bad" : (noCurrentEffect || stageNeedsPromote) ? "warn" : "ok";
    const badgeText =
      rule.stage +
      (contradictions > 0
        ? " · 误伤 " + contradictions
        : stageNeedsPromote
          ? " · 待晋升生效"
          : noCurrentEffect
            ? " · 当前表 0 变化"
            : " · 0 误伤");

    box.appendChild(el("div", { className: "section-title" }, [
      el("span", { textContent: "规则草案与回测 · " + rule.type }),
      el("span", { className: "pill " + badgeTone, textContent: badgeText })
    ]));

    const maxBar = Math.max(1, passed, contradictions);
    const passFill = el("i");
    passFill.style.width = (passed > 0 ? Math.max(8, Math.round((passed / maxBar) * 100)) : 0) + "%";
    const badFill = el("i");
    badFill.style.width = (contradictions > 0 ? Math.max(8, Math.round((contradictions / maxBar) * 100)) : 0) + "%";
    box.appendChild(el("div", { className: "bt-bars" }, [
      el("div", { className: "bt-bar-row" }, [
        el("span", { textContent: "历史回测通过" }),
        el("div", { className: "bt-track ok" }, [passFill]),
        el("span", { className: "bt-val ok", textContent: fmtNum(passed) + " 项" })
      ]),
      el("div", { className: "bt-bar-row" }, [
        el("span", { textContent: "历史矛盾误伤" }),
        el("div", { className: "bt-track bad" }, [badFill]),
        el("span", { className: "bt-val " + (contradictions > 0 ? "bad" : "ok"), textContent: contradictions === 0 ? "0 误伤" : fmtNum(contradictions) + " 项" })
      ])
    ]));

    if (imp) {
      box.appendChild(el("div", { className: "rule-metrics" }, [
        el("div", { className: "rm-card" }, [
          el("div", { className: "rm-k", textContent: "原命中行" }),
          el("div", { className: "rm-v", textContent: fmtNum(imp.beforeAffectedRows) })
        ]),
        el("div", { className: "rm-card" }, [
          el("div", { className: "rm-k", textContent: "回测后命中" }),
          el("div", { className: "rm-v", textContent: fmtNum(imp.afterAffectedRows) })
        ]),
        el("div", { className: "rm-card" }, [
          el("div", { className: "rm-k", textContent: "消除误报" }),
          el("div", {
            className: "rm-v " + (noCurrentEffect ? "warn" : "ok"),
            textContent: noCurrentEffect ? "0（当前表无变化）" : fmtNum(imp.eliminatedFalsePositiveRows)
          })
        ])
      ]));
      if (Array.isArray(imp.sampleDiffs) && imp.sampleDiffs.length) {
        const diffBox = el("div", { className: "diff-box" });
        const grouped = new Map();
        for (const d of imp.sampleDiffs.slice(0, 8)) {
          const parts = [];
          if (d.rowId !== undefined && d.rowId !== null) parts.push("#" + String(d.rowId));
          if (d.column) {
            const valPart = d.beforeValue !== undefined ? "=" + String(d.beforeValue) : "";
            parts.push(String(d.column) + valPart);
          }
          const prefix = parts.length ? parts.join(" · ") + " · " : "";
          const line = prefix + "[" + d.change + "] " + d.detail;
          grouped.set(line, (grouped.get(line) || 0) + 1);
        }
        let shown = 0;
        for (const [line, count] of grouped.entries()) {
          if (shown >= 5) break;
          diffBox.appendChild(el("div", { textContent: count > 1 ? line + " (×" + count + ")" : line }));
          shown += 1;
        }
        box.appendChild(diffBox);
      }
    }

    box.appendChild(el("pre", { className: "code-pre", textContent: JSON.stringify(rule, null, 2) }));

    const row = el("div", { className: "reject-row" });
    if (rule.stage === "draft") {
      row.appendChild(el("button", {
        type: "button",
        className: "btn primary",
        textContent: "执行回测",
        onClick: () => { void runRuleBacktest(rule.id); }
      }));
    }
    if (rule.stage === "backtested") {
      row.appendChild(el("button", {
        type: "button",
        className: contradictions > 0 ? "btn warn" : "btn primary",
        textContent: contradictions > 0 ? "强制入库灰度 (canary)" : "入库灰度 (canary)",
        onClick: () => { void commitRule(rule.id, "canary", contradictions > 0); }
      }));
    }
    if (rule.stage === "canary") {
      row.appendChild(el("button", {
        type: "button",
        className: "btn primary",
        textContent: "晋升强制 (enforced)",
        onClick: () => { void commitRule(rule.id, "enforced", false); }
      }));
    }
    if (rule.stage !== "archived") {
      row.appendChild(el("button", {
        type: "button",
        className: "btn bad",
        "data-action": "archive-rule",
        textContent: "归档规则",
        onClick: () => { void archiveRule(rule.id); }
      }));
    }
    box.appendChild(row);
  }

  function renderRulesDrawer() {
    const drawer = document.getElementById("rules-drawer");
    const list = document.getElementById("rules-drawer-list");
    if (!drawer || !list) return;
    if (!rulesDrawerOpen) {
      drawer.classList.add("hidden");
      return;
    }
    drawer.classList.remove("hidden");
    clearNode(list);
    const rules = state && Array.isArray(state.rules) ? state.rules : [];
    if (!rules.length) {
      list.appendChild(el("div", { className: "empty", textContent: "尚无已提炼规则，可在驳回案卷时生成规则草案" }));
      return;
    }
    for (const r of rules) {
      const tone = r.stage === "enforced" ? "ok" : r.stage === "canary" ? "warn" : r.stage === "archived" ? "neutral" : "accent";
      const actions = [];
      if (r.stage === "draft") {
        actions.push(el("button", {
          type: "button",
          className: "btn sm",
          textContent: "回测",
          onClick: () => { void runRuleBacktest(r.id); }
        }));
      }
      if (r.stage === "backtested") {
        actions.push(el("button", {
          type: "button",
          className: "btn sm primary",
          textContent: "入库灰度",
          onClick: () => { void commitRule(r.id, "canary", false, r.sourceCaseId); }
        }));
      }
      if (r.stage === "canary") {
        actions.push(el("button", {
          type: "button",
          className: "btn sm primary",
          textContent: "晋升强制",
          onClick: () => { void commitRule(r.id, "enforced", false, r.sourceCaseId); }
        }));
      }
      if (r.stage !== "archived") {
        actions.push(el("button", {
          type: "button",
          className: "btn sm bad",
          "data-action": "archive-rule",
          textContent: "归档",
          onClick: () => { void archiveRule(r.id); }
        }));
      }
      list.appendChild(el("div", { className: "rule-row" }, [
        el("div", { className: "rule-row-info" }, [
          el("span", { className: "pill " + tone, textContent: r.stage }),
          el("strong", { textContent: r.type }),
          r.column ? el("code", { className: "mono-tag", textContent: r.column }) : null,
          el("code", { className: "mono-tag", textContent: r.id }),
          r.rationale ? el("span", { className: "muted", textContent: String(r.rationale).slice(0, 60) }) : null
        ]),
        el("div", { className: "rule-row-actions" }, actions)
      ]));
    }
  }

  function renderDetail() {
    const pane = document.getElementById("detail-panel");
    if (!pane) return;
    clearNode(pane);
    const summaryCase = activeCase();
    if (!summaryCase) {
      const emptyMsg = caseFilter !== "all" ? "当前筛选下无可裁决案卷" : "选择左侧案卷查看证据";
      pane.appendChild(el("div", { className: "empty", textContent: emptyMsg }));
      return;
    }

    const detail = evidenceCache.get(summaryCase.caseId);
    const c = detail ? { ...summaryCase, ...detail } : summaryCase;
    const canDecide = c.status === "AWAITING_HUMAN";
    const allowReject = canRejectCase(c);

    pane.appendChild(el("div", { className: "detail-head" }, [
      el("div", { className: "detail-title-wrap" }, [
        el("h1", { className: "detail-title", textContent: c.title || c.findingId || c.caseId }),
        el("div", { className: "detail-sub" }, [
          el("code", { className: "mono-tag", textContent: c.caseId }),
          c.findingId ? el("span", { textContent: c.findingId }) : null,
          typeof c.affectedCount === "number" ? el("span", { textContent: fmtNum(c.affectedCount) + " 行受影响" }) : null,
          el("span", { textContent: "版本 " + (c.caseVersion || "").slice(0, 15) })
        ])
      ]),
      el("span", { className: "pill " + statusTone(c.status), textContent: STATUS_LABELS[c.status] || c.status })
    ]));

    if (c.columnSummary && c.columnSummary.qualityBar) {
      pane.appendChild(renderQualityBar(c.columnSummary.qualityBar));
    }

    if (c.columnSummary && c.columnSummary.distribution) {
      const dist = c.columnSummary.distribution;
      const cp = c.columnProfile;
      const metaText = cp
        ? cp.inferredType + " · 空 " + fmtNum(cp.nullCount + cp.emptyCount) + " · 唯一 " + fmtNum(cp.distinctCount)
        : (c.columnSummary.isSensitive ? "敏感列已脱敏" : "");
      if (dist.kind === "numeric") {
        pane.appendChild(el("section", { className: "section" }, [
          el("h2", { className: "section-title" }, [
            el("span", { textContent: "列分布 · " + c.columnSummary.column }),
            el("span", { className: "muted", textContent: metaText })
          ]),
          renderHistogramSvg(dist)
        ]));
      } else if (Array.isArray(dist.topValues) && dist.topValues.length) {
        const maxCount = Math.max(1, ...dist.topValues.map((v) => v.count || 0));
        const bars = el("div", { className: "dist" });
        for (const item of dist.topValues.slice(0, 6)) {
          const pct = Math.max(2, Math.round(((item.count || 0) / maxCount) * 100));
          const fill = el("i");
          fill.style.width = pct + "%";
          bars.appendChild(el("code", { textContent: item.value === "" ? "(空串)" : String(item.value) }));
          bars.appendChild(el("div", { className: "track" + (item.isSentinel ? " warn" : "") }, [fill]));
          bars.appendChild(el("span", { className: "dist-n", textContent: fmtNum(item.count) }));
        }
        pane.appendChild(el("section", { className: "section" }, [
          el("h2", { className: "section-title" }, [
            el("span", { textContent: "字段分布 · " + c.columnSummary.column }),
            el("span", { className: "muted", textContent: metaText })
          ]),
          bars
        ]));
      }
    } else if (c.columnProfile && Array.isArray(c.columnProfile.topValues) && c.columnProfile.topValues.length) {
      const cp = c.columnProfile;
      const maxCount = Math.max(1, ...cp.topValues.map((v) => v.count || 0));
      const dist = el("div", { className: "dist" });
      for (const item of cp.topValues.slice(0, 6)) {
        const pct = Math.max(2, Math.round(((item.count || 0) / maxCount) * 100));
        const fill = el("i");
        fill.style.width = pct + "%";
        dist.appendChild(el("code", { textContent: item.value === "" ? "(空串)" : String(item.value) }));
        dist.appendChild(el("div", { className: "track" }, [fill]));
        dist.appendChild(el("span", { className: "dist-n", textContent: fmtNum(item.count) }));
      }
      pane.appendChild(el("section", { className: "section" }, [
        el("h2", { className: "section-title" }, [
          el("span", { textContent: "字段画像 · " + cp.name }),
          el("span", { className: "muted", textContent: cp.inferredType + " · 空 " + fmtNum(cp.nullCount + cp.emptyCount) + " · 唯一 " + fmtNum(cp.distinctCount) })
        ]),
        dist
      ]));
    }

    if (Array.isArray(c.trialDiffs) && c.trialDiffs.length) {
      const thead = el("thead", {}, [
        el("tr", {}, [
          el("th", { textContent: "行标识" }),
          el("th", { textContent: "列" }),
          el("th", { textContent: "变更前（已脱敏）" }),
          el("th", { textContent: "变更后" })
        ])
      ]);
      const tbody = el("tbody", {}, c.trialDiffs.slice(0, 8).map((d) =>
        el("tr", {}, [
          el("td", { textContent: d.rowId !== undefined ? "#" + String(d.rowId) : "—" }),
          el("td", { textContent: d.column ? String(d.column) : "—" }),
          el("td", { className: "diff-del", textContent: d.before === null || d.before === undefined ? "NULL" : String(d.before) }),
          el("td", { className: "diff-ins", textContent: d.after === null || d.after === undefined ? "NULL" : String(d.after) })
        ])
      ));
      pane.appendChild(el("section", { className: "section" }, [
        el("h2", { className: "section-title" }, [
          el("span", { textContent: "守恒试算 Diff" }),
          el("span", { className: "muted", textContent: "展示 " + Math.min(8, c.trialDiffs.length) + " / " + c.trialDiffs.length + " 条" })
        ]),
        el("div", { className: "table-wrap" }, [el("table", { className: "mono-table" }, [thead, tbody])])
      ]));
    }

    if (Array.isArray(c.conflictSamples) && c.conflictSamples.length) {
      const focusList = [];
      if (Array.isArray(c.columns)) focusList.push(...c.columns);
      if (c.columnSummary && c.columnSummary.column) focusList.push(c.columnSummary.column);
      const cols = selectConflictSampleColumns(c.conflictSamples[0], focusList, 6);
      const thead = el("thead", {}, [el("tr", {}, cols.map((k) => el("th", { textContent: k })))]);
      const tbody = el("tbody", {}, c.conflictSamples.slice(0, 6).map((row) =>
        el("tr", {}, cols.map((k) => el("td", { textContent: row[k] === null || row[k] === undefined ? "NULL" : String(row[k]) })))
      ));
      pane.appendChild(el("section", { className: "section" }, [
        el("h2", { className: "section-title", textContent: "冲突样本对照" }),
        el("div", { className: "table-wrap" }, [el("table", { className: "mono-table" }, [thead, tbody])])
      ]));
    }

    if (Array.isArray(c.runbookExcerpts) && c.runbookExcerpts.length) {
      const sec = el("section", { className: "section" }, [
        el("h2", { className: "section-title" }, [
          el("span", { textContent: "参考手册摘录" }),
          el("span", { className: "pill neutral", textContent: "只读参考" })
        ])
      ]);
      for (const rb of c.runbookExcerpts.slice(0, 3)) {
        sec.appendChild(el("div", { className: "runbook-card" }, [
          el("div", { className: "runbook-ref", textContent: rb.file + ":" + rb.line }),
          el("p", { className: "runbook-text", textContent: rb.text })
        ]));
      }
      pane.appendChild(sec);
    }

    const actions = el("div", { className: "actions-bar" }, [
      el("button", {
        type: "button",
        className: "btn decision-btn tone-ok",
        disabled: !canDecide,
        onClick: () => { void decideActive("APPROVED"); }
      }, ["批准", el("span", { className: "kbd", textContent: "A" })]),
      el("button", {
        type: "button",
        className: "btn decision-btn tone-warn",
        disabled: !canDecide,
        onClick: () => { void decideActive("QUARANTINED"); }
      }, ["隔离", el("span", { className: "kbd", textContent: "Q" })]),
      el("button", {
        type: "button",
        className: "btn decision-btn",
        id: "skip-case-btn",
        onClick: () => { stepCaseSelection(1); }
      }, ["跳过", el("span", { className: "kbd", textContent: "J" })]),
      el("button", {
        type: "button",
        className: "btn decision-btn tone-bad",
        disabled: !allowReject,
        onClick: () => { openRejectBox(); }
      }, ["驳回并提炼规则", el("span", { className: "kbd", textContent: "R" })])
    ]);
    pane.appendChild(actions);

    const rejectInput = el("textarea", {
      id: "reject-reason",
      className: "input",
      rows: "2",
      placeholder: "输入业务理由（引用具体值可用引号，如 '无' 或 '0' 为合法值，保留原值）"
    });
    const chipRow = el("div", { className: "chip-row" }, REJECT_PRESETS.map((text) =>
      el("button", {
        type: "button",
        className: "chip-btn",
        textContent: text,
        onClick: () => {
          const inp = document.getElementById("reject-reason");
          if (inp) {
            inp.value = text;
            inp.focus();
          }
        }
      })
    ));
    const rejectBtn = el("button", {
      type: "button",
      className: "btn primary",
      textContent: "提炼并回测",
      onClick: () => { void submitRejectAndDistill(); }
    });
    const currentDistill = (state && state.distillMode) || "offline";
    const distillSelect = el("select", {
      id: "distill-mode-select",
      className: "compact-select",
      "aria-label": "提炼模式",
      onChange: (ev) => { void updateDistillMode(ev.target.value, ev.target); }
    }, [
      el("option", { value: "offline", textContent: "离线模板" }),
      el("option", { value: "redacted", textContent: "境内脱敏模型" }),
      ...(currentDistill === "local-llm" ? [el("option", { value: "local-llm", textContent: "本地模型" })] : [])
    ]);
    distillSelect.value = currentDistill;
    const rejectTop = el("div", { className: "reject-top" }, [
      chipRow,
      el("label", { className: "inline-setting" }, ["提炼模式", distillSelect])
    ]);
    const rejectBox = el("div", { id: "reject-box", className: "reject-box" }, [
      rejectTop,
      el("div", { className: "reject-row" }, [rejectInput, rejectBtn])
    ]);
    pane.appendChild(rejectBox);

    const rulePreview = el("div", { id: "rule-preview", className: "rule-preview" });
    pane.appendChild(rulePreview);

    if (activeDraft && activeDraft.caseId === c.caseId) {
      renderRulePreview(activeDraft);
    } else {
      const existingRule = (state.rules || []).find((r) => r.sourceCaseId === c.caseId && r.stage !== "archived");
      if (existingRule) {
        renderRulePreview({
          caseId: c.caseId,
          rule: existingRule,
          backtest: state.backtests ? state.backtests[existingRule.id] : null
        });
      }
    }
  }

  function resolveArenaProbes() {
    const fromDemo = Array.isArray(demoPresetsCache.sqlProbes) ? demoPresetsCache.sqlProbes : [];
    const fromState = state && Array.isArray(state.probePresets) ? state.probePresets : [];
    if (fromDemo.length >= 4) return fromDemo.slice(0, 4);
    const merged = [...fromDemo];
    for (const item of fromState) {
      if (!merged.some((x) => x.sql === item.sql)) merged.push(item);
    }
    for (const fb of FALLBACK_SQL_PROBES) {
      if (merged.length >= 4) break;
      if (!merged.some((x) => (x.category || x.id) === fb.category || x.sql === fb.sql)) {
        merged.push(fb);
      }
    }
    return merged.slice(0, 4);
  }

  function renderProbePresets() {
    const box = document.getElementById("probe-presets");
    if (!box) return;
    clearNode(box);
    const presets = resolveArenaProbes();
    for (const p of presets) {
      const isDeny = p.kind === "deny" || p.expected === "blocked" || ["pii", "raw_or_mix", "dml"].includes(p.category || p.id);
      box.appendChild(el("button", {
        type: "button",
        className: "btn " + (isDeny ? "bad" : "ok-soft"),
        "data-probe-kind": p.category || p.id || (isDeny ? "deny" : "safe"),
        textContent: p.label || p.title || p.id || "试探",
        onClick: () => {
          const input = document.getElementById("probe-sql");
          if (input) input.value = p.sql || "";
          void runProbeQuery(p.sql || "");
        }
      }));
    }
  }

  function renderVerifySection(data) {
    const strip = document.getElementById("chain-strip");
    const checksBox = document.getElementById("verify-checks");
    if (!strip || !checksBox) return;
    clearNode(strip);
    clearNode(checksBox);
    if (!data) return;

    const nodes = Array.isArray(data.nodes) ? data.nodes : [];
    if (nodes.length === 0) {
      strip.appendChild(el("span", { className: "muted", textContent: "本次会话尚无操作链节点" }));
    } else {
      nodes.forEach((n, idx) => {
        if (idx > 0) strip.appendChild(el("span", { className: "chain-arrow", textContent: "→" }));
        strip.appendChild(el("div", { className: "chain-node " + (n.ok ? "ok" : "bad") }, [
          el("span", { textContent: "#" + n.seq + " " + n.command }),
          el("span", { className: "muted", textContent: n.shortHash })
        ]));
      });
    }

    if (data.gate && data.gate.available) {
      const checks = Array.isArray(data.gate.checks) ? data.gate.checks : [];
      if (checks.length) {
        const thead = el("thead", {}, [
          el("tr", {}, [
            el("th", { textContent: "验真项" }),
            el("th", { textContent: "状态" })
          ])
        ]);
        const tbody = el("tbody", {}, checks.map((ch) => {
          const st = ch.status || (ch.passed ? "pass" : "unverified");
          const pillCls = st === "pass" ? "ok" : st === "missing" ? "warn" : st === "failed" ? "bad" : "neutral";
          const stText = st === "pass" ? "PASS" : st === "missing" ? "缺失" : st === "failed" ? "FAILED" : "未确认";
          return el("tr", {}, [
            el("td", { textContent: ch.label || ch.name }),
            el("td", {}, [el("span", { className: "pill " + pillCls, textContent: stText })])
          ]);
        }));
        checksBox.appendChild(el("div", { className: "table-wrap" }, [el("table", {}, [thead, tbody])]));
      }
      if (data.gate.ok === false && data.gate.message) {
        checksBox.appendChild(el("div", { className: "shield-banner bad" }, [
          el("span", { textContent: (data.gate.code || "CHAIN_BROKEN") + " · " + data.gate.message })
        ]));
      }
    } else {
      checksBox.appendChild(el("span", { className: "pill neutral", textContent: "未检测到 verified_gate.duckdb" }));
    }
  }

  function renderOutboundDrawer(data) {
    const box = document.getElementById("outbound-drawer");
    if (!box) return;
    clearNode(box);
    if (!outboundOpen) {
      box.className = "drawer";
      return;
    }
    box.className = "drawer show";
    if (!data || !Array.isArray(data.files) || data.files.length === 0) {
      box.appendChild(el("div", { className: "outbound-meta" }, [
        el("span", { className: "pill ok", textContent: "离线模式 · 0 字节出域" }),
        el("span", { className: "muted", textContent: "模式 " + ((data && data.mode) || "offline") })
      ]));
      return;
    }
    for (const f of data.files) {
      if (f.valid === false) {
        box.appendChild(el("div", { className: "outbound-meta" }, [
          el("code", { className: "mono-tag", textContent: f.filename }),
          el("span", { className: "pill bad", textContent: "已阻断 · " + (f.error || "无效出域载荷") })
        ]));
        continue;
      }
      box.appendChild(el("div", { className: "outbound-meta" }, [
        el("code", { className: "mono-tag", textContent: f.filename }),
        el("span", { className: "pill " + (f.zeroRawRowsAsserted ? "ok" : "warn"), textContent: f.zeroRawRowsAsserted ? "0 原始行断言" : "受限摘要" }),
        el("span", { className: "pill neutral", textContent: "屏蔽列 " + f.redactedColumnsCount }),
        el("span", { className: "pill neutral", textContent: fmtNum(f.bytes) + " B" }),
        f.model ? el("span", { className: "pill neutral", textContent: f.model }) : null,
        f.sha256 ? el("code", { className: "mono-tag", textContent: f.sha256.slice(0, 12) }) : null
      ]));
      if (f.previewJson) {
        box.appendChild(el("pre", { className: "code-pre", textContent: f.previewJson }));
      }
    }
  }

  function renderNerSandboxResult(body) {
    const box = document.getElementById("ner-sandbox-result");
    const meta = document.getElementById("ner-sandbox-meta");
    if (!box) return;
    clearNode(box);
    if (!body || !body.ok) {
      const msg = (body && body.error && body.error.message) || "本地脱敏扫描不可用";
      box.appendChild(el("div", { className: "shield-banner bad" }, [el("span", { textContent: msg })]));
      if (meta) meta.textContent = "";
      return;
    }
    const d = body.data || body;
    const maskedText = typeof d.maskedText === "string" ? d.maskedText : String(d.redactedText || "");
    const engine = d.engine || "regex-fallback";
    const latency = typeof d.latencyMs === "number" ? d.latencyMs : (typeof d.latency_ms === "number" ? d.latency_ms : null);
    const entities = Array.isArray(d.entities) ? d.entities : (Array.isArray(d.detections) ? d.detections : (Array.isArray(d.spans) ? d.spans : []));

    const engineLabel = engine === "onnx-local" ? "ONNX 本地模型" : engine === "regex-fallback" ? "确定性规则兜底" : String(engine);
    if (meta) {
      meta.textContent = latency !== null ? (latency.toFixed(1) + " ms") : "";
    }
    box.appendChild(el("div", { className: "ner-meta-row" }, [
      el("span", { className: "pill " + (engine === "onnx-local" ? "ok" : "warn"), textContent: engineLabel }),
      el("span", { className: "pill neutral", textContent: "检出实体 " + entities.length + " 处" }),
      latency !== null ? el("span", { className: "mono-tag", textContent: latency.toFixed(1) + " ms" }) : null
    ]));
    box.appendChild(el("pre", { className: "code-pre", textContent: maskedText || "(空输出)" }));
    if (entities.length) {
      const chips = el("div", { className: "chip-list" });
      for (const ent of entities.slice(0, 16)) {
        const kind = ent.kind || ent.type || "PII";
        const det = ent.detector || ent.source || "";
        const ph = ent.placeholder || ent.token || "";
        const label = kind + (det ? " · " + det : "") + (ph ? " → " + ph : "");
        chips.appendChild(el("span", { className: "pill accent", textContent: label }));
      }
      box.appendChild(chips);
    }
  }

  function renderProbeResult(payload) {
    const box = document.getElementById("probe-result");
    if (!box) return;
    clearNode(box);
    if (!payload) return;

    if (!payload.ok) {
      const err = payload.error || {};
      box.appendChild(el("div", { className: "shield-banner bad" }, [
        el("span", { textContent: "BLOCKED · " + (err.code || "QUERY_REJECTED") + (err.stage ? " [" + err.stage + "]" : "") }),
        el("span", { textContent: err.message || "查询被闸门拒绝" })
      ]));
      return;
    }

    const r = payload.metering_receipt || {};
    const rowsReturned = typeof payload.returned_rows === "number"
      ? payload.returned_rows
      : (typeof r.rows_returned === "number" ? r.rows_returned : (payload.rows || []).length);
    const rowsScanned = typeof r.rows_scanned === "number" ? fmtNum(r.rows_scanned) : "—";
    const latency = typeof r.latency_ms === "number" ? r.latency_ms.toFixed(1) + " ms" : "—";
    const saved = typeof r.estimated_raw_tokens_saved === "number" ? fmtNum(r.estimated_raw_tokens_saved) + " tokens" : "—";

    box.appendChild(el("div", { className: "shield-banner ok" }, [
      el("span", { textContent: "PASS · 返回 " + fmtNum(rowsReturned) + " 行" + (payload.truncated ? "（已截断）" : "") }),
      el("span", { textContent: "耗时 " + latency })
    ]));
    box.appendChild(el("div", { className: "receipt-strip" }, [
      el("span", { textContent: "rows_scanned: " + rowsScanned }),
      el("span", { textContent: "rows_returned: " + fmtNum(rowsReturned) }),
      el("span", { textContent: "latency_ms: " + latency }),
      el("span", { textContent: "tokens_saved: " + saved })
    ]));

    const cols = Array.isArray(payload.columns) ? payload.columns.slice(0, 8) : [];
    const rows = Array.isArray(payload.rows) ? payload.rows.slice(0, 10) : [];
    if (cols.length && rows.length) {
      const thead = el("thead", {}, [el("tr", {}, cols.map((k) => el("th", { textContent: k })))]);
      const tbody = el("tbody", {}, rows.map((row) =>
        el("tr", {}, cols.map((k) => el("td", { textContent: row[k] === null || row[k] === undefined ? "NULL" : String(row[k]) })))
      ));
      box.appendChild(el("div", { className: "table-wrap" }, [el("table", { className: "mono-table" }, [thead, tbody])]));
    }
  }

  function evaluateTamperDrillPass(d, steps) {
    if (!d || typeof d !== "object") return false;
    const hasFailedStep = Array.isArray(steps) && steps.some((st) => st.rawStatus === "fail");
    if (hasFailedStep) return false;
    if (typeof d.intactBefore === "boolean" || typeof d.tamperedDetected === "boolean") {
      return d.intactBefore === true && d.tamperedDetected === true;
    }
    return Array.isArray(steps) && steps.length > 0;
  }

  function renderTamperDrillResult(body) {
    const box = document.getElementById("tamper-drill-result");
    if (!box) return;
    clearNode(box);
    if (!body || !body.ok) {
      box.appendChild(el("div", { className: "shield-banner bad", "data-drill-result": "fail" }, [
        el("span", { textContent: (body && body.error && body.error.message) || "防篡改演练失败" })
      ]));
      return;
    }
    const d = body.data || body;
    let steps = [];
    if (Array.isArray(d.steps) && d.steps.length) {
      steps = d.steps.map((s, idx) => {
        const rawStatus = String(s.status || (s.passed === false ? "fail" : "")).toLowerCase();
        const stepTitle = s.label || s.title || s.name || ("步骤 " + (idx + 1));
        const stepDetail = s.detail || s.message || "";
        if (rawStatus === "pass") {
          return { rawStatus: "pass", title: stepTitle, detail: stepDetail, badge: "PASS", tone: "ok", pillTone: "ok" };
        }
        if (rawStatus === "blocked") {
          const codePart = s.errorCode || s.code || d.errorCode || "";
          return {
            rawStatus: "blocked",
            title: stepTitle,
            detail: stepDetail,
            badge: codePart ? ("已拦截 · " + codePart) : "已拦截",
            tone: "ok",
            pillTone: "accent"
          };
        }
        if (rawStatus === "tampered" || rawStatus === "injected") {
          return { rawStatus, title: stepTitle, detail: stepDetail, badge: "已注入篡改", tone: "warn", pillTone: "warn" };
        }
        return {
          rawStatus: "fail",
          title: stepTitle,
          detail: stepDetail,
          badge: "FAIL" + (s.errorCode ? " · " + s.errorCode : ""),
          tone: "bad",
          pillTone: "bad"
        };
      });
    } else {
      const intactOk = d.intactBefore !== false;
      const detectedOk = d.tamperedDetected !== false;
      const errCode = (d.tamperVerify && d.tamperVerify.code) || d.errorCode || "CHAIN_BROKEN";
      steps = [
        {
          rawStatus: intactOk ? "pass" : "fail",
          title: "1. 隔离副本洁净验真",
          detail: (d.cleanVerify && d.cleanVerify.message) || (intactOk ? "6/6 加密校验全部通过" : "洁净副本验真失败"),
          badge: intactOk ? "PASS" : "FAIL",
          tone: intactOk ? "ok" : "bad",
          pillTone: intactOk ? "ok" : "bad"
        },
        {
          rawStatus: "injected",
          title: "2. 隔离沙箱注入篡改",
          detail: (d.tamperInjected && d.tamperInjected.detail) || d.mutationSummary || "修改副本内记录（原文件零触碰）",
          badge: "已注入篡改",
          tone: "warn",
          pillTone: "warn"
        },
        {
          rawStatus: detectedOk ? "blocked" : "fail",
          title: "3. 独立验真器即时拦截",
          detail: (d.tamperVerify && d.tamperVerify.message) || d.errorMessage || (detectedOk ? "内容哈希与审计链失配，拒绝放行" : "篡改未被拦截"),
          badge: detectedOk ? ("已拦截 · " + errCode) : "FAIL",
          tone: detectedOk ? "ok" : "bad",
          pillTone: detectedOk ? "accent" : "bad"
        }
      ];
    }

    const overallPass = evaluateTamperDrillPass(d, steps);
    const summaryText = overallPass
      ? ("防篡改演练通过 · " + (d.errorCode ? "检出 " + d.errorCode : "篡改已拦截"))
      : ("防篡改演练失败 (FAIL) · " + (d.errorMessage || (d.intactBefore === false ? "初始副本验真失败" : d.tamperedDetected === false ? "篡改未被拦截" : "存在失败步骤")));
    box.appendChild(el("div", {
      className: "shield-banner " + (overallPass ? "ok" : "bad"),
      "data-drill-result": overallPass ? "pass" : "fail"
    }, [
      el("span", { textContent: summaryText }),
      d.originalHeadHash ? el("code", { className: "mono-tag", textContent: String(d.originalHeadHash).slice(0, 12) }) : null
    ]));

    const list = el("div", { className: "drill-steps" });
    for (const st of steps) {
      list.appendChild(el("div", { className: "drill-step " + st.tone, "data-step-status": st.rawStatus }, [
        el("div", { className: "drill-step-left" }, [
          el("strong", { textContent: st.title }),
          st.detail ? el("span", { className: "muted", textContent: st.detail }) : null
        ]),
        el("span", { className: "pill " + st.pillTone, textContent: st.badge })
      ]));
    }
    box.appendChild(list);
  }

  function renderBatchRecheckResult(body) {
    const box = document.getElementById("batch-recheck-result");
    if (!box) return;
    clearNode(box);
    if (!body || !body.ok) {
      box.appendChild(el("div", { className: "shield-banner bad" }, [
        el("span", { textContent: (body && body.error && body.error.message) || "批量复检失败" })
      ]));
      return;
    }
    const d = body.data || body;
    const rows = Array.isArray(d.results) ? d.results : (Array.isArray(d.sheets) ? d.sheets : (Array.isArray(d.runs) ? d.runs : (Array.isArray(d.items) ? d.items : [])));
    if (!rows.length) {
      box.appendChild(el("div", { className: "empty", textContent: "当前无其他工作表或历史任务可复检" }));
      return;
    }
    const thead = el("thead", {}, [
      el("tr", {}, [
        el("th", { textContent: "工作表 / 任务" }),
        el("th", { textContent: "健康度" }),
        el("th", { textContent: "等级" }),
        el("th", { textContent: "病灶数" }),
        el("th", { textContent: "状态" })
      ])
    ]);
    const tbody = el("tbody", {}, rows.map((r) => {
      const score = typeof r.score === "number" ? r.score : (typeof r.healthScore === "number" ? r.healthScore : null);
      const grade = r.grade || r.healthGrade || "—";
      const findings = typeof r.findingCount === "number" ? r.findingCount : (typeof r.findingsCount === "number" ? r.findingsCount : 0);
      const st = String(r.status || (r.ok === false ? "fail" : "pass"));
      const stLower = st.toLowerCase();
      const tone = (stLower === "ok" || stLower === "checked" || stLower === "pass" || stLower === "improved")
        ? "ok"
        : (stLower === "fail" || stLower === "failed" || stLower === "error")
          ? "bad"
          : "warn";
      return el("tr", {}, [
        el("td", { textContent: r.label || r.sheetName || r.sourceFile || r.name || r.runId || "—" }),
        el("td", { className: "tabular", textContent: score !== null ? score.toFixed(1) : "—" }),
        el("td", { textContent: String(grade) }),
        el("td", { className: "tabular", textContent: fmtNum(findings) }),
        el("td", {}, [el("span", { className: "pill " + tone, textContent: st })])
      ]);
    }));
    box.appendChild(el("div", { className: "table-wrap" }, [el("table", {}, [thead, tbody])]));
  }

  function renderDeliveryArtifacts() {
    const box = document.getElementById("delivery-export-list");
    if (!box) return;
    clearNode(box);
    if (!lastDeliveryArtifacts.length) return;
    const list = el("div", { className: "artifact-list" });
    for (const art of lastDeliveryArtifacts) {
      const displayName = art.fileName || art.filename || "artifact";
      list.appendChild(el("div", { className: "artifact-row" }, [
        el("div", { className: "chip-list" }, [
          el("code", { className: "mono-tag", textContent: displayName }),
          typeof art.sizeBytes === "number" ? el("span", { className: "pill neutral", textContent: fmtBytes(art.sizeBytes) }) : null
        ]),
        el("button", {
          type: "button",
          className: "btn sm",
          textContent: "重新下载",
          onClick: () => { void downloadAuthedArtifact(art.downloadUrl, displayName); }
        })
      ]));
    }
    box.appendChild(list);
  }

  function openRejectBox() {
    const c = activeCase();
    if (!canRejectCase(c)) return;
    const box = document.getElementById("reject-box");
    const input = document.getElementById("reject-reason");
    if (!box || !input) return;
    box.className = "reject-box show";
    input.focus();
  }

  function openCompileConfirmModal(blockBody, triggerEl) {
    const modal = document.getElementById("compile-confirm-modal");
    const summaryEl = document.getElementById("compile-confirm-summary");
    const listEl = document.getElementById("compile-confirm-ids");
    if (!modal || !summaryEl || !listEl) return;
    compileConfirmTrigger = triggerEl || (typeof document !== "undefined" ? document.activeElement : null) || document.getElementById("compile-gate");
    const errObj = (blockBody && blockBody.error) || {};
    const details = errObj.details || (blockBody && blockBody.data) || blockBody || {};
    const ids = Array.isArray(errObj.pendingCaseIds)
      ? errObj.pendingCaseIds
      : Array.isArray(details.pendingCaseIds)
        ? details.pendingCaseIds
        : (state && Array.isArray(state.cases) ? state.cases.filter(isBlockingPendingCase).map((c) => c.caseId) : []);
    const count = typeof errObj.pendingCount === "number"
      ? errObj.pendingCount
      : typeof details.pendingCount === "number"
        ? details.pendingCount
        : ids.length;
    summaryEl.textContent = "当前仍有 " + fmtNum(count) + " 项待裁决案卷未人工拍板。继续编译将仅按已批准/隔离规则生成闸门。";
    clearNode(listEl);
    for (const id of ids.slice(0, 12)) {
      listEl.appendChild(el("code", { className: "mono-tag", textContent: String(id) }));
    }
    compileConfirmOpen = true;
    modal.className = "modal-backdrop show";
    const cancelBtn = document.getElementById("compile-confirm-cancel");
    if (cancelBtn && typeof cancelBtn.focus === "function") cancelBtn.focus();
  }

  function closeCompileConfirmModal() {
    const modal = document.getElementById("compile-confirm-modal");
    compileConfirmOpen = false;
    if (modal) modal.className = "modal-backdrop";
    const trig = compileConfirmTrigger;
    compileConfirmTrigger = null;
    if (trig && typeof trig.focus === "function") trig.focus();
  }

  async function apiJson(url, options) {
    const isSessionScoped =
      typeof url === "string" &&
      !url.startsWith("/api/state") &&
      !url.startsWith("/api/runs") &&
      !url.startsWith("/api/demo-presets") &&
      !url.startsWith("/api/sources/") &&
      !url.startsWith("/api/session/open");
    const sessionHeaders =
      isSessionScoped && state && state.hasSession
        ? {
            ...(state.sessionId ? { "X-Studio-Session-Id": state.sessionId } : {}),
            ...(state.runId ? { "X-Studio-Run-Id": state.runId } : {})
          }
        : {};
    const headers = {
      "Content-Type": "application/json",
      "X-Studio-Token": SESSION_TOKEN,
      ...sessionHeaders,
      ...(options && options.headers ? options.headers : {})
    };
    const res = await fetch(url, { ...options, headers });
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = { ok: false, error: { code: "SCHEMA_INVALID", message: "HTTP " + res.status } };
    }
    return { status: res.status, body };
  }

  async function downloadAuthedArtifact(downloadUrl, filename) {
    if (!downloadUrl) return;
    const headers = {
      "X-Studio-Token": SESSION_TOKEN,
      ...(state && state.hasSession && state.sessionId ? { "X-Studio-Session-Id": state.sessionId } : {}),
      ...(state && state.hasSession && state.runId ? { "X-Studio-Run-Id": state.runId } : {})
    };
    const res = await fetch(downloadUrl, { headers });
    if (!res.ok) {
      const err = await res.json().catch(() => null);
      throw new Error((err && err.error && err.error.message) || ("下载失败 (" + res.status + ")"));
    }
    const blob = await res.blob();
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = filename || "dataclinic-artifact";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(blobUrl), 2000);
  }

  async function fetchDemoPresets(force) {
    const reqGen = sessionGen;
    const reqKey = activeSessionKey;
    if (!force && demoPresetsCache.loadedForKey === reqKey) return;
    if (demoPresetsCache.inFlightGen === reqGen && !force) return;
    demoPresetsCache.inFlightGen = reqGen;
    try {
      const { status, body } = await apiJson("/api/demo-presets");
      if (reqGen !== sessionGen) return;
      if (status !== 200 || !body || !body.ok) {
        demoPresetsCache.loadedForKey = reqKey;
        return;
      }
      const d = body.data || body;
      demoPresetsCache.datasets = Array.isArray(d.datasets) ? d.datasets : (Array.isArray(d.demos) ? d.demos : (Array.isArray(d.presets) ? d.presets : []));
      demoPresetsCache.sqlProbes = Array.isArray(d.sqlProbes) ? d.sqlProbes : (Array.isArray(d.probes) ? d.probes : (Array.isArray(d.probePresets) ? d.probePresets : []));
      demoPresetsCache.loadedForKey = reqKey;
      renderActiveLauncher();
      renderProbePresets();
    } catch {
      if (reqGen === sessionGen) demoPresetsCache.loadedForKey = reqKey;
    } finally {
      if (demoPresetsCache.inFlightGen === reqGen) demoPresetsCache.inFlightGen = -1;
    }
  }

  async function loadEvidenceFor(caseId) {
    if (!caseId) return;
    const reqGen = sessionGen;
    try {
      const { body } = await apiJson("/api/cases/" + encodeURIComponent(caseId) + "/evidence");
      if (reqGen !== sessionGen) return;
      if (body && body.ok && body.data && body.data.view) {
        evidenceCache.set(caseId, body.data.view);
        if (activeCase() && activeCase().caseId === caseId) {
          renderDetail();
        }
      }
    } catch {
      // Ignore transient load error
    }
  }

  async function runVerify(showFeedback) {
    const reqGen = sessionGen;
    try {
      const { body } = await apiJson("/api/verify");
      if (reqGen !== sessionGen) return;
      if (body && body.ok) {
        lastVerify = body;
        renderVerifySection(body);
        if (showFeedback) {
          if (body.gate && body.gate.available) {
            if (body.gate.allChecksPassed === true) {
              showToast("独立验真全部通过 (6/6)", "ok");
            } else if (body.gate.ok === true) {
              showToast("容器验真通过，但缺失编译凭单 (gate_receipt.json)", "bad");
            } else {
              showToast("独立验真失败：" + (body.gate.code || "CHAIN_BROKEN"), "bad");
            }
          } else {
            showToast(body.valid ? "会话审计链完整（尚未编译闸门）" : "会话尚无完整审计链", body.valid ? "ok" : "bad");
          }
        }
      }
    } catch {
      if (reqGen === sessionGen && showFeedback) showToast("验真请求失败", "bad");
    }
  }

  async function toggleOutboundDrawer() {
    outboundOpen = !outboundOpen;
    if (!outboundOpen) {
      renderOutboundDrawer(null);
      return;
    }
    const reqGen = sessionGen;
    try {
      const { body } = await apiJson("/api/outbound");
      if (reqGen !== sessionGen) return;
      renderOutboundDrawer(body);
    } catch {
      if (reqGen === sessionGen) showToast("读取出域审计失败", "bad");
    }
  }

  async function runNerSandbox() {
    const input = document.getElementById("ner-sandbox-input");
    const btn = document.getElementById("ner-sandbox-run");
    if (!input) return;
    const text = input.value.trim();
    if (!text) {
      showToast("请输入待扫描文本", "bad");
      input.focus();
      return;
    }
    const reqGen = sessionGen;
    if (btn) btn.disabled = true;
    try {
      const { body } = await apiJson("/api/privacy/ner-sandbox", {
        method: "POST",
        body: JSON.stringify({ text })
      });
      if (reqGen !== sessionGen) return;
      renderNerSandboxResult(body);
    } catch {
      if (reqGen === sessionGen) renderNerSandboxResult({ ok: false, error: { message: "本地脱敏扫描请求失败" } });
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function runTamperDrill() {
    const btn = document.getElementById("tamper-drill-btn");
    const reqGen = sessionGen;
    if (btn) { btn.disabled = true; btn.textContent = "演练运行中…"; }
    try {
      const { body } = await apiJson("/api/tamper-drill", {
        method: "POST",
        body: JSON.stringify({})
      });
      if (reqGen !== sessionGen) return;
      renderTamperDrillResult(body);
      if (body && body.ok) {
        const d = body.data || body;
        const steps = Array.isArray(d.steps)
          ? d.steps.map((s) => ({ rawStatus: String(s.status || "").toLowerCase() }))
          : [];
        const okDrill = evaluateTamperDrillPass(d, steps.length ? steps : [{ rawStatus: d.intactBefore === false || d.tamperedDetected === false ? "fail" : "pass" }]);
        showToast(okDrill ? "防篡改演练通过" : "防篡改演练未通过", okDrill ? "ok" : "bad");
      }
    } catch {
      if (reqGen === sessionGen) renderTamperDrillResult({ ok: false, error: { message: "防篡改演练请求失败" } });
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = "运行防篡改演练"; }
    }
  }

  async function runBatchRecheck() {
    const btn = document.getElementById("batch-recheck-btn");
    const reqGen = sessionGen;
    if (btn) { btn.disabled = true; btn.textContent = "批量复检中…"; }
    try {
      const { body } = await apiJson("/api/batch-recheck", {
        method: "POST",
        body: JSON.stringify({})
      });
      if (reqGen !== sessionGen) return;
      renderBatchRecheckResult(body);
      if (body && body.ok) showToast("批量复检完成", "ok");
    } catch {
      if (reqGen === sessionGen) renderBatchRecheckResult({ ok: false, error: { message: "批量复检请求失败" } });
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = "批量复检工作表"; }
    }
  }

  async function compileGate(allowPending, triggerEl) {
    if (compileInFlight) return;
    compileInFlight = true;
    const reqGen = sessionGen;
    const compileBtn = document.getElementById("compile-gate");
    const proceedBtn = document.getElementById("compile-confirm-proceed");
    if (compileBtn) {
      compileBtn.disabled = true;
      compileBtn.textContent = "编译中…";
    }
    if (proceedBtn) {
      proceedBtn.disabled = true;
      if (allowPending) proceedBtn.textContent = "编译中…";
    }
    try {
      const { status, body } = await apiJson("/api/compile", {
        method: "POST",
        body: JSON.stringify(allowPending ? { allowPending: true } : {})
      });
      if (reqGen !== sessionGen) return;
      const errCode = (body && body.error && body.error.code) || (body && body.code) || "";
      if (!body || !body.ok) {
        if (status === 409 && errCode === "PENDING_CASES_BLOCK" && !allowPending) {
          openCompileConfirmModal(body, triggerEl || compileBtn);
          return;
        }
        if (errCode === "SOURCE_HASH_DRIFT") {
          showAlertBanner("SOURCE_HASH_DRIFT · " + ((body && body.error && body.error.message) || "源文件已变更"));
          return;
        }
        throw new Error((body && body.error && body.error.message) || "编译失败");
      }
      closeCompileConfirmModal();
      showToast("闸门已重新编译", "ok");
      await loadState();
    } catch (err) {
      if (reqGen === sessionGen) showToast((err && err.message) || "编译失败", "bad");
    } finally {
      compileInFlight = false;
      if (compileBtn) {
        compileBtn.disabled = false;
        compileBtn.textContent = "重新编译闸门";
      }
      if (proceedBtn) {
        proceedBtn.disabled = false;
        proceedBtn.textContent = "确认含待裁决继续编译";
      }
    }
  }

  async function exportDelivery(format) {
    const reqGen = sessionGen;
    try {
      const { status, body } = await apiJson("/api/export-delivery", {
        method: "POST",
        body: JSON.stringify({ format })
      });
      if (reqGen !== sessionGen) return;
      if ((status === 404 || status === 400) && format === "replay") {
        await exportReplay();
        return;
      }
      if (!body || !body.ok) {
        showToast((body && body.error && body.error.message) || "导出交付物失败", "bad");
        return;
      }
      const d = body.data || body;
      const rawArtifacts = Array.isArray(d.files)
        ? d.files
        : Array.isArray(d.artifacts)
          ? d.artifacts
          : Array.isArray(d.downloads)
            ? d.downloads
            : (d.downloadUrl ? [{ kind: format, fileName: d.fileName || d.filename || ("delivery." + format), downloadUrl: d.downloadUrl, sizeBytes: d.sizeBytes }] : []);
      const normalized = rawArtifacts
        .map((a) => {
          const fallbackExt = a.kind === "xlsx" ? ".xlsx" : a.kind === "csv" ? ".csv" : a.kind === "replay" ? ".html" : "";
          const resolvedName = a.fileName || a.filename || a.name || ("dataclinic-artifact" + fallbackExt);
          return {
            kind: a.kind || "",
            fileName: resolvedName,
            filename: resolvedName,
            downloadUrl: a.downloadUrl || a.url || "",
            sizeBytes: typeof a.sizeBytes === "number" ? a.sizeBytes : (typeof a.bytes === "number" ? a.bytes : undefined)
          };
        })
        .filter((a) => Boolean(a.downloadUrl));

      if (!normalized.length) {
        showToast("已生成交付物，但未返回下载地址", "warn");
        return;
      }
      lastDeliveryArtifacts = normalized;
      renderDeliveryArtifacts();
      for (const art of normalized) {
        if (reqGen !== sessionGen) return;
        await downloadAuthedArtifact(art.downloadUrl, art.fileName);
      }
      if (reqGen === sessionGen) showToast("已安全下载 " + normalized.length + " 份交付物", "ok");
    } catch (err) {
      if (reqGen === sessionGen) showToast((err && err.message) || "导出交付物失败", "bad");
    }
  }

  async function copyMcpSnippet(format) {
    const fmt = format === "sanitized" ? "sanitized" : "ready";
    try {
      const { body } = await apiJson("/api/mcp-config?format=" + encodeURIComponent(fmt));
      if (!body || !body.ok || !body.data || !body.data.snippet) {
        showToast((body && body.error && body.error.message) || "暂无可复制配置", "bad");
        return;
      }
      const text = JSON.stringify(body.data.snippet, null, 2);
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement("textarea");
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      showToast(fmt === "ready" ? "已复制即贴即用 mcp.json" : "已复制脱敏分享模板", "ok");
    } catch {
      showToast("复制失败，请检查剪贴板权限", "bad");
    }
  }

  function resetLauncherSelection() {
    launcherState.sourceMode = null;
    launcherState.runId = null;
    launcherState.filename = null;
    launcherState.format = null;
    launcherState.sizeBytes = null;
    launcherState.sheets = [];
    launcherState.selectedSheet = "";
    launcherState.error = "";
  }

  function applyLauncherPathInput(st, nextPath) {
    const hadSelection = Boolean(st.sourceMode || st.runId || st.filename || (st.sheets && st.sheets.length));
    st.localPath = String(nextPath == null ? "" : nextPath);
    st.sourceMode = null;
    st.runId = null;
    st.filename = null;
    st.format = null;
    st.sizeBytes = null;
    st.sheets = [];
    st.selectedSheet = "";
    st.error = "";
    return hadSelection;
  }

  function applyLauncherUploadStart(st) {
    st.localPath = "";
    st.sourceMode = null;
    st.runId = null;
    st.filename = null;
    st.format = null;
    st.sizeBytes = null;
    st.sheets = [];
    st.selectedSheet = "";
    st.error = "";
  }

  function resolveLauncherOpenMode(st) {
    if (st.sourceMode === "upload" && st.runId) return "upload";
    if (st.sourceMode === "path") return "path";
    return String(st.localPath || "").trim() ? "path" : null;
  }

  function renderActiveLauncher() {
    if (switcherOpen) {
      const modalBody = document.getElementById("switcher-modal-body");
      if (modalBody) renderLauncherInto(modalBody, true);
    }
    if (state && state.hasSession === false) {
      const shell = document.getElementById("launcher-shell");
      if (shell) renderLauncherInto(shell, false);
    }
  }

  function openLauncherModal() {
    const backdrop = document.getElementById("switcher-modal");
    if (!backdrop) return;
    switcherOpen = true;
    launcherState.error = "";
    if (state && state.distillMode) launcherState.distillMode = state.distillMode;
    backdrop.className = "modal-backdrop show";
    renderActiveLauncher();
    void fetchRecentRuns();
    void fetchDemoPresets(false);
  }

  function closeLauncherModal() {
    const backdrop = document.getElementById("switcher-modal");
    switcherOpen = false;
    if (backdrop) backdrop.className = "modal-backdrop";
  }

  async function fetchRecentRuns() {
    try {
      const { body } = await apiJson("/api/runs");
      if (body && body.ok && body.data && Array.isArray(body.data.runs)) {
        launcherState.recentRuns = body.data.runs;
        launcherState.runsLoaded = true;
        renderActiveLauncher();
      }
    } catch {
      // Keep previous list on transient error
    }
  }

  async function uploadSelectedFile(file) {
    if (!file) return;
    applyLauncherUploadStart(launcherState);
    launcherState.busy = true;
    launcherState.busyText = "上传并校验中…";
    renderActiveLauncher();
    try {
      const res = await fetch("/api/sources/upload", {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Studio-Token": SESSION_TOKEN,
          "X-Filename": encodeURIComponent(file.name)
        },
        body: file
      });
      const body = await res.json();
      if (!res.ok || !body.ok) {
        const msg = (body && body.error && body.error.message) || "上传失败";
        launcherState.error = msg;
        showToast(msg, "bad");
        return;
      }
      const d = body.data;
      launcherState.sourceMode = "upload";
      launcherState.runId = d.runId;
      launcherState.filename = d.filename;
      launcherState.format = d.format;
      launcherState.sizeBytes = d.sizeBytes;
      launcherState.sheets = Array.isArray(d.sheets) ? d.sheets : [];
      launcherState.selectedSheet = d.defaultSheet || launcherState.sheets[0] || "";
      launcherState.error = "";
      showToast("已识别：" + d.filename, "ok");
    } catch {
      launcherState.error = "上传请求失败";
      showToast("上传请求失败", "bad");
    } finally {
      launcherState.busy = false;
      launcherState.busyText = "";
      renderActiveLauncher();
    }
  }

  async function inspectPathSource(rawPath) {
    const p = String(rawPath || "").trim();
    if (!p) {
      launcherState.error = "请输入本机文件路径";
      renderActiveLauncher();
      return false;
    }
    applyLauncherPathInput(launcherState, p);
    launcherState.busy = true;
    launcherState.busyText = "识别文件中…";
    renderActiveLauncher();
    try {
      const { body } = await apiJson("/api/sources/inspect-path", {
        method: "POST",
        body: JSON.stringify({ path: p })
      });
      if (!body || !body.ok) {
        const msg = (body && body.error && body.error.message) || "路径识别失败";
        launcherState.error = msg;
        showToast(msg, "bad");
        return false;
      }
      const d = body.data;
      launcherState.sourceMode = "path";
      launcherState.runId = null;
      launcherState.filename = d.filename;
      launcherState.format = d.format;
      launcherState.sizeBytes = d.sizeBytes;
      launcherState.sheets = Array.isArray(d.sheets) ? d.sheets : [];
      launcherState.selectedSheet = d.defaultSheet || launcherState.sheets[0] || "";
      launcherState.error = "";
      showToast("已识别：" + d.filename, "ok");
      return true;
    } catch {
      launcherState.error = "识别请求失败";
      showToast("识别请求失败", "bad");
      return false;
    } finally {
      launcherState.busy = false;
      launcherState.busyText = "";
      renderActiveLauncher();
    }
  }

  async function openDemoPreset(preset) {
    if (!preset || launcherState.busy || preset.available === false) return;
    const privacyMode = launcherState.scanChoice === "redacted" ? "redacted" : "offline";
    const strategy = launcherState.scanChoice === "redacted" ? "single" : "non-ai";
    launcherState.busy = true;
    launcherState.busyText = "加载演示数据并体检中…";
    launcherState.error = "";
    renderActiveLauncher();
    try {
      const payload = preset.mode === "run" && preset.runId
        ? { mode: "run", runId: preset.runId }
        : preset.path || preset.filePath
          ? {
              mode: "path",
              path: preset.path || preset.filePath,
              ...(preset.sheet ? { sheet: preset.sheet } : {}),
              privacyMode,
              strategy,
              distillMode: launcherState.distillMode
            }
          : {
              mode: "demo",
              presetId: preset.id,
              privacyMode,
              strategy,
              distillMode: launcherState.distillMode
            };
      const { body } = await apiJson("/api/session/open", {
        method: "POST",
        body: JSON.stringify(payload)
      });
      if (!body || !body.ok) {
        const msg = (body && body.error && body.error.message) || "打开演示数据失败";
        launcherState.error = msg;
        showToast(msg, "bad");
        return;
      }
      activeDraft = null;
      selectedCaseId = null;
      closeLauncherModal();
      showToast("已加载演示数据集：" + (preset.label || preset.title || preset.id), "ok");
      await loadState();
    } catch {
      launcherState.error = "打开演示数据失败";
      showToast("打开演示数据失败", "bad");
    } finally {
      launcherState.busy = false;
      launcherState.busyText = "";
      renderActiveLauncher();
    }
  }

  async function openFromLauncher() {
    const rawPath = launcherState.localPath.trim();
    const mode = resolveLauncherOpenMode(launcherState);
    if (!mode) {
      launcherState.error = "请先选择表格文件或输入本机文件路径";
      renderActiveLauncher();
      return;
    }
    const privacyMode = launcherState.scanChoice === "redacted" ? "redacted" : "offline";
    const strategy = launcherState.scanChoice === "redacted" ? "single" : "non-ai";
    launcherState.busy = true;
    launcherState.busyText = "体检与编译闸门中…";
    launcherState.error = "";
    renderActiveLauncher();
    try {
      const payload = {
        mode,
        ...(mode === "upload" ? { runId: launcherState.runId } : { path: rawPath }),
        ...(launcherState.selectedSheet ? { sheet: launcherState.selectedSheet } : {}),
        privacyMode,
        strategy,
        distillMode: launcherState.distillMode
      };
      const { body } = await apiJson("/api/session/open", {
        method: "POST",
        body: JSON.stringify(payload)
      });
      if (!body || !body.ok) {
        const msg = (body && body.error && body.error.message) || "打开数据源失败";
        launcherState.error = msg;
        showToast(msg, "bad");
        return;
      }
      activeDraft = null;
      selectedCaseId = null;
      resetLauncherSelection();
      launcherState.localPath = "";
      closeLauncherModal();
      showToast("体检完成并已编译可信闸门", "ok");
      await loadState();
    } catch {
      launcherState.error = "体检请求失败";
      showToast("体检请求失败", "bad");
    } finally {
      launcherState.busy = false;
      launcherState.busyText = "";
      renderActiveLauncher();
    }
  }

  async function openRecentRun(runId) {
    if (!runId || launcherState.busy) return;
    launcherState.busy = true;
    launcherState.busyText = "加载历史任务中…";
    launcherState.error = "";
    renderActiveLauncher();
    try {
      const { body } = await apiJson("/api/session/open", {
        method: "POST",
        body: JSON.stringify({ mode: "run", runId })
      });
      if (!body || !body.ok) {
        const msg = (body && body.error && body.error.message) || "加载任务失败";
        launcherState.error = msg;
        showToast(msg, "bad");
        return;
      }
      activeDraft = null;
      selectedCaseId = null;
      closeLauncherModal();
      showToast("已切换到：" + (body.data && body.data.sourceFile ? body.data.sourceFile : runId), "ok");
      await loadState();
    } catch {
      launcherState.error = "加载历史任务失败";
      showToast("加载历史任务失败", "bad");
    } finally {
      launcherState.busy = false;
      launcherState.busyText = "";
      renderActiveLauncher();
    }
  }

  async function switchActiveSheet(sheetName) {
    if (!sheetName) return;
    const sel = document.getElementById("active-sheet-select");
    const prevSheet = (state && state.sheetName) || "";
    if (sel) sel.disabled = true;
    showToast("切换工作表并重新体检中…");
    try {
      const { body } = await apiJson("/api/session/settings", {
        method: "POST",
        body: JSON.stringify({ sheet: sheetName })
      });
      if (!body || !body.ok) {
        if (sel && prevSheet) sel.value = prevSheet;
        showToast((body && body.error && body.error.message) || "切换工作表失败", "bad");
        return;
      }
      activeDraft = null;
      selectedCaseId = null;
      showToast("已切换工作表：" + sheetName, "ok");
      await loadState();
    } catch {
      if (sel && prevSheet) sel.value = prevSheet;
      showToast("切换工作表请求失败", "bad");
    } finally {
      if (sel) sel.disabled = false;
    }
  }

  async function updateDistillMode(mode, selectEl) {
    const prevMode = (state && state.distillMode) || launcherState.distillMode || "offline";
    try {
      const { body } = await apiJson("/api/session/settings", {
        method: "POST",
        body: JSON.stringify({ distillMode: mode })
      });
      if (!body || !body.ok) {
        if (selectEl) selectEl.value = prevMode === "redacted" ? "redacted" : "offline";
        showToast((body && body.error && body.error.message) || "更新提炼模式失败", "bad");
        return;
      }
      if (state) state.distillMode = body.data.distillMode;
      launcherState.distillMode = body.data.distillMode;
      showToast("规则提炼模式：" + (mode === "offline" ? "离线模板" : mode === "redacted" ? "境内脱敏模型" : mode), "ok");
    } catch {
      if (selectEl) selectEl.value = prevMode === "redacted" ? "redacted" : "offline";
      showToast("更新提炼模式失败", "bad");
    }
  }

  function renderLauncherInto(container, isModal) {
    clearNode(container);
    const card = el("div", { className: "launcher-card" + (isModal ? " in-modal" : "") });

    const fileInput = el("input", {
      type: "file",
      accept: ".csv,.tsv,.jsonl,.ndjson,.xlsx,.parquet",
      className: "hidden",
      id: isModal ? "modal-file-input" : "launcher-file-input"
    });
    fileInput.addEventListener("change", () => {
      const f = fileInput.files && fileInput.files[0];
      if (f) void uploadSelectedFile(f);
      fileInput.value = "";
    });

    const dropzone = el("div", {
      className: "dropzone",
      role: "button",
      tabindex: "0",
      "aria-label": "拖入或选择表格文件"
    }, [
      el("div", { className: "dropzone-title", textContent: "拖入或选择表格文件" }),
      el("div", { className: "format-chips" }, [
        el("span", { className: "mono-tag", textContent: ".csv" }),
        el("span", { className: "mono-tag", textContent: ".tsv" }),
        el("span", { className: "mono-tag", textContent: ".jsonl" }),
        el("span", { className: "mono-tag", textContent: ".xlsx" }),
        el("span", { className: "mono-tag", textContent: ".parquet" }),
        el("span", { className: "pill neutral", textContent: "≤50 MB" })
      ])
    ]);
    dropzone.addEventListener("click", () => { if (!launcherState.busy) fileInput.click(); });
    dropzone.addEventListener("keydown", (ev) => {
      if ((ev.key === "Enter" || ev.key === " ") && !launcherState.busy) {
        ev.preventDefault();
        fileInput.click();
      }
    });
    dropzone.addEventListener("dragover", (ev) => {
      ev.preventDefault();
      dropzone.classList.add("dragover");
    });
    dropzone.addEventListener("dragleave", () => { dropzone.classList.remove("dragover"); });
    dropzone.addEventListener("drop", (ev) => {
      ev.preventDefault();
      dropzone.classList.remove("dragover");
      if (launcherState.busy) return;
      const f = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
      if (f) void uploadSelectedFile(f);
    });
    card.appendChild(fileInput);
    card.appendChild(dropzone);

    if (launcherState.filename) {
      card.appendChild(el("div", { className: "selected-source" }, [
        el("div", { className: "selected-source-meta" }, [
          el("span", { textContent: launcherState.filename }),
          launcherState.format ? el("span", { className: "mono-tag", textContent: launcherState.format.toUpperCase() }) : null,
          launcherState.sizeBytes !== null ? el("span", { className: "pill neutral", textContent: fmtBytes(launcherState.sizeBytes) }) : null,
          launcherState.sheets.length > 1 ? el("span", { className: "pill ok", textContent: launcherState.sheets.length + " 个工作表" }) : null
        ]),
        el("button", {
          type: "button",
          className: "btn",
          disabled: launcherState.busy,
          textContent: "清除",
          onClick: () => {
            resetLauncherSelection();
            renderActiveLauncher();
          }
        })
      ]));
    }

    const pathInputId = isModal ? "modal-path-input" : "launcher-path-input";
    const pathInput = el("input", {
      type: "text",
      className: "path-input",
      id: pathInputId,
      placeholder: "或输入本机文件路径（如 data/sample.csv）",
      "aria-label": "本机文件路径",
      value: launcherState.localPath,
      disabled: launcherState.busy
    });
    pathInput.addEventListener("input", () => {
      const selStart = pathInput.selectionStart;
      const selEnd = pathInput.selectionEnd;
      fileInput.value = "";
      const hadSelection = applyLauncherPathInput(launcherState, pathInput.value);
      if (hadSelection) {
        renderActiveLauncher();
        const nextInput = document.getElementById(pathInputId);
        if (nextInput) {
          nextInput.focus();
          if (typeof selStart === "number" && typeof selEnd === "number") {
            try { nextInput.setSelectionRange(selStart, selEnd); } catch {}
          }
        }
      }
    });
    pathInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !launcherState.busy) {
        ev.preventDefault();
        void inspectPathSource(pathInput.value);
      }
    });
    const inspectBtn = el("button", {
      type: "button",
      className: "btn",
      id: isModal ? "modal-inspect-btn" : "launcher-inspect-btn",
      disabled: launcherState.busy,
      textContent: "识别",
      onClick: () => { void inspectPathSource(pathInput.value); }
    });
    card.appendChild(el("div", { className: "path-row" }, [pathInput, inspectBtn]));

    const optFields = [];
    if (launcherState.sheets.length > 1) {
      const sheetSel = el("select", {
        className: "compact-select",
        id: isModal ? "modal-sheet-select" : "launcher-sheet-select",
        disabled: launcherState.busy,
        onChange: (ev) => { launcherState.selectedSheet = ev.target.value; }
      }, launcherState.sheets.map((s) => el("option", { value: s, textContent: s })));
      sheetSel.value = launcherState.selectedSheet || launcherState.sheets[0];
      optFields.push(el("label", { className: "opt-field" }, [
        el("span", { className: "opt-label", textContent: "工作表 (Sheet)" }),
        sheetSel
      ]));
    }

    const scanSel = el("select", {
      className: "compact-select",
      id: isModal ? "modal-scan-select" : "launcher-scan-select",
      disabled: launcherState.busy,
      onChange: (ev) => { launcherState.scanChoice = ev.target.value; }
    }, [
      el("option", { value: "offline", textContent: "纯离线" }),
      el("option", { value: "redacted", textContent: "脱敏单 Agent" })
    ]);
    scanSel.value = launcherState.scanChoice;
    optFields.push(el("label", { className: "opt-field" }, [
      el("span", { className: "opt-label", textContent: "扫描模式" }),
      scanSel
    ]));

    const distillSel = el("select", {
      className: "compact-select",
      id: isModal ? "modal-distill-select" : "launcher-distill-select",
      disabled: launcherState.busy,
      onChange: (ev) => { launcherState.distillMode = ev.target.value; }
    }, [
      el("option", { value: "offline", textContent: "离线规则模板" }),
      el("option", { value: "redacted", textContent: "境内脱敏模型" })
    ]);
    distillSel.value = launcherState.distillMode === "redacted" ? "redacted" : "offline";
    optFields.push(el("label", { className: "opt-field" }, [
      el("span", { className: "opt-label", textContent: "规则提炼" }),
      distillSel
    ]));

    card.appendChild(el("div", { className: "launcher-options" }, optFields));

    if (launcherState.error) {
      card.appendChild(el("div", { className: "launcher-err", role: "alert", textContent: launcherState.error }));
    }

    const ctaBtn = el("button", {
      type: "button",
      className: "btn primary",
      id: isModal ? "modal-start-btn" : "launcher-start-btn",
      disabled: launcherState.busy,
      textContent: launcherState.busy ? (launcherState.busyText || "处理中…") : "开始体检并编译闸门",
      onClick: () => { void openFromLauncher(); }
    });
    card.appendChild(el("div", { className: "launcher-cta-row" }, [ctaBtn]));

    if (Array.isArray(demoPresetsCache.datasets) && demoPresetsCache.datasets.length) {
      const presetGrid = el("div", {
        className: "demo-preset-grid",
        id: isModal ? "modal-demo-presets" : "launcher-demo-presets"
      });
      for (const preset of demoPresetsCache.datasets) {
        const disabled = launcherState.busy || preset.available === false;
        presetGrid.appendChild(el("button", {
          type: "button",
          className: "demo-preset-btn",
          disabled,
          onClick: () => { void openDemoPreset(preset); }
        }, [
          el("div", { className: "demo-preset-title", textContent: preset.label || preset.title || preset.name || preset.id }),
          preset.description || preset.summary
            ? el("div", { className: "demo-preset-desc", textContent: preset.description || preset.summary })
            : null,
          preset.available === false ? el("span", { className: "pill neutral", textContent: "未找到文件" }) : null
        ]));
      }
      card.appendChild(el("div", { className: "recent-wrap" }, [
        el("div", { className: "section-title" }, [
          el("span", { textContent: "一键演示数据集" }),
          el("span", { className: "muted", textContent: String(demoPresetsCache.datasets.length) })
        ]),
        presetGrid
      ]));
    }

    const recentList = el("div", { className: "recent-list" });
    if (!launcherState.recentRuns.length) {
      recentList.appendChild(el("div", { className: "empty", textContent: "暂无历史任务" }));
    } else {
      for (const run of launcherState.recentRuns) {
        const meta = el("div", { className: "recent-meta" }, [
          run.sheetName ? el("span", { className: "pill neutral", textContent: "Sheet: " + run.sheetName }) : null,
          typeof run.healthScore === "number"
            ? el("span", { className: "pill neutral", textContent: run.healthScore.toFixed(1) + (run.healthGrade ? " · " + run.healthGrade : "") })
            : null,
          el("span", { className: "pill " + (run.pendingCount > 0 ? "warn" : "ok"), textContent: "待裁 " + run.pendingCount }),
          run.hasGate ? el("span", { className: "pill ok", textContent: "已编译" }) : null,
          run.updatedAt ? el("span", { textContent: fmtTimeShort(run.updatedAt) }) : null
        ]);
        recentList.appendChild(el("button", {
          type: "button",
          className: "recent-item",
          disabled: launcherState.busy,
          onClick: () => { void openRecentRun(run.runId); }
        }, [
          el("span", { className: "recent-name", textContent: run.sourceFile }),
          meta
        ]));
      }
    }
    card.appendChild(el("div", { className: "recent-wrap" }, [
      el("div", { className: "section-title" }, [
        el("span", { textContent: "最近任务" }),
        el("span", { className: "muted", textContent: String(launcherState.recentRuns.length) })
      ]),
      recentList
    ]));

    container.appendChild(card);
  }

  async function runProbeQuery(sqlText) {
    const sql = String(sqlText || "").trim();
    if (!sql) {
      showToast("请输入 SQL 查询", "bad");
      return;
    }
    const reqGen = sessionGen;
    try {
      const { body } = await apiJson("/api/probe-query", {
        method: "POST",
        body: JSON.stringify({ sql })
      });
      if (reqGen !== sessionGen) return;
      renderProbeResult(body);
    } catch {
      if (reqGen === sessionGen) showToast("试探查询请求失败", "bad");
    }
  }

  async function loadState() {
    hideAlertBanner();
    const seq = ++stateReqSeq;
    const { body } = await apiJson("/api/state");
    if (seq !== stateReqSeq) return;
    const nextKey = computeSessionKey(body);
    const sessionChanged = nextKey !== activeSessionKey;
    state = body;
    evidenceCache.clear();
    if (sessionChanged) {
      sessionGen += 1;
      activeSessionKey = nextKey;
      activeDraft = null;
      selectedCaseId = null;
      demoPresetsCache.sqlProbes = [];
      demoPresetsCache.loadedForKey = null;
      resetSessionPanels();
    }
    if (state.hasSession === false) {
      selectedCaseId = null;
      renderTopbar();
      void fetchRecentRuns();
      void fetchDemoPresets(sessionChanged);
      return;
    }
    const visible = getOrderedVisibleCases();
    if (!visible.length) {
      selectedCaseId = null;
    } else if (!selectedCaseId || !visible.some((c) => c.caseId === selectedCaseId)) {
      const next = visible.find(isYourCallCase) || visible[0];
      selectedCaseId = next ? next.caseId : null;
    }
    renderTopbar();
    renderOverviewTab();
    renderQueue();
    renderDetail();
    renderRulesDrawer();
    renderProbePresets();
    if (sessionChanged) {
      void fetchDemoPresets(true);
    }
    if (selectedCaseId) {
      void loadEvidenceFor(selectedCaseId);
    }
    void runVerify(false);
  }

  async function decideActive(to) {
    const c = activeCase();
    if (!c || c.status !== "AWAITING_HUMAN") return;
    const { body } = await apiJson("/api/cases/" + encodeURIComponent(c.caseId) + "/decide", {
      method: "POST",
      body: JSON.stringify({
        to,
        sourceSha256: c.sourceSha256,
        caseVersion: c.caseVersion
      })
    });
    if (!body.ok) {
      if (body.error && (body.error.code === "STALE_CASE_VERSION" || body.error.code === "SOURCE_HASH_DRIFT")) {
        showAlertBanner(body.error.code + " · " + body.error.message);
      } else {
        showToast((body.error && body.error.message) || "裁决失败", "bad");
      }
      return;
    }
    showToast(c.caseId + " → " + (STATUS_LABELS[to] || to), "ok");
    await loadState();
  }

  async function submitRejectAndDistill() {
    const c = activeCase();
    const input = document.getElementById("reject-reason");
    if (!canRejectCase(c) || !input) return;
    const reason = input.value.trim();
    if (!reason) {
      showToast("请填写驳回理由", "bad");
      input.focus();
      return;
    }
    const { body } = await apiJson("/api/rules/distill", {
      method: "POST",
      body: JSON.stringify({
        caseId: c.caseId,
        reason,
        rejectFirst: c.status !== "REJECTED",
        sourceSha256: c.sourceSha256,
        caseVersion: c.caseVersion,
        autoBacktest: true
      })
    });
    if (!body.ok) {
      if (body.error && (body.error.code === "STALE_CASE_VERSION" || body.error.code === "SOURCE_HASH_DRIFT")) {
        showAlertBanner(body.error.code + " · " + body.error.message);
      } else {
        showToast((body.error && body.error.message) || "规则提炼失败", "bad");
      }
      return;
    }
    activeDraft = {
      caseId: c.caseId,
      rule: body.data.rule,
      backtest: body.data.backtest
    };
    showToast("已提炼规则并完成回测", "ok");
    await loadState();
  }

  async function runRuleBacktest(ruleId) {
    if (!ruleId) return;
    const { body } = await apiJson("/api/rules/" + encodeURIComponent(ruleId) + "/backtest", {
      method: "POST",
      body: JSON.stringify({})
    });
    if (!body || !body.ok) {
      showToast((body && body.error && body.error.message) || "回测失败", "bad");
      return;
    }
    showToast("规则回测完成", "ok");
    await loadState();
  }

  async function commitRule(ruleId, stage, force, explicitCaseId) {
    const targetCase = explicitCaseId && state && Array.isArray(state.cases)
      ? state.cases.find((x) => x.caseId === explicitCaseId)
      : activeCase();
    if (!targetCase) return;
    const { body } = await apiJson("/api/rules/" + encodeURIComponent(ruleId) + "/commit", {
      method: "POST",
      body: JSON.stringify({
        caseId: targetCase.caseId,
        sourceSha256: targetCase.sourceSha256,
        caseVersion: targetCase.caseVersion,
        stage,
        force: Boolean(force),
        confirmCapability: Boolean(force || stage === "enforced")
      })
    });
    if (!body.ok) {
      showToast((body.error && (body.error.code + ": " + body.error.message)) || "规则入库失败", "bad");
      return;
    }
    activeDraft = {
      caseId: targetCase.caseId,
      rule: body.data.rule,
      backtest: activeDraft ? activeDraft.backtest : null
    };
    showToast("规则已进入 " + stage, "ok");
    await loadState();
  }

  async function archiveRule(ruleId) {
    if (!ruleId) return;
    const { body } = await apiJson("/api/rules/" + encodeURIComponent(ruleId) + "/archive", {
      method: "POST",
      body: JSON.stringify({})
    });
    if (!body || !body.ok) {
      showToast((body && body.error && body.error.message) || "归档规则失败", "bad");
      return;
    }
    if (activeDraft && activeDraft.rule && activeDraft.rule.id === ruleId) {
      activeDraft = null;
    }
    showToast("规则已归档：" + ruleId, "ok");
    await loadState();
  }

  async function exportReplay() {
    const reqGen = sessionGen;
    try {
      const headers = {
        "X-Studio-Token": SESSION_TOKEN,
        ...(state && state.hasSession && state.sessionId ? { "X-Studio-Session-Id": state.sessionId } : {}),
        ...(state && state.hasSession && state.runId ? { "X-Studio-Run-Id": state.runId } : {})
      };
      const res = await fetch("/api/export-replay", { headers });
      if (reqGen !== sessionGen) return;
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        showToast((err && err.error && err.error.message) || "导出 replay.html 失败", "bad");
        return;
      }
      const html = await res.text();
      if (reqGen !== sessionGen) return;
      const blob = new Blob([html], { type: "text/html;charset=utf-8" });
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = "replay.html";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 2000);
      showToast("已导出离线校验 replay.html", "ok");
    } catch {
      if (reqGen === sessionGen) showToast("导出 replay.html 失败", "bad");
    }
  }

  function connectSse() {
    const dot = document.getElementById("sse-dot");
    const label = document.getElementById("sse-label");
    if (typeof EventSource === "undefined") return;
    const es = new EventSource("/api/events?token=" + encodeURIComponent(SESSION_TOKEN));
    es.addEventListener("connected", () => {
      if (dot) dot.className = "sse-dot live";
      if (label) label.textContent = "实时同步";
    });
    const refresh = () => { void loadState(); };
    es.addEventListener("case_updated", refresh);
    es.addEventListener("rule_distilled", refresh);
    es.addEventListener("rule_backtested", refresh);
    es.addEventListener("rule_committed", refresh);
    es.addEventListener("rule_archived", refresh);
    es.addEventListener("gate_compiled", refresh);
    es.addEventListener("session_changed", () => {
      sessionGen += 1;
      activeSessionKey = "";
      activeDraft = null;
      selectedCaseId = null;
      demoPresetsCache.sqlProbes = [];
      demoPresetsCache.loadedForKey = null;
      resetSessionPanels();
      closeLauncherModal();
      closeCompileConfirmModal();
      void loadState();
    });
    es.onerror = () => {
      if (dot) dot.className = "sse-dot";
      if (label) label.textContent = "重连中";
    };
  }

  function initShortcuts() {
    document.addEventListener("keydown", (ev) => {
      if (compileConfirmOpen && ev.key === "Tab") {
        const focusables = [
          document.getElementById("compile-confirm-close"),
          document.getElementById("compile-confirm-cancel"),
          document.getElementById("compile-confirm-proceed")
        ].filter((node) => Boolean(node && !node.disabled));
        if (focusables.length) {
          ev.preventDefault();
          const cur = (typeof document !== "undefined" ? document.activeElement : null) || ev.target;
          const idx = focusables.indexOf(cur);
          const nextIdx = ev.shiftKey
            ? (idx <= 0 ? focusables.length - 1 : idx - 1)
            : (idx < 0 || idx >= focusables.length - 1 ? 0 : idx + 1);
          if (typeof focusables[nextIdx].focus === "function") focusables[nextIdx].focus();
        }
        return;
      }
      if (ev.key === "Escape") {
        if (compileConfirmOpen) {
          ev.preventDefault();
          closeCompileConfirmModal();
          return;
        }
        if (switcherOpen) {
          ev.preventDefault();
          closeLauncherModal();
          return;
        }
      }
      if (ev.repeat || switcherOpen || compileConfirmOpen || !state || state.hasSession === false) return;
      const target = ev.target;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) {
        return;
      }
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      const key = ev.key.toLowerCase();
      if (key === "j") {
        if (activeTab !== "review") switchTab("review");
        ev.preventDefault();
        stepCaseSelection(1);
      } else if (key === "k") {
        if (activeTab !== "review") switchTab("review");
        ev.preventDefault();
        stepCaseSelection(-1);
      } else if (key === "a") {
        if (activeTab !== "review") return;
        ev.preventDefault();
        void decideActive("APPROVED");
      } else if (key === "q") {
        if (activeTab !== "review") return;
        ev.preventDefault();
        void decideActive("QUARANTINED");
      } else if (key === "r") {
        if (activeTab !== "review") return;
        const c = activeCase();
        if (!canRejectCase(c)) return;
        ev.preventDefault();
        openRejectBox();
      }
    });
  }

  async function boot() {
    initTheme();
    initPresenter();
    initShortcuts();

    for (const tabId of ["overview", "review", "delivery"]) {
      const btn = document.getElementById("tab-btn-" + tabId);
      if (btn) btn.addEventListener("click", () => { switchTab(tabId); });
    }
    for (const fKey of ["all", "pending", "resolved"]) {
      const fBtn = document.getElementById("filter-btn-" + fKey);
      if (fBtn) fBtn.addEventListener("click", () => {
        caseFilter = fKey;
        const visible = getOrderedVisibleCases();
        if (!visible.length) {
          selectedCaseId = null;
        } else if (!visible.some((c) => c.caseId === selectedCaseId)) {
          selectedCaseId = visible[0].caseId;
          void loadEvidenceFor(selectedCaseId);
        }
        renderQueue();
        renderDetail();
      });
    }

    const reloadBtn = document.getElementById("alert-reload");
    if (reloadBtn) reloadBtn.addEventListener("click", () => { void loadState(); });
    const exportBtn = document.getElementById("export-replay");
    if (exportBtn) exportBtn.addEventListener("click", () => { void exportReplay(); });
    const openSwitcherBtn = document.getElementById("open-switcher-btn");
    if (openSwitcherBtn) openSwitcherBtn.addEventListener("click", () => { openLauncherModal(); });
    const closeSwitcherBtn = document.getElementById("close-switcher-btn");
    if (closeSwitcherBtn) closeSwitcherBtn.addEventListener("click", () => { closeLauncherModal(); });
    const switcherModal = document.getElementById("switcher-modal");
    if (switcherModal) switcherModal.addEventListener("click", (ev) => {
      if (ev.target === switcherModal) closeLauncherModal();
    });

    const compileConfirmModal = document.getElementById("compile-confirm-modal");
    if (compileConfirmModal) compileConfirmModal.addEventListener("click", (ev) => {
      if (ev.target === compileConfirmModal) closeCompileConfirmModal();
    });
    const compileCancelBtn = document.getElementById("compile-confirm-cancel");
    if (compileCancelBtn) compileCancelBtn.addEventListener("click", () => { closeCompileConfirmModal(); });
    const compileCloseBtn = document.getElementById("compile-confirm-close");
    if (compileCloseBtn) compileCloseBtn.addEventListener("click", () => { closeCompileConfirmModal(); });
    const compileProceedBtn = document.getElementById("compile-confirm-proceed");
    if (compileProceedBtn) compileProceedBtn.addEventListener("click", () => { void compileGate(true); });

    const activeSheetSel = document.getElementById("active-sheet-select");
    if (activeSheetSel) activeSheetSel.addEventListener("change", () => {
      void switchActiveSheet(activeSheetSel.value);
    });
    const compileBtn = document.getElementById("compile-gate");
    if (compileBtn) compileBtn.addEventListener("click", () => { void compileGate(false, compileBtn); });

    const rulesDrawerBtn = document.getElementById("toggle-rules-drawer");
    if (rulesDrawerBtn) rulesDrawerBtn.addEventListener("click", () => {
      rulesDrawerOpen = !rulesDrawerOpen;
      renderFilterCounts();
      renderRulesDrawer();
    });

    const outboundBtn = document.getElementById("toggle-outbound");
    if (outboundBtn) outboundBtn.addEventListener("click", () => { void toggleOutboundDrawer(); });
    const nerSampleBtn = document.getElementById("ner-sandbox-sample");
    if (nerSampleBtn) nerSampleBtn.addEventListener("click", () => {
      const ta = document.getElementById("ner-sandbox-input");
      if (ta) {
        ta.value = SAMPLE_NER_TEXT;
        ta.focus();
      }
    });
    const nerRunBtn = document.getElementById("ner-sandbox-run");
    if (nerRunBtn) nerRunBtn.addEventListener("click", () => { void runNerSandbox(); });

    const batchRecheckBtn = document.getElementById("batch-recheck-btn");
    if (batchRecheckBtn) batchRecheckBtn.addEventListener("click", () => { void runBatchRecheck(); });

    const tamperBtn = document.getElementById("tamper-drill-btn");
    if (tamperBtn) tamperBtn.addEventListener("click", () => { void runTamperDrill(); });

    const copyMcpBtn = document.getElementById("copy-mcp");
    if (copyMcpBtn) copyMcpBtn.addEventListener("click", () => { void copyMcpSnippet("ready"); });
    const copySanitizedBtn = document.getElementById("copy-mcp-sanitized");
    if (copySanitizedBtn) copySanitizedBtn.addEventListener("click", () => { void copyMcpSnippet("sanitized"); });
    const verifyBtn = document.getElementById("run-verify");
    if (verifyBtn) verifyBtn.addEventListener("click", () => { void runVerify(true); });

    const probeForm = document.getElementById("probe-form");
    if (probeForm) probeForm.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const input = document.getElementById("probe-sql");
      void runProbeQuery(input ? input.value : "");
    });

    const exportMap = [
      ["export-delivery-xlsx", "xlsx"],
      ["export-delivery-csv", "csv"],
      ["export-delivery-replay", "replay"],
      ["export-delivery-bundle", "all"]
    ];
    for (const [btnId, fmt] of exportMap) {
      const b = document.getElementById(btnId);
      if (b) b.addEventListener("click", () => { void exportDelivery(fmt); });
    }

    switchTab("overview");
    await loadState();
    connectSse();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => { void boot(); });
  } else {
    void boot();
  }
})();`;

/**
 * Render the zero-dependency, single-page Local Studio HTML UI.
 * Uses only inline styles/scripts, injects the per-session token safely for `X-Studio-Token`,
 * defaults to Swiss Clinical Instrument Light mode with Dark/Presenter toggles and 390px responsiveness.
 */
export function renderStudioHtml(options: StudioTemplateOptions = {}): string {
  const title = escapeHtml(options.title?.trim() || "DataClinic 数诊 · Local Studio");
  const configJson = serializeEmbeddedJson({ sessionToken: options.sessionToken ?? "" });
  return `<!doctype html>
<html lang="zh-CN" data-theme="light" data-presenter="off">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'self';">
<title>${title}</title>
<style>${STUDIO_STYLES}</style>
</head>
<body>
<div class="app">
  <header class="topbar">
    <div class="brand"><i class="brand-mark" aria-hidden="true"></i>DataClinic<span>数诊</span></div>
    <div class="source-info" id="source-info">
      <span class="source-name" id="source-file">—</span>
      <code class="mono-tag" id="source-hash">—</code>
      <select class="compact-select hidden" id="active-sheet-select" aria-label="切换工作表"></select>
    </div>
    <nav class="tab-nav" id="main-tab-nav" role="tablist" aria-label="工作台视图">
      <button type="button" class="tab-btn" id="tab-btn-overview" role="tab" aria-selected="true" aria-controls="tab-panel-overview" data-tab="overview">体检与隐私</button>
      <button type="button" class="tab-btn" id="tab-btn-review" role="tab" aria-selected="false" aria-controls="tab-panel-review" data-tab="review">裁决与规则<span class="tab-count" id="tab-pending-count">0</span></button>
      <button type="button" class="tab-btn" id="tab-btn-delivery" role="tab" aria-selected="false" aria-controls="tab-panel-delivery" data-tab="delivery">攻防与交付</button>
    </nav>
    <div class="topbar-right">
      <span class="pill neutral" id="top-health">健康度 —</span>
      <span class="pill neutral" id="top-pending">待裁 0</span>
      <span class="pill neutral"><i class="sse-dot" id="sse-dot"></i><span id="sse-label">连接中</span></span>
      <button type="button" class="btn hidden" id="open-switcher-btn">切换表</button>
      <button type="button" class="btn" id="presenter-toggle" aria-pressed="false">投屏</button>
      <button type="button" class="btn" id="theme-toggle" aria-label="切换主题">暗色</button>
    </div>
  </header>

  <div class="banner" id="alert-banner" role="alert">
    <span id="alert-text"></span>
    <button type="button" class="btn" id="alert-reload">刷新状态</button>
  </div>

  <section class="launcher-shell hidden" id="launcher-shell" aria-label="打开或切换表格"></section>

  <div id="studio-tabs-root">
    <section class="tab-panel" id="tab-panel-overview" role="tabpanel" aria-labelledby="tab-btn-overview" data-tab-panel="overview">
      <div class="overview-hero-grid">
        <article class="panel card-pad" id="health-card">
          <div class="card-head">
            <h2 class="card-title">数据健康度指数</h2>
            <span class="pill neutral" id="health-grade-pill">待体检</span>
          </div>
          <div class="health-body">
            <div class="health-gauge-box">
              <div id="health-gauge-wrap"></div>
              <div class="health-after-meta" id="health-after-meta"></div>
            </div>
            <div class="health-dims" id="health-dims"></div>
          </div>
          <p class="compliance-note" id="health-compliance-notice"></p>
        </article>

        <article class="panel card-pad" id="conservation-card">
          <div class="card-head">
            <h2 class="card-title">行守恒与敏感列剥离</h2>
            <span class="pill neutral" id="conservation-status">—</span>
          </div>
          <div class="eq" id="conservation-eq"></div>
          <div class="bar" id="conservation-bar"></div>
          <div class="legend" id="conservation-legend"></div>
          <div class="hairline-block">
            <div class="sub-label"><span>物理剥离敏感列</span><span class="tabular" id="excluded-cols-count">0 列</span></div>
            <div class="chip-list" id="excluded-cols-list"></div>
          </div>
          <div class="hairline-block">
            <div class="kpi-inline" id="case-kpis"></div>
          </div>
        </article>
      </div>

      <article class="panel card-pad" id="column-matrix-card">
        <div class="card-head">
          <h2 class="card-title">列质量矩阵</h2>
          <span class="pill neutral tabular" id="column-matrix-count">0 列</span>
        </div>
        <div id="column-quality-matrix"></div>
      </article>

      <div class="overview-bottom-grid">
        <article class="panel card-pad" id="outbound-card">
          <div class="card-head">
            <h2 class="card-title">零原始行出域审计</h2>
            <div class="card-actions">
              <span class="pill ok" id="outbound-mode-pill">纯离线 · 0 外联</span>
              <button type="button" class="btn" id="toggle-outbound">查看出域 JSON</button>
            </div>
          </div>
          <div class="drawer" id="outbound-drawer"></div>
        </article>

        <article class="panel card-pad" id="ner-sandbox-card">
          <div class="card-head">
            <h2 class="card-title">本地 NER 脱敏沙箱</h2>
            <div class="card-actions">
              <span class="pill neutral" id="ner-status-pill">正则规则回退</span>
              <button type="button" class="btn sm" id="ner-sandbox-sample">填入示例文本</button>
            </div>
          </div>
          <textarea class="input" id="ner-sandbox-input" rows="3" aria-label="输入待扫描中文文本" placeholder="输入包含姓名、手机号、身份证、地址或邮箱的自由文本，验证纯本地脱敏"></textarea>
          <div class="ner-controls">
            <button type="button" class="btn primary" id="ner-sandbox-run">执行本地脱敏扫描</button>
            <span class="muted tabular" id="ner-sandbox-meta"></span>
          </div>
          <div class="ner-result" id="ner-sandbox-result"></div>
        </article>
      </div>
    </section>

    <section class="tab-panel hidden" id="tab-panel-review" role="tabpanel" aria-labelledby="tab-btn-review" data-tab-panel="review">
      <div class="review-toolbar">
        <div class="segmented" role="tablist" aria-label="案卷状态筛选">
          <button type="button" class="seg-btn" id="filter-btn-all" role="tab" aria-selected="true" data-case-filter="all">全部</button>
          <button type="button" class="seg-btn" id="filter-btn-pending" role="tab" aria-selected="false" data-case-filter="pending">待裁决</button>
          <button type="button" class="seg-btn" id="filter-btn-resolved" role="tab" aria-selected="false" data-case-filter="resolved">已处理</button>
        </div>
        <div class="kbd-hints">
          <span><span class="kbd">J</span>/<span class="kbd">K</span> 切换</span>
          <span><span class="kbd">A</span> 批准</span>
          <span><span class="kbd">Q</span> 隔离</span>
          <span><span class="kbd">R</span> 驳回</span>
        </div>
        <div class="card-actions">
          <button type="button" class="btn" id="toggle-rules-drawer">规则飞轮 (0)</button>
          <button type="button" class="btn primary" id="compile-gate">重新编译闸门</button>
        </div>
      </div>

      <article class="panel card-pad hidden" id="rules-drawer" aria-label="规则飞轮管理">
        <div class="card-head">
          <h2 class="card-title">规则飞轮生命周期</h2>
          <span class="muted">draft → backtested → canary → enforced / archived</span>
        </div>
        <div class="rules-list" id="rules-drawer-list"></div>
      </article>

      <main class="workspace" id="workspace-main">
        <aside class="panel queue-panel" id="case-queue" aria-label="案卷队列"></aside>
        <section class="panel detail-panel" id="detail-panel" aria-label="当前案卷证据与裁决"></section>
      </main>

      <article class="panel card-pad" id="batch-recheck-card">
        <div class="card-head">
          <h2 class="card-title">多工作表批量复检</h2>
          <button type="button" class="btn" id="batch-recheck-btn">批量复检工作表</button>
        </div>
        <div id="batch-recheck-result"></div>
      </article>
    </section>

    <section class="tab-panel hidden" id="tab-panel-delivery" role="tabpanel" aria-labelledby="tab-btn-delivery" data-tab-panel="delivery">
      <article class="panel card-pad" id="fuse-arena-card">
        <div class="card-head">
          <h2 class="card-title">AI 熔断攻防演练场</h2>
        </div>
        <div class="probe-presets" id="probe-presets"></div>
        <form class="probe-form" id="probe-form">
          <input type="text" class="probe-input" id="probe-sql" placeholder="SELECT * FROM clean_verified_view LIMIT 5" aria-label="只读 SQL 试探">
          <button type="submit" class="btn primary">执行试探</button>
        </form>
        <div class="probe-result" id="probe-result"></div>
      </article>

      <div class="delivery-grid">
        <article class="panel card-pad" id="tamper-drill-card">
          <div class="card-head">
            <h2 class="card-title">防篡改实时演练</h2>
            <button type="button" class="btn warn" id="tamper-drill-btn">运行防篡改演练</button>
          </div>
          <div id="tamper-drill-result">
            <div class="empty">待运行</div>
          </div>
        </article>

        <article class="panel card-pad" id="verify-mcp-card">
          <div class="card-head">
            <h2 class="card-title">独立验真与 MCP 接入</h2>
            <div class="card-actions">
              <button type="button" class="btn" id="copy-mcp">复制 mcp.json</button>
              <button type="button" class="btn" id="copy-mcp-sanitized">复制脱敏模板</button>
              <button type="button" class="btn primary" id="run-verify">一键验真</button>
            </div>
          </div>
          <div id="verify-checks"></div>
          <div class="hairline-block">
            <div class="sub-label"><span>审计哈希链节点</span></div>
            <div class="chain-strip" id="chain-strip"></div>
          </div>
        </article>
      </div>

      <article class="panel card-pad" id="delivery-export-card">
        <div class="card-head">
          <h2 class="card-title">交付包导出与离线签核回放</h2>
        </div>
        <div class="export-actions">
          <button type="button" class="btn" id="export-delivery-xlsx">XLSX</button>
          <button type="button" class="btn" id="export-delivery-csv">CSV</button>
          <button type="button" class="btn" id="export-delivery-replay">Replay HTML</button>
          <button type="button" class="btn primary" id="export-delivery-bundle">完整交付包</button>
          <button type="button" class="btn" id="export-replay">导出离线校验 Replay</button>
        </div>
        <div id="delivery-export-list"></div>
      </article>
    </section>
  </div>
</div>

<div class="modal-backdrop" id="switcher-modal" role="dialog" aria-modal="true" aria-labelledby="switcher-modal-title">
  <div class="modal-dialog">
    <div class="modal-head">
      <h2 class="card-title" id="switcher-modal-title">打开 / 切换表</h2>
      <button type="button" class="btn" id="close-switcher-btn" aria-label="关闭">关闭</button>
    </div>
    <div id="switcher-modal-body"></div>
  </div>
</div>

<div class="modal-backdrop" id="compile-confirm-modal" role="dialog" aria-modal="true" aria-labelledby="compile-confirm-title">
  <div class="modal-dialog compact">
    <div class="modal-head">
      <h2 class="card-title" id="compile-confirm-title">存在未裁决高危案卷</h2>
      <button type="button" class="btn sm" id="compile-confirm-close" aria-label="关闭">关闭</button>
    </div>
    <p class="modal-copy" id="compile-confirm-summary"></p>
    <div class="chip-list" id="compile-confirm-ids"></div>
    <div class="modal-foot">
      <button type="button" class="btn" id="compile-confirm-cancel">返回继续裁决</button>
      <button type="button" class="btn warn" id="compile-confirm-proceed">确认含待裁决继续编译</button>
    </div>
  </div>
</div>

<div class="toast" id="toast" role="status" aria-live="polite"></div>
<script id="dataclinic-studio-config" type="application/json">${configJson}</script>
<script id="dataclinic-studio-app">${STUDIO_APP_SCRIPT}</script>
</body>
</html>
`;
}
