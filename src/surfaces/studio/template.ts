import { escapeHtml, serializeEmbeddedJson } from "../../replay/template.js";

export interface StudioTemplateOptions {
  title?: string;
  sessionToken?: string;
}

const STUDIO_STYLES = `:root {
  --bg: #f6f7f9;
  --surface: #ffffff;
  --surface-alt: #f0f2f6;
  --surface-hover: #e8ecf3;
  --border: #dde2ea;
  --fg: #111827;
  --muted: #5b6472;
  --primary: #1d4ed8;
  --primary-fg: #ffffff;
  --ok: #0f766e;
  --ok-bg: #e6f6f3;
  --warn: #b45309;
  --warn-bg: #fef3c7;
  --bad: #be123c;
  --bad-bg: #ffe4e8;
  --info: #2563eb;
  --radius: 10px;
  --font-sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
:root[data-theme="dark"] {
  --bg: #0d1117;
  --surface: #151b23;
  --surface-alt: #1d2530;
  --surface-hover: #242e3c;
  --border: #2a3441;
  --fg: #ecf0f5;
  --muted: #93a0b2;
  --primary: #3b82f6;
  --primary-fg: #ffffff;
  --ok: #34d399;
  --ok-bg: #0d2b24;
  --warn: #fbbf24;
  --warn-bg: #2e230d;
  --bad: #fb7185;
  --bad-bg: #32131c;
  --info: #60a5fa;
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
}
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
  gap: 10px 14px;
  padding: 12px 16px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
}
.brand { font-weight: 700; font-size: 16px; letter-spacing: -0.01em; white-space: nowrap; }
.brand span { color: var(--muted); font-weight: 500; margin-left: 6px; font-size: 13px; }
.source-info {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
}
.source-name { font-weight: 600; font-size: 13px; overflow-wrap: anywhere; }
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
  gap: 8px;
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
  padding: 6px 12px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
}
.btn:hover:not(:disabled) { background: var(--surface-hover); }
.btn:disabled { opacity: 0.45; cursor: not-allowed; }
.btn.primary { background: var(--primary); color: var(--primary-fg); border-color: transparent; }
.btn.primary:hover:not(:disabled) { filter: brightness(1.06); }
.btn.warn { background: var(--warn-bg); color: var(--warn); border-color: transparent; }
.btn.bad { background: var(--bad-bg); color: var(--bad); border-color: transparent; }
.kbd {
  font-family: var(--font-mono);
  font-size: 11px;
  padding: 0 5px;
  border-radius: 4px;
  border: 1px solid currentColor;
  opacity: 0.72;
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
.health-row { display: flex; align-items: center; gap: 14px; }
.health-score {
  font-size: 26px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  line-height: 1.1;
}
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
.kpi-list { display: grid; gap: 6px; }
.kpi-row { display: flex; justify-content: space-between; font-size: 13px; }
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
  font-weight: 600;
  display: flex;
  justify-content: space-between;
  padding: 6px 4px 2px;
}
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

.detail-panel { padding: 18px; display: grid; gap: 16px; }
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
.detail-sub { display: flex; flex-wrap: wrap; gap: 8px; font-size: 12px; color: var(--muted); }
.section { display: grid; gap: 8px; min-width: 0; }
.section-title { font-size: 13px; font-weight: 700; color: var(--muted); margin: 0; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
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
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--border);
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
.reject-row { display: flex; flex-wrap: wrap; gap: 8px; }
.input {
  flex: 1 1 160px;
  min-width: 0;
  width: 100%;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--fg);
  border-radius: 8px;
  padding: 8px 10px;
  font-family: inherit;
  font-size: 13px;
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
}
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
.empty { color: var(--muted); font-size: 13px; padding: 12px 4px; }

@media (max-width: 900px) {
  .summary-strip { grid-template-columns: minmax(0, 1fr); }
  .workspace { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 560px) {
  .app { padding: 10px; gap: 10px; }
  .topbar { padding: 10px 12px; }
  .topbar-right { margin-left: 0; width: 100%; justify-content: space-between; }
  .detail-panel { padding: 12px; }
  .dist { grid-template-columns: minmax(72px, 110px) minmax(0, 1fr) 44px; }
  .eq { font-size: 18px; }
}`;

