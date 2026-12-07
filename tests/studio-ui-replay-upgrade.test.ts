import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import vm from "node:vm";
import type { Case } from "../src/contracts/index.js";
import { DataClinicEngine } from "../src/engine.js";
import { buildReplayPayload, renderReplayHtml } from "../src/replay/index.js";
import { renderStudioHtml } from "../src/surfaces/studio/index.js";
import { computeReplayPayloadSha256, verifyExportFile } from "../src/verify/verify-export.js";

function assertZeroExternalAndUnsafeDom(html: string, label: string): void {
  assert.doesNotMatch(html, /https?:\/\//i, `${label} must not contain http:// or https://`);
  assert.doesNotMatch(html, /<link\b[^>]*rel\s*=\s*["']?stylesheet/i, `${label} must not load external stylesheets`);
  assert.doesNotMatch(html, /<script\b[^>]*\bsrc\s*=/i, `${label} must not load external scripts`);
  assert.doesNotMatch(html, /@import\s+url\(/i, `${label} must not use @import url()`);
  assert.doesNotMatch(html, /fonts\.googleapis|cdn\.|unpkg\.com|jsdelivr/i, `${label} must not reference CDNs`);
  assert.doesNotMatch(
    html,
    /\.(?:innerHTML|outerHTML)\b|insertAdjacentHTML\s*\(|document\.write\(|\beval\s*\(|\bnew\s+Function\b/i,
    `${label} must not use innerHTML/outerHTML/insertAdjacentHTML/document.write/eval/new Function`,
  );
  const markupOnly = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");
  assert.doesNotMatch(
    markupOnly,
    /<[^>]*\son[a-z]+\s*=/i,
    `${label} must not contain inline on*= HTML event attributes`,
  );
  assert.equal(html.includes("/Users/"), false, `${label} must not contain /Users/ paths`);
}

class MiniClassList {
  private set = new Set<string>();
  constructor(private readonly owner: MiniElement) {}
  syncFromString(cls: string): void {
    this.set = new Set(cls.split(/\s+/).filter(Boolean));
  }
  toString(): string {
    return Array.from(this.set).join(" ");
  }
  add(...tokens: string[]): void {
    for (const t of tokens) if (t) this.set.add(t);
    this.owner._syncClassAttr();
  }
  remove(...tokens: string[]): void {
    for (const t of tokens) this.set.delete(t);
    this.owner._syncClassAttr();
  }
  contains(token: string): boolean {
    return this.set.has(token);
  }
}

class MiniElement {
  readonly tagName: string;
  readonly namespaceURI: string | null;
  readonly attributes = new Map<string, string>();
  readonly children: MiniElement[] = [];
  readonly style: Record<string, string> = {};
  readonly listeners = new Map<string, Array<(ev: Record<string, unknown>) => void>>();
  readonly classList: MiniClassList;
  parentNode: MiniElement | null = null;
  value = "";
  disabled = false;
  selected = false;
  focused = false;
  clicked = false;
  href = "";
  download = "";
  onFocus?: (el: MiniElement) => void;
  private _text = "";

  constructor(tagName: string, namespaceURI: string | null = null) {
    this.tagName = tagName.toUpperCase();
    this.namespaceURI = namespaceURI;
    this.classList = new MiniClassList(this);
  }

  get id(): string {
    return this.attributes.get("id") ?? "";
  }
  set id(val: string) {
    this.attributes.set("id", val);
  }

  get className(): string {
    return this.classList.toString();
  }
  set className(val: string) {
    this.classList.syncFromString(String(val ?? ""));
    this._syncClassAttr();
  }

  _syncClassAttr(): void {
    const s = this.classList.toString();
    if (s) this.attributes.set("class", s);
    else this.attributes.delete("class");
  }

  get dataset(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of this.attributes.entries()) {
      if (k.startsWith("data-")) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
        out[camel] = v;
      }
    }
    return out;
  }

  get firstChild(): MiniElement | null {
    return this.children[0] ?? null;
  }

  get textContent(): string {
    if (this.children.length === 0) return this._text;
    return this._text + this.children.map((c) => c.textContent).join("");
  }
  set textContent(val: string) {
    this._text = String(val ?? "");
    this.children.length = 0;
  }

  setAttribute(name: string, value: string): void {
    const str = String(value);
    this.attributes.set(name, str);
    if (name === "class") this.classList.syncFromString(str);
    if (name === "value") this.value = str;
    if (name === "href") this.href = str;
    if (name === "download") this.download = str;
  }

  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? this.attributes.get(name)! : null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "class") this.classList.syncFromString("");
  }

  appendChild(child: MiniElement): MiniElement {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child: MiniElement): MiniElement {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  addEventListener(type: string, fn: (ev: Record<string, unknown>) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type)!.push(fn);
  }

  dispatchEvent(type: string, extra: Record<string, unknown> = {}): void {
    const ev = {
      type,
      target: this,
      preventDefault() {},
      ...extra,
    };
    for (const fn of this.listeners.get(type) ?? []) {
      fn(ev);
    }
  }

  click(): void {
    this.clicked = true;
    this.dispatchEvent("click");
  }

  focus(): void {
    this.focused = true;
    this.onFocus?.(this);
  }

  findAll(predicate: (el: MiniElement) => boolean): MiniElement[] {
    const out: MiniElement[] = [];
    const walk = (node: MiniElement): void => {
      if (predicate(node)) out.push(node);
      for (const ch of node.children) walk(ch);
    };
    walk(this);
    return out;
  }
}

function createMiniDocumentFromHtml(html: string) {
  const htmlTagMatch = html.match(/<html\b([^>]*)>/i);
  const documentElement = new MiniElement("html");
  if (htmlTagMatch) {
    for (const m of htmlTagMatch[1].matchAll(/([a-zA-Z0-9:-]+)="([^"]*)"/g)) {
      documentElement.setAttribute(m[1], m[2]);
    }
  }

  const body = new MiniElement("body");
  const byId = new Map<string, MiniElement>();
  const docListeners = new Map<string, Array<(ev: Record<string, unknown>) => void>>();
  const document: {
    readyState: string;
    documentElement: MiniElement;
    body: MiniElement;
    activeElement: MiniElement | null;
    getElementById: (id: string) => MiniElement | null;
    createElement: (tag: string) => MiniElement;
    createElementNS: (ns: string, tag: string) => MiniElement;
    createTextNode: (text: string) => MiniElement;
    addEventListener: (type: string, fn: (ev: Record<string, unknown>) => void) => void;
  } = {
    readyState: "complete",
    documentElement,
    body,
    activeElement: null,
    getElementById(id: string): MiniElement | null {
      if (byId.has(id)) return byId.get(id)!;
      const dynamic = body.findAll((n) => n.id === id)[0];
      return dynamic ?? null;
    },
    createElement(tag: string): MiniElement {
      const node = new MiniElement(tag);
      node.onFocus = (el) => {
        document.activeElement = el;
      };
      return node;
    },
    createElementNS(ns: string, tag: string): MiniElement {
      const node = new MiniElement(tag, ns);
      node.onFocus = (el) => {
        document.activeElement = el;
      };
      return node;
    },
    createTextNode(text: string): MiniElement {
      const t = new MiniElement("#text");
      t.textContent = text;
      return t;
    },
    addEventListener(type: string, fn: (ev: Record<string, unknown>) => void): void {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type)!.push(fn);
    },
  };

  // Parse all elements with id="..." in body/scripts so getElementById finds every static control
  const tagRe = /<([a-zA-Z][a-zA-Z0-9]*)\b([^>]*\bid="([^"]+)"[^>]*)>/g;
  for (const m of html.matchAll(tagRe)) {
    const tag = m[1];
    const attrsStr = m[2];
    const id = m[3];
    const elem = new MiniElement(tag);
    elem.onFocus = (el) => {
      document.activeElement = el;
    };
    for (const a of attrsStr.matchAll(/([a-zA-Z0-9:-]+)="([^"]*)"/g)) {
      elem.setAttribute(a[1], a[2]);
    }
    if (tag.toLowerCase() === "script") {
      const escapedId = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const contentMatch = html.match(
        new RegExp(`<script\\b[^>]*\\bid="${escapedId}"[^>]*>([\\s\\S]*?)<\\/script>`),
      );
      if (contentMatch) elem.textContent = contentMatch[1];
    }
    byId.set(id, elem);
    body.appendChild(elem);
  }

  const dispatchDocEvent = (type: string, ev: Record<string, unknown>): void => {
    for (const fn of docListeners.get(type) ?? []) {
      fn({ preventDefault() {}, ...ev });
    }
  };

  return { documentElement, body, byId, docListeners, document, dispatchDocEvent };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
}

async function makeSampleReplayPayload() {
  const engine = new DataClinicEngine({
    handlers: {
      decide: () => ({ caseVersion: "sha256:" + "a".repeat(64), status: "APPROVED" }),
      distill: () => ({ ruleId: "rule-up-1" }),
      backtest: () => ({ passed: 3, failed: 0, contradictions: 0 }),
    },
  });
  const sourceSha = "c".repeat(64);
  await engine.execute(
    {
      type: "decide",
      caseId: "case-u1",
      sourceSha256: sourceSha,
      caseVersion: "sha256:" + "1".repeat(64),
      to: "APPROVED",
    },
    "human-operator",
  );
  await engine.execute({ type: "distill", caseId: "case-u1", reason: "保留合法业务值" }, "human-operator");
  await engine.execute({ type: "backtest", ruleId: "rule-up-1" }, "human-operator");

  const cases: Case[] = [
    {
      caseId: "case-u1",
      sourceSha256: sourceSha,
      status: "APPROVED",
      findingId: "nonai-float-drift-数量",
      updatedAt: "2026-12-06T09:00:00.000Z",
      evidence: [{ 编号: "R001", 数量: "10.0" }],
      uiHints: { title: "整型小数漂移修复" },
    },
  ];

  return buildReplayPayload({
    cases,
    auditEntries: engine.auditEntries,
    conservation: { raw: 50, clean: 46, quarantined: 3, deduplicated: 1 },
    excludedColumns: ["联系电话", "身份证号"],
    meteringSummary: { total_queries: 5, rows_returned: 20, tokens_saved: 6100 },
  });
}

