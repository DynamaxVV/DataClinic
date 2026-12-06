import { escapeHtml, serializeEmbeddedJson } from "../../replay/template.js";

export interface StudioTemplateOptions {
  title?: string;
  sessionToken?: string;
}

const STUDIO_STYLES = `:root {
  --bg: #f5f7fa;
  --surface: #ffffff;
  --surface-alt: #eef2f6;
  --surface-hover: #e3e9f1;
  --border: #d5dde7;
  --fg: #0f172a;
  --muted: #4b5563;
  --primary: #1d4ed8;
  --primary-fg: #ffffff;
  --ok: #0f766e;
  --ok-bg: #e6f6f3;
  --warn: #b45309;
  --warn-bg: #fef3c7;
  --bad: #be123c;
  --bad-bg: #ffe4e8;
  --info: #2563eb;
  --chart-before: rgba(100, 116, 139, 0.34);
  --chart-after: #0f766e;
  --chart-single: #2563eb;
  --radius: 10px;
  --font-sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
:root[data-theme="dark"] {
  --bg: #0d1117;
  --surface: #151b23;
  --surface-alt: #1d2530;
  --surface-hover: #253040;
  --border: #2c3746;
  --fg: #ecf0f5;
  --muted: #9aa7b8;
  --primary: #3b82f6;
  --primary-fg: #ffffff;
  --ok: #34d399;
  --ok-bg: #0d2b24;
  --warn: #fbbf24;
  --warn-bg: #2e230d;
  --bad: #fb7185;
  --bad-bg: #32131c;
  --info: #60a5fa;
  --chart-before: rgba(148, 163, 184, 0.36);
  --chart-after: #34d399;
  --chart-single: #60a5fa;
}
:root[data-presenter="on"] {
  --border: #b8c4d4;
}
:root[data-theme="dark"][data-presenter="on"] {
  --border: #3d4d63;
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
:root[data-presenter="on"] body { font-size: 17px; }
.app {
  max-width: 1320px;
  margin: 0 auto;
  padding: 14px;
  display: grid;
  gap: 14px;
}
.topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 12px;
  padding: 11px 15px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
}
.brand { font-weight: 700; font-size: 16px; letter-spacing: -0.01em; white-space: nowrap; }
.brand span { color: var(--muted); font-weight: 500; margin-left: 6px; font-size: 13px; }
:root[data-presenter="on"] .brand { font-size: 20px; }
.source-info {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
}
.source-name { font-weight: 600; font-size: 13px; overflow-wrap: anywhere; }
:root[data-presenter="on"] .source-name { font-size: 16px; }
.mono-tag {
  font-family: var(--font-mono);
  font-size: 12px;
  padding: 2px 7px;
  border-radius: 6px;
  background: var(--surface-alt);
  border: 1px solid var(--border);
  overflow-wrap: anywhere;
}
.topbar-right {
  margin-left: auto;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
}
.sse-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--muted);
  margin-right: 5px;
}
.sse-dot.live { background: var(--ok); }
.pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
}
:root[data-presenter="on"] .pill { font-size: 13px; padding: 3px 10px; }
.pill.ok { background: var(--ok-bg); color: var(--ok); }
.pill.warn { background: var(--warn-bg); color: var(--warn); }
.pill.bad { background: var(--bad-bg); color: var(--bad); }
.pill.neutral { background: var(--surface-alt); color: var(--muted); }
.btn {
  appearance: none;
  border: 1px solid var(--border);
  background: var(--surface-alt);
  color: var(--fg);
  border-radius: 8px;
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
}
:root[data-presenter="on"] .btn { font-size: 15px; padding: 7px 13px; }
.btn:hover:not(:disabled) { background: var(--surface-hover); }
.btn:disabled {
  opacity: 1;
  cursor: not-allowed;
  color: #475569;
  background: #f1f5f9;
  border-color: #cbd5e1;
  border-style: dashed;
}
:root[data-theme="dark"] .btn:disabled {
  opacity: 1;
  color: #b8c4d4;
  background: #18202c;
  border-color: #3d4b5e;
  border-style: dashed;
}
.btn:disabled .kbd { opacity: 1; }
.btn.active { border-color: var(--primary); color: var(--primary); background: var(--surface); }
.btn.primary { background: var(--primary); color: var(--primary-fg); border-color: transparent; }
.btn.primary:hover:not(:disabled) { filter: brightness(1.06); }
.btn.warn { background: var(--warn-bg); color: var(--warn); border-color: transparent; }
.btn.bad { background: var(--bad-bg); color: var(--bad); border-color: transparent; }
.btn.ok-soft { background: var(--ok-bg); color: var(--ok); border-color: transparent; }
.kbd {
  font-family: var(--font-mono);
  font-size: 11px;
  padding: 0 5px;
  border-radius: 4px;
  border: 1px solid currentColor;
  opacity: 0.75;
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
.summary-strip {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}
.tile {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 14px 16px;
  min-width: 0;
  display: grid;
  gap: 8px;
  align-content: start;
}
.tile-label { font-size: 12px; color: var(--muted); font-weight: 600; }
:root[data-presenter="on"] .tile-label { font-size: 14px; }
.health-row { display: flex; align-items: center; gap: 14px; }
.health-score {
  font-size: 26px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  line-height: 1.1;
}
:root[data-presenter="on"] .health-score { font-size: 34px; }
.health-dims {
  flex: 1;
  min-width: 0;
  display: grid;
  gap: 4px;
  font-size: 12px;
}
.dim-row { display: grid; grid-template-columns: 64px minmax(32px, 1fr) 28px; gap: 8px; align-items: center; }
.dim-label { white-space: nowrap; }
.dim-track { height: 5px; border-radius: 3px; background: var(--surface-alt); overflow: hidden; }
.dim-track i { display: block; height: 100%; background: var(--info); }
.dim-val { text-align: right; color: var(--muted); font-variant-numeric: tabular-nums; }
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
  height: 10px;
  border-radius: 5px;
  overflow: hidden;
  background: var(--surface-alt);
}
.seg-clean { background: var(--ok); }
.seg-quar { background: var(--warn); }
.seg-dedup { background: var(--info); }
.legend { display: flex; flex-wrap: wrap; gap: 8px 14px; font-size: 12px; color: var(--muted); }
:root[data-presenter="on"] .legend { font-size: 14px; }
.kpi-list { display: grid; gap: 6px; }
.kpi-row { display: flex; justify-content: space-between; font-size: 13px; }
:root[data-presenter="on"] .kpi-row { font-size: 16px; }
.kpi-row strong { font-variant-numeric: tabular-nums; }
.kpi-row.need strong { color: var(--warn); }

.workspace {
  display: grid;
  grid-template-columns: 310px minmax(0, 1fr);
  gap: 14px;
  align-items: start;
}
.panel {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  min-width: 0;
}
.queue-panel { padding: 12px; display: grid; gap: 6px; }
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
  border-radius: 8px;
  padding: 9px 10px;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 8px;
  font-family: inherit;
  font-size: 13px;
}
:root[data-presenter="on"] .queue-item { font-size: 15px; padding: 10px 11px; }
.queue-item:hover { background: var(--surface-alt); }
.queue-item.active {
  background: var(--surface-alt);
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
.detail-title-wrap { display: grid; gap: 4px; min-width: 0; }
.detail-title { font-size: 18px; font-weight: 700; margin: 0; overflow-wrap: anywhere; }
:root[data-presenter="on"] .detail-title { font-size: 22px; }
.detail-sub { display: flex; flex-wrap: wrap; gap: 8px; font-size: 12px; color: var(--muted); }
.section { display: grid; gap: 8px; min-width: 0; }
.section-title { font-size: 13px; font-weight: 700; color: var(--muted); margin: 0; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
:root[data-presenter="on"] .section-title { font-size: 15px; }

.qbar-wrap { display: grid; gap: 6px; }
.qbar-track {
  display: flex;
  height: 8px;
  border-radius: 4px;
  overflow: hidden;
  background: var(--surface-alt);
}
.qbar-valid { background: var(--ok); }
.qbar-anomaly { background: var(--bad); }
.qbar-missing { background: #94a3b8; }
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
.dot.missing { background: #94a3b8; }

.hist-wrap {
  display: grid;
  gap: 8px;
  background: var(--surface-alt);
  border: 1px solid var(--border);
  border-radius: 8px;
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
.hist-svg {
  width: 100%;
  height: 116px;
  display: block;
}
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
.hist-legend {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  font-size: 12px;
}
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
.track { height: 8px; border-radius: 4px; background: var(--surface-alt); overflow: hidden; }
.track i { display: block; height: 100%; background: var(--info); }
.track.warn i { background: var(--warn); }
.dist-n { text-align: right; color: var(--muted); font-variant-numeric: tabular-nums; font-size: 12px; }
.diff-box {
  background: var(--surface-alt);
  border-radius: 8px;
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
  overflow-x: auto;
  border: 1px solid var(--border);
  border-radius: 8px;
}
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
  font-family: var(--font-mono);
}
th, td {
  text-align: left;
  padding: 7px 10px;
  border-bottom: 1px solid var(--border);
  vertical-align: top;
  white-space: nowrap;
}
th { background: var(--surface-alt); color: var(--muted); font-weight: 600; }
tr:last-child td { border-bottom: none; }
.runbook-card {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
  background: var(--surface-alt);
  display: grid;
  gap: 6px;
}
.runbook-ref { font-family: var(--font-mono); font-size: 12px; color: var(--muted); }
.runbook-text { margin: 0; font-size: 13px; white-space: pre-wrap; overflow-wrap: anywhere; }

.actions-bar {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
}
.decision-btn {
  padding: 9px 12px;
  background: var(--surface);
  color: var(--fg);
  border: 1.5px solid var(--border);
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
  color: #475569;
  background: #f1f5f9;
  border-color: #cbd5e1;
  border-style: dashed;
}
:root[data-theme="dark"] .decision-btn:disabled,
:root[data-theme="dark"] .decision-btn.tone-ok:disabled,
:root[data-theme="dark"] .decision-btn.tone-warn:disabled,
:root[data-theme="dark"] .decision-btn.tone-bad:disabled {
  opacity: 1;
  color: #b8c4d4;
  background: #18202c;
  border-color: #3d4b5e;
  border-style: dashed;
}

.reject-box {
  display: none;
  gap: 8px;
  padding: 12px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--surface-alt);
}
.reject-box.show { display: grid; }
.chip-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.chip-btn {
  appearance: none;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--fg);
  border-radius: 999px;
  padding: 4px 10px;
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
  border-radius: 8px;
  padding: 8px 10px;
  font-family: inherit;
  font-size: 13px;
  resize: vertical;
}
.input:focus { outline: 2px solid var(--primary); outline-offset: -1px; }

.rule-preview {
  display: none;
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 14px;
  gap: 10px;
  background: var(--surface-alt);
}
.rule-preview.show { display: grid; }
.bt-bars {
  display: grid;
  gap: 7px;
  padding: 10px 12px;
  border-radius: 8px;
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
.bt-track { height: 10px; border-radius: 5px; background: var(--surface-alt); overflow: hidden; }
.bt-track i { display: block; height: 100%; border-radius: 5px; }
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
  border-radius: 8px;
  padding: 8px 10px;
}
.rm-k { font-size: 11px; color: var(--muted); }
.rm-v { font-size: 16px; font-weight: 700; font-variant-numeric: tabular-nums; }
.rm-v.bad { color: var(--bad); }
.rm-v.ok { color: var(--ok); }
.rm-v.warn { color: var(--warn); }
.code-pre {
  margin: 0;
  padding: 10px;
  border-radius: 6px;
  background: var(--surface);
  border: 1px solid var(--border);
  font-family: var(--font-mono);
  font-size: 12px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 260px;
  overflow-y: auto;
}

.trust-panel {
  padding: 16px;
  display: grid;
  gap: 14px;
}
.trust-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--border);
}
.trust-title { font-size: 15px; font-weight: 700; margin: 0; }
:root[data-presenter="on"] .trust-title { font-size: 18px; }
.trust-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.drawer {
  display: none;
  gap: 10px;
  padding: 12px;
  border-radius: 8px;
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
  padding-bottom: 4px;
}
.chain-node {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 9px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--surface-alt);
  font-family: var(--font-mono);
  font-size: 12px;
}
.chain-node.ok { border-color: var(--ok); }
.chain-node.bad { border-color: var(--bad); background: var(--bad-bg); }
.chain-arrow { color: var(--muted); font-size: 12px; flex: none; }
.checks-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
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
  border-radius: 8px;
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
  border-radius: 8px;
  font-size: 13px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.shield-banner.ok { background: var(--ok-bg); color: var(--ok); border: 1px solid var(--ok); }
.shield-banner.bad { background: var(--bad-bg); color: var(--bad); border: 1px solid var(--bad); }

.toast {
  position: fixed;
  right: 16px;
  bottom: 16px;
  max-width: calc(100vw - 32px);
  padding: 10px 14px;
  border-radius: 8px;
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
  border-radius: 7px;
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

.launcher-shell {
  width: 100%;
  max-width: 740px;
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
  border: 1.5px dashed var(--border);
  border-radius: var(--radius);
  background: var(--surface-alt);
  padding: 24px 16px;
  display: grid;
  justify-items: center;
  gap: 10px;
  text-align: center;
  cursor: pointer;
  transition: border-color 0.15s ease, background 0.15s ease;
}
.dropzone:hover, .dropzone.dragover {
  border-color: var(--primary);
  background: var(--surface-hover);
}
.dropzone-title {
  font-size: 15px;
  font-weight: 700;
  color: var(--fg);
}
.format-chips {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 6px;
}
.selected-source {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--primary);
  background: var(--surface-alt);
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
.path-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  min-width: 0;
}
.path-input {
  flex: 1 1 200px;
  min-width: 0;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--fg);
  border-radius: 8px;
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
.opt-field {
  display: grid;
  gap: 4px;
  min-width: 0;
}
.opt-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
}
.launcher-cta-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
.launcher-err {
  color: var(--bad);
  background: var(--bad-bg);
  border: 1px solid var(--bad);
  border-radius: 8px;
  padding: 8px 10px;
  font-size: 12px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.recent-wrap {
  display: grid;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--border);
  min-width: 0;
}
.recent-list {
  display: grid;
  gap: 6px;
  max-height: 240px;
  overflow-y: auto;
}
.recent-item {
  width: 100%;
  text-align: left;
  border: 1px solid var(--border);
  background: var(--surface-alt);
  color: var(--fg);
  border-radius: 8px;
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
.recent-name {
  font-weight: 600;
  overflow-wrap: anywhere;
  min-width: 0;
}
.recent-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--muted);
}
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
.modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--border);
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

@media (max-width: 960px) {
  .summary-strip { grid-template-columns: minmax(0, 1fr); }
  .workspace { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 560px) {
  .app { padding: 10px; gap: 10px; }
  .topbar { padding: 10px 12px; }
  .topbar-right { margin-left: 0; width: 100%; justify-content: flex-start; }
  .detail-panel, .trust-panel, .launcher-card { padding: 12px; }
  .actions-bar { grid-template-columns: minmax(0, 1fr); }
  .dist { grid-template-columns: minmax(72px, 110px) minmax(0, 1fr) 44px; }
  .bt-bar-row { grid-template-columns: 82px minmax(0, 1fr) 64px; }
  .eq { font-size: 18px; }
}
@media (max-width: 480px) {
  .launcher-options { grid-template-columns: minmax(0, 1fr); }
  .modal-dialog { padding: 14px; }
}`;