const STUDIO_APP_SCRIPT = `(() => {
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
  const evidenceCache = new Map();

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null) continue;
        if (k === "className") node.className = String(v);
        else if (k === "textContent") node.textContent = String(v);
        else if (k === "disabled") node.disabled = Boolean(v);
        else if (k === "onClick") node.addEventListener("click", v);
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

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function fmtNum(n) {
    return typeof n === "number" && Number.isFinite(n) ? n.toLocaleString("zh-CN") : "0";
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
    const prefersDark = globalThis.matchMedia && globalThis.matchMedia("(prefers-color-scheme: dark)").matches;
    const apply = (theme) => {
      root.setAttribute("data-theme", theme);
      if (btn) btn.textContent = theme === "dark" ? "亮色" : "暗色";
    };
    apply(saved === "light" || saved === "dark" ? saved : (prefersDark ? "dark" : "light"));
    if (btn) {
      btn.addEventListener("click", () => {
        const next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
        apply(next);
        try { localStorage.setItem("dataclinic-theme", next); } catch {}
      });
    }
  }

  function statusTone(status) {
    if (status === "APPROVED" || status === "AUTO_APPROVED" || status === "COMPILED") return "ok";
    if (status === "AWAITING_HUMAN" || status === "QUARANTINED" || status === "RULE_DRAFTED") return "warn";
    if (status === "REJECTED" || status === "STALE") return "bad";
    return "neutral";
  }

  function activeCase() {
    if (!state || !Array.isArray(state.cases)) return null;
    return state.cases.find((c) => c.caseId === selectedCaseId) || state.cases[0] || null;
  }

  function canRejectCase(c) {
    return Boolean(c && (c.status === "AWAITING_HUMAN" || c.status === "REJECTED"));
  }

  function renderTopbar() {
    if (!state) return;
    const fileEl = document.getElementById("source-file");
    const hashEl = document.getElementById("source-hash");
    const healthPill = document.getElementById("top-health");
    const pendingPill = document.getElementById("top-pending");
    if (fileEl) fileEl.textContent = state.sourceFile || "未命名数据源";
    if (hashEl) hashEl.textContent = (state.sourceSha256 || "").slice(0, 10);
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
      const rules = (state.rules || []).filter((r) => r.stage === "canary" || r.stage === "enforced").length;
      const rows = [
        ["待裁决", awaiting, awaiting > 0],
        ["已隔离", quarantined, false],
        ["已批准 / 自动", approved, false],
        ["生效规则", rules, false]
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
    const groups = [
      { label: "待裁决", items: state.cases.filter((c) => c.status === "AWAITING_HUMAN" || c.status === "RULE_DRAFTED") },
      { label: "已隔离", items: state.cases.filter((c) => c.status === "QUARANTINED") },
      { label: "已批准 / 自动", items: state.cases.filter((c) => c.status === "APPROVED" || c.status === "AUTO_APPROVED" || c.status === "COMPILED") },
      { label: "其他", items: state.cases.filter((c) => ["REJECTED", "ARCHIVED", "DETECTED", "TRIALED", "STALE"].includes(c.status)) }
    ];
    let rendered = 0;
    for (const grp of groups) {
      if (!grp.items.length) continue;
      q.appendChild(el("div", { className: "queue-group" }, [
        el("span", { textContent: grp.label }),
        el("span", { textContent: String(grp.items.length) })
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
    const contradictions = summary ? summary.contradictions : 0;

    box.appendChild(el("div", { className: "section-title" }, [
      el("span", { textContent: "规则草案与回测预览 · " + rule.type }),
      el("span", { className: "pill " + (contradictions > 0 ? "bad" : "ok"), textContent: rule.stage + (contradictions > 0 ? " · 冲突 " + contradictions : " · 0 历史冲突") })
    ]));

    if (bt && bt.currentTableImpact) {
      const imp = bt.currentTableImpact;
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
          el("div", { className: "rm-v ok", textContent: fmtNum(imp.eliminatedFalsePositiveRows) })
        ]),
        el("div", { className: "rm-card" }, [
          el("div", { className: "rm-k", textContent: "历史矛盾" }),
          el("div", { className: "rm-v " + (contradictions > 0 ? "bad" : "ok"), textContent: String(contradictions) })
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

    if (c.columnProfile && Array.isArray(c.columnProfile.topValues) && c.columnProfile.topValues.length) {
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
      const cols = Object.keys(c.conflictSamples[0]).slice(0, 6);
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
        className: "btn primary",
        disabled: !canDecide,
        onClick: () => { void decideActive("APPROVED"); }
      }, ["批准", el("span", { className: "kbd", textContent: "A" })]),
      el("button", {
        type: "button",
        className: "btn warn",
        disabled: !canDecide,
        onClick: () => { void decideActive("QUARANTINED"); }
      }, ["隔离", el("span", { className: "kbd", textContent: "Q" })]),
      el("button", {
        type: "button",
        className: "btn bad",
        disabled: !allowReject,
        onClick: () => { openRejectBox(); }
      }, ["驳回并提炼规则", el("span", { className: "kbd", textContent: "R" })])
    ]);
    pane.appendChild(actions);

    const rejectInput = el("input", {
      id: "reject-reason",
      className: "input",
      type: "text",
      placeholder: "输入一句话业务理由（如：列 备注 的 '无' 是有效含义，保留）"
    });
    const rejectBtn = el("button", {
      type: "button",
      className: "btn primary",
      textContent: "提炼并回测",
      onClick: () => { void submitRejectAndDistill(); }
    });
    const rejectBox = el("div", { id: "reject-box", className: "reject-box" }, [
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
    const headers = {
      "Content-Type": "application/json",
      "X-Studio-Token": SESSION_TOKEN,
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

  async function loadState() {
    hideAlertBanner();
    const { body } = await apiJson("/api/state");
    state = body;
    evidenceCache.clear();
    if (!selectedCaseId || !state.cases.some((c) => c.caseId === selectedCaseId)) {
      const next = state.cases.find((c) => c.status === "AWAITING_HUMAN") || state.cases[0];
      selectedCaseId = next ? next.caseId : null;
    }
    renderTopbar();
    renderSummary();
    renderQueue();
    renderDetail();
    if (selectedCaseId) {
      void loadEvidenceFor(selectedCaseId);
    }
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
      const res = await fetch("/api/export-replay", {
        headers: { "X-Studio-Token": SESSION_TOKEN }
      });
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
    es.onerror = () => {
      if (dot) dot.className = "sse-dot";
      if (label) label.textContent = "重连中";
    };
  }

  function initShortcuts() {
    document.addEventListener("keydown", (ev) => {
      if (ev.repeat) return;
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
    initShortcuts();
    const reloadBtn = document.getElementById("alert-reload");
    if (reloadBtn) reloadBtn.addEventListener("click", () => { void loadState(); });
    const exportBtn = document.getElementById("export-replay");
    if (exportBtn) exportBtn.addEventListener("click", () => { void exportReplay(); });
    const compileBtn = document.getElementById("compile-gate");
    if (compileBtn) compileBtn.addEventListener("click", async () => {
      compileBtn.disabled = true;
      compileBtn.textContent = "编译中…";
      try {
        const {body} = await apiJson("/api/compile", {method: "POST"});
        if (!body.ok) throw new Error(body.error?.message || "编译失败");
        showToast("闸门已重新编译", "ok");
        await loadState();
      } catch (err) { showToast(err.message || "编译失败", "bad"); }
      finally { compileBtn.disabled = false; compileBtn.textContent = "重新编译闸门"; }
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
 * and supports Dark/Light theme and 390px mobile responsiveness.
 */
export function renderStudioHtml(options: StudioTemplateOptions = {}): string {
  const title = escapeHtml(options.title?.trim() || "数诊 DataClinic · Local Studio");
  const configJson = serializeEmbeddedJson({ sessionToken: options.sessionToken ?? "" });
  return `<!doctype html>