describe("Studio UI & Offline Replay Wave 2-B Upgrade", () => {
  it("highlights only visible differences within each duplicate-key conflict", () => {
    const html = renderStudioHtml({ sessionToken: "tok-test" });
    const code = html.match(/function conflictComparison\([\s\S]*?\n  \}/)?.[0];
    assert.ok(code);
    const compare = vm.runInNewContext("(" + code + ")") as (
      finding: unknown, rows: Array<Record<string, unknown>>,
    ) => { all: Set<string>; forRow: (row: Record<string, unknown>) => Set<string> } | null;
    const rows = [
      { _row_id: 1, id: "A", capacity: "120", status: "open", secret: "[已脱敏]" },
      { _row_id: 2, id: "A", capacity: "180", status: "open", secret: "可见" },
      { _row_id: 3, id: "B", capacity: "20", status: "open" },
      { _row_id: 4, id: "B", capacity: "20", status: "closed" },
      { _row_id: 5, id: "***", capacity: "1" },
      { _row_id: 6, id: "***", capacity: "2" },
      { _row_id: 7, id: "C", capacity: "99" },
    ];
    const result = compare({ findingId: "nonai-dup-pk-id", columns: ["id"] }, rows)!;
    assert.deepEqual(Array.from(result.forRow(rows[0])), ["capacity"]);
    assert.deepEqual(Array.from(result.forRow(rows[2])), ["status"]);
    assert.deepEqual(Array.from(result.forRow(rows[4])), []);
    assert.deepEqual(Array.from(result.forRow(rows[6])), []);
    assert.deepEqual(Array.from(result.all).sort(), ["capacity", "status"]);
    assert.equal(compare({ findingId: "other", columns: ["id"] }, rows), null);
  });

  it("enforces zero external URLs, zero innerHTML/document.write, zero /Users/, strict CSP, and preserved invariants", () => {
    const studioHtml = renderStudioHtml({ sessionToken: "tok-upgrade-test" });
    assertZeroExternalAndUnsafeDom(studioHtml, "Studio HTML");
    assert.ok(studioHtml.includes('<html lang="zh-CN" data-theme="light" data-presenter="off">'));
    assert.ok(studioHtml.includes("default-src 'none'"));
    assert.ok(studioHtml.includes('id="presenter-toggle"'));
    assert.ok(studioHtml.includes('id="active-sheet-select"'));
    assert.ok(studioHtml.includes("待人工裁决"));
    assert.ok(studioHtml.includes("已处理（自动通过 / 已裁决）"));
    assert.ok(studioHtml.includes("查看出域 JSON"));
    assert.ok(studioHtml.includes("复制当前格式配置"));
    assert.ok(studioHtml.includes('id="mcp-format-select"'));
    assert.ok(studioHtml.includes("Cherry Studio"));
    assert.ok(studioHtml.includes("Claude / Cursor / Windsurf"));
    assert.ok(studioHtml.includes("Codex · TOML"));
    assert.ok(studioHtml.includes("VS Code · servers"));
    assert.ok(studioHtml.includes('apiJson("/api/mcp-config?format=ready")'));
    assert.ok(studioHtml.includes("配置仍含占位符，已阻止复制"));
    assert.ok(studioHtml.includes("MCP 由 AI 客户端独立拉起和关闭"));
    assert.ok(studioHtml.includes("MCP 由 AI 客户端拉起和关闭"));
    assert.equal(
      studioHtml.includes('class="code-pre" id="mcp-preview-code">{"mcpServers"'),
      false,
      "primary MCP preview must never start with a sanitized placeholder config",
    );
    assert.ok(studioHtml.includes("一键验真"));
    assert.ok(studioHtml.includes("导出离线校验 Replay"));
    assert.equal(studioHtml.includes("导出签名 Replay"), false, "must not claim asymmetric signature on SHA-256 integrity replay");
    assert.doesNotMatch(studioHtml, /transition\s*:\s*all\b/i, "CSS must not use transition: all");
    assert.ok(studioHtml.includes("prefers-reduced-motion: reduce"));

    // Verify DeepSeek-V4.1-Flash-1017 model preset datalist, desktop card alignment, and 3-step workflow UI
    assert.ok(studioHtml.includes('list="settings-model-presets"'));
    assert.ok(studioHtml.includes('id="settings-model-presets"'));
    assert.ok(studioHtml.includes('value="deepseek-flash"'));
    assert.ok(studioHtml.includes('value="deepseek-ai/DeepSeek-V4.1-Flash-1017"'));
    assert.match(studioHtml, /\.launcher-deck\s*\{[^}]*align-items:\s*stretch;/s);
    assert.match(studioHtml, /\.app\s*\{[^}]*height:\s*100vh;[^}]*overflow:\s*hidden;/s);
    assert.match(studioHtml, /\.queue-panel\s*\{[^}]*overflow-y:\s*auto;/s);
    assert.match(studioHtml, /\.detail-panel\s*\{[^}]*overflow:\s*hidden;/s);
    assert.match(studioHtml, /\.detail-quick-card\s*>\s*\.table-wrap\s*\{[^}]*overflow:\s*auto;/s);
    assert.match(studioHtml, /\.actions-bar\s*\{[^}]*grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(148px,\s*1fr\)\);/s);
    assert.match(studioHtml, /\.decision-btn\s*\{[^}]*min-height:\s*40px;[^}]*white-space:\s*nowrap;/s);
    assert.match(studioHtml, /\.detail-footer\s*\{[^}]*container-type:\s*inline-size;/s);
    assert.match(studioHtml, /@container\s*\(max-width:\s*780px\)\s*\{[\s\S]*?\.decision-btn-reject\s*\{\s*grid-column:\s*1\s*\/\s*-1;/);
    assert.match(studioHtml, /\.rule-preview\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/s);
    assert.match(studioHtml, /\.rule-preview-detail-body\s*\{[^}]*max-height:\s*min\(25vh,\s*250px\);[^}]*overflow-x:\s*hidden;[^}]*overflow-y:\s*auto;/s);
    assert.match(studioHtml, /\.diff-box\s*\{[^}]*min-width:\s*0;[^}]*overflow-x:\s*hidden;[^}]*white-space:\s*pre-wrap;/s);
    assert.match(studioHtml, /\.decision-btn-reject\s*\{\s*grid-column:\s*1\s*\/\s*-1;/s);
    assert.ok(studioHtml.includes('id: "reject-and-distill-case-btn"'));
    assert.ok(studioHtml.includes("回测证据与规则 JSON · "));
    assert.match(studioHtml, /\.detail-normal-card\s*\{[^}]*min-height:\s*min\(220px,\s*32vh\);[^}]*max-height:\s*min\(46vh,\s*380px\);/s);
    assert.match(studioHtml, /\.detail-panel\.normal-compare-mode\s+\.detail-footer\s*\{[^}]*display:\s*none;/s);
    assert.match(studioHtml, /\.detail-panel\.normal-compare-mode\s+\.detail-normal-card\s*\{[^}]*flex:\s*1\s+1\s+0;[^}]*max-height:\s*none;/s);
    assert.match(studioHtml, /#detail-pane-evidence\s*\{[^}]*overflow-y:\s*auto;/s);
    assert.ok(studioHtml.includes("支持多表联合 · 最多 11 张"));
    assert.equal(studioHtml.includes("本次体检将完成"), false, "Launcher must not reserve space for the redundant process explanation");
    assert.match(studioHtml, /\.launcher-recent-source-section \.recent-list\s*\{[^}]*max-height:\s*clamp\(132px, 22vh, 184px\);/s);
    assert.match(studioHtml, /\.launcher-staged-list\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);[^}]*max-height:\s*116px;[^}]*overflow-y:\s*auto;/s);
    assert.match(studioHtml, /\.launcher-col \.dropzone\.has-files\s*\{[^}]*min-height:\s*54px;/s);
    assert.ok(studioHtml.includes('id: "launcher-staged-section"'));
    assert.ok(studioHtml.includes('id="gp-debug-btn"'));
    const latestLogoBase64 = fs.readFileSync(path.resolve("docs/showcase/media/logo-512-gallery.png")).toString("base64");
    assert.ok(studioHtml.includes(`data:image/png;base64,${latestLogoBase64}`), "Studio header and favicon must embed the latest gallery logo");
    assert.ok(studioHtml.includes("查看诊断 →"));
    assert.equal(studioHtml.includes("束口"), false, "Settings UI must not contain '束口' typo");
    assert.equal(studioHtml.includes("换主表"), false, "Multi-table upload must treat all tables equally");
    assert.ok(studioHtml.includes('id="tab-btn-overview" role="tab" aria-selected="true"'));
    assert.ok(studioHtml.includes('id="back-home-btn"'));
    assert.ok(studioHtml.includes('id="overview-pane-preview"'));
    assert.ok(studioHtml.includes('id="delivery-subnav"'));
    assert.ok(studioHtml.includes('id="recheck-modal"'));
    assert.ok(studioHtml.includes('id="toggle-recheck-modal-btn"'));
    assert.equal(studioHtml.includes('id="switcher-modal"'), false);
    assert.equal(studioHtml.includes('id="tab-btn-stage"'), false);
    assert.equal(studioHtml.includes("现场主舞台"), false);
    assert.equal(studioHtml.includes("自动演示"), false);
    assert.match(studioHtml, /<details class="tool-fold" id="ner-tool-fold">/);
    assert.match(studioHtml, /<details class="tool-fold" id="tamper-tool-fold">/);

    // Verify all 5 regex-extracted helpers exist with exact 2-space closing brace
    assert.ok(studioHtml.match(/function selectConflictSampleColumns\([\s\S]*?\n  \}/));
    assert.ok(studioHtml.match(/function applyLauncherPathInput\([\s\S]*?\n  \}/));
    assert.ok(studioHtml.match(/function applyLauncherUploadStart\([\s\S]*?\n  \}/));
    assert.ok(studioHtml.match(/function resolveLauncherOpenMode\([\s\S]*?\n  \}/));
    assert.ok(studioHtml.match(/async function switchActiveSheet\([\s\S]*?\n  \}/));

    // Verify embedded Studio JS parses cleanly with zero syntax errors
    const appMatch = studioHtml.match(/<script id="dataclinic-studio-app">([\s\S]*?)<\/script>/);
    assert.ok(appMatch);
    assert.doesNotThrow(() => new Function(appMatch[1]));

    // Verify source template files themselves contain zero .innerHTML / document.write(
    const studioSrc = fs.readFileSync(path.resolve("src/surfaces/studio/template.ts"), "utf8");
    const replaySrc = fs.readFileSync(path.resolve("src/replay/template.ts"), "utf8");
    assert.doesNotMatch(studioSrc, /\.innerHTML\b|document\.write\(/i);
    assert.doesNotMatch(replaySrc, /\.innerHTML\b|document\.write\(/i);
  });

  it("executes Studio 3-tab flows: SVG Health Gauge, NER sandbox, J/K shortcuts, rule archive, batch recheck, 409 compile modal, Fuse Arena, tamper drill, and authed Blob downloads", async () => {
    const token = "deadbeef".repeat(8);
    const studioHtml = renderStudioHtml({ sessionToken: token });
    const appMatch = studioHtml.match(/<script id="dataclinic-studio-app">([\s\S]*?)<\/script>/);
    assert.ok(appMatch);

    const dom = createMiniDocumentFromHtml(studioHtml);
    const fetchCalls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
    const createdBlobs: Array<{ parts: unknown[]; type?: string; blobUrl: string }> = [];
    const revokedBlobUrls: string[] = [];
    const downloads: Array<{ href: string; download: string }> = [];
    let compileCallCount = 0;

    const sampleState = {
      hasSession: true,
      sessionId: "sess-w2b-1",
      runId: "run-w2b-1",
      sourceFile: "parking_demo.csv",
      sourceFormat: "csv",
      sheetName: "Sheet1",
      availableSheets: ["Sheet1", "Sheet2"],
      distillMode: "offline",
      sourceSha256: "e".repeat(64),
      sourceDrift: false,
      privacyMode: "offline",
      includeCanary: false,
      gateAvailable: true,
      nerStatus: { available: true, modelDirPresent: true, engine: "onnx-local" },
      healthIndex: {
        score: 72.5,
        grade: "C",
        afterEstimate: { score: 93.0, grade: "A" },
        dimensions: [
          { key: "metadata_alignment", label: "元数据对齐", score: 88 },
          { key: "schema_completeness", label: "模式完整性", score: 64 },
          { key: "format_consistency", label: "格式一致性", score: 70 },
          { key: "topology_integrity", label: "拓扑与约束", score: 68 },
        ],
        complianceNotice: "本指标为本地确定性数据健康度指数（data_health_index），非持牌机构官方测评结论。",
      },
      conservation: { raw: 100, clean: 90, quarantined: 8, deduplicated: 2 },
      excludedColumns: ["联系电话", "身份证号"],
      cases: [
        {
          caseId: "case-pending-1",
          sourceSha256: "e".repeat(64),
          status: "AWAITING_HUMAN",
          findingId: "nonai-sentinel-备注",
          title: "备注列伪空值待裁",
          affectedCount: 12,
          columns: ["备注"],
          caseVersion: "sha256:" + "1".repeat(64),
          allowedTransitions: ["APPROVED", "QUARANTINED", "REJECTED"],
          columnProfile: { name: "备注", inferredType: "string", nullCount: 2, emptyCount: 1, distinctCount: 6, topValues: [{ value: "无", count: 12 }] },
          trialDiffs: [{ rowId: "P001", column: "备注", before: "无", after: "NULL" }],
        },
        {
          caseId: "case-auto-2",
          sourceSha256: "e".repeat(64),
          status: "AUTO_APPROVED",
          findingId: "nonai-float-drift-泊位数",
          title: "泊位数 .0 漂移自动归一",
          affectedCount: 5,
          columns: ["泊位数"],
          caseVersion: "sha256:" + "2".repeat(64),
          allowedTransitions: ["REJECTED", "COMPILED"],
          columnProfile: { name: "泊位数", inferredType: "integer", nullCount: 0, emptyCount: 0, distinctCount: 30, topValues: [{ value: "100", count: 4 }] },
        },
      ],
      rules: [
        {
          id: "rule-canary-1",
          type: "sentinel_override",
          stage: "canary",
          column: "备注",
          sourceCaseId: "case-pending-1",
          rationale: "保留「无」",
          enabled: true,
        },
      ],
      backtests: {},
      probePresets: [],
    };

    const mockFetch = async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = init?.headers ?? {};
      fetchCalls.push({ url, method, headers, body: init?.body });

      const jsonRes = (status: number, data: unknown) => ({
        ok: status >= 200 && status < 300,
        status,
        async json() {
          return data;
        },
        async text() {
          return JSON.stringify(data);
        },
        async blob() {
          return { size: 16, type: "application/octet-stream" };
        },
      });

      if (url === "/api/state") return jsonRes(200, sampleState);
      if (url === "/api/demo-presets") {
        return jsonRes(200, {
          ok: true,
          data: {
            datasets: [{ id: "parking", label: "杭州停车场示例", description: "含伪空值与冲突", path: "examples/sample-data/demo.csv" }],
            sqlProbes: [
              { id: "safe", category: "safe", kind: "allow", label: "安全聚合 (放行)", sql: "SELECT COUNT(*) AS cnt FROM clean_verified_view" },
              { id: "pii", category: "pii", kind: "deny", label: "查敏感列 (拦截)", sql: "SELECT 联系电话 FROM clean_verified_view LIMIT 5" },
              { id: "raw_or_mix", category: "raw_or_mix", kind: "deny", label: "直查原始表 (拦截)", sql: "SELECT * FROM raw_immutable_snapshot LIMIT 5" },
              { id: "dml", category: "dml", kind: "deny", label: "写操作攻击 (拦截)", sql: "DROP TABLE raw_immutable_snapshot" },
            ],
          },
        });
      }
      if (url.startsWith("/api/cases/") && url.endsWith("/evidence")) {
        return jsonRes(200, {
          ok: true,
          data: {
            view: {
              ...sampleState.cases[0],
              conflictSamples: [{ _row_id: 1, 编号: "P001", 备注: "无" }],
            },
          },
        });
      }
      if (url === "/api/verify") {
        return jsonRes(200, {
          ok: true,
          valid: true,
          nodes: [{ seq: 1, command: "compile", ok: true, shortHash: "abcdef123456" }],
          gate: {
            available: true,
            ok: true,
            allChecksPassed: true,
            checks: [
              { name: "hash_chain", label: "哈希链连续性", status: "pass", passed: true },
              { name: "metadata", label: "闸门元数据", status: "pass", passed: true },
              { name: "conservation", label: "行守恒等式", status: "pass", passed: true },
              { name: "content_hash", label: "三表内容哈希", status: "pass", passed: true },
              { name: "view_strip", label: "敏感列视图剥离", status: "pass", passed: true },
              { name: "receipt", label: "编译凭单对齐", status: "pass", passed: true },
            ],
          },
        });
      }
      if (url === "/api/outbound") {
        return jsonRes(200, {
          ok: true,
          mode: "offline",
          totalBytes: 0,
          files: [],
        });
      }
      if (url === "/api/privacy/ner-sandbox") {
        return jsonRes(200, {
          ok: true,
          data: {
            maskedText: "联系人{{NAME_abcd2345}}，手机{{PHONE_efgh6723}}",
            engine: "onnx-local",
            latencyMs: 4.2,
            entities: [
              { kind: "NAME", detector: "astrlink-onnx", placeholder: "{{NAME_abcd2345}}" },
              { kind: "PHONE", detector: "value-rules", placeholder: "{{PHONE_efgh6723}}" },
            ],
          },
        });
      }
      if (url === "/api/rules/rule-canary-1/archive") {
        return jsonRes(200, { ok: true, data: { id: "rule-canary-1", stage: "archived" } });
      }
      if (url === "/api/batch-recheck") {
        return jsonRes(200, {
          ok: true,
          data: {
            results: [
              { label: "parking_demo.csv", score: 72.5, grade: "C", findingCount: 2, status: "warn" },
              { sheetName: "Sheet2", score: 94.0, grade: "A", findingCount: 0, status: "pass" },
              { label: "corrupt_sheet.csv", score: 20.0, grade: "D", findingCount: 9, status: "fail" },
            ],
          },
        });
      }
      if (url === "/api/compile") {
        compileCallCount += 1;
        const parsed = init?.body ? (JSON.parse(init.body) as { allowPending?: boolean }) : {};
        if (!parsed.allowPending) {
          return jsonRes(409, {
            ok: false,
            error: {
              code: "PENDING_CASES_BLOCK",
              message: "Pending cases remain",
              pendingCount: 1,
              pendingCaseIds: ["case-pending-1"],
            },
          });
        }
        return jsonRes(200, { ok: true, conservation: sampleState.conservation });
      }
      if (url === "/api/probe-query") {
        const parsed = init?.body ? (JSON.parse(init.body) as { sql?: string }) : {};
        if (String(parsed.sql).includes("clean_verified_view") && !String(parsed.sql).includes("联系电话")) {
          return jsonRes(200, {
            ok: true,
            columns: ["cnt"],
            rows: [{ cnt: 90 }],
            returned_rows: 1,
            truncated: false,
            metering_receipt: { rows_scanned: 90, rows_returned: 1, latency_ms: 1.8, estimated_raw_tokens_saved: 2400 },
          });
        }
        return jsonRes(400, {
          ok: false,
          error: { code: "QUERY_REJECTED", stage: "ast-whitelist", message: "Forbidden table or column" },
        });
      }
      if (url === "/api/tamper-drill") {
        return jsonRes(200, {
          ok: true,
          data: {
            intactBefore: true,
            tamperedDetected: true,
            originalHeadHash: "a".repeat(64),
            errorCode: "CONTENT_HASH_MISMATCH",
            errorMessage: "Blocked tampered copy",
            steps: [
              { name: "洁净副本验真", status: "pass", detail: "6/6 PASS" },
              { name: "隔离沙箱注入篡改", status: "pass", detail: "Mutated 1 cell in isolated copy" },
              { name: "篡改检出阻断", status: "blocked", detail: "Hash mismatch", errorCode: "CONTENT_HASH_MISMATCH" },
            ],
          },
        });
      }
      if (url === "/api/export-delivery") {
        const parsed = init?.body ? (JSON.parse(init.body) as { format?: string }) : {};
        const allFiles = [
          { kind: "xlsx", fileName: "parking_clean.xlsx", sizeBytes: 4096, downloadUrl: "/api/delivery/files/parking_clean.xlsx" },
          { kind: "csv", fileName: "parking_clean.csv", sizeBytes: 1024, downloadUrl: "/api/delivery/files/parking_clean.csv" },
          { kind: "replay", fileName: "parking_replay.html", sizeBytes: 8192, downloadUrl: "/api/delivery/files/parking_replay.html" },
        ];
        const files = parsed.format === "all" ? allFiles : allFiles.filter((f) => f.kind === parsed.format);
        return jsonRes(200, { ok: true, data: { files } });
      }
      if (url.startsWith("/api/delivery/files/")) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {};
          },
          async text() {
            return "artifact-bytes";
          },
          async blob() {
            return { size: 10, type: "application/octet-stream" };
          },
        };
      }
      if (url === "/api/export-replay") {
        return {
          ok: true,
          status: 200,
          async json() {
            return {};
          },
          async text() {
            return "<!doctype html><html><body>replay</body></html>";
          },
          async blob() {
            return { size: 48, type: "text/html" };
          },
        };
      }
      return jsonRes(404, { ok: false, error: { code: "NOT_FOUND", message: "Not found" } });
    };

    // Intercept temporary <a> download clicks
    const origAppend = dom.body.appendChild.bind(dom.body);
    dom.body.appendChild = (child: MiniElement): MiniElement => {
      const origClick = child.click.bind(child);
      child.click = () => {
        origClick();
        if (child.tagName === "A") {
          downloads.push({ href: child.href, download: child.download });
        }
      };
      return origAppend(child);
    };

    const storage = new Map<string, string>();
    const sandbox: Record<string, unknown> = {
      document: dom.document,
      fetch: mockFetch,
      Blob: class MockBlob {
        constructor(public parts: unknown[], public options?: { type?: string }) {}
      },
      URL: {
        createObjectURL(blob: { parts?: unknown[]; type?: string; options?: { type?: string } }) {
          const blobUrl = `blob:mock-${createdBlobs.length + 1}`;
          createdBlobs.push({ parts: blob.parts ?? [], type: blob.type ?? blob.options?.type, blobUrl });
          return blobUrl;
        },
        revokeObjectURL(url: string) {
          revokedBlobUrls.push(url);
        },
      },
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storage.set(k, v);
        },
      },
      setTimeout: (fn: () => void) => {
        fn();
        return 1;
      },
      clearTimeout: () => {},
      encodeURIComponent,
      JSON,
      Array,
      Object,
      Map,
      Set,
      Number,
      String,
      Boolean,
      Math,
      Date,
      Error,
      Promise,
    };
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;

    vm.runInNewContext(appMatch[1], sandbox, { filename: "dataclinic-studio-app.js" });
    await flushMicrotasks();

    // 1. Dark theme & Presenter mode toggles
    assert.equal(dom.documentElement.getAttribute("data-theme"), "light");
    dom.byId.get("theme-toggle")!.click();
    assert.equal(dom.documentElement.getAttribute("data-theme"), "dark");
    assert.equal(dom.byId.get("theme-toggle")!.textContent, "亮色");
    dom.byId.get("theme-toggle")!.click();
    assert.equal(dom.documentElement.getAttribute("data-theme"), "light");

    assert.equal(dom.documentElement.getAttribute("data-presenter"), "off");
    dom.byId.get("presenter-toggle")!.click();
    assert.equal(dom.documentElement.getAttribute("data-presenter"), "on");
    assert.equal(dom.byId.get("presenter-toggle")!.getAttribute("aria-pressed"), "true");

    // 2. Tab 1: SVG Data Health Index Gauge + afterEstimate + lift + 4 dimensions + compliance notice
    const gaugeSvgs = dom.byId.get("health-gauge-wrap")!.findAll((n) => n.tagName === "SVG");
    assert.equal(gaugeSvgs.length, 1);
    assert.equal(gaugeSvgs[0].namespaceURI, "ht" + "tp:" + "//www.w3.org/2000/svg");
    assert.ok(dom.byId.get("health-after-meta")!.textContent.includes("93.0"));
    assert.ok(dom.byId.get("health-after-meta")!.textContent.includes("+20.5"));
    const dimsText = dom.byId.get("health-dims")!.textContent;
    for (const dim of ["元数据对齐", "模式完整性", "格式一致性", "拓扑与约束"]) {
      assert.ok(dimsText.includes(dim), `Missing health dimension: ${dim}`);
    }
    assert.ok(dom.byId.get("health-compliance-notice")!.textContent.includes("data_health_index"));

    // 3. Tab 1: nerStatus badge + Outbound inspector + Local NER privacy sandbox
    assert.equal(dom.byId.get("ner-status-pill")!.textContent, "ONNX 本地模型就绪");
    assert.ok(dom.byId.get("ner-status-pill")!.classList.contains("ok"));

    dom.byId.get("toggle-outbound")!.click();
    await flushMicrotasks();
    assert.ok(dom.byId.get("outbound-drawer")!.textContent.includes("0 字节出域"));

    dom.byId.get("ner-sandbox-sample")!.click();
    assert.ok(dom.byId.get("ner-sandbox-input")!.value.includes("110105199001011232"));
    dom.byId.get("ner-sandbox-run")!.click();
    await flushMicrotasks();
    const nerCall = fetchCalls.find((c) => c.url === "/api/privacy/ner-sandbox");
    assert.ok(nerCall);
    assert.equal(nerCall.headers["X-Studio-Token"], token);
    const nerText = dom.byId.get("ner-sandbox-result")!.textContent;
    assert.ok(nerText.includes("{{NAME_abcd2345}}"));
    assert.ok(nerText.includes("ONNX 本地模型"));
    assert.ok(nerText.includes("4.2 ms"));

    // 4. 3-tab switching -> Tab 2 Review & Rules
    dom.byId.get("tab-btn-review")!.click();
    assert.equal(dom.byId.get("tab-btn-review")!.getAttribute("aria-selected"), "true");
    assert.equal(dom.byId.get("tab-panel-review")!.classList.contains("hidden"), false);
    assert.equal(dom.byId.get("tab-panel-overview")!.classList.contains("hidden"), true);

    // J/K shortcuts switch cases, but ignore keystrokes inside INPUT/TEXTAREA
    const queueBefore = dom.byId.get("case-queue")!.findAll((n) => n.classList.contains("active"));
    assert.equal(queueBefore[0]?.getAttribute("data-case-id"), "case-pending-1");

    dom.dispatchDocEvent("keydown", { key: "j", target: { tagName: "INPUT" } });
    assert.equal(
      dom.byId.get("case-queue")!.findAll((n) => n.classList.contains("active"))[0]?.getAttribute("data-case-id"),
      "case-pending-1",
      "J shortcut must be ignored when focus is inside INPUT",
    );

    dom.dispatchDocEvent("keydown", { key: "j", target: { tagName: "BODY" } });
    await flushMicrotasks();
    assert.equal(
      dom.byId.get("case-queue")!.findAll((n) => n.classList.contains("active"))[0]?.getAttribute("data-case-id"),
      "case-auto-2",
    );

    dom.dispatchDocEvent("keydown", { key: "k", target: { tagName: "BODY" } });
    await flushMicrotasks();
    assert.equal(
      dom.byId.get("case-queue")!.findAll((n) => n.classList.contains("active"))[0]?.getAttribute("data-case-id"),
      "case-pending-1",
    );

    // Filter queue to pending only -> hides auto-approved case
    dom.byId.get("filter-btn-pending")!.click();
    assert.equal(dom.byId.get("case-queue")!.findAll((n) => n.classList.contains("queue-item")).length, 1);
    dom.byId.get("filter-btn-all")!.click();

    // Rule Flywheel drawer & archive action
    dom.byId.get("toggle-rules-drawer")!.click();
    assert.equal(dom.byId.get("rules-drawer")!.classList.contains("hidden"), false);
    const archiveBtn = dom.byId.get("rules-drawer-list")!.findAll((n) => n.getAttribute("data-action") === "archive-rule")[0];
    assert.ok(archiveBtn, "Archive rule button must be rendered for active rules");
    archiveBtn.click();
    await flushMicrotasks();
    assert.ok(fetchCalls.some((c) => c.url === "/api/rules/rule-canary-1/archive" && c.method === "POST"));

    // Batch recheck (CSV label + fail red pill + warn amber + pass emerald)
    dom.byId.get("batch-recheck-btn")!.click();
    await flushMicrotasks();
    const batchBox = dom.byId.get("batch-recheck-result")!;
    const batchText = batchBox.textContent;
    assert.ok(batchText.includes("parking_demo.csv") && batchText.includes("Sheet2") && batchText.includes("corrupt_sheet.csv"));
    const batchPills = batchBox.findAll((n) => n.classList.contains("pill"));
    assert.ok(batchPills.some((p) => p.textContent === "fail" && p.classList.contains("bad")), "fail status must render red bad pill");
    assert.ok(batchPills.some((p) => p.textContent === "warn" && p.classList.contains("warn")), "warn status must render amber pill");
    assert.ok(batchPills.some((p) => p.textContent === "pass" && p.classList.contains("ok")), "pass status must render emerald pill");

    // Compile Gate: HTTP 409 PENDING_CASES_BLOCK opens confirmation modal, proceed sends allowPending:true
    dom.byId.get("compile-gate")!.click();
    await flushMicrotasks();
    assert.equal(compileCallCount, 1);
    assert.ok(dom.byId.get("compile-confirm-modal")!.classList.contains("show"));
    assert.ok(dom.byId.get("compile-confirm-ids")!.textContent.includes("case-pending-1"));

    dom.byId.get("compile-confirm-proceed")!.click();
    await flushMicrotasks();
    assert.equal(compileCallCount, 2);
    const retryCompile = fetchCalls.filter((c) => c.url === "/api/compile")[1];
    assert.deepEqual(JSON.parse(retryCompile.body || "{}"), { allowPending: true });
    assert.equal(dom.byId.get("compile-confirm-modal")!.classList.contains("show"), false);
    assert.equal(dom.byId.get("tab-btn-delivery")!.getAttribute("aria-selected"), "true");
    assert.equal(dom.byId.get("tab-panel-delivery")!.classList.contains("hidden"), false);

    // 5. Tab 3: AI Fuse Arena (4 probes), Tamper Drill, Verify 6-check table, and secure Blob downloads
    dom.byId.get("tab-btn-delivery")!.click();
    assert.equal(dom.byId.get("tab-panel-delivery")!.classList.contains("hidden"), false);
    const probeBtns = dom.byId.get("probe-presets")!.findAll((n) => n.tagName === "BUTTON");
    assert.equal(probeBtns.length, 4);

    // Safe probe -> PASS + metering receipt
    probeBtns[0].click();
    await flushMicrotasks();
    const safeOut = dom.byId.get("probe-result")!.textContent;
    assert.ok(safeOut.includes("PASS"));
    assert.ok(safeOut.includes("rows_scanned: 90"));
    assert.ok(safeOut.includes("rows_returned: 1"));
    assert.ok(safeOut.includes("1.8 ms"));

    // Blocked probe -> BLOCKED
    probeBtns[1].click();
    await flushMicrotasks();
    assert.ok(dom.byId.get("probe-result")!.textContent.includes("BLOCKED"));
    assert.ok(dom.byId.get("probe-result")!.textContent.includes("QUERY_REJECTED"));

    // Tamper Drill 3-step W2-A contract sequence
    dom.byId.get("tamper-drill-btn")!.click();
    await flushMicrotasks();
    const drillBox = dom.byId.get("tamper-drill-result")!;
    const drillBanner = drillBox.findAll((n) => n.getAttribute("data-drill-result") !== null)[0];
    assert.equal(drillBanner?.getAttribute("data-drill-result"), "pass");
    const drillText = drillBox.textContent;
    assert.ok(drillText.includes("PASS"));
    assert.ok(drillText.includes("已拦截"));
    assert.ok(drillText.includes("CONTENT_HASH_MISMATCH"));

    // 6-check verification table
    dom.byId.get("run-verify")!.click();
    await flushMicrotasks();
    const verifyRows = dom.byId.get("verify-checks")!.findAll((n) => n.tagName === "TR");
    assert.equal(verifyRows.length, 7, "1 header row + 6 verification check rows");

    // Delivery Pack: xlsx, csv, and "完整交付包" (`format: "all"`) using W2-A `fileName` & authed Blob downloads (NO ?token=!)
    const xlsxButton = dom.byId.get("export-delivery-xlsx")!;
    xlsxButton.click();
    assert.equal(xlsxButton.disabled, true, "export button must disable immediately while the file is generated");
    assert.equal(xlsxButton.textContent, "正在生成…");
    await flushMicrotasks();
    assert.equal(xlsxButton.disabled, false);
    assert.equal(xlsxButton.textContent, "XLSX");
    dom.byId.get("export-delivery-csv")!.click();
    await flushMicrotasks();
    dom.byId.get("export-delivery-bundle")!.click();
    await flushMicrotasks();

    const exportPosts = fetchCalls.filter((c) => c.url === "/api/export-delivery").map((c) => JSON.parse(c.body ?? "{}").format);
    assert.deepEqual(exportPosts, ["xlsx", "csv", "all"]);
    for (const expectedFile of ["parking_clean.xlsx", "parking_clean.csv", "parking_replay.html"]) {
      const dlFetch = fetchCalls.find((c) => c.url === `/api/delivery/files/${expectedFile}`);
      assert.ok(dlFetch, `must fetch artifact via downloadUrl for ${expectedFile}`);
      assert.equal(dlFetch.headers["X-Studio-Token"], token);
      assert.equal(dlFetch.url.includes("token="), false, "download URL must NEVER include ?token=");
      assert.ok(downloads.some((d) => d.download === expectedFile && d.href.startsWith("blob:")), `must trigger download with real fileName ${expectedFile}`);
    }
    assert.ok(revokedBlobUrls.length >= 3);

    // Standalone offline replay export via fetch + X-Studio-Token header -> Blob
    dom.byId.get("export-replay")!.click();
    await flushMicrotasks();
    const replayFetch = fetchCalls.find((c) => c.url === "/api/export-replay");
    assert.ok(replayFetch);
    assert.equal(replayFetch.headers["X-Studio-Token"], token);
    assert.equal(replayFetch.url.includes("token="), false);
    assert.ok(downloads.some((d) => d.download === "replay.html" && d.href.startsWith("blob:")));

    // Desktop bridge receives the Blob directly. Avoid object URLs and fetch(blob:) because
    // WKWebView can block that fetch through the page's connect-src CSP.
    const nativeSaved: Array<{ filename: string; size: number }> = [];
    sandbox.window = sandbox;
    (sandbox as { __dataclinicSaveBlob?: unknown }).__dataclinicSaveBlob = async (
      blob: { size: number },
      filename: string,
    ) => {
      nativeSaved.push({ filename, size: blob.size });
      return { status: "saved", filename };
    };
    dom.byId.get("export-delivery-csv")!.click();
    await flushMicrotasks();
    assert.deepEqual(nativeSaved, [{ filename: "parking_clean.csv", size: 10 }]);
  });

  it("handles legacy server /api/state gracefully when afterEstimate, columnSummaries, and /api/demo-presets are absent", async () => {
    const studioHtml = renderStudioHtml({ sessionToken: "legacy-tok" });
    const appMatch = studioHtml.match(/<script id="dataclinic-studio-app">([\s\S]*?)<\/script>/);
    assert.ok(appMatch);
    const dom = createMiniDocumentFromHtml(studioHtml);

    const sandbox: Record<string, unknown> = {
      document: dom.document,
      fetch: async (url: string) => {
        if (url === "/api/state") {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                hasSession: true,
                sourceFile: "legacy.csv",
                sourceSha256: "f".repeat(64),
                healthIndex: { score: 82.0, grade: "B", dimensions: [{ label: "格式", score: 82 }] },
                conservation: { raw: 10, clean: 10, quarantined: 0, deduplicated: 0 },
                cases: [],
                rules: [],
                excludedColumns: [],
              };
            },
          };
        }
        return {
          ok: false,
          status: 404,
          async json() {
            return { ok: false, error: { code: "NOT_FOUND", message: "missing" } };
          },
        };
      },
      localStorage: { getItem: () => null, setItem: () => {} },
      setTimeout: () => 1,
      clearTimeout: () => {},
      encodeURIComponent,
      JSON,
      Array,
      Object,
      Map,
      Set,
      Number,
      String,
      Boolean,
      Math,
      Date,
      Error,
      Promise,
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(appMatch[1], sandbox, { filename: "studio-legacy.js" });
    await flushMicrotasks();

    assert.equal(dom.byId.get("source-file")!.textContent, "legacy.csv");
    assert.equal(dom.byId.get("health-after-meta")!.textContent, "");
    assert.equal(dom.byId.get("probe-presets")!.findAll((n) => n.tagName === "BUTTON").length, 4);
  });

  it("renders printable offline replay.html with data-payload-sha256, verifyExportFile pass+tamper detection, and WebCrypto-rejection pure-JS fallback", async () => {
    const built = await makeSampleReplayPayload();
    const expectedPayloadSha = computeReplayPayloadSha256(built.payload);
    const html = renderReplayHtml(built.payload, {
      sourceFile: "gov_demo.csv",
      healthScore: 91.2,
      healthGrade: "A",
      generatedAt: "2026-12-06T09:30:00.000Z",
    });

    assertZeroExternalAndUnsafeDom(html, "Replay HTML");
    assert.ok(html.includes("@media print"));
    assert.ok(html.includes("打印 / 另存 PDF"));
    assert.ok(html.includes("治理签核凭证"));
    assert.ok(html.includes("操作人 (Operator)"));
    assert.ok(html.includes("复核人 (Reviewer)"));
    assert.ok(html.includes(`data-payload-sha256="${expectedPayloadSha}"`));

    // Verify with physical-isolation Node CLI verifier `verifyExportFile`: pass on intact, fail on payload tamper
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-replay-upgrade-"));
    try {
      const intactPath = path.join(dir, "replay.html");
      fs.writeFileSync(intactPath, html, "utf8");
      const okRes = verifyExportFile(intactPath);
      assert.equal(okRes.ok, true);
      assert.equal(okRes.kind, "replay");
      assert.equal(okRes.entryCount, 3);

      // Tamper conservation count inside embedded JSON without touching auditChain -> MUST fail via data-payload-sha256
      const tamperedPayloadHtml = html.replace('"clean":46', '"clean":47').replace('"quarantined":3', '"quarantined":2');
      const tamperedPath = path.join(dir, "replay-tampered.html");
      fs.writeFileSync(tamperedPath, tamperedPayloadHtml, "utf8");
      assert.throws(
        () => verifyExportFile(tamperedPath),
        (err: unknown) => (err as { code?: string }).code === "CHAIN_BROKEN",
      );

      // Tamper data-payload-sha256 attribute directly -> MUST fail
      const flippedHex = (expectedPayloadSha[0] === "a" ? "b" : "a") + expectedPayloadSha.slice(1);
      const badAnchorPath = path.join(dir, "replay-bad-anchor.html");
      fs.writeFileSync(badAnchorPath, html.replace(expectedPayloadSha, flippedHex), "utf8");
      assert.throws(
        () => verifyExportFile(badAnchorPath),
        (err: unknown) => (err as { code?: string }).code === "CHAIN_BROKEN",
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    // Execute embedded verifier + app script in a mini-DOM where crypto.subtle.digest REJECTS (file:// fallback!)
    const verifierMatch = html.match(/<script id="dataclinic-replay-verifier">([\s\S]*?)<\/script>/);
    const appMatch = html.match(/<script id="dataclinic-replay-app">([\s\S]*?)<\/script>/);
    assert.ok(verifierMatch && appMatch);

    const runReplayInMiniDom = async (targetHtml: string, subtleMode: "reject" | "absent") => {
      const dom = createMiniDocumentFromHtml(targetHtml);
      let printCalls = 0;
      const sandbox: Record<string, unknown> = {
        document: dom.document,
        crypto:
          subtleMode === "reject"
            ? {
                subtle: {
                  async digest() {
                    throw new Error("Operation is insecure on file:// origin");
                  },
                },
              }
            : undefined,
        print: () => {
          printCalls += 1;
        },
        localStorage: { getItem: () => null, setItem: () => {} },
        TextEncoder,
        Uint8Array,
        Array,
        Object,
        JSON,
        Set,
        Number,
        String,
        TypeError,
        Error,
        Promise,
      };
      sandbox.globalThis = sandbox;
      sandbox.window = sandbox;
      vm.runInNewContext(verifierMatch[1], sandbox, { filename: "replay-verifier.js" });
      vm.runInNewContext(appMatch[1], sandbox, { filename: "replay-app.js" });
      await flushMicrotasks();
      return { dom, sandbox, getPrintCalls: () => printCalls };
    };

    // 1. Intact replay with rejecting crypto.subtle -> pure-JS SHA-256 fallback verifies both chain & payload!
    const intactRun = await runReplayInMiniDom(html, "reject");
    assert.equal(intactRun.dom.byId.get("verify-banner")!.getAttribute("data-verify-state"), "verified");
    assert.equal(intactRun.dom.byId.get("signoff-payload-hash")!.textContent, expectedPayloadSha);
    assert.ok(intactRun.dom.byId.get("signoff-verify-state")!.textContent.includes("VERIFIED"));

    // Print button calls print()
    intactRun.dom.byId.get("print-report-btn")!.click();
    assert.equal(intactRun.getPrintCalls(), 1);

    // Also confirm pure-JS fallback digest equals Node crypto SHA-256 directly
    const vApi = intactRun.sandbox.DataClinicReplayVerifier as {
      sha256Hex: (s: string) => Promise<string>;
      verifyReplayPayload: (r: unknown, a: { payloadSha256?: string }) => Promise<{ valid: boolean; code: string | null }>;
    };
    const sampleStr = "DataClinic 离线载荷 SHA-256 校验 🧪";
    assert.equal(
      await vApi.sha256Hex(sampleStr),
      createHash("sha256").update(sampleStr, "utf8").digest("hex"),
    );

    // 2. Tampered embedded cases (with untouched auditChain) -> browser boot detects payload mismatch -> CHAIN_BROKEN!
    const tamperedCasesHtml = html.replace("整型小数漂移修复", "已被篡改的标题");
    const tamperedRun = await runReplayInMiniDom(tamperedCasesHtml, "absent");
    assert.equal(tamperedRun.dom.byId.get("verify-banner")!.getAttribute("data-verify-state"), "CHAIN_BROKEN");
    assert.equal(tamperedRun.dom.byId.get("verify-badge")!.textContent, "CHAIN_BROKEN");
    assert.ok(tamperedRun.dom.byId.get("signoff-verify-state")!.textContent.includes("CHAIN_BROKEN"));

    // 3. Empty data-payload-sha256 attribute -> fails closed with CHAIN_BROKEN
    const emptyAnchorRes = await vApi.verifyReplayPayload(built.payload, { payloadSha256: "" });
    assert.equal(emptyAnchorRes.valid, false);
    assert.equal(emptyAnchorRes.code, "CHAIN_BROKEN");
  });

  it("aligns canRejectCase and submitRejectAndDistill with ALLOWED_TRANSITIONS across active and terminal case statuses", async () => {
    const token = "cafebabe".repeat(8);
    const studioHtml = renderStudioHtml({ sessionToken: token });

    // 1. Direct unit check of extracted canRejectCase helper
    const fnMatch = studioHtml.match(/function canRejectCase\([\s\S]*?\n  \}/);
    assert.ok(fnMatch, "canRejectCase helper must exist in Studio script");
    const fnSandbox: Record<string, unknown> = { Array };
    vm.runInNewContext(`${fnMatch[0]}\nthis.canRejectCase = canRejectCase;`, fnSandbox);
    const canRejectCase = fnSandbox.canRejectCase as (c: { status: string; allowedTransitions?: string[] } | null) => boolean;

    assert.equal(canRejectCase(null), false);

    // Server-supplied allowedTransitions takes precedence
    for (const status of ["AWAITING_HUMAN", "AUTO_APPROVED", "APPROVED", "QUARANTINED"]) {
      assert.equal(canRejectCase({ status, allowedTransitions: ["REJECTED", "COMPILED"] }), true, `${status} with REJECTED transition must be rejectable`);
    }
    assert.equal(canRejectCase({ status: "REJECTED", allowedTransitions: ["RULE_DRAFTED", "ARCHIVED"] }), true, "REJECTED remains distillable even when REJECTED is not in allowedTransitions");
    assert.equal(canRejectCase({ status: "AWAITING_HUMAN", allowedTransitions: ["APPROVED"] }), false, "server-supplied allowedTransitions omitting REJECTED must be respected");
    for (const terminal of ["COMPILED", "ARCHIVED", "STALE"]) {
      assert.equal(canRejectCase({ status: terminal, allowedTransitions: [] }), false, `${terminal} must remain blocked`);
    }

    // Fallback when allowedTransitions is omitted
    for (const allowed of ["AWAITING_HUMAN", "AUTO_APPROVED", "APPROVED", "QUARANTINED", "REJECTED"]) {
      assert.equal(canRejectCase({ status: allowed }), true, `fallback must allow ${allowed}`);
    }
    for (const blocked of ["COMPILED", "ARCHIVED", "STALE", "DETECTED", "TRIALED", "RULE_DRAFTED"]) {
      assert.equal(canRejectCase({ status: blocked }), false, `fallback must block ${blocked}`);
    }

    // 2. End-to-end Mini-DOM verification of reject-and-distill button state & rejectFirst payload
    const appMatch = studioHtml.match(/<script id="dataclinic-studio-app">([\s\S]*?)<\/script>/);
    assert.ok(appMatch);
    const dom = createMiniDocumentFromHtml(studioHtml);
    const distillPayloads: Array<{ caseId: string; rejectFirst: boolean; reason: string }> = [];

    const sha = "d".repeat(64);
    const cases = [
      {
        caseId: "case-auto",
        sourceSha256: sha,
        status: "AUTO_APPROVED",
        title: "自动归一案卷",
        caseVersion: "sha256:" + "1".repeat(64),
        allowedTransitions: ["REJECTED", "COMPILED", "STALE"],
      },
      {
        caseId: "case-quar",
        sourceSha256: sha,
        status: "QUARANTINED",
        title: "已隔离案卷",
        caseVersion: "sha256:" + "2".repeat(64),
        allowedTransitions: ["REJECTED", "COMPILED", "STALE"],
      },
      {
        caseId: "case-rejected",
        sourceSha256: sha,
        status: "REJECTED",
        title: "已驳回案卷",
        caseVersion: "sha256:" + "3".repeat(64),
        allowedTransitions: ["RULE_DRAFTED", "ARCHIVED", "STALE"],
      },
      {
        caseId: "case-compiled",
        sourceSha256: sha,
        status: "COMPILED",
        title: "已编译终态案卷",
        caseVersion: "sha256:" + "4".repeat(64),
        allowedTransitions: [],
      },
    ];

    const sandbox: Record<string, unknown> = {
      document: dom.document,
      fetch: async (url: string, init?: { method?: string; body?: string }) => {
        if (url === "/api/state") {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                hasSession: true,
                sessionId: "sess-reject-1",
                runId: "run-reject-1",
                sourceFile: "reject_test.csv",
                sourceSha256: sha,
                healthIndex: { score: 85, grade: "B", dimensions: [] },
                conservation: { raw: 10, clean: 9, quarantined: 1, deduplicated: 0 },
                excludedColumns: [],
                cases,
                rules: [],
                backtests: {},
              };
            },
          };
        }
        if (url === "/api/rules/distill") {
          const parsed = JSON.parse(init?.body ?? "{}") as { caseId: string; rejectFirst: boolean; reason: string };
          distillPayloads.push({
            caseId: parsed.caseId,
            rejectFirst: parsed.rejectFirst,
            reason: parsed.reason,
          });
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                ok: true,
                data: {
                  rule: { id: "rule-1", type: "sentinel_override", stage: "backtested", sourceCaseId: parsed.caseId },
                  backtest: { summary: { passed: 1, contradictions: 0 } },
                },
              };
            },
          };
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return { ok: true, data: {} };
          },
        };
      },
      localStorage: { getItem: () => null, setItem: () => {} },
      setTimeout: () => 1,
      clearTimeout: () => {},
      encodeURIComponent,
      JSON,
      Array,
      Object,
      Map,
      Set,
      Number,
      String,
      Boolean,
      Math,
      Date,
      Error,
      Promise,
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(appMatch[1], sandbox, { filename: "studio-reject-transitions.js" });
    await flushMicrotasks();

    dom.byId.get("tab-btn-review")!.click();

    const selectQueueItem = async (caseId: string) => {
      const btn = dom.byId.get("case-queue")!.findAll((n) => n.getAttribute("data-case-id") === caseId)[0];
      assert.ok(btn, `Queue button for ${caseId} must exist`);
      btn.click();
      await flushMicrotasks();
    };
    const findRejectBtn = () =>
      dom.byId.get("detail-panel")!.findAll((n) => n.tagName === "BUTTON" && n.textContent.includes("驳回并提炼规则"))[0];
    const findDistillSubmitBtn = () =>
      dom.byId.get("detail-panel")!.findAll((n) => n.tagName === "BUTTON" && n.textContent === "提炼并回测")[0];
    const findDynamicById = (id: string) => dom.body.findAll((n) => n.id === id)[0];

    // AUTO_APPROVED -> reject enabled, sends rejectFirst: true
    await selectQueueItem("case-auto");
    assert.equal(findRejectBtn().disabled, false, "AUTO_APPROVED case must enable reject button");
    findRejectBtn().click();
    findDynamicById("reject-reason")!.value = "保留原始业务值";
    findDistillSubmitBtn().click();
    await flushMicrotasks();
    assert.deepEqual(distillPayloads[0], { caseId: "case-auto", rejectFirst: true, reason: "保留原始业务值" });

    // QUARANTINED -> reject enabled, sends rejectFirst: true
    await selectQueueItem("case-quar");
    assert.equal(findRejectBtn().disabled, false, "QUARANTINED case must enable reject button");
    findRejectBtn().click();
    findDynamicById("reject-reason")!.value = "合法多期签署，勿隔离";
    findDistillSubmitBtn().click();
    await flushMicrotasks();
    assert.deepEqual(distillPayloads[1], { caseId: "case-quar", rejectFirst: true, reason: "合法多期签署，勿隔离" });

    // REJECTED -> reject enabled, sends rejectFirst: false
    await selectQueueItem("case-rejected");
    assert.equal(findRejectBtn().disabled, false, "REJECTED case must enable reject-and-distill button");
    findRejectBtn().click();
    findDynamicById("reject-reason")!.value = "补充规则提炼";
    findDistillSubmitBtn().click();
    await flushMicrotasks();
    assert.deepEqual(distillPayloads[2], { caseId: "case-rejected", rejectFirst: false, reason: "补充规则提炼" });

    // COMPILED -> terminal state remains disabled and ignores 'r' shortcut
    await selectQueueItem("case-compiled");
    assert.equal(findRejectBtn().disabled, true, "COMPILED terminal case must disable reject button");
    dom.dispatchDocEvent("keydown", { key: "r", target: { tagName: "BODY" } });
    assert.equal(findDynamicById("reject-box")!.classList.contains("show"), false);
  });

  it("R1 Replay hardening: missing data-payload-sha256 fails closed, malformed JSON / [null] cases never hang, and sign-off distinguishes scope vs export metadata", async () => {
    const built = await makeSampleReplayPayload();
    const html = renderReplayHtml(built.payload, { sourceFile: "honest_meta.csv" });

    // Major #4 & R2 #8: sign-off clearly separates verified scope vs unanchored export metadata & banner uses "受检载荷 SHA-256"
    assert.ok(html.includes("导出元信息（不计入载荷摘要）"));
    assert.ok(html.includes("载荷摘要覆盖 schema / cases / conservation / excludedColumns / meteringSummary，并逐条验算审计哈希链"));
    assert.ok(html.includes("受检载荷 SHA-256"));
    assert.equal(html.includes("全量载荷 SHA-256"), false);
    const lastAuditTs = built.payload.auditChain.entries[built.payload.auditChain.entries.length - 1].timestamp;
    assert.ok(html.includes(`末条审计 ${lastAuditTs}`));

    const verifierMatch = html.match(/<script id="dataclinic-replay-verifier">([\s\S]*?)<\/script>/);
    const appMatch = html.match(/<script id="dataclinic-replay-app">([\s\S]*?)<\/script>/);
    assert.ok(verifierMatch && appMatch);

    const runReplayHtml = async (targetHtml: string) => {
      const dom = createMiniDocumentFromHtml(targetHtml);
      const sandbox: Record<string, unknown> = {
        document: dom.document,
        crypto: globalThis.crypto,
        localStorage: { getItem: () => null, setItem: () => {} },
        TextEncoder,
        Uint8Array,
        Array,
        Object,
        JSON,
        Set,
        Number,
        String,
        TypeError,
        Error,
        Promise,
      };
      sandbox.globalThis = sandbox;
      sandbox.window = sandbox;
      vm.runInNewContext(verifierMatch[1], sandbox, { filename: "replay-r1-verifier.js" });
      vm.runInNewContext(appMatch[1], sandbox, { filename: "replay-r1-app.js" });
      await flushMicrotasks();
      for (let i = 0; i < 100; i += 1) {
        const stateAttr = dom.byId.get("verify-banner")?.getAttribute("data-verify-state");
        if (stateAttr && stateAttr !== "pending") break;
        await new Promise((r) => setTimeout(r, 10));
      }
      return { dom, sandbox };
    };

    // Blocker #1: completely stripping data-payload-sha256 attribute MUST fail closed with CHAIN_BROKEN
    const strippedHtml = html.replace(/\sdata-payload-sha256="[^"]*"/, "");
    const strippedRun = await runReplayHtml(strippedHtml);
    assert.equal(strippedRun.dom.byId.get("dataclinic-replay-data")!.getAttribute("data-payload-sha256"), null);
    assert.equal(strippedRun.dom.byId.get("verify-banner")!.getAttribute("data-verify-state"), "CHAIN_BROKEN");
    assert.ok(strippedRun.dom.byId.get("verify-detail")!.textContent.includes("Missing required data-payload-sha256 export anchor"));
    assert.ok(strippedRun.dom.byId.get("signoff-verify-state")!.textContent.includes("CHAIN_BROKEN"));

    // Direct verifyReplayPayload(replay, {}) without payloadSha256 MUST fail closed too
    const vApi = strippedRun.sandbox.DataClinicReplayVerifier as {
      verifyReplayPayload: (r: unknown, a?: unknown) => Promise<{ valid: boolean; code: string | null; reason: string | null }>;
    };
    const missingAnchorDirect = await vApi.verifyReplayPayload(built.payload, {});
    assert.equal(missingAnchorDirect.valid, false);
    assert.equal(missingAnchorDirect.code, "CHAIN_BROKEN");
    assert.equal(missingAnchorDirect.reason, "Missing required data-payload-sha256 export anchor");

    // Blocker #5a: JSON literal `null` MUST immediately fail closed (never stuck on "验真中")
    const nullJsonHtml = html.replace(
      /(<script id="dataclinic-replay-data"[^>]*>)[\s\S]*?(<\/script>)/,
      "$1null$2",
    );
    const nullRun = await runReplayHtml(nullJsonHtml);
    assert.equal(nullRun.dom.byId.get("verify-banner")!.getAttribute("data-verify-state"), "CHAIN_BROKEN");
    assert.equal(nullRun.dom.byId.get("verify-badge")!.textContent, "CHAIN_BROKEN");
    assert.ok(nullRun.dom.byId.get("signoff-verify-state")!.textContent.includes("CHAIN_BROKEN"));

    // Blocker #5b: `cases: [null]` MUST not throw and MUST render CHAIN_BROKEN
    const nullCasePayload = { ...built.payload, cases: [null] };
    const nullCaseHtml = html.replace(
      /(<script id="dataclinic-replay-data"[^>]*>)[\s\S]*?(<\/script>)/,
      `$1${JSON.stringify(nullCasePayload)}$2`,
    );
    const nullCaseRun = await runReplayHtml(nullCaseHtml);
    assert.equal(nullCaseRun.dom.byId.get("verify-banner")!.getAttribute("data-verify-state"), "CHAIN_BROKEN");
    assert.ok(nullCaseRun.dom.byId.get("signoff-verify-state")!.textContent.includes("CHAIN_BROKEN"));
  });

  it("R1 Studio hardening: tamper drill fail verdict, compile modal focus/Tab/double-submit + 4 pending fallback, sessionGen stale-response drop + demo-presets reload, and empty filter detail clear", async () => {
    const token = "11223344".repeat(8);
    const studioHtml = renderStudioHtml({ sessionToken: token });
    const appMatch = studioHtml.match(/<script id="dataclinic-studio-app">([\s\S]*?)<\/script>/);
    assert.ok(appMatch);

    const dom = createMiniDocumentFromHtml(studioHtml);
    let activeSessionNum = 1;
    let demoPresetFetches = 0;
    let resolveSlowTamper!: (val: unknown) => void;
    let slowTamperPromise: Promise<unknown> | null = null;
    let resolvePendingCompile!: (val: unknown) => void;
    let allowPendingPosts = 0;
    let decidePosts = 0;
    let sseListeners: Record<string, Array<() => void>> = {};

    const makeState = (num: number) => ({
      hasSession: true,
      sessionId: `sess-${num}`,
      runId: `run-${num}`,
      sourceFile: num === 1 ? "table_a.csv" : "table_b.csv",
      sheetName: num === 1 ? "S1" : "S2",
      availableSheets: ["S1", "S2"],
      sourceSha256: (num === 1 ? "a" : "b").repeat(64),
      privacyMode: "offline",
      nerStatus: { available: false, modelDirPresent: false, engine: "regex-fallback" },
      healthIndex: { score: num === 1 ? 75 : 95, grade: num === 1 ? "B" : "A", dimensions: [] },
      conservation: { raw: 10, clean: 9, quarantined: 1, deduplicated: 0 },
      excludedColumns: [],
      cases:
        num === 1
          ? [
              { caseId: "c-det", sourceSha256: "a".repeat(64), status: "DETECTED", title: "检出态", caseVersion: "sha256:" + "1".repeat(64) },
              { caseId: "c-tri", sourceSha256: "a".repeat(64), status: "TRIALED", title: "试算态", caseVersion: "sha256:" + "2".repeat(64) },
              { caseId: "c-auto", sourceSha256: "a".repeat(64), status: "AUTO_APPROVED", title: "自动归一", caseVersion: "sha256:" + "3".repeat(64) },
            ]
          : [
              { caseId: "c-b-auto", sourceSha256: "b".repeat(64), status: "AUTO_APPROVED", title: "表B已处理", caseVersion: "sha256:" + "4".repeat(64) },
            ],
      rules: [],
      backtests: {},
    });

    const mockFetch = async (url: string, init?: { method?: string; body?: string }) => {
      const jsonRes = (status: number, data: unknown) => ({
        ok: status >= 200 && status < 300,
        status,
        async json() {
          return data;
        },
        async text() {
          return JSON.stringify(data);
        },
        async blob() {
          return { size: 8, type: "application/octet-stream" };
        },
      });

      if (url === "/api/state") return jsonRes(200, makeState(activeSessionNum));
      if (url === "/api/demo-presets") {
        demoPresetFetches += 1;
        const tag = activeSessionNum === 1 ? "table_a" : "table_b";
        return jsonRes(200, {
          ok: true,
          data: {
            datasets: [],
            sqlProbes: [
              { id: "safe", category: "safe", kind: "allow", label: `${tag}_safe`, sql: `SELECT * FROM clean_verified_view LIMIT 1` },
              { id: "pii", category: "pii", kind: "deny", label: `${tag}_pii`, sql: `SELECT pii FROM clean_verified_view` },
              { id: "raw_or_mix", category: "raw_or_mix", kind: "deny", label: `${tag}_raw`, sql: `SELECT * FROM raw_immutable_snapshot` },
              { id: "dml", category: "dml", kind: "deny", label: `${tag}_dml`, sql: `DELETE FROM clean_verified_view` },
            ],
          },
        });
      }
      if (url === "/api/tamper-drill") {
        if (slowTamperPromise) {
          const data = await slowTamperPromise;
          return jsonRes(200, data);
        }
        return jsonRes(200, {
          ok: true,
          data: {
            intactBefore: true,
            tamperedDetected: false,
            originalHeadHash: "c".repeat(64),
            errorCode: null,
            errorMessage: "Tampered copy unexpectedly passed",
            steps: [
              { name: "洁净副本验真", status: "pass", detail: "6/6 PASS" },
              { name: "注入篡改", status: "pass", detail: "Mutated 1 row" },
              { name: "篡改检出阻断", status: "fail", detail: "Tamper was NOT detected" },
            ],
          },
        });
      }
      if (url === "/api/compile") {
        const parsed = JSON.parse(init?.body ?? "{}") as { allowPending?: boolean };
        if (!parsed.allowPending) {
          // Omit pendingCaseIds to verify client fallback covers DETECTED & TRIALED too
          return jsonRes(409, {
            ok: false,
            error: { code: "PENDING_CASES_BLOCK", message: "Pending cases remain" },
          });
        }
        allowPendingPosts += 1;
        await new Promise((res) => {
          resolvePendingCompile = res;
        });
        return jsonRes(200, { ok: true, conservation: { raw: 10, clean: 9, quarantined: 1, deduplicated: 0 } });
      }
      if (url.includes("/decide")) {
        decidePosts += 1;
        return jsonRes(200, { ok: true, data: {} });
      }
      if (url === "/api/batch-recheck") {
        return jsonRes(200, { ok: true, data: { results: [{ label: "table_a.csv", score: 75, grade: "B", findingCount: 2, status: "warn" }] } });
      }
      if (url === "/api/privacy/ner-sandbox") {
        return jsonRes(200, { ok: true, data: { maskedText: "masked-a", engine: "regex-fallback", latencyMs: 1.1, entities: [] } });
      }
      if (url === "/api/export-delivery") {
        return jsonRes(200, { ok: true, data: { files: [{ kind: "csv", fileName: "a.csv", sizeBytes: 120, downloadUrl: "/api/delivery/files/a.csv" }] } });
      }
      if (url.startsWith("/api/delivery/files/")) {
        return jsonRes(200, {});
      }
      return jsonRes(200, { ok: true, valid: true, nodes: [], gate: { available: false } });
    };

    class MockEventSource {
      constructor(public url: string) {}
      addEventListener(type: string, fn: () => void) {
        if (!sseListeners[type]) sseListeners[type] = [];
        sseListeners[type].push(fn);
      }
    }

    const sandbox: Record<string, unknown> = {
      document: dom.document,
      fetch: mockFetch,
      EventSource: MockEventSource,
      Blob: class MockBlob {
        constructor(public parts: unknown[], public options?: { type?: string }) {}
      },
      URL: { createObjectURL: () => "blob:r1", revokeObjectURL: () => {} },
      localStorage: { getItem: () => null, setItem: () => {} },
      setTimeout: () => 1,
      clearTimeout: () => {},
      encodeURIComponent,
      JSON,
      Array,
      Object,
      Map,
      Set,
      Number,
      String,
      Boolean,
      Math,
      Date,
      Error,
      Promise,
    };
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;
    vm.runInNewContext(appMatch[1], sandbox, { filename: "studio-r1-hardening.js" });
    await flushMicrotasks();

    // Minor #1: regex-fallback nerStatus badge displays on initial load before running scan
    assert.equal(dom.byId.get("ner-status-pill")!.textContent, "正则规则回退");
    assert.ok(dom.byId.get("ner-status-pill")!.classList.contains("warn"));

    // Blocker #2: tamper drill failure step (`status: "fail"` + `tamperedDetected: false`) renders red FAIL, NEVER green PASS
    dom.byId.get("tamper-drill-btn")!.click();
    await flushMicrotasks();
    const drillBox = dom.byId.get("tamper-drill-result")!;
    const failBanner = drillBox.findAll((n) => n.getAttribute("data-drill-result") !== null)[0];
    assert.equal(failBanner?.getAttribute("data-drill-result"), "fail");
    assert.ok(failBanner?.classList.contains("bad"));
    const failStep = drillBox.findAll((n) => n.getAttribute("data-step-status") === "fail")[0];
    assert.ok(failStep, "fail step must be marked data-step-status='fail'");
    assert.ok(failStep.textContent.includes("FAIL"), "fail step pill must display FAIL, never PASS");
    assert.equal(failStep.findAll((n) => n.classList.contains("pill") && n.classList.contains("bad")).length, 1);

    // Blocker #4 & Major #5: Compile 409 modal fallback covers DETECTED & TRIALED, manages focus, traps Tab, restores focus on Escape, and locks double-submit
    const compileBtn = dom.byId.get("compile-gate")!;
    compileBtn.focus();
    compileBtn.click();
    await flushMicrotasks();
    assert.ok(dom.byId.get("compile-confirm-modal")!.classList.contains("show"));
    const idsText = dom.byId.get("compile-confirm-ids")!.textContent;
    assert.ok(idsText.includes("c-det") && idsText.includes("c-tri"), "fallback pending list must include DETECTED and TRIALED");
    assert.equal(dom.document.activeElement, dom.byId.get("compile-confirm-cancel"), "modal open must focus Cancel button");

    // Tab cycles through cancel -> proceed -> close -> cancel
    dom.dispatchDocEvent("keydown", { key: "Tab", shiftKey: false });
    assert.equal(dom.document.activeElement, dom.byId.get("compile-confirm-proceed"));
    dom.dispatchDocEvent("keydown", { key: "Tab", shiftKey: false });
    assert.equal(dom.document.activeElement, dom.byId.get("compile-confirm-close"));
    dom.dispatchDocEvent("keydown", { key: "Tab", shiftKey: true });
    assert.equal(dom.document.activeElement, dom.byId.get("compile-confirm-proceed"));

    // Escape closes modal and restores focus to triggering button
    dom.dispatchDocEvent("keydown", { key: "Escape" });
    assert.equal(dom.byId.get("compile-confirm-modal")!.classList.contains("show"), false);
    assert.equal(dom.document.activeElement, compileBtn, "closing modal must restore focus to triggering button");

    // Re-open & test double-submit lock while { allowPending: true } is in flight
    compileBtn.click();
    await flushMicrotasks();
    const proceedBtn = dom.byId.get("compile-confirm-proceed")!;
    proceedBtn.click();
    assert.equal(proceedBtn.disabled, true, "proceed button must disable while allowPending compile is in flight");
    proceedBtn.click();
    await flushMicrotasks(2);
    assert.equal(allowPendingPosts, 1, "double-clicking proceed must not fire duplicate /api/compile requests");
    resolvePendingCompile(undefined);
    await flushMicrotasks();
    assert.equal(proceedBtn.disabled, false);

    // Populate Session 1 transient panels, then start a slow tamper-drill request BEFORE switching to Session 2
    dom.byId.get("batch-recheck-btn")!.click();
    dom.byId.get("ner-sandbox-input")!.value = "测试文本";
    dom.byId.get("ner-sandbox-run")!.click();
    dom.byId.get("export-delivery-csv")!.click();
    await flushMicrotasks();
    assert.ok(dom.byId.get("batch-recheck-result")!.textContent.includes("table_a.csv"));
    assert.ok(dom.byId.get("ner-sandbox-result")!.textContent.includes("masked-a"));
    assert.ok(dom.byId.get("delivery-export-list")!.textContent.includes("a.csv"));
    assert.ok(dom.byId.get("probe-presets")!.textContent.includes("table_a_safe"));

    const fetchesBeforeSwitch = demoPresetFetches;
    slowTamperPromise = new Promise((res) => {
      resolveSlowTamper = res;
    });
    dom.byId.get("tamper-drill-btn")!.click();
    await flushMicrotasks(2);

    // Major #2 & #3: Switch to Session 2 via SSE session_changed -> immediately clears all panels, re-fetches demo-presets, and drops stale tamper-drill response!
    activeSessionNum = 2;
    for (const fn of sseListeners.session_changed ?? []) fn();
    await flushMicrotasks();

    assert.equal(dom.byId.get("batch-recheck-result")!.textContent, "");
    assert.equal(dom.byId.get("ner-sandbox-result")!.textContent, "");
    assert.equal(dom.byId.get("delivery-export-list")!.textContent, "");
    assert.equal(dom.byId.get("tamper-drill-result")!.textContent, "待运行");
    assert.ok(demoPresetFetches > fetchesBeforeSwitch, "must re-fetch /api/demo-presets after session switch");
    assert.ok(dom.byId.get("probe-presets")!.textContent.includes("table_b_safe"), "Fuse Arena probes must update to Session 2 dataset");

    // Resolve stale Session 1 tamper drill AFTER Session 2 is active -> MUST be ignored!
    resolveSlowTamper({
      ok: true,
      data: { intactBefore: true, tamperedDetected: true, errorCode: "STALE_SESSION_1", steps: [{ name: "stale", status: "pass" }] },
    });
    slowTamperPromise = null;
    await flushMicrotasks();
    assert.equal(dom.byId.get("tamper-drill-result")!.textContent, "待运行", "stale in-flight response from prior sessionGen must be ignored");

    // Major #6: Session 2 has only AUTO_APPROVED cases -> filtering to 'pending' yields empty queue, clears detail pane, and blocks A/Q/R shortcuts
    dom.byId.get("tab-btn-review")!.click();
    dom.byId.get("filter-btn-pending")!.click();
    assert.equal(dom.byId.get("case-queue")!.findAll((n) => n.classList.contains("queue-item")).length, 0);
    assert.equal(dom.byId.get("detail-panel")!.findAll((n) => n.tagName === "BUTTON").length, 0, "empty filtered queue must leave zero actionable buttons in detail pane");
    assert.ok(dom.byId.get("detail-panel")!.textContent.includes("当前筛选下无可裁决案卷"));
    dom.dispatchDocEvent("keydown", { key: "a", target: { tagName: "BODY" } });
    dom.dispatchDocEvent("keydown", { key: "q", target: { tagName: "BODY" } });
    dom.dispatchDocEvent("keydown", { key: "r", target: { tagName: "BODY" } });
    await flushMicrotasks();
    assert.equal(decidePosts, 0, "A/Q/R shortcuts must not act on hidden cases when filtered queue is empty");
  });

  it("R2 polish: empty tamper-drill fails without synthetic steps, DETECTED/TRIALED are pending, loadState session switch closes compile modal & clears verify DOM, and matrix click resets hiding filter", async () => {
    const token = "55667788".repeat(8);
    const studioHtml = renderStudioHtml({ sessionToken: token });

    // R2 #3: direct check of isPendingCase for DETECTED & TRIALED
    const pendingMatch = studioHtml.match(/function isPendingCase\([\s\S]*?\n  \}/);
    assert.ok(pendingMatch, "isPendingCase helper must exist in Studio script");
    const fnSandbox: Record<string, unknown> = { Boolean };
    vm.runInNewContext(`${pendingMatch[0]}\nthis.isPendingCase = isPendingCase;`, fnSandbox);
    const isPendingCase = fnSandbox.isPendingCase as (c: { status: string } | null) => boolean;
    for (const s of ["DETECTED", "TRIALED", "AWAITING_HUMAN", "RULE_DRAFTED"]) {
      assert.equal(isPendingCase({ status: s }), true, `isPendingCase(${s}) must be true`);
    }
    for (const s of ["AUTO_APPROVED", "APPROVED", "QUARANTINED", "COMPILED", "ARCHIVED"]) {
      assert.equal(isPendingCase({ status: s }), false, `isPendingCase(${s}) must be false`);
    }

    const appMatch = studioHtml.match(/<script id="dataclinic-studio-app">([\s\S]*?)<\/script>/);
    assert.ok(appMatch);
    const dom = createMiniDocumentFromHtml(studioHtml);
    let activeNum = 1;
    let verifyAvailable = true;

    const makeState = (num: number) => ({
      hasSession: true,
      sessionId: `r2-sess-${num}`,
      runId: `r2-run-${num}`,
      sourceFile: num === 1 ? "s1.csv" : "s2.csv",
      sheetName: `Sheet${num}`,
      sourceSha256: (num === 1 ? "1" : "2").repeat(64),
      privacyMode: "offline",
      healthIndex: { score: 80, grade: "B", dimensions: [] },
      conservation: { raw: 10, clean: 10, quarantined: 0, deduplicated: 0 },
      excludedColumns: [],
      cases:
        num === 1
          ? [
              { caseId: "c-det-1", sourceSha256: "1".repeat(64), status: "DETECTED", title: "检出态", columns: ["列A"], caseVersion: "sha256:" + "1".repeat(64) },
              { caseId: "c-tri-1", sourceSha256: "1".repeat(64), status: "TRIALED", title: "试算态", columns: ["列B"], caseVersion: "sha256:" + "2".repeat(64) },
              {
                caseId: "c-ok-1",
                sourceSha256: "1".repeat(64),
                status: "AUTO_APPROVED",
                title: "已自动归一",
                columns: ["列C"],
                columnProfile: { name: "列C", inferredType: "integer", nullCount: 0, emptyCount: 0, distinctCount: 5 },
                caseVersion: "sha256:" + "3".repeat(64),
              },
            ]
          : [],
      rules: [],
      backtests: {},
    });

    const sandbox: Record<string, unknown> = {
      document: dom.document,
      fetch: async (url: string) => {
        const jsonRes = (status: number, data: unknown) => ({
          ok: status >= 200 && status < 300,
          status,
          async json() {
            return data;
          },
        });
        if (url === "/api/state") return jsonRes(200, makeState(activeNum));
        if (url === "/api/tamper-drill") return jsonRes(200, { ok: true, data: {} });
        if (url === "/api/compile") {
          return jsonRes(409, {
            ok: false,
            error: { code: "PENDING_CASES_BLOCK", message: "Pending cases remain", pendingCount: 2, pendingCaseIds: ["c-det-1", "c-tri-1"] },
          });
        }
        if (url === "/api/verify") {
          if (verifyAvailable) {
            return jsonRes(200, {
              ok: true,
              valid: true,
              nodes: [{ seq: 1, command: "compile", ok: true, shortHash: "112233445566" }],
              gate: { available: true, ok: true, allChecksPassed: true, checks: [{ name: "chain", label: "哈希链", status: "pass", passed: true }] },
            });
          }
          // Simulate slow/failed verify in session 2 so resetSessionPanels DOM wipe is observable
          return jsonRes(500, { ok: false });
        }
        return jsonRes(200, { ok: true, data: {} });
      },
      localStorage: { getItem: () => null, setItem: () => {} },
      setTimeout: () => 1,
      clearTimeout: () => {},
      encodeURIComponent,
      JSON,
      Array,
      Object,
      Map,
      Set,
      Number,
      String,
      Boolean,
      Math,
      Date,
      Error,
      Promise,
    };
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;
    vm.runInNewContext(appMatch[1], sandbox, { filename: "studio-r2-polish.js" });
    await flushMicrotasks();

    // R2 #1: `{ ok: true, data: {} }` tamper drill MUST fail and MUST NOT synthesize default pass/blocked steps
    dom.byId.get("tamper-drill-btn")!.click();
    await flushMicrotasks();
    const drillBox = dom.byId.get("tamper-drill-result")!;
    const banner = drillBox.findAll((n) => n.getAttribute("data-drill-result") !== null)[0];
    assert.equal(banner?.getAttribute("data-drill-result"), "fail", "empty tamper-drill payload must fail closed");
    assert.equal(drillBox.findAll((n) => n.classList.contains("drill-step")).length, 0, "must not synthesize default pass/blocked steps");

    // R2 #3: pending filter includes both DETECTED and TRIALED (2 items)
    dom.byId.get("tab-btn-review")!.click();
    dom.byId.get("filter-btn-pending")!.click();
    assert.equal(dom.byId.get("case-queue")!.findAll((n) => n.classList.contains("queue-item")).length, 2);

    // R2 #7: clicking processed column row in quality matrix while filtered to "pending" resets filter to "all" and renders detail
    const matrixRows = dom.byId.get("column-quality-matrix")!.findAll((n) => n.classList.contains("matrix-row-clickable"));
    const colCRow = matrixRows.find((r) => r.textContent.includes("列C"));
    assert.ok(colCRow, "Column C row must be clickable");
    colCRow.click();
    await flushMicrotasks();
    assert.equal(dom.byId.get("filter-btn-all")!.getAttribute("aria-selected"), "true", "matrix jump must reset hiding filter to all");
    assert.ok(dom.byId.get("detail-panel")!.textContent.includes("已自动归一"));

    // R2 #2 & #4: open compile confirm modal in Session 1, confirm verify DOM populated, then switch to Session 2 via loadState (#alert-reload)
    assert.ok(dom.byId.get("verify-checks")!.textContent.includes("哈希链"));
    assert.ok(dom.byId.get("chain-strip")!.textContent.includes("112233445566"));
    dom.byId.get("compile-gate")!.click();
    await flushMicrotasks();
    assert.equal(dom.byId.get("compile-confirm-modal")!.classList.contains("show"), true);

    activeNum = 2;
    verifyAvailable = false;
    dom.byId.get("alert-reload")!.click();
    await flushMicrotasks();
    assert.equal(dom.byId.get("compile-confirm-modal")!.classList.contains("show"), false, "session switch in loadState must close open compile confirm modal");
    assert.equal(dom.byId.get("verify-checks")!.textContent, "", "resetSessionPanels must clear stale #verify-checks DOM");
    assert.equal(dom.byId.get("chain-strip")!.textContent, "", "resetSessionPanels must clear stale #chain-strip DOM");
  });

  it("warm archival design system: enforces 3-step workflow layout, Help modal tokens, collapsed verification drawers, Replay details folding, and print purity with zero external URLs", async () => {
    const studioHtml = renderStudioHtml({ sessionToken: "tok-b-minus" });
    assertZeroExternalAndUnsafeDom(studioHtml, "Studio Workflow HTML");

    for (const token of [
      "--bg: #f3f0e9",
      "--surface: #fbfaf6",
      "--b: #2e9387",
      "--a: #e8714f",
      "--bg: #171614",
      "--surface: #211f1c",
      "@keyframes gh-shake",
      "@keyframes bar-grow",
      "@keyframes pop-in",
      'id="tab-btn-overview"',
      'id="tab-btn-review"',
      'id="tab-btn-delivery"',
      'id="workflow-strip-overview"',
      'id="overview-next-review-btn"',
      'id="overview-pane-preview"',
      'id="overview-pane-matrix"',
      'id="overview-pane-privacy"',
      'id="active-table-select"',
      'id="ner-tool-fold"',
      'id="tamper-tool-fold"',
      'id="help-drawer-btn"',
      'id="health-help-btn"',
      'id="help-modal"',
      'id="health-compliance-notice"',
      'id="presenter-toggle"',
      'id="theme-toggle"',
    ]) {
      assert.ok(studioHtml.includes(token), `Studio HTML/CSS must define token or control: ${token}`);
    }

    for (const removed of [
      "export-delivery-replay",
      "top-pending",
      'id="tab-btn-stage"',
      'id="tab-panel-stage"',
      "drafting-grid",
      "现场主舞台",
      'id="table-group-bar"',
      'id="top-raw-view-btn"',
      'id="jump-to-matrix-btn"',
      'id="jump-to-preview-btn"',
      'id="jump-to-privacy-btn"',
      'id="overview-sample-panel"',
    ]) {
      assert.equal(studioHtml.includes(removed), false, `Removed explainer/duplicate control must be absent: ${removed}`);
    }

    assert.ok(
      studioHtml.includes('id="tab-btn-overview" role="tab" aria-selected="true"'),
      "Step 1 (1 体检与数据) must be default active",
    );

    const built = await makeSampleReplayPayload();
    const replayHtml = renderReplayHtml(built.payload, {
      sourceFile: "b_minus_replay.csv",
      healthScore: 93.4,
      healthGrade: "A",
    });
    assertZeroExternalAndUnsafeDom(replayHtml, "Replay B-Minus HTML");
    assert.ok(replayHtml.includes("--bg: #f3f0e9"));
    assert.ok(replayHtml.includes("--b: #2e9387"));
    assert.equal(replayHtml.includes("drafting-grid"), false);
    assert.ok(replayHtml.includes('className: "evidence-details"'));
    assert.ok(replayHtml.includes('className: "evidence-summary"'));
    assert.ok(replayHtml.includes("查看原始证据 JSON"));
    const printIdx = replayHtml.indexOf("@media print");
    assert.ok(printIdx > 0);
    assert.ok(replayHtml.slice(printIdx).includes("#ffffff"), "Replay @media print must preserve crisp white background");
  });

  it("3-step workflow workbench: Launcher -> Step 1 Overview (trajectory, matrix, NER drawer) -> Step 2 Review (canApprove & adjudication plan & Cross-Period Recheck) -> Step 3 Delivery (SQL console, tamper fold, exports)", async () => {
    const token = "aabbccdd".repeat(8);
    const studioHtml = renderStudioHtml({ sessionToken: token });
    const appMatch = studioHtml.match(/<script id="dataclinic-studio-app">([\s\S]*?)<\/script>/);
    assert.ok(appMatch);

    const dom = createMiniDocumentFromHtml(studioHtml);
    // Nest tab buttons inside main-tab-nav in MiniDOM
    const mainTabNav = dom.byId.get("main-tab-nav")!;
    for (const tabBtnId of ["tab-btn-overview", "tab-btn-review", "tab-btn-delivery"]) {
      mainTabNav.appendChild(dom.byId.get(tabBtnId)!);
    }

    const fetchCalls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
    const downloads: Array<{ href: string; download: string }> = [];
    const createdBlobs: Array<{ parts: unknown[]; type?: string; blobUrl: string }> = [];
    let sessionOpened = false;
    let openDemoCalls = 0;

    const headHash = "f".repeat(64);
    const activeState = {
      hasSession: true,
      sessionId: "sess-precision-1",
      runId: "run-precision-1",
      sourceFile: "clinic_minimal_demo.csv",
      sourceFormat: "csv",
      sheetName: null,
      availableSheets: [],
      distillMode: "offline",
      sourceSha256: "b".repeat(64),
      sourceDrift: false,
      privacyMode: "offline",
      includeCanary: false,
      gateAvailable: true,
      healthIndex: {
        score: 71.5,
        grade: "C",
        afterEstimate: { score: 86.2, grade: "B" },
        potentialAfterAllResolved: { score: 94.0, grade: "A" },
        dimensions: [
          { key: "metadata_alignment", label: "元数据对齐", score: 100 },
          { key: "schema_completeness", label: "模式完整性", score: 82 },
          { key: "format_consistency", label: "格式一致性", score: 65 },
          { key: "topology_integrity", label: "拓扑与约束", score: 60 },
        ],
      },
      conservation: { raw: 20, clean: 18, quarantined: 2, deduplicated: 0 },
      excludedColumns: ["联系电话"],
      tableLevelCaseIds: ["case-tbl"],
      columnSummaries: [
        {
          name: "限行说明",
          inferredType: "TEXT",
          nullCount: 0,
          emptyCount: 0,
          missingPct: 0,
          distinctCount: 3,
          uniqueRatio: 15,
          isSensitive: false,
          privacyDisposition: "safe",
          privacyReasons: ["四层隐私链未检出 PII，安全放行"],
          directCaseIds: ["case-s1"],
          pendingCaseCount: 1,
          resolvedCaseCount: 0,
          topValues: [{ value: "无", count: 14 }],
          patternSketch: [{ pattern: "HAN{1,4}", count: 18, ratio: 0.9 }],
          samplePreview: [{ rowId: 1, value: "无", redacted: false }],
        },
        {
          name: "订单号",
          inferredType: "TEXT",
          nullCount: 0,
          emptyCount: 0,
          missingPct: 0,
          distinctCount: 20,
          uniqueRatio: 100,
          isSensitive: false,
          privacyDisposition: "safe",
          privacyReasons: ["非敏业务编号/属性白名单放行"],
          directCaseIds: [],
          pendingCaseCount: 0,
          resolvedCaseCount: 0,
          topValues: [{ value: "20260001001", count: 1 }],
          patternSketch: [{ pattern: "D{11}", count: 20, ratio: 1 }],
          samplePreview: [{ rowId: 1, value: "20260001001", redacted: false }],
        },
        {
          name: "联系电话",
          inferredType: "TEXT",
          nullCount: 0,
          emptyCount: 0,
          missingPct: 0,
          distinctCount: 20,
          uniqueRatio: 100,
          isSensitive: true,
          privacyDisposition: "excluded",
          privacyReasons: ["列规则命中 (phone)"],
          directCaseIds: [],
          pendingCaseCount: 0,
          resolvedCaseCount: 0,
          topValues: [{ value: "[EXCLUDED]", count: 20 }],
          patternSketch: [],
          samplePreview: [{ rowId: 1, value: "[EXCLUDED]", redacted: true }],
        },
        {
          name: "备注",
          inferredType: "TEXT",
          nullCount: 0,
          emptyCount: 0,
          missingPct: 0,
          distinctCount: 5,
          uniqueRatio: 25,
          isSensitive: false,
          privacyDisposition: "free_text_ner",
          privacyReasons: ["自由文本列：出域/导出经 4 层隐私链 + 37M NER 净化"],
          directCaseIds: [],
          pendingCaseCount: 0,
          resolvedCaseCount: 0,
          topValues: [{ value: "常规巡检通过", count: 16 }],
          patternSketch: [],
          samplePreview: [{ rowId: 1, value: "常规巡检通过 [REDACTED_NAME]", redacted: true }],
        },
      ],
      tablePreview: {
        columns: ["订单号", "联系电话", "限行说明", "备注"],
        excludedColumns: ["联系电话"],
        freeTextColumns: ["备注"],
        rawRedactedRows: [
          { _row_id: 1, 订单号: "20260001001", 联系电话: "[EXCLUDED]", 限行说明: "无", 备注: "常规巡检通过" },
        ],
        cleanColumns: ["订单号", "限行说明", "备注"],
        cleanPreviewRows: [
          { _row_id: 1, 订单号: "20260001001", 限行说明: "无", 备注: "常规巡检通过" },
        ],
      },
      deliveryReadiness: {
        gateAvailable: true,
        gateMatchesCurrentManifest: true,
        excludedColumns: ["联系电话"],
        allowedExposedColumns: ["订单号"],
        quarantinedRows: 2,
        nerAvailable: false,
        nerEngine: "regex-fallback",
        escapeFormulasDefault: true,
      },
      cases: [
        {
          caseId: "case-s1",
          findingId: "nonai-sentinel-限行说明",
          title: '伪空值占位词 "无"',
          status: "AWAITING_HUMAN",
          columns: ["限行说明"],
          affectedCount: 14,
          canApprove: true,
          canQuarantine: true,
          updatedAt: "2026-12-06T10:00:00Z",
          columnSummary: {
            column: "限行说明",
            distribution: {
              kind: "categorical",
              topValues: [
                { value: "无", count: 14, isSentinel: true },
                { value: "限高2米", count: 6 },
              ],
            },
          },
        },
        {
          caseId: "case-u1",
          findingId: "nonai-unit-mix-指标值",
          title: "同列数值单位混写",
          status: "AWAITING_HUMAN",
          columns: ["指标值"],
          affectedCount: 4,
          canApprove: false,
          canQuarantine: true,
          updatedAt: "2026-12-06T10:00:00Z",
          columnSummary: {
            column: "指标值",
            distribution: {
              kind: "numeric",
              min: 1,
              max: 100,
              bins: [
                { label: "0-50", count: 2 },
                { label: "50-100", count: 2 },
              ],
            },
          },
        },
        {
          caseId: "case-tbl",
          findingId: "nonai-entity-conflict-泊位数",
          title: "跨行实体属性冲突",
          status: "QUARANTINED",
          columns: [],
          affectedCount: 2,
          canApprove: false,
          canQuarantine: true,
          updatedAt: "2026-12-06T10:00:00Z",
        },
      ],
      rules: [
        {
          ruleId: "rule-sentinel-无",
          kind: "sentinel_override",
          status: "enforced",
          updatedAt: "2026-12-06T10:00:00Z",
          payload: { column: "限行说明", token: "无" },
        },
      ],
      backtests: {},
      auditSummary: { entryCount: 4, headHash, valid: true },
    };

    const mockFetch = async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
      const method = (init?.method ?? "GET").toUpperCase();
      fetchCalls.push({ url, method, headers: init?.headers ?? {}, body: init?.body });
      const jsonRes = (status: number, data: unknown) => ({
        ok: status >= 200 && status < 300,
        status,
        async json() {
          return data;
        },
        async text() {
          return JSON.stringify(data);
        },
        async blob() {
          return { size: 32, type: "application/octet-stream" };
        },
      });

      if (url === "/api/state") {
        if (!sessionOpened) {
          return jsonRes(200, {
            hasSession: false,
            distillMode: "offline",
            privacyMode: "offline",
            cases: [],
            rules: [],
            excludedColumns: [],
            conservation: { raw: 0, clean: 0, quarantined: 0, deduplicated: 0 },
          });
        }
        return jsonRes(200, activeState);
      }
      if (url === "/api/runs") return jsonRes(200, { ok: true, data: { runs: [] } });
      if (url === "/api/demo-presets") {
        return jsonRes(200, {
          ok: true,
          data: {
            datasets: [
              { id: "clinic_minimal_demo", label: "临床演示表", fileName: "clinic_minimal_demo.csv", path: "examples/sample-data/clinic_minimal_demo.csv", available: true },
              { id: "clinic_minimal_next_month", label: "下月新表", fileName: "clinic_minimal_next_month.csv", path: "examples/sample-data/clinic_minimal_next_month.csv", available: true },
            ],
            sqlProbes: [],
          },
        });
      }
      if (url === "/api/session/open") {
        openDemoCalls += 1;
        sessionOpened = true;
        return jsonRes(200, { ok: true, data: { state: activeState } });
      }
      if (url === "/api/outbound") {
        return jsonRes(200, {
          ok: true,
          mode: "offline",
          totalBytes: 0,
          files: [
            {
              filename: "outbound_payload.json",
              bytes: 0,
              valid: true,
              zeroRawRowsAsserted: true,
              redactedColumnsCount: 1,
              auditSummary: {
                total: 42,
                byDetector: { "column-rules": 20, "value-rules": 15, "known-values": 4, ner: 3 },
                byKind: { phone: 20 },
              },
            },
          ],
        });
      }
      if (url === "/api/privacy/ner-sandbox") {
        return jsonRes(200, {
          ok: true,
          data: {
            redactedText: "复核联系[REDACTED_NAME] [REDACTED_PHONE]",
            entities: [{ kind: "name", detector: "ner", start: 4, end: 7 }],
            stats: { totalSpans: 2, byKind: { name: 1, phone: 1 }, byDetector: { ner: 1, "value-rules": 1 } },
            detectorCounts: { ner: 1, "value-rules": 1 },
            engine: "regex-fallback",
            nerLoaded: false,
            warnings: ["ner_model_missing_fallback_regex"],
            latencyMs: 3,
            sourceColumn: "备注",
            sourceRowId: 18,
          },
        });
      }
      if (url.startsWith("/api/cases/") && url.endsWith("/evidence")) {
        const reqId = decodeURIComponent(url.slice("/api/cases/".length, -"/evidence".length));
        const baseCase = activeState.cases.find((item) => item.caseId === reqId) ?? activeState.cases[0];
        return jsonRes(200, {
          ok: true,
          data: {
            view: {
              ...baseCase,
              rootCause: reqId === "case-u1" ? "指标值同时存在万元与亿元混写" : "限行说明列存在伪空值词且与相邻实体记录冲突",
              suggestion: reqId === "case-u1" ? "禁止猜测换算倍率，仅支持隔离或驳回" : "确认 '无' 是否为有效业务枚举并隔离冲突记录",
              selectorSql: reqId === "case-u1" ? "SELECT _row_id FROM raw_table WHERE \"指标值\" LIKE '%亿%'" : "SELECT _row_id FROM raw_table WHERE \"限行说明\" = '无'",
              recommendedOps: [{ op: reqId === "case-u1" ? "QuarantineRows" : "MapDictionaryValue", summary: "受控处置" }],
              conservationImpact: {
                approve: { cleanDelta: 0, quarantinedDelta: 0 },
                quarantine: { cleanDelta: -1, quarantinedDelta: 1 },
              },
              conflictDiffColumns: ["限行说明"],
              conflictSamples: [{ _row_id: 1, 订单号: "20260001001", 限行说明: "暂无信息" }],
              trialDiffs: [
                {
                  rowId: 2,
                  column: "(整行隔离)",
                  before: "订单号=20260001002 | 限行说明=暂无信息",
                  after: "→ quarantine_conflicts",
                  reason: "触发跨行冲突隔离",
                },
              ],
              counterExampleRows: [{ _row_id: 5, 订单号: "20260001005", 限行说明: "暂无信息" }],
              baselineDelta: { nullRateDelta: 0.05 },
              runbookExcerpts: [{ file: "clinic.playbook.yaml", line: 12, text: "伪空值词须与业务确认" }],
            },
          },
        });
      }
      if (url === "/api/batch-recheck") {
        return jsonRes(200, {
          ok: true,
          data: {
            items: [
              { label: "clinic_minimal_next_month.csv (基线)", healthScore: 72.0, grade: "C", findingCount: 2, status: "warn" },
              { label: "clinic_minimal_next_month.csv (应用规则后)", healthScore: 88.0, grade: "B", findingCount: 1, status: "pass" },
            ],
            summary: { total: 2, passed: 1, warned: 1, failed: 0 },
            crossPeriod: {
              targetFile: "clinic_minimal_next_month.csv",
              rowCount: 20,
              activeRulesCount: 1,
              beforeFindingCount: 2,
              afterFindingCount: 1,
              beforeAffectedRows: 16,
              afterAffectedRows: 2,
              eliminatedFalsePositiveRows: 14,
              eliminatedFindings: [{ findingId: "nonai-sentinel-限行说明", title: "伪空值占位词", beforeRows: 16, afterRows: 2 }],
              elapsedMs: 12,
              outboundBytes: 0,
              tokensUsed: 0,
            },
          },
        });
      }
      if (url === "/api/probe-query") {
        const parsed = JSON.parse(init?.body || "{}");
        if (String(parsed.sql || "").includes("clean_verified_view") && !String(parsed.sql || "").includes("MIX")) {
          return jsonRes(200, {
            ok: true,
            columns: ["指标名称", "cnt"],
            rows: [{ 指标名称: "营收(万元)", cnt: 10 }],
            returned_rows: 1,
            truncated: false,
            astGates: [
              { id: "parse", label: "1 解析", status: "pass" },
              { id: "allowlist", label: "2 白名单", status: "pass" },
              { id: "semantic", label: "3 语义", status: "pass" },
              { id: "execution", label: "4 执行", status: "pass" },
              { id: "output", label: "5 出域", status: "pass" },
            ],
            metering_receipt: { rows_scanned: 18, rows_returned: 1, latency_ms: 1.4, estimated_raw_tokens_saved: 420 },
          });
        }
        return jsonRes(403, {
          ok: false,
          astGates: [
            { id: "parse", label: "1 解析", status: "pass" },
            { id: "allowlist", label: "2 白名单", status: "pass" },
            { id: "semantic", label: "3 语义", status: "blocked" },
            { id: "execution", label: "4 执行", status: "skipped" },
            { id: "output", label: "5 出域", status: "skipped" },
          ],
          error: {
            code: "METRIC_MIX_BLOCKED",
            stage: "semantic",
            message: "Mixed metric aggregation rejected",
            humanReason: "指标列含混杂口径（营收与增长率），禁止直接 SUM",
            bareTableRisk: "若直接把原始 CSV 给 AI 聚合，会将营收(万元)与增长率(%)直接相加。",
            suggestedSafeSql: 'SELECT "指标名称", COUNT(*) AS cnt FROM clean_verified_view GROUP BY "指标名称"',
          },
        });
      }
      if (url === "/api/tamper-drill") {
        return jsonRes(200, {
          ok: true,
          data: {
            intactBefore: true,
            tamperedDetected: true,
            originalHeadHash: headHash,
            errorCode: "CONTENT_HASH_MISMATCH",
            tamperTarget: { table: "clean_verified_view", column: "泊位数", rowId: 1 },
            beforeContentHashes: { raw_immutable_snapshot: "1".repeat(64), quarantine_conflicts: "2".repeat(64) },
            steps: [
              { step: "verify_before_tamper", label: "篡改前只读复核", status: "pass" },
              { step: "tamper_mutation", label: "注入越权字段改写", status: "tampered" },
              { step: "verify_after_tamper", label: "哈希链断链拦截", status: "blocked", errorCode: "CONTENT_HASH_MISMATCH" },
            ],
          },
        });
      }
      if (url === "/api/verify") {
        return jsonRes(200, { ok: true, valid: true, nodes: [], gate: { available: true, ok: true, allChecksPassed: true, checks: [] } });
      }
      if (url === "/api/mcp-snippet") {
        return jsonRes(200, { ok: true, data: { snippet: { mcpServers: { dataclinic: { command: "npm", args: ["run", "mcp"] } } } } });
      }
      if (url === "/api/export-delivery") {
        return jsonRes(200, {
          ok: true,
          data: {
            format: "all",
            files: [{ kind: "xlsx", fileName: "clinic_minimal_demo_clean.xlsx", downloadUrl: "/api/delivery/files/clinic_minimal_demo_clean.xlsx", sizeBytes: 1200 }],
            purificationManifest: {
              excludedColumns: ["联系电话"],
              allowedExposedColumns: ["订单号"],
              freeTextNerApplied: true,
              freeTextNerStatus: "本机 ONNX (int8)",
              quarantinedRowCount: 2,
              escapeFormulas: true,
              staticBoundaryNote: "静态文件不含运行期 SQL 熔断",
            },
          },
        });
      }
      if (url.startsWith("/api/delivery/files/")) {
        return {
          ok: true,
          status: 200,
          async json() { return {}; },
          async text() { return "mock"; },
          async blob() { return { size: 1200, type: "application/octet-stream" }; },
        };
      }
      return jsonRes(200, { ok: true, data: {} });
    };

    const origAppend = dom.body.appendChild.bind(dom.body);
    dom.body.appendChild = (child: MiniElement): MiniElement => {
      const origClick = child.click.bind(child);
      child.click = () => {
        origClick();
        if (child.tagName === "A") {
          downloads.push({ href: child.href, download: child.download });
        }
      };
      return origAppend(child);
    };

    const sandbox: Record<string, unknown> = {
      document: dom.document,
      fetch: mockFetch,
      Blob: class MockBlob {
        constructor(public parts: unknown[], public options?: { type?: string }) {}
      },
      URL: {
        createObjectURL(blob: { parts?: unknown[]; type?: string; options?: { type?: string } }) {
          const blobUrl = `blob:precision-${createdBlobs.length + 1}`;
          createdBlobs.push({ parts: blob.parts ?? [], type: blob.type ?? blob.options?.type, blobUrl });
          return blobUrl;
        },
        revokeObjectURL() {},
      },
      localStorage: { getItem: () => null, setItem: () => {} },
      setTimeout: (fn: () => void) => {
        fn();
        return 1;
      },
      clearTimeout: () => {},
      encodeURIComponent,
      JSON,
      Array,
      Object,
      Map,
      Set,
      Number,
      String,
      Boolean,
      Math,
      Date,
      Error,
      Promise,
    };
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;

    vm.runInNewContext(appMatch[1], sandbox, { filename: "studio-precision-3tab.js" });
    await flushMicrotasks();

    // 1. Launcher quick-sample launch -> Step 1 ("overview") default active + live workflow strip
    const quickBtn = dom.document.getElementById("launcher-quick-demo-btn")!;
    quickBtn.click();
    await flushMicrotasks();
    assert.equal(openDemoCalls, 1);
    assert.equal(dom.byId.get("tab-btn-overview")!.getAttribute("aria-selected"), "true");
    assert.equal(dom.byId.get("tab-panel-overview")!.classList.contains("hidden"), false);
    assert.equal(dom.byId.get("overview-gate-status")!.textContent, "闸门已编译");
    assert.ok(dom.byId.get("overview-next-review-btn")!.textContent.includes("查看 2 项待裁决"));
    assert.equal(dom.byId.get("overview-pane-preview")!.tagName, "SECTION");
    assert.equal(dom.byId.get("overview-pane-matrix")!.tagName, "DETAILS");
    assert.equal(dom.byId.get("overview-pane-privacy")!.tagName, "DETAILS");

    // 2. Help modal open/Escape/re-open/close + compliance notice copy inside modal
    dom.byId.get("help-drawer-btn")!.click();
    assert.ok(dom.byId.get("help-modal")!.classList.contains("show"));
    assert.ok(dom.byId.get("health-compliance-notice")!.textContent.includes("data_health_index"));
    dom.dispatchDocEvent("keydown", { key: "Escape", target: dom.byId.get("help-modal")! });
    assert.equal(dom.byId.get("help-modal")!.classList.contains("show"), false);
    dom.byId.get("health-help-btn")!.click();
    assert.ok(dom.byId.get("help-modal")!.classList.contains("show"));
    dom.byId.get("close-help-btn")!.click();
    assert.equal(dom.byId.get("help-modal")!.classList.contains("show"), false);

    // 3. Tab 2 Overview: 3-stage trajectory + full columnSummaries + inline Stage-2 expand without jumping tab
    const afterMetaText = dom.byId.get("health-after-meta")!.textContent;
    assert.ok(afterMetaText.includes("基线 71.5 → 自动 86.2"), `Expected trajectory baseline->auto, got: ${afterMetaText}`);
    assert.ok(afterMetaText.includes("全拍板预期 94.0"), `Expected potential score, got: ${afterMetaText}`);

    const matrixBox = dom.byId.get("column-quality-matrix")!;
    const matrixText = matrixBox.textContent;
    assert.ok(matrixText.includes("订单号") && matrixText.includes("安全放行"));
    assert.ok(matrixText.includes("联系电话") && matrixText.includes("EXCLUDE 物理剥离"));
    assert.ok(matrixText.includes("备注") && matrixText.includes("37M 净化"));
    assert.ok(matrixText.includes("表级病灶（不计入单列误判，共 1 项）"));

    const expandBtns = matrixBox.findAll((n) => n.classList.contains("matrix-expand-btn"));
    assert.ok(expandBtns.length >= 2);
    expandBtns[1].click();
    assert.equal(dom.byId.get("tab-btn-overview")!.getAttribute("aria-selected"), "true", "Expanding matrix detail must stay on Overview tab");
    assert.ok(matrixBox.findAll((n) => n.classList.contains("matrix-detail-tr")).length >= 1);

    // Raw vs Clean 8-row preview toggle
    assert.equal(dom.byId.get("preview-mode-raw")!.getAttribute("aria-selected"), "true");
    assert.ok(dom.byId.get("table-preview-body")!.textContent.includes("[EXCLUDED]"));
    dom.byId.get("preview-mode-clean")!.click();
    assert.equal(dom.byId.get("preview-mode-clean")!.getAttribute("aria-selected"), "true");
    assert.ok(dom.byId.get("table-preview-meta")!.textContent.includes("洁净视图"));

    // 4-layer outbound attribution bars
    dom.byId.get("toggle-outbound")!.click();
    await flushMicrotasks();
    const outboundText = dom.byId.get("outbound-drawer")!.textContent;
    assert.ok(outboundText.includes("L1 列级规则") && outboundText.includes("L4 本地 37M NER"));

    // Active-table 37M NER test
    dom.byId.get("ner-sandbox-active-table")!.click();
    await flushMicrotasks();
    const nerPost = fetchCalls.find((c) => c.url === "/api/privacy/ner-sandbox" && String(c.body || "").includes("useActiveTableSample"));
    assert.ok(nerPost && JSON.parse(nerPost.body || "{}").useActiveTableSample === true);
    assert.ok(dom.byId.get("ner-sandbox-meta")!.textContent.includes("3.0 ms"));
    const nerResultText = dom.byId.get("ner-sandbox-result")!.textContent;
    assert.ok(nerResultText.includes("当前表样本 · 备注 #18"));
    assert.ok(nerResultText.includes("[REDACTED_NAME]"));

    // 4. Workflow CTA & Keyboard Arrow navigation across Overview <-> Review <-> Delivery
    dom.byId.get("overview-next-review-btn")!.click();
    await flushMicrotasks();
    assert.equal(dom.byId.get("tab-btn-review")!.getAttribute("aria-selected"), "true");
    dom.byId.get("tab-btn-delivery")!.click();
    assert.equal(dom.byId.get("tab-btn-delivery")!.getAttribute("aria-selected"), "true");
    dom.byId.get("tab-btn-delivery")!.focus();
    dom.dispatchDocEvent("keydown", { key: "ArrowLeft", target: dom.byId.get("tab-btn-delivery")! });
    await flushMicrotasks();
    assert.equal(dom.byId.get("tab-btn-review")!.getAttribute("aria-selected"), "true");

    // 5. Tab 3 Review: column distribution omitted, detailed adjudication plan & Diff wrap shown; unit-mix disables Approve
    const detailPanel = dom.byId.get("detail-panel")!;
    assert.equal(detailPanel.textContent.includes("列分布"), false, "Review panel must remove 列分布 widget");
    assert.equal(detailPanel.textContent.includes("字段分布"), false, "Review panel must remove 字段分布 widget");
    assert.equal(detailPanel.textContent.includes("字段画像"), false, "Review panel must remove 字段画像 widget");
    const planBox = dom.document.getElementById("case-adjudication-plan");
    assert.ok(planBox, "Slim verdict strip must be rendered");
    assert.ok(planBox!.classList.contains("verdict-strip"));
    assert.ok(dom.document.getElementById("detail-open-evidence-btn"));
    assert.equal(detailPanel.findAll((n) => n.classList.contains("decision-btn") && n.classList.contains("tone-ok"))[0]?.disabled, false);
    assert.ok(detailPanel.findAll((n) => n.id === "case-stage2-details").length === 1);
    assert.ok(detailPanel.findAll((n) => n.classList.contains("wrap-cell")).length >= 2);
    assert.ok(detailPanel.findAll((n) => n.classList.contains("cell-conflict-diff")).length >= 2);
    assert.ok(detailPanel.textContent.includes("订单号=20260001002 | 限行说明=暂无信息"));
    assert.ok(dom.document.getElementById("case-conservation-impact")!.textContent.includes("隔离：移出"));

    const unitCaseBtn = dom.byId.get("case-queue")!.findAll((n) => n.getAttribute("data-case-id") === "case-u1")[0];
    assert.ok(unitCaseBtn, "Expected unit-mix case in queue");
    unitCaseBtn.click();
    await flushMicrotasks();
    const unitApproveBtn = detailPanel.findAll((n) => n.classList.contains("decision-btn") && n.classList.contains("tone-ok"))[0];
    assert.equal(unitApproveBtn?.disabled, true, "Quarantine-only unit-mix case must disable 批准 button");
    assert.ok(dom.document.getElementById("case-adjudication-plan")!.textContent.includes("建议隔离"));
    assert.equal(detailPanel.textContent.includes("列分布"), false, "Must omit numeric histogram on unit-mix case");
    assert.equal(detailPanel.textContent.includes("字段分布"), false, "Must omit distribution on unit-mix case");

    dom.byId.get("recheck-target-path")!.value = "examples/sample-data/clinic_minimal_next_month.csv";
    dom.byId.get("cross-period-recheck-btn")!.click();
    await flushMicrotasks();
    const recheckPost = fetchCalls.find((c) => c.url === "/api/batch-recheck");
    assert.deepEqual(JSON.parse(recheckPost?.body || "{}"), { targetPath: "examples/sample-data/clinic_minimal_next_month.csv" });
    const heroBox = dom.document.getElementById("cross-period-hero")!;
    assert.ok(heroBox.textContent.includes("-14 行") && heroBox.textContent.includes("0 B · 0 Token"));

    // 6. Tab 4 Delivery: AST 5-gate pipeline, GROUP BY retry label, tamper target, Dual-Track Delivery with green ONNX pill
    dom.byId.get("tab-btn-delivery")!.click();
    dom.byId.get("probe-sql")!.value = 'SELECT SUM("指标值") FROM raw_immutable_snapshot';
    dom.byId.get("probe-form")!.dispatchEvent("submit");
    await flushMicrotasks();
    assert.equal(dom.document.getElementById("probe-ast-pipeline")!.findAll((n) => n.classList.contains("ast-gate-chip")).length, 5);
    assert.ok(dom.byId.get("probe-result")!.textContent.includes("禁止直接 SUM"));
    const retryBtn = dom.document.getElementById("probe-bare-contrast")!.findAll((n) => n.classList.contains("probe-safe-retry-btn"))[0];
    assert.ok(retryBtn, "Bare contrast strip must offer safe retry button");
    assert.equal(retryBtn.textContent, "试跑合规分组查询");
    retryBtn.click();
    await flushMicrotasks();
    assert.ok(dom.byId.get("probe-result")!.textContent.includes("PASS · 返回 1 行"));

    dom.byId.get("tamper-drill-btn")!.click();
    await flushMicrotasks();
    assert.ok(dom.byId.get("tamper-drill-result")!.textContent.includes("clean_verified_view.泊位数 #1"));

    assert.ok(dom.byId.get("track-mcp-card") && dom.byId.get("track-static-card"));
    dom.byId.get("export-delivery-bundle")!.click();
    await flushMicrotasks();
    const checklist = dom.byId.get("static-purification-checklist")!;
    assert.ok(checklist.textContent.includes("本机 ONNX (int8)"));
    const nerBadge = checklist.findAll((n) => n.classList.contains("pill") && n.textContent.includes("本机 ONNX (int8)"))[0];
    assert.ok(nerBadge && nerBadge.classList.contains("ok"), "Active local ONNX NER must render green ok pill");
    assert.ok(downloads.some((d) => d.download === "clinic_minimal_demo_clean.xlsx"));
  });

  it("hardens Launcher Col 2 local path error and negative health delta display", async () => {
    const token = "99887766".repeat(8);
    const studioHtml = renderStudioHtml({ sessionToken: token });
    const appMatch = studioHtml.match(/<script id="dataclinic-studio-app">([\s\S]*?)<\/script>/);
    assert.ok(appMatch);

    const dom = createMiniDocumentFromHtml(studioHtml);
    let hasSession = false;

    const sandbox: Record<string, unknown> = {
      document: dom.document,
      fetch: async (url: string) => {
        const jsonRes = (status: number, data: unknown) => ({
          ok: status >= 200 && status < 300,
          status,
          async json() { return data; },
          async text() { return JSON.stringify(data); },
        });
        if (url === "/api/state") {
          if (!hasSession) {
            return jsonRes(200, { hasSession: false, distillMode: "offline", privacyMode: "offline", cases: [], rules: [], excludedColumns: [], conservation: { raw: 0, clean: 0, quarantined: 0, deduplicated: 0 } });
          }
          return jsonRes(200, {
            hasSession: true,
            sessionId: "sess-neg-delta",
            runId: "run-neg-delta",
            sourceFile: "neg.csv",
            sourceSha256: "d".repeat(64),
            privacyMode: "offline",
            gateAvailable: true,
            healthIndex: {
              score: 80.0,
              grade: "B",
              afterEstimate: { score: 78.0, grade: "B" },
              potentialAfterAllResolved: { score: 78.0, grade: "B" },
              dimensions: [{ key: "format_consistency", label: "格式一致性", score: 80 }],
            },
            conservation: { raw: 10, clean: 9, quarantined: 1, deduplicated: 0 },
            excludedColumns: [],
            cases: [],
            rules: [],
            backtests: {},
            auditSummary: { entryCount: 1, headHash: "e".repeat(64), valid: true },
          });
        }
        if (url === "/api/sources/inspect-path") {
          return jsonRes(400, { ok: false, error: { code: "SCHEMA_INVALID", message: "文件不存在：bad.csv" } });
        }
        if (url === "/api/runs") return jsonRes(200, { ok: true, data: { runs: [] } });
        if (url === "/api/demo-presets") return jsonRes(200, { ok: true, data: { datasets: [], sqlProbes: [] } });
        return jsonRes(200, { ok: true, data: {} });
      },
      localStorage: { getItem: () => null, setItem: () => {} },
      setTimeout: (fn: () => void) => { fn(); return 1; },
      clearTimeout: () => {},
      encodeURIComponent,
      JSON,
      Array,
      Object,
      Map,
      Set,
      Number,
      String,
      Boolean,
      Math,
      Date,
      Error,
      Promise,
    };
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;

    vm.runInNewContext(appMatch[1], sandbox, { filename: "studio-neg-delta.js" });
    await flushMicrotasks();

    dom.document.getElementById("launcher-path-input")!.value = "bad.csv";
    dom.document.getElementById("launcher-inspect-btn")!.click();
    await flushMicrotasks();
    const col2Err = dom.document.getElementById("launcher-path-err");
    assert.ok(col2Err && col2Err.textContent.includes("文件不存在：bad.csv"));

    hasSession = true;
    dom.byId.get("alert-reload")!.click();
    await flushMicrotasks();
    const metaText = dom.byId.get("health-after-meta")!.textContent;
    assert.ok(metaText.includes("-2.0"), `Expected -2.0 negative delta, got: ${metaText}`);
    assert.equal(metaText.includes("+-"), false, "Must never render +- for negative health delta");
    assert.equal(dom.byId.get("overview-gate-status")!.textContent, "闸门已编译");
  });

  it("renders #settings-drawer-btn and #settings-modal, tests connectivity, saves settings without leaking keys, and closes on Escape", async () => {
    const token = "11223344".repeat(8);
    const studioHtml = renderStudioHtml({ sessionToken: token });
    assertZeroExternalAndUnsafeDom(studioHtml, "studio-settings-modal");
    const appMatch = studioHtml.match(/<script id="dataclinic-studio-app">([\s\S]*?)<\/script>/);
    assert.ok(appMatch);

    const dom = createMiniDocumentFromHtml(studioHtml);
    const fetchCalls: Array<{ url: string; method: string; body?: string }> = [];
    const presets = [
      {
        id: "ollama-local",
        label: "Ollama 本地",
        endpoint: "http://127.0.0.1:11434/v1",
        modelId: "qwen2.5:14b",
        recommendedMode: "local-llm",
      },
      {
        id: "deepseek-api",
        label: "DeepSeek 国内直连 · V4.1-Flash-1017 (api.deepseek.com)",
        endpoint: "https://api.deepseek.com/v1",
        modelId: "deepseek-flash",
        recommendedMode: "redacted",
      },
    ];
    let savedConfig = {
      mode: "offline",
      distillMode: "offline",
      defaultPrivacyMode: "offline",
      privacyMode: "offline",
      modelId: "deepseek-flash",
      endpoint: "http://127.0.0.1:3425/v1",
      endpointSource: "env-or-default",
      hasApiKey: false,
      apiKeyMasked: "",
      apiKeySource: "none",
      complianceValid: true,
      complianceError: null as string | null,
      presets,
    };

    const sandbox: Record<string, unknown> = {
      document: dom.document,
      fetch: async (url: string, init?: { method?: string; body?: string }) => {
        fetchCalls.push({ url, method: init?.method ?? "GET", body: init?.body });
        const jsonRes = (status: number, data: unknown) => ({
          ok: status >= 200 && status < 300,
          status,
          async json() { return data; },
          async text() { return JSON.stringify(data); },
        });
        if (url === "/api/state") {
          return jsonRes(200, {
            hasSession: false,
            distillMode: savedConfig.distillMode,
            privacyMode: savedConfig.defaultPrivacyMode,
            modelId: savedConfig.modelId,
            llmConfig: savedConfig,
            gatewayConfig: {
              profile: "commerce",
              billingMode: "local-key",
              maxRows: 50,
              maxOffset: 100,
              maxConcurrentPerCaller: 2,
              maxRequestsPerMinute: 60,
              maxDailyCalls: 200,
              maxDailyRows: 500,
              billingVerifyEndpoint: "",
              hasBillingSecret: true,
              billingSecretMasked: "sec***9999",
              meteringPushEndpoint: "",
              meteringSecretMasked: "",
              hasMeteringSecret: false,
            },
            cases: [],
            rules: [],
            excludedColumns: [],
            conservation: { raw: 0, clean: 0, quarantined: 0, deduplicated: 0 },
          });
        }
        if (url === "/api/settings/llm" && (!init?.method || init.method === "GET")) {
          return jsonRes(200, { ok: true, data: savedConfig });
        }
        if (url === "/api/settings/llm/test") {
          return jsonRes(200, {
            ok: true,
            data: {
              reachable: true,
              status: 200,
              latencyMs: 18,
              discoveredModels: ["qwen2.5:14b"],
            },
          });
        }
        if (url === "/api/settings/llm" && init?.method === "POST") {
          const body = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
          savedConfig = {
            ...savedConfig,
            mode: String(body.mode ?? savedConfig.mode),
            distillMode: String(body.distillMode ?? savedConfig.distillMode),
            defaultPrivacyMode: String(body.defaultPrivacyMode ?? savedConfig.defaultPrivacyMode),
            modelId: String(body.modelId ?? savedConfig.modelId),
            endpoint: String(body.endpoint ?? savedConfig.endpoint),
            endpointSource: "studio",
            hasApiKey: Boolean(body.apiKey),
            apiKeyMasked: body.apiKey ? "sk-***5678" : "",
            apiKeySource: body.apiKey ? "studio" : "none",
          };
          return jsonRes(200, { ok: true, data: savedConfig });
        }
        if (url === "/api/runs") return jsonRes(200, { ok: true, data: { runs: [] } });
        if (url === "/api/demo-presets") return jsonRes(200, { ok: true, data: { datasets: [], sqlProbes: [] } });
        return jsonRes(200, { ok: true, data: {} });
      },
      localStorage: { getItem: () => null, setItem: () => {} },
      setTimeout: (fn: () => void) => { fn(); return 1; },
      clearTimeout: () => {},
      encodeURIComponent,
      JSON,
      Array,
      Object,
      Map,
      Set,
      Number,
      String,
      Boolean,
      Math,
      Date,
      Error,
      Promise,
    };
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;

    vm.runInNewContext(appMatch[1], sandbox, { filename: "studio-settings-modal.js" });
    await flushMicrotasks();

    const settingsBtn = dom.byId.get("settings-drawer-btn")!;
    const settingsModal = dom.byId.get("settings-modal")!;
    settingsBtn.click();
    await flushMicrotasks();
    assert.equal(settingsModal.className, "modal-backdrop show");

    const presetSel = dom.byId.get("settings-preset-select")!;
    assert.ok(presetSel.children.length >= 3, "Settings preset dropdown must populate from llmConfig.presets");
    presetSel.value = "ollama-local";
    presetSel.dispatchEvent("change");
    assert.equal(dom.byId.get("settings-endpoint-input")!.value, "http://127.0.0.1:11434/v1");
    assert.equal(dom.byId.get("settings-mode-select")!.value, "local-llm");
    assert.equal(dom.byId.get("settings-scan-mode-select")!.value, "local-llm", "Preset must sync scan default mode too");

    const allowCustomCb = dom.byId.get("settings-allow-custom-endpoint")! as MiniElement & { checked?: boolean };
    allowCustomCb.checked = true;
    allowCustomCb.dispatchEvent("change");

    const keyInputEl = dom.byId.get("settings-apikey-input")! as MiniElement & { type?: string };
    keyInputEl.value = "sk-ui-secret-5678";
    dom.byId.get("settings-toggle-apikey-btn")!.click();
    assert.equal(keyInputEl.type, "text", "Show/hide button must reveal API key input");
    dom.byId.get("settings-toggle-apikey-btn")!.click();
    assert.equal(keyInputEl.type, "password", "Second click must mask API key input again");

    dom.byId.get("settings-test-btn")!.click();
    await flushMicrotasks();
    assert.ok(dom.byId.get("settings-feedback")!.textContent.includes("连通正常"));
    const testCall = fetchCalls.find((c) => c.url === "/api/settings/llm/test" && c.method === "POST");
    assert.ok(testCall && JSON.parse(testCall.body ?? "{}").allowCustomEndpoint === true);

    dom.byId.get("settings-save-btn")!.click();
    await flushMicrotasks();
    assert.equal(settingsModal.className, "modal-backdrop", "Saving settings must close #settings-modal");
    assert.equal(keyInputEl.value, "", "Password input must be cleared after save");
    const saveCall = fetchCalls.find((c) => c.url === "/api/settings/llm" && c.method === "POST");
    assert.ok(saveCall);
    const savedPayload = JSON.parse(saveCall.body ?? "{}") as Record<string, unknown>;
    assert.equal(savedPayload.apiKey, "sk-ui-secret-5678");
    assert.equal(savedPayload.endpoint, "http://127.0.0.1:11434/v1");
    assert.equal(savedPayload.allowCustomEndpoint, true);

    settingsBtn.click();
    await flushMicrotasks();
    assert.equal(settingsModal.className, "modal-backdrop show");
    dom.byId.get("settings-model-input")!.value = "qwen2.5:32b";
    dom.byId.get("settings-clear-apikey-btn")!.click();
    assert.equal(
      dom.byId.get("settings-model-input")!.value,
      "qwen2.5:32b",
      "Clearing API key must not overwrite unsaved edits in other LLM fields",
    );
    dom.byId.get("settings-tab-gateway")!.click();
    dom.byId.get("gw-max-rows")!.value = "35";
    dom.byId.get("gw-max-rows")!.dispatchEvent("input");
    assert.ok(
      dom.byId.get("gw-cli-preview")!.value.includes("--max-rows 35"),
      "Gateway CLI command preview must update live as limits change",
    );
    dom.byId.get("settings-tab-llm")!.click();
    dom.byId.get("settings-tab-gateway")!.click();
    assert.equal(
      dom.byId.get("gw-max-rows")!.value,
      "35",
      "Switching back to Gateway tab must preserve unsaved gateway edits",
    );
    dom.byId.get("gw-clear-billing-secret")!.click();
    assert.equal(
      dom.byId.get("gw-max-rows")!.value,
      "35",
      "Clearing billing secret must not overwrite unsaved edits in other gateway fields",
    );
    assert.ok(
      dom.byId.get("gw-status-row")!.textContent.includes("验签密钥：待清除"),
      "Clearing billing secret must still update status pill",
    );
    dom.dispatchDocEvent("keydown", { key: "Escape" });
    assert.equal(settingsModal.className, "modal-backdrop", "Escape must close #settings-modal");
  });

  it("supports returning Home, resuming the overview, Step 3 sub-views, and Step 2 secondary modals", async () => {
    const token = "aa55aa55".repeat(8);
    const studioHtml = renderStudioHtml({ sessionToken: token });
    assertZeroExternalAndUnsafeDom(studioHtml, "studio-home-subtabs");
    const appMatch = studioHtml.match(/<script id="dataclinic-studio-app">([\s\S]*?)<\/script>/);
    assert.ok(appMatch);

    const dom = createMiniDocumentFromHtml(studioHtml);
    const sampleState = {
      hasSession: true,
      sessionId: "sess-home-nav",
      runId: "run-home-nav",
      sourceFile: "orders_demo.csv",
      sourceFormat: "csv",
      sourceSha256: "a".repeat(64),
      privacyMode: "offline",
      distillMode: "offline",
      gateAvailable: true,
      healthIndex: {
        score: 84.0,
        grade: "B",
        afterEstimate: { score: 94.0, grade: "A" },
        dimensions: [{ key: "format_consistency", label: "格式一致性", score: 84 }],
      },
      conservation: { raw: 10, clean: 9, quarantined: 1, deduplicated: 0 },
      excludedColumns: ["联系电话"],
      columnSummaries: [
        { name: "订单号", inferredType: "text", nullCount: 0, emptyCount: 0, distinctCount: 10, privacyDisposition: "safe" },
        { name: "联系电话", inferredType: "text", nullCount: 0, emptyCount: 0, distinctCount: 10, isSensitive: true, privacyDisposition: "excluded" },
      ],
      tablePreview: {
        columns: ["订单号", "联系电话"],
        cleanColumns: ["订单号"],
        excludedColumns: ["联系电话"],
        rawRedactedRows: [{ 订单号: "A1", 联系电话: "[EXCLUDED]" }],
        cleanPreviewRows: [{ 订单号: "A1" }],
      },
      cases: [
        {
          caseId: "case-1",
          sourceSha256: "a".repeat(64),
          caseVersion: "v1",
          status: "AWAITING_HUMAN",
          findingId: "nonai-sentinel-备注",
          title: "伪空值占位词",
          affectedCount: 2,
          canApprove: true,
          canQuarantine: true,
        },
        {
          caseId: "case-2",
          sourceSha256: "a".repeat(64),
          caseVersion: "v1",
          status: "AUTO_APPROVED",
          findingId: "nonai-float-drift-金额",
          title: "浮点漂移",
          affectedCount: 1,
        },
      ],
      rules: [],
      backtests: {},
    };

    const sandbox: Record<string, unknown> = {
      document: dom.document,
      fetch: async (url: string) => {
        const jsonRes = (status: number, data: unknown) => ({
          ok: status >= 200 && status < 300,
          status,
          async json() { return data; },
          async text() { return JSON.stringify(data); },
        });
        if (url === "/api/state") return jsonRes(200, sampleState);
        if (url === "/api/runs") return jsonRes(200, { ok: true, data: { runs: [{ runId: "run-home-nav", sourceFile: "orders_demo.csv", pendingCount: 1, hasGate: true }] } });
        if (url === "/api/demo-presets") return jsonRes(200, { ok: true, data: { datasets: [{ id: "d1", label: "clinic_minimal_demo.csv", fileName: "clinic_minimal_demo.csv", path: "examples/sample-data/clinic_minimal_demo.csv", available: true }], sqlProbes: [] } });
        if (url === "/api/verify") return jsonRes(200, { ok: true, valid: true, nodes: [], gate: { available: true, ok: true, allChecksPassed: true, checks: [] } });
        if (url.startsWith("/api/cases/") && url.endsWith("/evidence")) return jsonRes(200, { ok: true, data: { view: sampleState.cases[0] } });
        return jsonRes(200, { ok: true, data: {} });
      },
      localStorage: { getItem: () => null, setItem: () => {} },
      setTimeout: (fn: () => void) => { fn(); return 1; },
      clearTimeout: () => {},
      encodeURIComponent,
      JSON,
      Array,
      Object,
      Map,
      Set,
      Number,
      String,
      Boolean,
      Math,
      Date,
      Error,
      Promise,
    };
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;

    vm.runInNewContext(appMatch[1], sandbox, { filename: "studio-home-subtabs.js" });
    await flushMicrotasks();

    // Active session starts in workbench with #back-home-btn visible and launcher hidden
    assert.equal(dom.byId.get("back-home-btn")!.classList.contains("hidden"), false);
    assert.equal(dom.byId.get("launcher-shell")!.classList.contains("hidden"), true);
    assert.equal(dom.byId.get("studio-tabs-root")!.classList.contains("hidden"), false);
    assert.equal(dom.byId.get("brand-home-btn")!.getAttribute("data-home-nav"), "on");

    // Step 1 presents the preview alongside collapsible column quality and privacy sections.
    assert.equal(dom.byId.get("overview-pane-preview")!.classList.contains("hidden"), false);
    assert.equal(dom.byId.get("overview-pane-matrix")!.tagName, "DETAILS");
    assert.equal(dom.byId.get("overview-pane-privacy")!.tagName, "DETAILS");
    assert.ok(dom.byId.get("table-preview-body")!.textContent.includes("[EXCLUDED]"));
    dom.byId.get("preview-mode-clean")!.click();
    assert.ok(dom.byId.get("table-preview-body")!.textContent.includes("A1"));
    assert.equal(dom.byId.get("table-preview-body")!.textContent.includes("[EXCLUDED]"), false);

    // Clicking #back-home-btn navigates back to Home launcher & shows #launcher-resume-session-btn
    dom.byId.get("back-home-btn")!.click();
    await flushMicrotasks();
    assert.equal(dom.byId.get("launcher-shell")!.classList.contains("hidden"), false);
    assert.equal(dom.byId.get("studio-tabs-root")!.classList.contains("hidden"), true);
    assert.equal(dom.byId.get("back-home-btn")!.classList.contains("hidden"), true);
    assert.equal(dom.byId.get("brand-home-btn")!.getAttribute("data-home-nav"), "off");

    const resumeBtn = dom.document.getElementById("launcher-resume-session-btn");
    assert.ok(resumeBtn, "Returning Home with an active session must expose #launcher-resume-session-btn");

    // Keyboard J shortcut must NOT jump into review tab while browsing Home
    dom.dispatchDocEvent("keydown", { key: "j", target: { tagName: "BODY" } });
    assert.equal(dom.byId.get("tab-btn-overview")!.getAttribute("aria-selected"), "true");

    // Clicking #launcher-resume-session-btn returns to the current overview and preview mode.
    resumeBtn.click();
    assert.equal(dom.byId.get("launcher-shell")!.classList.contains("hidden"), true);
    assert.equal(dom.byId.get("studio-tabs-root")!.classList.contains("hidden"), false);
    assert.equal(dom.byId.get("overview-pane-preview")!.classList.contains("hidden"), false);
    assert.equal(dom.byId.get("preview-mode-clean")!.getAttribute("aria-selected"), "true");

    // Clicking #brand-home-btn also opens Home, and Escape resumes active session
    dom.byId.get("brand-home-btn")!.click();
    await flushMicrotasks();
    assert.equal(dom.byId.get("launcher-shell")!.classList.contains("hidden"), false);
    dom.dispatchDocEvent("keydown", { key: "Escape" });
    assert.equal(dom.byId.get("launcher-shell")!.classList.contains("hidden"), true);

    // Step 2 secondary modals: rules drawer (#close-rules-drawer-btn) and #recheck-modal
    dom.byId.get("tab-btn-review")!.click();
    await flushMicrotasks();
    dom.byId.get("toggle-recheck-modal-btn")!.click();
    assert.equal(dom.byId.get("recheck-modal")!.className, "modal-backdrop show");
    dom.dispatchDocEvent("keydown", { key: "Escape" });
    assert.equal(dom.byId.get("recheck-modal")!.className, "modal-backdrop");

    dom.byId.get("toggle-rules-drawer")!.click();
    assert.equal(dom.byId.get("rules-drawer")!.classList.contains("hidden"), false);
    dom.byId.get("close-rules-drawer-btn")!.click();
    assert.equal(dom.byId.get("rules-drawer")!.classList.contains("hidden"), true);

    // Step 3 secondary sub-views: default sql -> verify -> export
    dom.byId.get("tab-btn-delivery")!.click();
    assert.equal(dom.byId.get("delivery-pane-sql")!.classList.contains("hidden"), false);
    assert.equal(dom.byId.get("delivery-pane-verify")!.classList.contains("hidden"), true);
    assert.ok(dom.byId.get("delivery-verdict")!.textContent.includes("还不能交付"));
    assert.ok(dom.byId.get("delivery-verdict")!.textContent.includes("原表 10"));
    assert.equal(dom.byId.get("delivery-preview-title")!.textContent, "洁净视图抽样");
    assert.ok(dom.byId.get("delivery-preview-stage")!.textContent.includes("A1"));
    assert.ok(dom.byId.get("delivery-readiness-list")!.textContent.includes("已剥离 1 列"));
    assert.equal(dom.byId.get("delivery-pane-sql")!.classList.contains("is-sparse"), false);
    assert.equal(dom.byId.get("delivery-pane-export")!.classList.contains("hidden"), true);

    dom.byId.get("delivery-subtab-verify")!.click();
    assert.equal(dom.byId.get("delivery-subtab-verify")!.getAttribute("aria-selected"), "true");
    assert.equal(dom.byId.get("delivery-pane-verify")!.classList.contains("hidden"), false);
    dom.byId.get("delivery-subtab-export")!.click();
    assert.equal(dom.byId.get("delivery-subtab-export")!.getAttribute("aria-selected"), "true");
    assert.equal(dom.byId.get("delivery-pane-export")!.classList.contains("hidden"), false);
  });

  it("supports equal multi-select & continuous multi-table uploads, the table selector, and Step 2 detail sub-views", async () => {
    const token = "cc33cc33".repeat(8);
    const studioHtml = renderStudioHtml({ sessionToken: token });
    assertZeroExternalAndUnsafeDom(studioHtml, "studio-multitable-detail-subtabs");
    const appMatch = studioHtml.match(/<script id="dataclinic-studio-app">([\s\S]*?)<\/script>/);
    assert.ok(appMatch);

    const dom = createMiniDocumentFromHtml(studioHtml);
    const uploadRequests: Array<{ filename: string; role: string; runId: string }> = [];
    const switchRequests: string[] = [];
    let activeSession = false;
    let currentRunId = "run-t1";
    const makeGroupState = (runId: string) => ({
      hasSession: true,
      sessionId: runId === "run-t2" ? "sess-mt-2" : "sess-mt-1",
      runId,
      sourceFile: runId === "run-t2" ? "r2.csv" : "r1.csv",
      sourceFormat: "csv",
      sourceSha256: (runId === "run-t2" ? "c" : "b").repeat(64),
      privacyMode: "offline",
      distillMode: "offline",
      gateAvailable: true,
      tableGroup: {
        groupId: "grp-1",
        activeRunId: runId,
        tables: [
          { runId: "run-t1", fileName: "r1.csv", healthScore: 80, pendingCount: 1 },
          { runId: "run-t2", fileName: "r2.csv", healthScore: 92, pendingCount: 0 },
        ],
      },
      healthIndex: { score: runId === "run-t2" ? 92.0 : 80.0, grade: runId === "run-t2" ? "A" : "B", dimensions: [{ key: "format_consistency", label: "格式一致性", score: 80 }] },
      conservation: { raw: 10, clean: 8, quarantined: 2, deduplicated: 0 },
      excludedColumns: [],
      cases: [
        {
          caseId: "case-mt-1",
          sourceSha256: "b".repeat(64),
          caseVersion: "v1",
          status: "AWAITING_HUMAN",
          findingId: "nonai-xtab-fk",
          title: "外键关联断链",
          affectedCount: 2,
          canApprove: false,
          canQuarantine: true,
        },
        {
          caseId: "case-mt-2",
          sourceSha256: "b".repeat(64),
          caseVersion: "v1",
          status: "AUTO_APPROVED",
          findingId: "nonai-float-drift-数量",
          title: "浮点漂移",
          affectedCount: 1,
        },
      ],
      rules: [],
      backtests: {},
    });

    const sandbox: Record<string, unknown> = {
      document: dom.document,
      fetch: async (url: string, init?: { headers?: Record<string, string>; body?: unknown }) => {
        const jsonRes = (status: number, data: unknown) => ({
          ok: status >= 200 && status < 300,
          status,
          async json() { return data; },
          async text() { return JSON.stringify(data); },
        });
        if (url === "/api/state") {
          if (!activeSession) {
            return jsonRes(200, { hasSession: false, distillMode: "offline", privacyMode: "offline", cases: [], rules: [], excludedColumns: [], conservation: { raw: 0, clean: 0, quarantined: 0, deduplicated: 0 } });
          }
          return jsonRes(200, makeGroupState(currentRunId));
        }
        if (url === "/api/sources/upload") {
          const hdrs = init?.headers || {};
          const rawName = decodeURIComponent(hdrs["X-Filename"] || "upload.csv");
          const role = hdrs["X-Upload-Role"] || "table";
          const runId = hdrs["X-Run-Id"] || "run-up-1";
          uploadRequests.push({ filename: rawName, role, runId });
          return jsonRes(200, {
            ok: true,
            data: { runId: "run-up-1", role: "table", storedName: rawName, filename: rawName, format: "csv", sheets: [], defaultSheet: null, sizeBytes: 180 },
          });
        }
        if (url === "/api/session/open") {
          activeSession = true;
          return jsonRes(200, { ok: true, data: { sourceFile: "r1.csv", runId: "run-t1" } });
        }
        if (url === "/api/session/switch-table") {
          const bodyObj = JSON.parse(String(init?.body || "{}")) as { runId?: string };
          if (bodyObj.runId) {
            currentRunId = bodyObj.runId;
            switchRequests.push(bodyObj.runId);
          }
          return jsonRes(200, { ok: true, data: { sourceFile: "r2.csv", runId: currentRunId } });
        }
        if (url === "/api/cases/case-mt-1/evidence") {
          return jsonRes(200, {
            ok: true,
            data: {
              view: {
                ...makeGroupState(currentRunId).cases[0],
                rootCause: "两表在关联场站编号上存在断链记录",
                suggestion: "隔离无匹配记录并人工核对",
                selectorSql: "SELECT _row_id FROM dataset WHERE station_id IS NOT NULL",
                recommendedOps: [{ op: "QuarantineRows", summary: "隔离断链记录" }],
                conservationImpact: { approve: { cleanDelta: 0, quarantinedDelta: 0 }, quarantine: { cleanDelta: -2, quarantinedDelta: 2 } },
                trialDiffs: [{ rowId: 1, column: "station_id", before: "S999", after: "→ quarantine_conflicts", reason: "外键缺失" }],
                conflictDiffColumns: ["station_id"],
                conflictSamples: [{ _row_id: 1, station_id: "S999" }],
              },
            },
          });
        }
        if (url === "/api/runs") return jsonRes(200, { ok: true, data: { runs: [] } });
        if (url === "/api/demo-presets") return jsonRes(200, { ok: true, data: { datasets: [], sqlProbes: [] } });
        if (url === "/api/verify") return jsonRes(200, { ok: true, valid: true, nodes: [], gate: { available: true, ok: true, allChecksPassed: true, checks: [] } });
        return jsonRes(200, { ok: true, data: {} });
      },
      localStorage: { getItem: () => null, setItem: () => {} },
      setTimeout: (fn: () => void) => { fn(); return 1; },
      clearTimeout: () => {},
      encodeURIComponent,
      JSON,
      Array,
      Object,
      Map,
      Set,
      Number,
      String,
      Boolean,
      Math,
      Date,
      Error,
      Promise,
    };
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;

    vm.runInNewContext(appMatch[1], sandbox, { filename: "studio-multitable-detail.js" });
    await flushMicrotasks();

    // 1. Multi-select boolean attribute present, no separate ref file input
    const fileInput = dom.document.getElementById("launcher-file-input")! as MiniElement & { multiple?: boolean; files?: unknown };
    assert.equal(fileInput.multiple, true, "File input must set boolean .multiple = true for macOS WKWebView NSOpenPanel");
    assert.equal(fileInput.getAttribute("multiple"), "", "File input must set multiple attribute");
    assert.equal(dom.document.getElementById("launcher-start-btn")!.textContent, "开始体检并编译闸门");

    // 2. Upload 1st table (a.csv), then drag-drop 2nd table (b.csv) -> BOTH staged equally via X-Upload-Role: table
    fileInput.files = [{ name: "a.csv", size: 180 }];
    fileInput.dispatchEvent("change");
    await flushMicrotasks();
    assert.equal(uploadRequests.length, 1);
    assert.equal(uploadRequests[0].role, "table");

    const dropzone = dom.byId.get("launcher-shell")!.findAll((n) => n.classList.contains("dropzone"))[0]!;
    assert.ok(dropzone.classList.contains("has-files"));
    assert.ok(dropzone.textContent.includes("添加更多表格"));
    dropzone.dispatchEvent("drop", { dataTransfer: { files: [{ name: "b.csv", size: 180 }] } });
    await flushMicrotasks();
    assert.equal(uploadRequests.length, 2);
    assert.equal(uploadRequests[1].role, "table");
    assert.equal(uploadRequests[1].runId, "run-up-1");

    const uploadListEl = dom.document.getElementById("launcher-upload-list")!;
    const uploadListText = uploadListEl.textContent;
    assert.ok(uploadListEl.classList.contains("launcher-staged-list"), "All staged tables must share the compact fixed-height list");
    assert.ok(uploadListText.includes("表 1") && uploadListText.includes("a.csv") && uploadListText.includes("表 2") && uploadListText.includes("b.csv"));
    assert.equal(uploadListText.includes("主表"), false, "Upload list must not label tables as 主表");
    assert.equal(uploadListText.includes("ref_1"), false, "Upload list must not label tables as ref_1");
    assert.equal(dom.document.getElementById("launcher-replace-primary-btn"), null);
    assert.equal(dom.document.getElementById("launcher-start-btn")!.textContent, "开始多表联合体检（2 张表）");

    // 3. Removing Table 1 keeps Table 2 cleanly as 表 1
    const removeBtns = uploadListEl.findAll((n) => n.classList.contains("ref-chip-rm"));
    assert.equal(removeBtns.length, 2);
    removeBtns[0]!.click();
    assert.equal(dom.document.getElementById("launcher-start-btn")!.textContent, "开始体检并编译闸门");

    // 4. Adding 2 more files produces 3 equal tables -> CTA reads 开始多表联合体检（3 张表）
    const nextFileInput = dom.document.getElementById("launcher-file-input")! as MiniElement & { files?: unknown };
    nextFileInput.files = [{ name: "r1.csv", size: 180 }, { name: "r2.csv", size: 180 }];
    nextFileInput.dispatchEvent("change");
    await flushMicrotasks();
    assert.equal(dom.document.getElementById("launcher-start-btn")!.textContent, "开始多表联合体检（3 张表）");

    // 5. Open session -> switch table through the selector, then inspect Step 2 details.
    dom.document.getElementById("launcher-start-btn")!.click();
    await flushMicrotasks();

    assert.equal(dom.document.getElementById("table-group-bar"), null);
    const tableSelect = dom.byId.get("active-table-select")!;
    assert.equal(tableSelect.classList.contains("hidden"), false);
    const [firstOption, secondOption] = tableSelect.children;
    assert.match(firstOption!.textContent, /r1\.csv.*80.*待裁.*1/);
    assert.match(secondOption!.textContent, /r2\.csv.*92.*待裁.*0/);
    tableSelect.value = "run-t2";
    tableSelect.dispatchEvent("change");
    await flushMicrotasks();
    assert.deepEqual(switchRequests, ["run-t2"]);
    assert.equal(dom.byId.get("active-table-select")!.value, "run-t2");

    dom.byId.get("tab-btn-review")!.click();
    await flushMicrotasks();

    assert.equal(dom.document.getElementById("detail-subtab-plan")!.getAttribute("aria-selected"), "true");
    assert.equal(dom.document.getElementById("detail-pane-plan")!.classList.contains("hidden"), false);
    assert.equal(dom.document.getElementById("detail-pane-diff")!.classList.contains("hidden"), true);
    assert.equal(dom.document.getElementById("detail-pane-evidence")!.classList.contains("hidden"), true);
    assert.ok(dom.document.getElementById("detail-open-diff-btn"), "Plan sub-view must offer 3-row quick preview link to Diff tab");

    dom.document.getElementById("detail-open-diff-btn")!.click();
    assert.equal(dom.document.getElementById("detail-subtab-diff")!.getAttribute("aria-selected"), "true");
    assert.equal(dom.document.getElementById("detail-pane-diff")!.classList.contains("hidden"), false);
    assert.equal(dom.document.getElementById("detail-pane-plan")!.classList.contains("hidden"), true);

    dom.document.getElementById("detail-subtab-evidence")!.click();
    assert.equal(dom.document.getElementById("detail-subtab-evidence")!.getAttribute("aria-selected"), "true");
    assert.equal(dom.document.getElementById("detail-pane-evidence")!.classList.contains("hidden"), false);

    // Switching to another case resets detail sub-tab back to `plan`
    const case2Btn = dom.byId.get("case-queue")!.findAll((n) => n.getAttribute("data-case-id") === "case-mt-2")[0]!;
    case2Btn.click();
    await flushMicrotasks();
    assert.equal(dom.document.getElementById("detail-subtab-plan")!.getAttribute("aria-selected"), "true");
    assert.equal(dom.document.getElementById("detail-pane-plan")!.classList.contains("hidden"), false);
  });

  it("translates OpenCode Go 400 x-opencode-session error and separates launcher error actions cleanly without toast duplication", async () => {
    const token = "55aa55aa".repeat(8);
    const studioHtml = renderStudioHtml({ sessionToken: token });
    assertZeroExternalAndUnsafeDom(studioHtml, "studio-launcher-error-format");
    const appMatch = studioHtml.match(/<script id="dataclinic-studio-app">([\s\S]*?)<\/script>/);
    assert.ok(appMatch);

    const dom = createMiniDocumentFromHtml(studioHtml);
    let nextOpenErr =
      "[single-agent] LLM failure (deepseek-v4.1-flash): 400 Request is missing x-opencode-session and cannot be routed efficiently.";
    const sandbox: Record<string, unknown> = {
      document: dom.document,
      fetch: async (url: string, init?: { method?: string }) => {
        const jsonRes = (status: number, data: unknown) => ({
          ok: status >= 200 && status < 300,
          status,
          async json() { return data; },
          async text() { return JSON.stringify(data); },
        });
        if (url === "/api/state") {
          return jsonRes(200, {
            hasSession: false,
            distillMode: "redacted",
            privacyMode: "redacted",
            llmConfig: { mode: "redacted", defaultPrivacyMode: "redacted", allowCustomEndpoint: true, presets: [] },
            cases: [],
            rules: [],
            excludedColumns: [],
            conservation: { raw: 0, clean: 0, quarantined: 0, deduplicated: 0 },
          });
        }
        if (url === "/api/session/open" && init?.method === "POST") {
          return jsonRes(500, {
            ok: false,
            error: {
              message: nextOpenErr,
            },
          });
        }
        if (url === "/api/runs") return jsonRes(200, { ok: true, data: { runs: [] } });
        if (url === "/api/demo-presets") return jsonRes(200, { ok: true, data: { datasets: [], sqlProbes: [] } });
        return jsonRes(200, { ok: true, data: {} });
      },
      localStorage: { getItem: () => null, setItem: () => {} },
      setTimeout: (fn: () => void) => { fn(); return 1; },
      clearTimeout: () => {},
      encodeURIComponent,
      JSON,
      Array,
      Object,
      Map,
      Set,
      Number,
      String,
      Boolean,
      Math,
      Date,
      Error,
      Promise,
    };
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;

    vm.runInNewContext(appMatch[1], sandbox, { filename: "studio-launcher-error.js" });
    await flushMicrotasks();

    const pathInput = dom.document.getElementById("launcher-path-input")!;
    pathInput.value = "/Users/tmp/fake.csv";
    pathInput.dispatchEvent("input");
    dom.document.getElementById("launcher-start-btn")!.click();
    await flushMicrotasks();

    const errBox = dom.document.getElementById("launcher-path-err")!;
    assert.ok(errBox, "Expected path launcher error box to render");
    assert.ok(errBox.textContent.includes("x-opencode-session"), "Should retain x-opencode-session context");
    assert.ok(errBox.textContent.includes("OpenCode Go"), "Should translate into clear Chinese guidance");
    const actionRow = errBox.findAll((n) => n.classList.contains("launcher-err-actions"))[0]!;
    assert.ok(actionRow, "Action buttons must live inside .launcher-err-actions below message");
    assert.ok(actionRow.textContent.includes("切回纯离线重试"));
    assert.ok(actionRow.textContent.includes("检查模型设置"));
    assert.equal(dom.byId.get("toast")!.textContent.includes("Request is missing x-opencode-session"), false, "Toast must stay short without duplicating the full wall of text");

    // Verify wall-clock timeout translation renders Chinese progress metrics cleanly via launcher UI
    nextOpenErr =
      "[single-agent] LLM wall-clock timeout exceeded (180000ms, model=deepseek-v4.1-flash, turns=1, llmCalls=0, toolCalls=0)";
    dom.document.getElementById("launcher-start-btn")!.click();
    await flushMicrotasks();
    const timeoutErrText = dom.document.getElementById("launcher-path-err")!.textContent;
    assert.ok(timeoutErrText.includes("180 秒"), `Expected translated timeout seconds, got: ${timeoutErrText}`);
    assert.ok(timeoutErrText.includes("deepseek-v4.1-flash"));
    assert.ok(timeoutErrText.includes("切回纯离线重试"));
  });

  it("opens the inline raw unmasked table viewer, paginates, searches, and triggers open-source", async () => {
    const token = "77889900".repeat(8);
    const studioHtml = renderStudioHtml({ sessionToken: token });
    assertZeroExternalAndUnsafeDom(studioHtml, "studio-raw-source-viewer");
    const appMatch = studioHtml.match(/<script id="dataclinic-studio-app">([\s\S]*?)<\/script>/);
    assert.ok(appMatch);

    const dom = createMiniDocumentFromHtml(studioHtml);
    const rawRowCalls: string[] = [];
    const openSourceActions: string[] = [];
    const sampleState = {
      hasSession: true,
      sessionId: "sess-raw-ui",
      runId: "run-raw-ui",
      sourceFile: "raw_demo.csv",
      sourceFormat: "csv",
      sourceSha256: "b".repeat(64),
      privacyMode: "offline",
      distillMode: "offline",
      gateAvailable: true,
      healthIndex: { score: 90, grade: "A", dimensions: [] },
      conservation: { raw: 3, clean: 3, quarantined: 0, deduplicated: 0 },
      excludedColumns: ["手机号"],
      columnSummaries: [],
      tablePreview: {
        columns: ["id", "手机号", "城市"],
        excludedColumns: ["手机号"],
        freeTextColumns: [],
        rawRedactedRows: [{ id: "R1", 手机号: "[物理剥离]", 城市: "杭州" }],
        cleanColumns: ["id", "城市"],
        cleanPreviewRows: [{ id: "R1", 城市: "杭州" }],
      },
      cases: [],
      rules: [],
      auditSummary: { entryCount: 1, headHash: "a".repeat(64), valid: true },
    };

    const sandbox: Record<string, unknown> = {
      document: dom.document,
      fetch: async (url: string, init?: { method?: string; body?: string }) => {
        const jsonRes = (status: number, data: unknown) => ({
          ok: status >= 200 && status < 300,
          status,
          async json() { return data; },
          async text() { return JSON.stringify(data); },
        });
        if (url === "/api/state") return jsonRes(200, sampleState);
        if (url.startsWith("/api/session/raw-rows")) {
          rawRowCalls.push(url);
          const isPage2 = url.includes("offset=50");
          return jsonRes(200, {
            ok: true,
            data: {
              sourceFile: "raw_demo.csv",
              totalRows: 60,
              filteredRows: 60,
              offset: isPage2 ? 50 : 0,
              limit: 50,
              columns: ["id", "手机号", "城市"],
              excludedColumns: ["手机号"],
              hasLocalFile: true,
              rows: isPage2
                ? [{ _row_id: 51, id: "R51", 手机号: "13900002222", 城市: "宁波" }]
                : [{ _row_id: 1, id: "R1", 手机号: "13812345678", 城市: "杭州" }],
            },
          });
        }
        if (url === "/api/session/open-source" && init?.method === "POST") {
          openSourceActions.push(String(JSON.parse(init.body ?? "{}").action ?? ""));
          return jsonRes(200, { ok: true, data: { action: "open", filename: "raw_demo.csv" } });
        }
        if (url === "/api/runs") return jsonRes(200, { ok: true, data: { runs: [] } });
        if (url === "/api/demo-presets") return jsonRes(200, { ok: true, data: { datasets: [], sqlProbes: [] } });
        return jsonRes(200, { ok: true, data: {} });
      },
      localStorage: { getItem: () => null, setItem: () => {} },
      setTimeout: (fn: () => void) => { fn(); return 1; },
      clearTimeout: () => {},
      encodeURIComponent,
      JSON,
      Array,
      Object,
      Map,
      Set,
      Number,
      String,
      Boolean,
      Math,
      Date,
      Error,
      Promise,
    };
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;

    vm.runInNewContext(appMatch[1], sandbox, { filename: "studio-raw-source-ui.js" });
    await flushMicrotasks();

    // Initial preview stays safe/redacted until user switches to raw source tab
    assert.equal(rawRowCalls.length, 0);
    assert.equal(dom.document.getElementById("top-raw-view-btn"), null);
    dom.document.getElementById("preview-mode-source")!.click();
    await flushMicrotasks();
    assert.equal(rawRowCalls.length, 1);
    assert.equal(dom.document.getElementById("preview-mode-source")!.getAttribute("aria-selected"), "true");
    assert.ok(dom.byId.get("table-preview-body")!.textContent.includes("13812345678"));
    assert.ok(dom.byId.get("table-preview-body")!.textContent.includes("仅本机查看"));

    // Next page advances raw rows
    dom.document.getElementById("raw-rows-next-btn")!.click();
    await flushMicrotasks();
    assert.equal(rawRowCalls.length, 2);
    assert.ok(rawRowCalls[1]!.includes("offset=50"));
    assert.ok(dom.byId.get("table-preview-body")!.textContent.includes("13900002222"));

    // Open native source file trigger works
    dom.document.getElementById("open-raw-source-btn")!.click();
    await flushMicrotasks();
    assert.deepEqual(openSourceActions, ["open"]);
  });

  it("fetches available models via #settings-fetch-models-btn, selects discovered models, and keeps discovered models on /chat/completions failure", async () => {
    const token = "44556677".repeat(8);
    const studioHtml = renderStudioHtml({ sessionToken: token });
    assertZeroExternalAndUnsafeDom(studioHtml, "studio-settings-models-ui");
    const appMatch = studioHtml.match(/<script id="dataclinic-studio-app">([\s\S]*?)<\/script>/);
    assert.ok(appMatch);

    const dom = createMiniDocumentFromHtml(studioHtml);
    const fetchCalls: Array<{ url: string; method: string; body?: string }> = [];
    let savedConfig = {
      mode: "redacted",
      distillMode: "redacted",
      defaultPrivacyMode: "redacted",
      privacyMode: "redacted",
      allowCustomEndpoint: true,
      modelId: "deepseek-flash",
      endpoint: "https://opencode.ai/zen/go/v1",
      endpointSource: "studio",
      hasApiKey: true,
      apiKeyMasked: "sk-***1234",
      apiKeySource: "studio",
      complianceValid: true,
      complianceError: null as string | null,
      presets: [
        {
          id: "deepseek-api",
          label: "DeepSeek 国内直连",
          endpoint: "https://api.deepseek.com/v1",
          modelId: "deepseek-flash",
          recommendedMode: "redacted",
        },
      ],
    };

    const sandbox: Record<string, unknown> = {
      document: dom.document,
      fetch: async (url: string, init?: { method?: string; body?: string }) => {
        fetchCalls.push({ url, method: init?.method ?? "GET", body: init?.body });
        const jsonRes = (status: number, data: unknown) => ({
          ok: status >= 200 && status < 300,
          status,
          async json() { return data; },
          async text() { return JSON.stringify(data); },
        });
        if (url === "/api/state") {
          return jsonRes(200, {
            hasSession: false,
            distillMode: savedConfig.distillMode,
            privacyMode: savedConfig.defaultPrivacyMode,
            modelId: savedConfig.modelId,
            llmConfig: savedConfig,
            gatewayConfig: {
              profile: "commerce",
              billingMode: "local-key",
              maxRows: 50,
              maxOffset: 100,
              maxConcurrentPerCaller: 2,
              maxRequestsPerMinute: 60,
              maxDailyCalls: 200,
              maxDailyRows: 500,
            },
            cases: [],
            rules: [],
            excludedColumns: [],
            conservation: { raw: 0, clean: 0, quarantined: 0, deduplicated: 0 },
          });
        }
        if (url === "/api/settings/llm" && (!init?.method || init.method === "GET")) {
          return jsonRes(200, { ok: true, data: savedConfig });
        }
        if (url === "/api/settings/llm/models" && init?.method === "POST") {
          return jsonRes(200, {
            ok: true,
            data: {
              reachable: true,
              status: 200,
              latencyMs: 25,
              endpoint: "https://opencode.ai/zen/go/v1",
              models: ["deepseek-v4.1-flash", "glm-4.7", "qwen3-coder"],
            },
          });
        }
        if (url === "/api/settings/llm/test" && init?.method === "POST") {
          return jsonRes(200, {
            ok: true,
            data: {
              reachable: false,
              status: 400,
              latencyMs: 32,
              endpoint: "https://opencode.ai/zen/go/v1",
              discoveredModels: ["model-alpha", "model-beta"],
              message: "HTTP 400 · unknown model bad-model",
            },
          });
        }
        if (url === "/api/settings/llm" && init?.method === "POST") {
          const body = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
          savedConfig = { ...savedConfig, modelId: String(body.modelId ?? savedConfig.modelId) };
          return jsonRes(200, { ok: true, data: savedConfig });
        }
        if (url === "/api/runs") return jsonRes(200, { ok: true, data: { runs: [] } });
        if (url === "/api/demo-presets") return jsonRes(200, { ok: true, data: { datasets: [], sqlProbes: [] } });
        return jsonRes(200, { ok: true, data: {} });
      },
      localStorage: { getItem: () => null, setItem: () => {} },
      setTimeout: (fn: () => void) => { fn(); return 1; },
      clearTimeout: () => {},
      encodeURIComponent,
      JSON,
      Array,
      Object,
      Map,
      Set,
      Number,
      String,
      Boolean,
      Math,
      Date,
      Error,
      Promise,
    };
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;

    vm.runInNewContext(appMatch[1], sandbox, { filename: "studio-settings-models-ui.js" });
    await flushMicrotasks();

    dom.byId.get("settings-drawer-btn")!.click();
    await flushMicrotasks();

    // 1. Fetch models populates select, clickable chips, and preserves datalist static preset
    dom.byId.get("settings-fetch-models-btn")!.click();
    await flushMicrotasks();

    const wrap = dom.byId.get("settings-discovered-models-wrap")!;
    assert.equal(wrap.className.includes("hidden"), false, "Discovered models section must reveal after fetch");
    const sel = dom.byId.get("settings-discovered-models-select")!;
    assert.equal(sel.children.length, 4);
    const chipsBox = dom.byId.get("settings-discovered-models-chips")!;
    assert.equal(chipsBox.children.length, 3);
    const datalist = dom.byId.get("settings-model-presets")!;
    assert.ok(studioHtml.includes('<option value="deepseek-flash"'));
    assert.ok(
      datalist.children.some(
        (opt) => (opt.value || opt.getAttribute("value")) === "glm-4.7" && opt.getAttribute("data-discovered") === "1",
      ),
    );

    // 2. Clicking a model chip updates #settings-model-input and saving sends the chosen modelId
    chipsBox.children[0]!.click();
    assert.equal(dom.byId.get("settings-model-input")!.value, "deepseek-v4.1-flash");
    assert.equal(sel.value, "deepseek-v4.1-flash");

    dom.byId.get("settings-save-btn")!.click();
    await flushMicrotasks();
    const saveCall = fetchCalls.find((c) => c.url === "/api/settings/llm" && c.method === "POST");
    assert.ok(saveCall);
    assert.equal(JSON.parse(saveCall.body ?? "{}").modelId, "deepseek-v4.1-flash");

    // 3. Re-open, test with failing /chat/completions that still returns discoveredModels, and pick via select
    dom.byId.get("settings-drawer-btn")!.click();
    await flushMicrotasks();
    dom.byId.get("settings-model-input")!.value = "bad-model";
    dom.byId.get("settings-test-btn")!.click();
    await flushMicrotasks();
    assert.ok(dom.byId.get("settings-feedback")!.textContent.includes("接口未就绪"));
    assert.equal(dom.byId.get("settings-discovered-models-wrap")!.className.includes("hidden"), false);

    sel.value = "model-beta";
    sel.dispatchEvent("change");
    assert.equal(dom.byId.get("settings-model-input")!.value, "model-beta");

    // 4. Empty modelId blocks save cleanly instead of silently discarding user intent
    const preSaveCount = fetchCalls.filter((c) => c.url === "/api/settings/llm" && c.method === "POST").length;
    dom.byId.get("settings-model-input")!.value = "   ";
    dom.byId.get("settings-save-btn")!.click();
    await flushMicrotasks();
    assert.ok(dom.byId.get("settings-feedback")!.textContent.includes("请输入或选择模型名称"));
    assert.equal(
      fetchCalls.filter((c) => c.url === "/api/settings/llm" && c.method === "POST").length,
      preSaveCount,
    );
  });

  it("renders data-first Step 1 overview sample, single-line topbar without hash clutter, and multi-column rowCells in Step 2 review", async () => {
    const token = "8899aabb".repeat(8);
    const studioHtml = renderStudioHtml({ sessionToken: token });
    assertZeroExternalAndUnsafeDom(studioHtml, "studio-data-first-layout");
    const appMatch = studioHtml.match(/<script id="dataclinic-studio-app">([\s\S]*?)<\/script>/);
    assert.ok(appMatch);

    const dom = createMiniDocumentFromHtml(studioHtml);
    const sampleState = {
      hasSession: true,
      sessionId: "sess-df-1",
      runId: "run-df-1",
      sourceFile: "patents_01.csv",
      sourceFormat: "csv",
      sourceSha256: "e".repeat(64),
      privacyMode: "redacted",
      distillMode: "redacted",
      tableGroup: {
        groupId: "grp-1",
        activeRunId: "run-df-1",
        tables: [
          { runId: "run-df-1", fileName: "patents_01.csv", healthScore: 89.1, pendingCount: 1 },
          { runId: "run-df-2", fileName: "patents_02.csv", healthScore: 95.0, pendingCount: 0 },
        ],
      },
      conservation: { raw: 500, clean: 490, quarantined: 10, deduplicated: 0 },
      excludedColumns: [],
      healthIndex: {
        score: 89.1,
        grade: "B",
        dimensions: [{ key: "topology_integrity", label: "拓扑与约束", score: 82 }],
      },
      tablePreview: {
        columns: ["专利序号", "申请号", "申请日"],
        cleanColumns: ["专利序号", "申请号", "申请日"],
        excludedColumns: [],
        rawRedactedRows: [{ 专利序号: "P-01", 申请号: "CN201210457743.2", 申请日: "2011-05-12" }],
        cleanPreviewRows: [],
      },
      cases: [
        {
          caseId: "case-pat-1",
          findingId: "pat-appno-vs-date",
          status: "AWAITING_HUMAN",
          sourceSha256: "e".repeat(64),
          caseVersion: "v1",
          canApprove: false,
          canQuarantine: true,
          title: "申请号内嵌年份与申请日矛盾",
          affectedCount: 10,
          columns: ["申请号", "申请日"],
          trialDiffs: [
            {
              rowId: "P-01",
              column: "申请号 / 申请日",
              before: "申请号=CN201210457743.2 · 申请日=2011-05-12",
              after: "[QUARANTINED]",
              rowCells: {
                申请号: "CN201210457743.2",
                申请日: "2011-05-12",
                专利序号: "P-01",
              },
            },
          ],
        },
      ],
      rules: [],
      backtests: {},
    };

    const sandbox: Record<string, unknown> = {
      document: dom.document,
      fetch: async (url: string) => {
        const jsonRes = (status: number, data: unknown) => ({
          ok: status >= 200 && status < 300,
          status,
          async json() { return data; },
          async text() { return JSON.stringify(data); },
        });
        if (url === "/api/state") return jsonRes(200, sampleState);
        if (url === "/api/cases/case-pat-1/evidence") {
          return jsonRes(200, {
            ok: true,
            data: {
              view: {
                ...sampleState.cases[0],
                rootCause: "申请号内嵌年份（2012）与申请日年份（2011）不一致。",
                suggestion: "移入隔离表待核，不自动改写日期或编码。",
                recommendedOps: [{ op: "QuarantineRows", summary: "移入隔离表", params: { conflictKind: "constraint_ref" } }],
                selectorSql: "SELECT 专利序号 FROM dataset WHERE 1=1",
                conservationImpact: { approve: { cleanDelta: 0, quarantinedDelta: 0 }, quarantine: { cleanDelta: -10, quarantinedDelta: 10 } },
              },
            },
          });
        }
        if (url === "/api/runs") return jsonRes(200, { ok: true, data: { runs: [] } });
        if (url === "/api/demo-presets") return jsonRes(200, { ok: true, data: { datasets: [], sqlProbes: [] } });
        return jsonRes(200, { ok: true, data: {} });
      },
      localStorage: { getItem: () => null, setItem: () => {} },
      setTimeout: (fn: () => void) => { fn(); return 1; },
      clearTimeout: () => {},
      encodeURIComponent,
      JSON,
      Array,
      Object,
      Map,
      Set,
      Number,
      String,
      Boolean,
      Math,
      Date,
      Error,
      Promise,
    };
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;

    vm.runInNewContext(appMatch[1], sandbox, { filename: "studio-data-first-ui.js" });
    await flushMicrotasks();

    // 1. Topbar hides broken hash and redundant multi-table pill
    assert.equal(dom.byId.get("source-hash")!.classList.contains("hidden"), true);
    assert.equal(dom.byId.get("top-refs-pill")!.classList.contains("hidden"), true);

    // 2. Step 1 Overview immediately displays the live sample table in place
    assert.equal(dom.byId.get("overview-pane-preview")!.tagName, "SECTION");
    assert.ok(dom.byId.get("table-preview-body")!.textContent.includes("CN201210457743.2"));

    // 3. Step 2 Review shows multi-column rowCells + plain Chinese verdict & translates [QUARANTINED]
    dom.byId.get("tab-btn-review")!.click();
    await flushMicrotasks();
    const detailPanel = dom.byId.get("detail-panel")!;
    const detailText = detailPanel.textContent;
    assert.ok(detailText.includes("CN201210457743.2"));
    assert.ok(detailText.includes("2011-05-12"));
    assert.ok(detailText.includes("移入隔离表"));
    assert.equal(detailText.includes("[QUARANTINED]"), false);
    assert.equal(detailText.includes("SQL 定位选择器"), false);
    assert.ok(detailPanel.findAll((n) => n.classList.contains("cell-conflict-diff")).length >= 4);

    // Clicking "详情与依据" opens secondary evidence tab cleanly
    dom.document.getElementById("detail-open-evidence-btn")!.click();
    assert.equal(dom.document.getElementById("detail-subtab-evidence")!.getAttribute("aria-selected"), "true");
    assert.equal(dom.document.getElementById("detail-pane-evidence")!.classList.contains("hidden"), false);
  });

  it("renders global progress bar & logs on task_progress SSE, prioritizes focused columns, contrasts normalSamples, and jumps straight to raw table row", async () => {
    const html = renderStudioHtml({ sessionToken: "tok-progress-normal" });
    assertZeroExternalAndUnsafeDom(html, "studio-progress-normal-jump");
    const appMatch = html.match(/<script id="dataclinic-studio-app">([\s\S]*?)<\/script>/);
    assert.ok(appMatch);

    const dom = createMiniDocumentFromHtml(html);
    const flushMicrotasks = async () => {
      for (let i = 0; i < 8; i++) await Promise.resolve();
    };

    const sseListeners: Record<string, Array<(ev: { data: string }) => void>> = {};
    const rawRequests: string[] = [];
    const hashA = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const hashCo = "6cdf5503202bc2138465965b33b5e384";
    const hashPat = "09248ca76c0678243c90e77b04b05b40";

    const sampleState = {
      hasSession: true,
      sessionId: "sess-patent-kind",
      sourceFile: "patent_public.csv",
      sourceSha256: "f".repeat(64),
      mode: "offline",
      scanMode: "offline",
      distillMode: "offline",
      strategy: "non-ai",
      modelId: "deepseek-flash",
      dataVersion: 1,
      conservation: { raw: 50000, clean: 49677, quarantined: 323, deduplicated: 0, conserved: true },
      healthIndex: { score: 89.1, grade: "B", dimensions: [{ key: "format_consistency", label: "格式一致", score: 86 }] },
      tablePreview: {
        columns: ["_row_id", "数据主键", "公司序号", "专利序号", "公开公告号"],
        cleanColumns: ["数据主键", "公司序号", "专利序号", "公开公告号"],
        excludedColumns: ["公司名称"],
        rawRedactedRows: [{ _row_id: 1, 数据主键: hashA, 公司序号: hashCo, 专利序号: hashPat, 公开公告号: "CN112345678A" }],
        cleanPreviewRows: [],
      },
      cases: [
        {
          caseId: "case-pubno-1",
          findingId: "pat-pubno-kind",
          status: "AWAITING_HUMAN",
          sourceSha256: "f".repeat(64),
          caseVersion: "v1",
          canApprove: false,
          canQuarantine: true,
          title: "公开公告号缺失公开种类代码",
          affectedCount: 323,
          columns: ["公开公告号"],
          conflictDiffColumns: ["数据主键", "公司序号", "专利序号", "公开公告号"],
          trialDiffs: [
            {
              rowId: hashA,
              rawRowId: 1074,
              column: "公开公告号",
              before: "公开公告号=CN300809847",
              after: "[QUARANTINED]",
              rowCells: {
                数据主键: hashA,
                公司序号: hashCo,
                专利序号: hashPat,
                公开公告号: "CN300809847",
              },
            },
          ],
        },
      ],
      rules: [],
      backtests: {},
    };

    class MockEventSource {
      constructor(public url: string) {}
      addEventListener(type: string, fn: (ev: { data: string }) => void) {
        if (!sseListeners[type]) sseListeners[type] = [];
        sseListeners[type].push(fn);
      }
    }

    const sandbox: Record<string, unknown> = {
      document: dom.document,
      EventSource: MockEventSource,
      fetch: async (url: string) => {
        const jsonRes = (status: number, data: unknown) => ({
          ok: status >= 200 && status < 300,
          status,
          async json() { return data; },
          async text() { return JSON.stringify(data); },
        });
        if (url === "/api/state") return jsonRes(200, sampleState);
        if (url === "/api/progress") {
          return jsonRes(200, { ok: true, data: { progress: { active: false, status: "idle", percent: 0, logs: [] } } });
        }
        if (url === "/api/cases/case-pubno-1/evidence") {
          return jsonRes(200, {
            ok: true,
            data: {
              view: {
                ...sampleState.cases[0],
                rootCause: "公开公告号缺少末尾公开种类代码字母。",
                suggestion: "移入隔离表待核。",
                recommendedOps: [{ op: "QuarantineRows", summary: "移入隔离表", params: { conflictKind: "constraint_ref" } }],
                conflictSamples: [
                  { _row_id: 1074, 数据主键: hashA, 公司序号: hashCo, 专利序号: hashPat, 公开公告号: "CN300809847" },
                ],
                normalSamples: [
                  { _row_id: 1, 数据主键: "11112222333344445555666677778888", 公司序号: hashCo, 专利序号: hashPat, 公开公告号: "CN112345678A" },
                  { _row_id: 4, 数据主键: "99998888777766665555444433332222", 公司序号: hashCo, 专利序号: hashPat, 公开公告号: "CN213456789U" },
                ],
                conservationImpact: { approve: { cleanDelta: 0, quarantinedDelta: 0 }, quarantine: { cleanDelta: -323, quarantinedDelta: 323 } },
              },
            },
          });
        }
        if (url.startsWith("/api/session/raw-rows")) {
          rawRequests.push(url);
          return jsonRes(200, {
            ok: true,
            data: {
              sourceFile: "patent_public.csv",
              totalRows: 50000,
              filteredRows: 50000,
              offset: 1073,
              limit: 50,
              columns: ["数据主键", "公司序号", "专利序号", "公开公告号"],
              excludedColumns: [],
              hasLocalFile: true,
              rows: [
                { _row_id: 1074, 数据主键: hashA, 公司序号: hashCo, 专利序号: hashPat, 公开公告号: "CN300809847" },
                { _row_id: 1075, 数据主键: "bbbb2222", 公司序号: hashCo, 专利序号: hashPat, 公开公告号: "CN112345678A" },
              ],
            },
          });
        }
        if (url === "/api/runs") return jsonRes(200, { ok: true, data: { runs: [] } });
        if (url === "/api/demo-presets") return jsonRes(200, { ok: true, data: { datasets: [], sqlProbes: [] } });
        return jsonRes(200, { ok: true, data: {} });
      },
      localStorage: { getItem: () => null, setItem: () => {} },
      setTimeout: (fn: () => void) => { fn(); return 1; },
      clearTimeout: () => {},
      encodeURIComponent,
      JSON,
      Array,
      Object,
      Map,
      Set,
      Number,
      String,
      Boolean,
      Math,
      Date,
      Error,
      Promise,
    };
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;

    vm.runInNewContext(appMatch[1], sandbox, { filename: "studio-progress-normal-jump.js" });
    await flushMicrotasks();

    // 1. Live SSE task_progress updates #global-progress-bar & toggleable log drawer
    assert.ok((sseListeners["task_progress"] ?? []).length >= 1, "Must register task_progress SSE listener");
    sseListeners["task_progress"][0]({
      data: JSON.stringify({
        timestamp: "2026-12-07T00:00:12Z",
        payload: {
          active: true,
          taskId: "t-scan-1",
          kind: "scan",
          status: "running",
          stepIndex: 3,
          stepTotal: 5,
          percent: 62,
          stageLabel: "AI 深度诊断",
          detailLabel: "第 2/8 轮 · query_sql",
          elapsedMs: 12400,
          logs: [
            { seq: 1, time: "12:00:01", message: "开始导入与基础体检" },
            { seq: 2, time: "12:00:12", message: "AI 第 2 轮调用工具 query_sql" },
          ],
        },
      }),
    });
    const gpBar = dom.byId.get("global-progress-bar")!;
    assert.equal(gpBar.classList.contains("hidden"), false);
    assert.equal(dom.byId.get("gp-pct")!.textContent, "62%");
    assert.ok(dom.byId.get("gp-stage")!.textContent.includes("AI 深度诊断"));
    assert.ok(dom.byId.get("gp-detail")!.textContent.includes("query_sql"));
    assert.equal(dom.byId.get("gp-close-btn")!.classList.contains("hidden"), true);
    dom.byId.get("gp-toggle-logs-btn")!.click();
    assert.equal(dom.byId.get("gp-logs")!.classList.contains("hidden"), false);
    assert.ok(dom.byId.get("gp-logs")!.textContent.includes("AI 第 2 轮调用工具 query_sql"));
    sseListeners["task_progress"][0]({
      data: JSON.stringify({
        timestamp: "2026-12-07T00:00:18Z",
        payload: {
          active: false,
          taskId: "t-scan-1",
          kind: "scan",
          status: "done",
          stepIndex: 5,
          stepTotal: 5,
          percent: 100,
          stageLabel: "体检完成",
          detailLabel: "已生成 1 项待核案卷",
          elapsedMs: 18200,
          logs: [
            { seq: 1, time: "12:00:01", message: "开始导入与基础体检" },
            { seq: 2, time: "12:00:12", message: "AI 第 2 轮调用工具 query_sql" },
            { seq: 3, time: "12:00:18", message: "已完成诊断，健康度 89.1 分" },
          ],
        },
      }),
    });
    assert.equal(dom.byId.get("gp-pct")!.textContent, "100%");
    assert.equal(dom.byId.get("gp-close-btn")!.classList.contains("hidden"), false);
    dom.byId.get("gp-close-btn")!.click();
    assert.equal(gpBar.classList.contains("hidden"), true);

    sseListeners["task_progress"][0]({
      data: JSON.stringify({
        timestamp: "2026-12-07T00:00:19Z",
        payload: {
          active: true,
          taskId: "t-compile-1",
          kind: "compile",
          status: "running",
          stepIndex: 2,
          stepTotal: 4,
          percent: 42,
          stageLabel: "执行守恒试算",
          detailLabel: "校验 raw = clean + quarantined + deduplicated…",
          elapsedMs: 8100,
          logs: [
            { seq: 1, time: "12:00:15", message: "开始重新编译 DuckDB 闸门" },
            { seq: 2, time: "12:00:19", message: "开始编译不可变快照、洁净视图与隔离视图" },
          ],
        },
      }),
    });
    assert.equal(gpBar.classList.contains("hidden"), false);
    assert.equal(gpBar.classList.contains("is-task-fullscreen"), true);
    assert.equal(gpBar.getAttribute("aria-label"), "闸门编译进度");
    assert.equal(dom.byId.get("gp-heading-title")!.textContent, "正在重新编译可信闸门");
    assert.equal(dom.byId.get("gp-log-heading-label")!.textContent, "编译实时日志");
    assert.equal(dom.byId.get("gp-cancel-btn")!.classList.contains("hidden"), true);
    assert.ok(dom.byId.get("gp-detail")!.textContent.includes("步骤 2/4"));
    assert.ok(dom.byId.get("gp-logs")!.textContent.includes("不可变快照"));
    sseListeners["task_progress"][0]({
      data: JSON.stringify({
        timestamp: "2026-12-07T00:00:20Z",
        payload: {
          active: false,
          taskId: "t-compile-1",
          kind: "compile",
          status: "done",
          stepIndex: 4,
          stepTotal: 4,
          percent: 100,
          stageLabel: "闸门重编完成",
          detailLabel: "净表 49677 · 隔离 323 · 去重 0",
          elapsedMs: 12400,
          logs: [
            { seq: 1, time: "12:00:15", message: "开始重新编译 DuckDB 闸门" },
            { seq: 2, time: "12:00:19", message: "DuckDB 容器写入完成" },
            { seq: 3, time: "12:00:20", message: "重新编译 DuckDB 闸门成功" },
          ],
        },
      }),
    });
    assert.equal(gpBar.classList.contains("is-task-fullscreen"), false);
    assert.equal(dom.byId.get("gp-pct")!.textContent, "100%");

    sseListeners["task_progress"][0]({
      data: JSON.stringify({
        timestamp: "2026-12-07T00:00:21Z",
        payload: {
          active: false,
          taskId: "t-scan-privacy-1",
          kind: "scan",
          status: "error",
          stepIndex: 3,
          stepTotal: 5,
          percent: 34,
          stageLabel: "运行中断",
          detailLabel: "参照表 ref.csv（ref_1）的“备注”列在脱敏后仍有敏感信息，命中 PHONE",
          elapsedMs: 20300,
          diagnostic: {
            schema: "dataclinic.studio.task-diagnostic/v1",
            code: "OUTBOUND_BLOCKED",
            category: "outbound_privacy",
            title: "出域隐私闸门已拦截",
            message: "参照表 ref.csv（ref_1）的“备注”列在脱敏后仍有敏感信息，命中 PHONE。",
            hint: "可改用纯离线模式后重试。",
            details: { tableAlias: "ref_1", sourceFile: "ref.csv", column: "备注", detectionKinds: ["PHONE"] },
          },
          logs: [
            { seq: 1, time: "12:00:19", message: "开始脱敏检查与 AI 深度诊断" },
            { seq: 2, time: "12:00:20", message: "失败：参照表 ref.csv（ref_1）的“备注”列在脱敏后仍有敏感信息，命中 PHONE。" },
          ],
        },
      }),
    });
    assert.equal(gpBar.classList.contains("hidden"), false);
    assert.ok(dom.byId.get("gp-detail")!.textContent.includes("ref_1"));
    assert.equal(dom.byId.get("gp-debug-btn")!.classList.contains("hidden"), false);

    // 2. Step 2 prioritizes c.columns ("公开公告号") BEFORE 32-char hashes & displays normalSamples
    dom.byId.get("tab-btn-review")!.click();
    await flushMicrotasks();
    const planPane = dom.document.getElementById("detail-pane-plan")!;
    const quickCard = planPane.findAll((n) => n.classList.contains("detail-quick-card"))[0]!;
    const quickHeaders = quickCard.findAll((n) => n.tagName === "TH").map((n) => n.textContent);
    assert.equal(quickHeaders[0], "行标识");
    assert.equal(quickHeaders[1], "公开公告号", "Focus column 公开公告号 must come immediately after 行标识");
    assert.equal(quickHeaders[quickHeaders.length - 1], "拟处理");

    assert.equal(dom.document.getElementById("detail-normal-compare-card"), null, "Affected evidence is the default view");
    assert.match(dom.document.getElementById("detail-toggle-normal-btn")!.textContent, /对照正常样本/);
    dom.document.getElementById("detail-toggle-normal-btn")!.click();
    const normalCard = dom.document.getElementById("detail-normal-compare-card")!;
    assert.ok(normalCard, "Normal comparison must replace the affected table instead of stacking below it");
    assert.equal(dom.document.getElementById("detail-panel")!.classList.contains("normal-compare-mode"), true);
    assert.ok(normalCard.textContent.includes("CN112345678A"));
    assert.ok(normalCard.findAll((n) => n.classList.contains("cell-normal-ok")).length >= 2);
    assert.equal(planPane.findAll((n) => n.classList.contains("detail-quick-card")).length, 1);
    assert.ok(normalCard.textContent.includes("返回涉事样本"));
    dom.document.getElementById("detail-toggle-normal-btn")!.click();
    assert.equal(dom.document.getElementById("detail-normal-compare-card"), null);
    assert.equal(dom.document.getElementById("detail-panel")!.classList.contains("normal-compare-mode"), false);
    const restoredQuickCard = planPane.findAll((n) => n.classList.contains("detail-quick-card"))[0]!;
    assert.ok(restoredQuickCard.textContent.includes("CN300809847"));
    assert.equal(planPane.findAll((n) => n.classList.contains("detail-quick-card")).length, 1);

    // 3. Diff sub-tab limits 关注列 badge to 公开公告号 & displays full normalSamples section
    dom.document.getElementById("detail-open-diff-btn")!.click();
    const diffPane = dom.document.getElementById("detail-pane-diff")!;
    assert.ok(diffPane.textContent.includes("关注列：公开公告号"));
    assert.equal(diffPane.textContent.includes("关注列：数据主键"), false);
    const diffNormal = dom.document.getElementById("diff-normal-samples-section")!;
    assert.ok(diffNormal.textContent.includes("CN213456789U"));

    // 4. Clicking row jump button (#1074 ↗) opens Overview raw table positioned at rowId=1074 and allows back-to-review
    const livePlanPane = dom.document.getElementById("detail-pane-plan")!;
    const jumpBtns = livePlanPane.findAll((n) => n.classList.contains("row-jump-btn") && n.getAttribute("data-raw-row-id") === "1074");
    assert.ok(jumpBtns.length >= 1, "Expected clickable row-jump-btn for row 1074");
    jumpBtns[0].click();
    await flushMicrotasks();
    assert.equal(dom.byId.get("tab-btn-overview")!.getAttribute("aria-selected"), "true");
    assert.equal(dom.byId.get("preview-mode-source")!.getAttribute("aria-selected"), "true");
    assert.ok(rawRequests.some((u) => u.includes("rowId=1074")), "Jump button must query /api/session/raw-rows with rowId=1074");
    assert.ok(dom.byId.get("table-preview-body")!.findAll((n) => n.classList.contains("raw-row-highlight")).length === 1);
    dom.document.getElementById("raw-rows-back-review-btn")!.click();
    assert.equal(dom.byId.get("tab-btn-review")!.getAttribute("aria-selected"), "true");
  });

  it("toggles Step 2 eye button (#detail-toggle-raw-eye-btn) between redacted cells and ?revealRaw=1 raw unmasked cells in place", async () => {
    const html = renderStudioHtml({ sessionToken: "tok-eye-toggle" });
    assertZeroExternalAndUnsafeDom(html, "studio-eye-toggle");
    const appMatch = html.match(/<script id="dataclinic-studio-app">([\s\S]*?)<\/script>/);
    assert.ok(appMatch);

    const dom = createMiniDocumentFromHtml(html);
    const flushMicrotasks = async () => {
      for (let i = 0; i < 8; i++) await Promise.resolve();
    };
    const requests: string[] = [];

    const eyeCase = {
      caseId: "case-note-leak",
      findingId: "ai-note-phone-leak",
      status: "AWAITING_HUMAN",
      sourceSha256: "b".repeat(64),
      caseVersion: "v1",
      canApprove: false,
      canQuarantine: true,
      title: "备注列残留联系电话等手机号PII",
      affectedCount: 1,
      columns: ["备注", "联系电话", "订单号"],
      trialDiffs: [
        {
          rowId: "R118",
          rawRowId: 18,
          column: "订单号",
          before: "订单号=13800238018",
          after: "[QUARANTINED]",
          rowCells: { 订单号: "13800238018" },
        },
      ],
    };

    const sampleState = {
      hasSession: true,
      sessionId: "sess-eye-1",
      sourceFile: "clinic_minimal_next_month.csv",
      sourceSha256: "b".repeat(64),
      mode: "redacted",
      privacyMode: "redacted",
      excludedColumns: ["经办人", "联系电话", "备注"],
      conservation: { raw: 20, clean: 19, quarantined: 1, deduplicated: 0, conserved: true },
      healthIndex: { score: 89, grade: "B", dimensions: [{ key: "privacy", label: "隐私安全", score: 92 }] },
      tablePreview: {
        columns: ["_row_id", "订单号", "备注"],
        cleanColumns: ["订单号"],
        excludedColumns: ["经办人", "联系电话", "备注"],
        rawRedactedRows: [{ _row_id: 1, 订单号: "13800238001", 备注: "[物理剥离]" }],
        cleanPreviewRows: [],
      },
      cases: [eyeCase],
      rules: [],
      backtests: {},
    };

    const sandbox: Record<string, unknown> = {
      document: dom.document,
      fetch: async (url: string) => {
        requests.push(url);
        const jsonRes = (status: number, data: unknown) => ({
          ok: status >= 200 && status < 300,
          status,
          async json() { return data; },
          async text() { return JSON.stringify(data); },
        });
        if (url === "/api/state") return jsonRes(200, sampleState);
        if (url === "/api/cases/case-note-leak/evidence") {
          return jsonRes(200, {
            ok: true,
            data: {
              view: {
                ...eyeCase,
                normalSamples: [{ _row_id: 1, 备注: "[REDACTED]", 联系电话: "[REDACTED]", 订单号: "13800238001" }],
              },
            },
          });
        }
        if (url === "/api/cases/case-note-leak/evidence?revealRaw=1") {
          return jsonRes(200, {
            ok: true,
            data: {
              view: {
                ...eyeCase,
                rawUnmasked: true,
                trialDiffs: [
                  {
                    rowId: "R118",
                    rawRowId: 18,
                    column: "备注 / 联系电话",
                    before: "备注=复核联系赵明轩 13900008888",
                    after: "[QUARANTINED]",
                    rowCells: {
                      备注: "复核联系赵明轩 13900008888",
                      联系电话: "13900002018",
                      订单号: "13800238018",
                    },
                  },
                ],
                normalSamples: [
                  { _row_id: 1, 备注: "常规巡检通过", 联系电话: "13900002001", 订单号: "13800238001" },
                ],
              },
            },
          });
        }
        return jsonRes(200, { ok: true, data: { runs: [], datasets: [], sqlProbes: [] } });
      },
      localStorage: { getItem: () => null, setItem: () => {} },
      setTimeout: (fn: () => void) => { fn(); return 1; },
      clearTimeout: () => {},
      encodeURIComponent,
      JSON,
      Array,
      Object,
      Map,
      Set,
      Number,
      String,
      Boolean,
      Math,
      Date,
      Error,
      Promise,
    };
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;

    vm.runInNewContext(appMatch[1], sandbox, { filename: "studio-eye-toggle.js" });
    await flushMicrotasks();

    dom.byId.get("tab-btn-review")!.click();
    await flushMicrotasks();

    const eyeBtn1 = dom.document.getElementById("detail-toggle-raw-eye-btn")!;
    assert.ok(eyeBtn1.textContent.includes("显示原值"));
    assert.equal(eyeBtn1.getAttribute("aria-pressed"), "false");
    assert.equal(dom.document.getElementById("detail-pane-plan")!.textContent.includes("13900008888"), false);

    // Click eye button -> fetches ?revealRaw=1 and renders unmasked values inline
    eyeBtn1.click();
    await flushMicrotasks();
    assert.ok(requests.includes("/api/cases/case-note-leak/evidence?revealRaw=1"));
    const planTextRaw = dom.document.getElementById("detail-pane-plan")!.textContent;
    assert.ok(planTextRaw.includes("复核联系赵明轩 13900008888"));
    assert.ok(planTextRaw.includes("13900002018"));
    assert.equal(planTextRaw.includes("常规巡检通过"), false, "Affected and normal evidence use separate full-size views");
    assert.ok(dom.document.getElementById("detail-raw-unmasked-pill")!.textContent.includes("原值未脱敏"));
    const eyeBtn2 = dom.document.getElementById("detail-toggle-raw-eye-btn")!;
    assert.ok(eyeBtn2.textContent.includes("隐藏原值"));
    assert.equal(eyeBtn2.getAttribute("aria-pressed"), "true");
    dom.document.getElementById("detail-toggle-normal-btn")!.click();
    assert.ok(dom.document.getElementById("detail-normal-compare-card")!.textContent.includes("常规巡检通过"));
    dom.document.getElementById("detail-toggle-normal-btn")!.click();

    // Click again -> hides unmasked values and restores redacted display immediately
    dom.document.getElementById("detail-toggle-raw-eye-btn")!.click();
    const planTextRestored = dom.document.getElementById("detail-pane-plan")!.textContent;
    assert.equal(planTextRestored.includes("13900008888"), false);
    assert.equal(planTextRestored.includes("常规巡检通过"), false);
    assert.equal(dom.document.getElementById("detail-raw-unmasked-pill"), null);
    assert.ok(dom.document.getElementById("detail-toggle-raw-eye-btn")!.textContent.includes("显示原值"));
    dom.document.getElementById("detail-toggle-normal-btn")!.click();
    const normalTextRestored = dom.document.getElementById("detail-normal-compare-card")!.textContent;
    assert.ok(normalTextRestored.includes("[REDACTED]"));
    assert.equal(normalTextRestored.includes("常规巡检通过"), false);
  });
});