const STUDIO_APP_SCRIPT = `(() => {
  const SVG_NS = "ht" + "tp:" + "//www.w3.org/2000/svg";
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
  let selectedCaseId = null;
  let activeDraft = null;
  let toastTimer = null;
  let outboundOpen = false;
  let lastVerify = null;
  let switcherOpen = false;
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

  function statusTone(status) {
    if (status === "APPROVED" || status === "AUTO_APPROVED" || status === "COMPILED") return "ok";
    if (status === "AWAITING_HUMAN" || status === "QUARANTINED" || status === "RULE_DRAFTED") return "warn";
    if (status === "REJECTED" || status === "STALE") return "bad";
    return "neutral";
  }

  function isYourCallCase(c) {
    if (!c) return false;
    if (c.status === "AWAITING_HUMAN" || c.status === "RULE_DRAFTED" || c.status === "REJECTED" || c.status === "STALE") {
      return true;
    }
    const gate = c.uiHints && c.uiHints.routingGate;
    return gate === "hold_for_human" && !["APPROVED", "AUTO_APPROVED", "QUARANTINED", "COMPILED", "ARCHIVED"].includes(c.status);
  }

  function activeCase() {
    if (!state || !Array.isArray(state.cases)) return null;
    return state.cases.find((c) => c.caseId === selectedCaseId) || state.cases[0] || null;
  }

  function canRejectCase(c) {
    return Boolean(c && (c.status === "AWAITING_HUMAN" || c.status === "REJECTED"));
  }

  function setElHidden(id, hide) {
    const node = document.getElementById(id);
    if (!node) return;
    if (hide) node.classList.add("hidden");
    else node.classList.remove("hidden");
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

  function renderTopbar() {
    if (!state) return;
    const hasSession = state.hasSession !== false;
    setElHidden("source-info", !hasSession);
    setElHidden("top-health", !hasSession);
    setElHidden("top-pending", !hasSession);
    setElHidden("open-switcher-btn", !hasSession);
    setElHidden("export-replay", !hasSession);
    setElHidden("compile-gate", !hasSession);
    setElHidden("summary-strip", !hasSession);
    setElHidden("workspace-main", !hasSession);
    setElHidden("trust-panel", !hasSession);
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
    if (fileEl) fileEl.textContent = state.sourceFile || "未命名数据源";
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
      healthPill.textContent = h ? "健康度 " + h.score.toFixed(1) + " · " + h.grade : "健康度 —";
    }
    if (pendingPill) {
      const pending = state.cases.filter((c) => c.status === "AWAITING_HUMAN" || c.status === "RULE_DRAFTED").length;
      pendingPill.textContent = "待裁 " + pending;
      pendingPill.className = "pill " + (pending > 0 ? "warn" : "ok");
    }
    if (state.sourceDrift) {
      showAlertBanner("SOURCE_HASH_DRIFT · 源文件已变更或丢失，请重新扫描");
    }
  }

  function renderSummary() {
    if (!state) return;
    const hScore = document.getElementById("health-score");
    const hGrade = document.getElementById("health-grade");
    const hDims = document.getElementById("health-dims");
    if (hScore && hGrade && hDims) {
      const h = state.healthIndex;
      hScore.textContent = h ? h.score.toFixed(1) : "—";
      hGrade.textContent = h ? "健康度 · " + h.grade : "健康度";
      clearNode(hDims);
      if (h && Array.isArray(h.dimensions)) {
        for (const d of h.dimensions) {
          const fill = el("i");
          fill.style.width = Math.max(0, Math.min(100, d.score)) + "%";
          hDims.appendChild(el("div", { className: "dim-row" }, [
            el("span", { className: "dim-label", textContent: d.label }),
            el("div", { className: "dim-track" }, [fill]),
            el("span", { className: "dim-val", textContent: String(Math.round(d.score)) })
          ]));
        }
      }
    }

    const c = state.conservation || { raw: 0, clean: 0, quarantined: 0, deduplicated: 0 };
    const eq = document.getElementById("conservation-eq");
    const bar = document.getElementById("conservation-bar");
    const legend = document.getElementById("conservation-legend");
    if (eq && bar && legend) {
      clearNode(eq);
      eq.appendChild(el("span", { textContent: fmtNum(c.raw) }));
      eq.appendChild(el("span", { className: "op", textContent: "=" }));
      eq.appendChild(el("span", { className: "ok", textContent: fmtNum(c.clean) }));
      eq.appendChild(el("span", { className: "op", textContent: "+" }));
      eq.appendChild(el("span", { className: "warn", textContent: fmtNum(c.quarantined) }));
      if (c.deduplicated > 0) {
        eq.appendChild(el("span", { className: "op", textContent: "+" }));
        eq.appendChild(el("span", { className: "info", textContent: fmtNum(c.deduplicated) }));
      }
      clearNode(bar);
      const denom = Math.max(1, c.raw);
      for (const [cls, val] of [["seg-clean", c.clean], ["seg-quar", c.quarantined], ["seg-dedup", c.deduplicated]]) {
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

    const kpi = document.getElementById("case-kpis");
    if (kpi) {
      clearNode(kpi);
      const awaiting = state.cases.filter((x) => x.status === "AWAITING_HUMAN" || x.status === "RULE_DRAFTED").length;
      const quarantined = state.cases.filter((x) => x.status === "QUARANTINED").length;
      const approved = state.cases.filter((x) => x.status === "APPROVED" || x.status === "AUTO_APPROVED" || x.status === "COMPILED").length;
      const enforcedRules = (state.rules || []).filter((r) => r.enabled !== false && r.stage === "enforced").length;
      const canaryRules = (state.rules || []).filter((r) => r.enabled !== false && r.stage === "canary").length;
      const activeCompileRules = enforcedRules + (state.includeCanary ? canaryRules : 0);
      const rulesLabel =
        canaryRules === 0
          ? String(enforcedRules)
          : state.includeCanary
            ? String(activeCompileRules) + "（含灰度 " + canaryRules + "）"
            : String(enforcedRules) + "（灰度 " + canaryRules + " 待晋升）";
      const rows = [
        ["高危待裁", awaiting, awaiting > 0],
        ["已隔离", quarantined, false],
        ["已批准 / 自动", approved, false],
        ["生效规则", rulesLabel, false]
      ];
      for (const [label, val, highlight] of rows) {
        kpi.appendChild(el("div", { className: "kpi-row" + (highlight ? " need" : "") }, [
          el("span", { textContent: label }),
          el("strong", { textContent: String(val) })
        ]));
      }
    }
  }

  function renderQueue() {
    const q = document.getElementById("case-queue");
    if (!q || !state) return;
    clearNode(q);
    const yourCall = state.cases.filter(isYourCallCase);
    const autoResolved = state.cases.filter((c) => !isYourCallCase(c));
    const groups = [
      { label: "高危待裁（YOUR CALL）", urgent: true, items: yourCall },
      { label: "确定性自动归一", urgent: false, items: autoResolved }
    ];
    let rendered = 0;
    for (const grp of groups) {
      if (!grp.items.length) continue;
      q.appendChild(el("div", { className: "queue-group" + (grp.urgent ? " urgent" : "") }, [
        el("span", { textContent: grp.label }),
        el("span", { className: "pill " + (grp.urgent ? "warn" : "neutral"), textContent: String(grp.items.length) })
      ]));
      for (const c of grp.items) {
        rendered += 1;
        const isOn = c.caseId === (activeCase() && activeCase().caseId);
        const btn = el("button", {
          type: "button",
          className: "queue-item" + (isOn ? " active" : ""),
          onClick: () => {
            selectedCaseId = c.caseId;
            renderQueue();
            renderDetail();
            void loadEvidenceFor(c.caseId);
          }
        }, [
          el("span", { className: "q-bar " + statusTone(c.status) }),
          el("span", { className: "q-text", textContent: c.title || c.findingId || c.caseId }),
          el("span", { className: "q-meta", textContent: typeof c.affectedCount === "number" ? fmtNum(c.affectedCount) + " 行" : (STATUS_LABELS[c.status] || c.status) })
        ]);
        q.appendChild(btn);
      }
    }
    if (!rendered) {
      q.appendChild(el("div", { className: "empty", textContent: "暂无案卷" }));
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
    box.appendChild(row);
  }

  function renderDetail() {
    const pane = document.getElementById("detail-panel");
    if (!pane) return;
    clearNode(pane);
    const summaryCase = activeCase();
    if (!summaryCase) {
      pane.appendChild(el("div", { className: "empty", textContent: "选择左侧案卷查看证据" }));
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
      const box = el("div", { className: "diff-box" });
      for (const d of c.trialDiffs.slice(0, 6)) {
        box.appendChild(el("div", {}, [
          d.rowId !== undefined ? el("span", { className: "muted", textContent: "#" + d.rowId + " " }) : null,
          d.column ? el("span", { className: "muted", textContent: d.column + ": " }) : null,
          el("span", { className: "diff-del", textContent: String(d.before ?? "") }),
          " → ",
          el("span", { className: "diff-ins", textContent: String(d.after ?? "NULL") })
        ]));
      }
      pane.appendChild(el("section", { className: "section" }, [
        el("h2", { className: "section-title", textContent: "守恒试算 Diff" }),
        box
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
        el("div", { className: "table-wrap" }, [el("table", {}, [thead, tbody])])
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

  function renderProbePresets() {
    const box = document.getElementById("probe-presets");
    if (!box || !state) return;
    clearNode(box);
    const presets = Array.isArray(state.probePresets) ? state.probePresets : [];
    for (const p of presets) {
      box.appendChild(el("button", {
        type: "button",
        className: "btn " + (p.kind === "deny" ? "bad" : "ok-soft"),
        textContent: p.label,
        onClick: () => {
          const input = document.getElementById("probe-sql");
          if (input) input.value = p.sql;
          void runProbeQuery(p.sql);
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
      for (const ch of checks) {
        const st = ch.status || (ch.passed ? "pass" : "unverified");
        const pillCls =
          st === "pass" ? "ok" : st === "missing" ? "warn" : st === "failed" ? "bad" : "neutral";
        const prefix =
          st === "pass" ? "✓ " : st === "missing" ? "! " : st === "failed" ? "✕ " : "? ";
        const suffix =
          st === "missing" ? "（缺失）" : st === "unverified" ? "（未确认）" : "";
        checksBox.appendChild(el("span", {
          className: "pill " + pillCls,
          textContent: prefix + (ch.label || ch.name) + suffix
        }));
      }
      if (data.gate.ok === false && data.gate.message) {
        checksBox.appendChild(el("span", { className: "pill bad", textContent: data.gate.code + " · " + data.gate.message }));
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

  function renderProbeResult(payload) {
    const box = document.getElementById("probe-result");
    if (!box) return;
    clearNode(box);
    if (!payload) return;

    if (!payload.ok) {
      const err = payload.error || {};
      box.appendChild(el("div", { className: "shield-banner bad" }, [
        el("span", { textContent: "已拦截 · " + (err.code || "QUERY_REJECTED") + (err.stage ? " [" + err.stage + "]" : "") }),
        el("span", { textContent: err.message || "查询被闸门拒绝" })
      ]));
      return;
    }

    const r = payload.metering_receipt || {};
    const latency = typeof r.latency_ms === "number" ? r.latency_ms.toFixed(1) + " ms" : "—";
    const saved = typeof r.estimated_raw_tokens_saved === "number" ? fmtNum(r.estimated_raw_tokens_saved) + " tokens" : "—";
    box.appendChild(el("div", { className: "shield-banner ok" }, [
      el("span", { textContent: "已放行 · 返回 " + fmtNum((payload.rows || []).length) + " 行" + (payload.truncated ? "（已截断）" : "") }),
      el("span", { textContent: "耗时 " + latency + " · 估算节省 " + saved })
    ]));

    const cols = Array.isArray(payload.columns) ? payload.columns.slice(0, 8) : [];
    const rows = Array.isArray(payload.rows) ? payload.rows.slice(0, 10) : [];
    if (cols.length && rows.length) {
      const thead = el("thead", {}, [el("tr", {}, cols.map((k) => el("th", { textContent: k })))]);
      const tbody = el("tbody", {}, rows.map((row) =>
        el("tr", {}, cols.map((k) => el("td", { textContent: row[k] === null || row[k] === undefined ? "NULL" : String(row[k]) })))
      ));
      box.appendChild(el("div", { className: "table-wrap" }, [el("table", {}, [thead, tbody])]));
    }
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

  async function apiJson(url, options) {
    const isSessionScoped =
      typeof url === "string" &&
      !url.startsWith("/api/state") &&
      !url.startsWith("/api/runs") &&
      !url.startsWith("/api/sources/") &&
      !url.startsWith("/api/session/open");
    const sessionHeaders =
      isSessionScoped && state && state.hasSession
        ? {
            ...(state.sessionId ? { "X-Studio-Session-Id": state.sessionId } : {}),
            ...(state.runId ? { "X-Studio-Run-Id": state.runId } : {}),
          }
        : {};
    const headers = {
      "Content-Type": "application/json",
      "X-Studio-Token": SESSION_TOKEN,
      ...sessionHeaders,
      ...(options && options.headers ? options.headers : {})
    };
    const res = await fetch(url, { ...options, headers });
    const body = await res.json();
    return { status: res.status, body };
  }

  async function loadEvidenceFor(caseId) {
    if (!caseId) return;
    try {
      const { body } = await apiJson("/api/cases/" + encodeURIComponent(caseId) + "/evidence");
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
    try {
      const { body } = await apiJson("/api/verify");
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
      if (showFeedback) showToast("验真请求失败", "bad");
    }
  }

  async function toggleOutboundDrawer() {
    outboundOpen = !outboundOpen;
    if (!outboundOpen) {
      renderOutboundDrawer(null);
      return;
    }
    try {
      const { body } = await apiJson("/api/outbound");
      renderOutboundDrawer(body);
    } catch {
      showToast("读取出域审计失败", "bad");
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
    try {
      const { body } = await apiJson("/api/probe-query", {
        method: "POST",
        body: JSON.stringify({ sql })
      });
      renderProbeResult(body);
    } catch {
      showToast("试探查询请求失败", "bad");
    }
  }

  async function loadState() {
    hideAlertBanner();
    const { body } = await apiJson("/api/state");
    state = body;
    evidenceCache.clear();
    if (state.hasSession === false) {
      selectedCaseId = null;
      renderTopbar();
      void fetchRecentRuns();
      return;
    }
    if (!selectedCaseId || !state.cases.some((c) => c.caseId === selectedCaseId)) {
      const next = state.cases.find(isYourCallCase) || state.cases[0];
      selectedCaseId = next ? next.caseId : null;
    }
    renderTopbar();
    renderSummary();
    renderQueue();
    renderDetail();
    renderProbePresets();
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
        rejectFirst: c.status === "AWAITING_HUMAN",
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

  async function commitRule(ruleId, stage, force) {
    const c = activeCase();
    if (!c) return;
    const { body } = await apiJson("/api/rules/" + encodeURIComponent(ruleId) + "/commit", {
      method: "POST",
      body: JSON.stringify({
        caseId: c.caseId,
        sourceSha256: c.sourceSha256,
        caseVersion: c.caseVersion,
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
      caseId: c.caseId,
      rule: body.data.rule,
      backtest: activeDraft ? activeDraft.backtest : null
    };
    showToast("规则已进入 " + stage, "ok");
    await loadState();
  }

  async function exportReplay() {
    try {
      const headers = {
        "X-Studio-Token": SESSION_TOKEN,
        ...(state && state.hasSession && state.sessionId ? { "X-Studio-Session-Id": state.sessionId } : {}),
        ...(state && state.hasSession && state.runId ? { "X-Studio-Run-Id": state.runId } : {})
      };
      const res = await fetch("/api/export-replay", { headers });
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        showToast((err && err.error && err.error.message) || "导出 replay.html 失败", "bad");
        return;
      }
      const html = await res.text();
      const blob = new Blob([html], { type: "text/html;charset=utf-8" });
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = "replay.html";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 2000);
      showToast("已导出脱敏 replay.html", "ok");
    } catch {
      showToast("导出 replay.html 失败", "bad");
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
    es.addEventListener("gate_compiled", refresh);
    es.addEventListener("session_changed", () => {
      activeDraft = null;
      selectedCaseId = null;
      closeLauncherModal();
      void loadState();
    });
    es.onerror = () => {
      if (dot) dot.className = "sse-dot";
      if (label) label.textContent = "重连中";
    };
  }

  function initShortcuts() {
    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && switcherOpen) {
        ev.preventDefault();
        closeLauncherModal();
        return;
      }
      if (ev.repeat || switcherOpen || !state || state.hasSession === false) return;
      const target = ev.target;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) {
        return;
      }
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      const key = ev.key.toLowerCase();
      if (key === "a") {
        ev.preventDefault();
        void decideActive("APPROVED");
      } else if (key === "q") {
        ev.preventDefault();
        void decideActive("QUARANTINED");
      } else if (key === "r") {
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
    const activeSheetSel = document.getElementById("active-sheet-select");
    if (activeSheetSel) activeSheetSel.addEventListener("change", () => {
      void switchActiveSheet(activeSheetSel.value);
    });
    const compileBtn = document.getElementById("compile-gate");
    if (compileBtn) compileBtn.addEventListener("click", async () => {
      compileBtn.disabled = true;
      compileBtn.textContent = "编译中…";
      try {
        const { body } = await apiJson("/api/compile", { method: "POST" });
        if (!body.ok) throw new Error((body.error && body.error.message) || "编译失败");
        showToast("闸门已重新编译", "ok");
        await loadState();
      } catch (err) { showToast(err.message || "编译失败", "bad"); }
      finally { compileBtn.disabled = false; compileBtn.textContent = "重新编译闸门"; }
    });
    const outboundBtn = document.getElementById("toggle-outbound");
    if (outboundBtn) outboundBtn.addEventListener("click", () => { void toggleOutboundDrawer(); });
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
 * defaults to high-contrast Light mode with Presenter toggle, Dark mode, and 390px responsiveness.
 */
export function renderStudioHtml(options: StudioTemplateOptions = {}): string {
  const title = escapeHtml(options.title?.trim() || "数诊 DataClinic · Local Studio");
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
    <div class="brand">数诊<span>DataClinic Studio</span></div>
    <div class="source-info" id="source-info">
      <span class="source-name" id="source-file">—</span>
      <code class="mono-tag" id="source-hash">—</code>
      <select class="compact-select hidden" id="active-sheet-select" aria-label="切换工作表"></select>
    </div>
    <div class="topbar-right">
      <span class="pill neutral" id="top-health">健康度 —</span>
      <span class="pill neutral" id="top-pending">待裁 0</span>
      <span class="pill neutral"><i class="sse-dot" id="sse-dot"></i><span id="sse-label">连接中</span></span>
      <button type="button" class="btn hidden" id="open-switcher-btn">打开 / 切换表</button>
      <button type="button" class="btn" id="export-replay">导出 replay.html</button>
      <button type="button" class="btn" id="compile-gate">重新编译闸门</button>
      <button type="button" class="btn" id="presenter-toggle" aria-pressed="false">投屏</button>
      <button type="button" class="btn" id="theme-toggle" aria-label="切换主题">暗色</button>
    </div>
  </header>

  <div class="banner" id="alert-banner" role="alert">
    <span id="alert-text"></span>
    <button type="button" class="btn" id="alert-reload">刷新状态</button>
  </div>

  <section class="launcher-shell hidden" id="launcher-shell" aria-label="打开或切换表格"></section>

  <section class="summary-strip" id="summary-strip">
    <div class="tile">
      <div class="tile-label" id="health-grade">健康度</div>
      <div class="health-row">
        <div class="health-score" id="health-score">—</div>
        <div class="health-dims" id="health-dims"></div>
      </div>
    </div>
    <div class="tile">
      <div class="tile-label">行守恒</div>
      <div class="eq" id="conservation-eq"></div>
      <div class="bar" id="conservation-bar"></div>
      <div class="legend" id="conservation-legend"></div>
    </div>
    <div class="tile">
      <div class="tile-label">案卷概览</div>
      <div class="kpi-list" id="case-kpis"></div>
    </div>
  </section>

  <main class="workspace" id="workspace-main">
    <aside class="panel queue-panel" id="case-queue" aria-label="案卷队列"></aside>
    <section class="panel detail-panel" id="detail-panel" aria-label="当前案卷证据与裁决"></section>
  </main>

  <section class="panel trust-panel" id="trust-panel" aria-label="信任交付与只读 MCP 试探">
    <div class="trust-head">
      <h2 class="trust-title">信任交付与只读 MCP 试探</h2>
      <div class="trust-actions">
        <button type="button" class="btn" id="toggle-outbound">查看出域 JSON</button>
        <button type="button" class="btn" id="copy-mcp">复制 mcp.json</button>
        <button type="button" class="btn" id="copy-mcp-sanitized">复制脱敏模板</button>
        <button type="button" class="btn primary" id="run-verify">一键验真</button>
      </div>
    </div>
    <div class="drawer" id="outbound-drawer"></div>
    <div class="chain-strip" id="chain-strip"></div>
    <div class="checks-strip" id="verify-checks"></div>
    <div class="probe-presets" id="probe-presets"></div>
    <form class="probe-form" id="probe-form">
      <input type="text" class="probe-input" id="probe-sql" placeholder="SELECT * FROM clean_verified_view LIMIT 5" aria-label="只读 SQL 试探">
      <button type="submit" class="btn">执行</button>
    </form>
    <div class="probe-result" id="probe-result"></div>
  </section>
</div>

<div class="modal-backdrop" id="switcher-modal" role="dialog" aria-modal="true" aria-labelledby="switcher-modal-title">
  <div class="modal-dialog">
    <div class="modal-head">
      <h2 class="trust-title" id="switcher-modal-title">打开 / 切换表</h2>
      <button type="button" class="btn" id="close-switcher-btn" aria-label="关闭">关闭</button>
    </div>
    <div id="switcher-modal-body"></div>
  </div>
</div>

<div class="toast" id="toast" role="status" aria-live="polite"></div>
<script id="dataclinic-studio-config" type="application/json">${configJson}</script>
<script id="dataclinic-studio-app">${STUDIO_APP_SCRIPT}</script>
</body>
</html>
`;
}