<html lang="zh-CN">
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
    <div class="source-info">
      <span class="source-name" id="source-file">—</span>
      <code class="mono-tag" id="source-hash">—</code>
    </div>
    <div class="topbar-right">
      <span class="pill neutral" id="top-health">健康度 —</span>
      <span class="pill neutral" id="top-pending">待裁 0</span>
      <span class="pill neutral"><i class="sse-dot" id="sse-dot"></i><span id="sse-label">连接中</span></span>
      <button type="button" class="btn" id="export-replay">导出 replay.html</button>
      <button type="button" class="btn" id="compile-gate">重新编译闸门</button>
      <button type="button" class="btn" id="theme-toggle" aria-label="切换主题">暗色</button>
    </div>
  </header>

  <div class="banner" id="alert-banner" role="alert">
    <span id="alert-text"></span>
    <button type="button" class="btn" id="alert-reload">刷新状态</button>
  </div>

  <section class="summary-strip">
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

  <main class="workspace">
    <aside class="panel queue-panel" id="case-queue" aria-label="案卷队列"></aside>
    <section class="panel detail-panel" id="detail-panel" aria-label="当前案卷证据与裁决"></section>
  </main>
</div>

<div class="toast" id="toast" role="status" aria-live="polite"></div>
<script id="dataclinic-studio-config" type="application/json">${configJson}</script>
<script id="dataclinic-studio-app">${STUDIO_APP_SCRIPT}</script>
</body>
</html>
`;
}
