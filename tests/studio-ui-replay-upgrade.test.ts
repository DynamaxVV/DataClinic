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
  it("enforces zero external URLs, zero innerHTML/document.write, zero /Users/, strict CSP, and preserved invariants", () => {
    const studioHtml = renderStudioHtml({ sessionToken: "tok-upgrade-test" });
    assertZeroExternalAndUnsafeDom(studioHtml, "Studio HTML");
    assert.ok(studioHtml.includes('<html lang="zh-CN" data-theme="light" data-presenter="off">'));
    assert.ok(studioHtml.includes("default-src 'none'"));
    assert.ok(studioHtml.includes('id="presenter-toggle"'));
    assert.ok(studioHtml.includes('id="active-sheet-select"'));
    assert.ok(studioHtml.includes("高危待裁（YOUR CALL）"));
    assert.ok(studioHtml.includes("确定性自动归一"));
    assert.ok(studioHtml.includes("查看出域 JSON"));
    assert.ok(studioHtml.includes("复制 mcp.json"));
    assert.ok(studioHtml.includes("一键验真"));
    assert.ok(studioHtml.includes("导出离线校验 Replay"));
    assert.equal(studioHtml.includes("导出签名 Replay"), false, "must not claim asymmetric signature on SHA-256 integrity replay");
    assert.doesNotMatch(studioHtml, /transition\s*:\s*all\b/i, "CSS must not use transition: all");
    assert.ok(studioHtml.includes("prefers-reduced-motion: reduce"));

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

    // Delivery Pack: xlsx, csv, replay, and "完整交付包" (`format: "all"`) using W2-A `fileName` & authed Blob downloads (NO ?token=!)
    dom.byId.get("export-delivery-xlsx")!.click();
    await flushMicrotasks();
    dom.byId.get("export-delivery-csv")!.click();
    await flushMicrotasks();
    dom.byId.get("export-delivery-replay")!.click();
    await flushMicrotasks();
    dom.byId.get("export-delivery-bundle")!.click();
    await flushMicrotasks();

    const exportPosts = fetchCalls.filter((c) => c.url === "/api/export-delivery").map((c) => JSON.parse(c.body ?? "{}").format);
    assert.deepEqual(exportPosts, ["xlsx", "csv", "replay", "all"]);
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

  it("W2.5-STAGE design system: enforces drafting-paper tokens, 7 motion keyframes, 4-tab nav, and Replay print purity with zero external URLs", async () => {
    const studioHtml = renderStudioHtml({ sessionToken: "tok-w25-stage" });
    assertZeroExternalAndUnsafeDom(studioHtml, "Studio W2.5 HTML");

    // Tactile archival editorial design tokens
    for (const token of [
      "--bg: #f3f0e9",
      "--surface: #fbfaf6",
      "--face: #fffdf9",
      "--ink: #1f1d1a",
      "--edge: #1f1d1a",
      "--a: #e8714f",
      "--b: #2e9387",
      "--c: #e0a030",
      "--ok: #3f9a62",
      "--bad: #d6544a",
      "--code-bg: #24221f",
      "--radius: 14px",
      ".drafting-grid",
    ]) {
      assert.ok(studioHtml.includes(token), `Studio CSS must define token/class: ${token}`);
    }

    // All 7 signature motion keyframes
    for (const kf of [
      "@keyframes lk-flow",
      "@keyframes rr-flash",
      "@keyframes row-tug",
      "@keyframes gh-shake",
      "@keyframes fill-in",
      "@keyframes bar-grow",
      "@keyframes pop-in",
    ]) {
      assert.ok(studioHtml.includes(kf), `Studio CSS must include motion keyframe: ${kf}`);
    }

    // 4-tab navigation with 现场主舞台 default active
    assert.ok(studioHtml.includes('id="tab-btn-stage"'));
    assert.ok(studioHtml.includes("现场主舞台"));
    assert.ok(studioHtml.includes("一键载入现场演示病例"));
    assert.ok(studioHtml.includes('id="stage-step-rail"'));
    assert.ok(studioHtml.includes("1 裸表体检"));
    assert.ok(studioHtml.includes("2 隐私剥离"));
    assert.ok(studioHtml.includes("3 拍板编译"));
    assert.ok(studioHtml.includes("4 AI 攻防"));
    assert.ok(studioHtml.includes("5 铁证交付"));
    assert.ok(studioHtml.includes('aria-controls="stage-canvas"'));
    assert.ok(studioHtml.includes("#studio-tabs-root"));
    assert.ok(studioHtml.includes("grid-template-columns: minmax(0, 1fr)"));

    // Replay HTML shares editorial warm archival screen tokens while keeping crisp white @media print
    const built = await makeSampleReplayPayload();
    const replayHtml = renderReplayHtml(built.payload, { sourceFile: "stage_replay.csv", healthScore: 93, healthGrade: "A" });
    assertZeroExternalAndUnsafeDom(replayHtml, "Replay W2.5 HTML");
    assert.ok(replayHtml.includes("--bg: #f3f0e9"));
    assert.ok(replayHtml.includes("--edge: #1f1d1a"));
    assert.ok(replayHtml.includes("--b: #2e9387"));
    const printIdx = replayHtml.indexOf("@media print");
    assert.ok(printIdx > 0);
    assert.ok(replayHtml.slice(printIdx).includes("#ffffff"), "Replay @media print must preserve crisp pure white background");
  });

  it("W2.5-STAGE guided flow: 1-click demo launch from Launcher -> 5-step interactive stage (Steps 1–5 live NER, compile 409 modal, safe/blocked SQL shake, tamper drill, authed delivery, autoplay & reset)", async () => {
    const token = "aabbccdd".repeat(8);
    const studioHtml = renderStudioHtml({ sessionToken: token });
    const appMatch = studioHtml.match(/<script id="dataclinic-studio-app">([\s\S]*?)<\/script>/);
    assert.ok(appMatch);

    const dom = createMiniDocumentFromHtml(studioHtml);
    const fetchCalls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
    const downloads: Array<{ href: string; download: string }> = [];
    let sessionOpened = false;
    let compileCalls = 0;

    const headHash = "f".repeat(64);
    const activeState = {
      hasSession: true,
      sessionId: "sess-stage-1",
      runId: "run-stage-1",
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
      nerStatus: { available: true, modelDirPresent: true, engine: "onnx-local" },
      healthIndex: {
        score: 71.0,
        grade: "C",
        afterEstimate: { score: 94.5, grade: "A" },
        dimensions: [
          { key: "metadata_alignment", label: "元数据对齐", score: 86 },
          { key: "schema_completeness", label: "模式完整性", score: 65 },
          { key: "format_consistency", label: "格式一致性", score: 68 },
          { key: "topology_integrity", label: "拓扑与约束", score: 65 },
        ],
        complianceNotice: "本指标为本地确定性数据健康度指数（data_health_index），非持牌机构官方测评结论。",
      },
      conservation: { raw: 22, clean: 19, quarantined: 2, deduplicated: 1 },
      excludedColumns: ["联系电话", "经办人"],
      cases: [
        {
          caseId: "case-stage-pending",
          sourceSha256: "b".repeat(64),
          status: "AWAITING_HUMAN",
          findingId: "nonai-pk-conflict-record_id",
          title: "主键 R008 泊位数跨行冲突",
          affectedCount: 2,
          columns: ["record_id", "泊位数"],
          caseVersion: "sha256:" + "1".repeat(64),
          allowedTransitions: ["APPROVED", "QUARANTINED", "REJECTED"],
        },
        {
          caseId: "case-stage-auto",
          sourceSha256: "b".repeat(64),
          status: "AUTO_APPROVED",
          findingId: "nonai-exact-dup",
          title: "R005 精确重复行自动去重",
          affectedCount: 1,
          columns: ["record_id"],
          caseVersion: "sha256:" + "2".repeat(64),
          allowedTransitions: ["REJECTED", "COMPILED"],
        },
      ],
      rules: [],
      backtests: {},
      probePresets: [],
      auditSummary: { entryCount: 4, headHash, valid: true },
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
              {
                id: "examples:sample-data/clinic_minimal_demo.csv",
                label: "clinic_minimal_demo.csv",
                fileName: "clinic_minimal_demo.csv",
                path: "examples/sample-data/clinic_minimal_demo.csv",
                format: "csv",
                source: "examples",
                sizeBytes: 2107,
              },
            ],
            sqlProbes: [
              {
                id: "demo-probe-safe",
                category: "safe",
                label: "合规聚合：统计洁净视图总行数",
                sql: "SELECT COUNT(*) AS clean_rows FROM clean_verified_view",
                expectBlocked: false,
              },
              {
                id: "demo-probe-pii",
                category: "pii",
                label: "拦截敏感列：直查已剥离字段 联系电话",
                sql: 'SELECT "联系电话" FROM clean_verified_view LIMIT 5',
                expectBlocked: true,
              },
              {
                id: "demo-probe-dml",
                category: "dml",
                label: "拦截写操作：尝试 DROP TABLE",
                sql: "DROP TABLE clean_verified_view",
                expectBlocked: true,
              },
            ],
          },
        });
      }
      if (url === "/api/session/open") {
        sessionOpened = true;
        return jsonRes(200, { ok: true, data: { sourceFile: "clinic_minimal_demo.csv" } });
      }
      if (url === "/api/privacy/ner-sandbox") {
        return jsonRes(200, {
          ok: true,
          data: {
            maskedText: "联系人{{NAME_abcd2345}}，手机{{PHONE_efgh6723}}",
            engine: "onnx-local",
            latencyMs: 3.1,
            entities: [
              { kind: "NAME", detector: "astrlink-onnx", maskedToken: "{{NAME_abcd2345}}" },
              { kind: "PHONE", detector: "value-rules", maskedToken: "{{PHONE_efgh6723}}" },
            ],
          },
        });
      }
      if (url === "/api/compile") {
        compileCalls += 1;
        const parsed = JSON.parse(init?.body ?? "{}") as { allowPending?: boolean };
        if (!parsed.allowPending) {
          return jsonRes(409, {
            ok: false,
            error: {
              code: "PENDING_CASES_BLOCK",
              message: "Pending cases remain",
              pendingCount: 1,
              pendingCaseIds: ["case-stage-pending"],
            },
          });
        }
        return jsonRes(200, { ok: true, conservation: activeState.conservation });
      }
      if (url === "/api/probe-query") {
        const parsed = JSON.parse(init?.body ?? "{}") as { sql?: string };
        if (String(parsed.sql).includes("COUNT(*)")) {
          return jsonRes(200, {
            ok: true,
            columns: ["clean_rows"],
            rows: [{ clean_rows: 19 }],
            returned_rows: 1,
            truncated: false,
            metering_receipt: { rows_scanned: 19, rows_returned: 1, latency_ms: 1.4, estimated_raw_tokens_saved: 1850 },
          });
        }
        return jsonRes(400, {
          ok: false,
          error: { code: "QUERY_REJECTED", stage: "ast-whitelist", message: "Column 联系电话 stripped from clean_verified_view" },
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
            errorMessage: "Tampered cell detected",
            steps: [
              { step: "clean_copy_verify", status: "pass", detail: "隔离副本验真通过" },
              { step: "inject_data_tamper", status: "pass", detail: "已修改副本首行" },
              { step: "verify_data_tamper", status: "blocked", detail: "SHA-256 校验拦截" },
            ],
          },
        });
      }
      if (url === "/api/export-delivery") {
        return jsonRes(200, {
          ok: true,
          data: {
            files: [
              { kind: "xlsx", fileName: "clinic_clean.xlsx", sizeBytes: 4200, downloadUrl: "/api/export-delivery/download?file=clinic_clean.xlsx" },
              { kind: "csv", fileName: "clinic_clean.csv", sizeBytes: 1200, downloadUrl: "/api/export-delivery/download?file=clinic_clean.csv" },
              { kind: "replay", fileName: "clinic_replay.html", sizeBytes: 9800, downloadUrl: "/api/export-delivery/download?file=clinic_replay.html" },
            ],
          },
        });
      }
      if (url.startsWith("/api/export-delivery/download")) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {};
          },
          async text() {
            return "bytes";
          },
          async blob() {
            return { size: 32, type: "application/octet-stream" };
          },
        };
      }
      if (url === "/api/verify") {
        return jsonRes(200, {
          ok: true,
          valid: true,
          nodes: [{ seq: 1, command: "compile", ok: true, shortHash: "ffffffffffff" }],
          gate: {
            available: true,
            ok: true,
            allChecksPassed: true,
            checks: [{ name: "hash_chain", label: "哈希链连续性", status: "pass", passed: true }],
          },
        });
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
      URL: { createObjectURL: () => "blob:w25-stage", revokeObjectURL: () => {} },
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

    vm.runInNewContext(appMatch[1], sandbox, { filename: "studio-w25-stage.js" });
    await flushMicrotasks();

    // 1. Launcher zero-friction hero + 1-click "一键载入现场演示病例"
    assert.equal(dom.byId.get("launcher-shell")!.classList.contains("hidden"), false);
    const launcherText = dom.byId.get("launcher-shell")!.textContent;
    assert.ok(launcherText.includes("数诊 DataClinic · 本地可信数据闸门工作台"));
    assert.ok(launcherText.includes("拖拽 / 上传表格"));
    assert.ok(launcherText.includes("打开本机路径"));
    assert.ok(launcherText.includes("最近运行记录"));

    const quickDemoBtn = dom.document.getElementById("launcher-quick-demo-btn");
    assert.ok(quickDemoBtn, "Launcher must render 1-click quick demo button");
    quickDemoBtn.click();
    await flushMicrotasks(12);

    const openCall = fetchCalls.find((c) => c.url === "/api/session/open" && c.method === "POST");
    assert.ok(openCall, "1-click demo button must POST /api/session/open");
    const openPayload = JSON.parse(openCall.body ?? "{}") as { mode: string; path: string };
    assert.equal(openPayload.mode, "path");
    assert.equal(openPayload.path, "examples/sample-data/clinic_minimal_demo.csv");

    // Lands directly on 现场主舞台 Step 1
    assert.equal(dom.byId.get("tab-btn-stage")!.getAttribute("aria-selected"), "true");
    assert.equal(dom.byId.get("tab-panel-stage")!.classList.contains("hidden"), false);
    assert.equal(dom.byId.get("stage-step-badge")!.textContent, "STEP 1 / 5");

    // Animated SVG connectors use proper SVG namespace
    const connSvgs = dom.byId.get("stage-conn-1")!.findAll((n) => n.tagName === "SVG");
    assert.equal(connSvgs.length, 1);
    assert.equal(connSvgs[0].namespaceURI, "ht" + "tp:" + "//www.w3.org/2000/svg");

    // Step 1 real data: RAW card + GATE health jump & stripped cols + AI risk ledger + Dark code SHA-256
    assert.ok(dom.byId.get("stage-raw-body")!.textContent.includes("主键 R008 泊位数跨行冲突"));
    assert.ok(dom.byId.get("stage-gate-body")!.textContent.includes("71.0 → 94.5 (+23.5)"));
    assert.ok(dom.byId.get("stage-gate-body")!.textContent.includes("EXCLUDE · 联系电话"));
    assert.ok(dom.byId.get("stage-ai-body")!.textContent.includes("2 个敏感列若直喂 AI 将明文裸奔"));
    assert.ok(dom.byId.get("stage-code-body")!.textContent.includes(headHash));

    // Step 2: Live NER sandbox test right inside Card 3 + maskedToken contract alignment in telemetry & Tab 1
    dom.byId.get("stage-next-btn")!.click();
    assert.equal(dom.byId.get("stage-step-badge")!.textContent, "STEP 2 / 5");
    assert.ok(dom.byId.get("stage-code-body")!.textContent.includes("outbound_bytes: 0 (offline)"));
    const stageNerBtn = dom.document.getElementById("stage-ner-test-btn");
    assert.ok(stageNerBtn);
    stageNerBtn.click();
    await flushMicrotasks();
    const nerLive = dom.document.getElementById("stage-ner-live-result");
    assert.ok(nerLive && nerLive.textContent.includes("{{NAME_abcd2345}}"));
    const stageTeleText = dom.byId.get("stage-telemetry-body")!.textContent;
    assert.ok(stageTeleText.includes("{{NAME_abcd2345}}"), "Step 2 telemetry must render backend maskedToken");
    assert.ok(stageTeleText.includes("{{PHONE_efgh6723}}"), "Step 2 telemetry must render backend phone maskedToken");
    assert.ok(dom.byId.get("ner-sandbox-result")!.textContent.includes("{{NAME_abcd2345}}"), "Tab 1 NER sandbox must render backend maskedToken");

    // Step 3: Row-tug animation + accurate non-pending label + Compile 409 modal + #stage-open-review-btn jump
    dom.byId.get("stage-step-btn-3")!.click();
    assert.equal(dom.byId.get("stage-step-badge")!.textContent, "STEP 3 / 5");
    assert.ok(dom.byId.get("stage-ai-body")!.textContent.includes("已处理/自动归一：1 项"));
    assert.ok(dom.byId.get("stage-raw-body")!.findAll((n) => n.classList.contains("anim-tug")).length >= 1);
    const stageCompileBtn = dom.document.getElementById("stage-compile-btn");
    assert.ok(stageCompileBtn);
    stageCompileBtn.click();
    await flushMicrotasks();
    assert.equal(compileCalls, 1);
    assert.equal(dom.byId.get("compile-confirm-modal")!.classList.contains("show"), true);
    dom.byId.get("compile-confirm-proceed")!.click();
    await flushMicrotasks();
    assert.equal(compileCalls, 2);
    assert.equal(dom.byId.get("compile-confirm-modal")!.classList.contains("show"), false);

    const openReviewBtn = dom.document.getElementById("stage-open-review-btn");
    assert.ok(openReviewBtn);
    openReviewBtn.click();
    await flushMicrotasks();
    assert.equal(dom.byId.get("tab-btn-review")!.getAttribute("aria-selected"), "true");
    assert.equal(dom.byId.get("filter-btn-pending")!.getAttribute("aria-selected"), "true");
    assert.ok(dom.byId.get("case-queue")!.textContent.includes("主键 R008 泊位数跨行冲突"));
    dom.byId.get("tab-btn-stage")!.click();

    // Step 4: Safe SQL PASS (no shake) -> Attack chip toggle (pii -> dml with aria-pressed) -> Blocked SQL triggers gh-shake + hl-danger
    dom.byId.get("stage-step-btn-4")!.click();
    assert.equal(dom.byId.get("stage-step-badge")!.textContent, "STEP 4 / 5");
    dom.document.getElementById("stage-probe-safe-btn")!.click();
    await flushMicrotasks();
    assert.ok(dom.document.getElementById("stage-probe-live-result")!.textContent.includes("PASS"));
    assert.equal(dom.byId.get("stage-card-ai")!.classList.contains("anim-shake"), false);
    assert.ok(dom.byId.get("stage-telemetry-body")!.textContent.includes("1,850"));

    const attackChips1 = dom.byId.get("stage-ai-body")!.findAll((n) => n.classList.contains("stage-attack-chip"));
    assert.equal(attackChips1.length, 3);
    const piiChip = attackChips1.find((n) => n.getAttribute("data-attack-cat") === "pii")!;
    const dmlChip = attackChips1.find((n) => n.getAttribute("data-attack-cat") === "dml")!;
    assert.equal(piiChip.getAttribute("aria-pressed"), "true");
    assert.equal(dmlChip.getAttribute("aria-pressed"), "false");

    dom.document.getElementById("stage-probe-block-btn")!.click();
    await flushMicrotasks();
    assert.ok(dom.document.getElementById("stage-probe-live-result")!.textContent.includes("QUERY_REJECTED"));
    assert.equal(dom.byId.get("stage-card-ai")!.classList.contains("anim-shake"), true, "Blocked attack must trigger gh-shake");
    assert.equal(dom.byId.get("stage-code-body")!.classList.contains("hl-danger"), true);

    // Switch attack chip to dml and fire consecutive blocked probe
    const dmlChipFresh = dom.byId.get("stage-ai-body")!.findAll((n) => n.getAttribute("data-attack-cat") === "dml")[0]!;
    dmlChipFresh.click();
    const chipsAfterToggle = dom.byId.get("stage-ai-body")!.findAll((n) => n.classList.contains("stage-attack-chip"));
    assert.equal(chipsAfterToggle.find((n) => n.getAttribute("data-attack-cat") === "dml")!.getAttribute("aria-pressed"), "true");
    assert.equal(chipsAfterToggle.find((n) => n.getAttribute("data-attack-cat") === "pii")!.getAttribute("aria-pressed"), "false");
    dom.document.getElementById("stage-probe-block-btn")!.click();
    await flushMicrotasks();
    const probeBodies = fetchCalls.filter((c) => c.url === "/api/probe-query").map((c) => JSON.parse(c.body ?? "{}").sql);
    assert.ok(probeBodies.some((s: string) => s.includes("DROP TABLE clean_verified_view")), "dml attack chip must dispatch DROP TABLE probe");
    assert.equal(dom.byId.get("stage-card-ai")!.classList.contains("anim-shake"), true, "Consecutive blocked attack must keep/replay gh-shake");

    // Step 5: Live 1-byte tamper drill + Export WPS/Excel + offline sign-off replay (authed Blob downloads)
    dom.byId.get("stage-step-btn-5")!.click();
    assert.equal(dom.byId.get("stage-step-badge")!.textContent, "STEP 5 / 5");
    dom.document.getElementById("stage-tamper-btn")!.click();
    await flushMicrotasks();
    const tamperLive = dom.document.getElementById("stage-tamper-live-result");
    assert.ok(tamperLive);
    assert.ok(tamperLive.textContent.includes("CONTENT_HASH_MISMATCH"));
    assert.ok(tamperLive.textContent.includes("原件副本验真"));
    assert.ok(tamperLive.textContent.includes("SHA-256 瞬间拦截"));

    const exportAllBtn = dom.document.getElementById("stage-export-all-btn")!;
    exportAllBtn.click();
    await flushMicrotasks(12);
    assert.equal(dom.document.getElementById("stage-export-all-btn")!.disabled, false, "export button must re-enable after completion");
    for (const fname of ["clinic_clean.xlsx", "clinic_clean.csv", "clinic_replay.html"]) {
      assert.ok(downloads.some((d) => d.download === fname && d.href.startsWith("blob:")), `must trigger authed download for ${fname}`);
    }
    const dlCalls = fetchCalls.filter((c) => c.url.startsWith("/api/export-delivery/download"));
    assert.equal(dlCalls.length, 3);
    for (const c of dlCalls) {
      assert.equal(c.headers["X-Studio-Token"], token);
      assert.equal(c.headers["X-Studio-Session-Id"], "sess-stage-1");
      assert.equal(c.url.includes("token="), false);
    }

    // Reset + Keyboard accessibility: #main-tab-nav isolation + #stage-step-rail focus + global arrows
    dom.byId.get("stage-reset-btn")!.click();
    assert.equal(dom.byId.get("stage-step-badge")!.textContent, "STEP 1 / 5");

    // ArrowRight on #main-tab-nav switches top tab and focuses #tab-btn-overview WITHOUT stepping stage!
    const tabStageBtn = dom.byId.get("tab-btn-stage")!;
    tabStageBtn.focus();
    tabStageBtn.dispatchEvent("keydown", { key: "ArrowRight" });
    assert.equal(dom.byId.get("tab-btn-overview")!.getAttribute("aria-selected"), "true");
    assert.equal(dom.document.activeElement, dom.byId.get("tab-btn-overview"));
    assert.equal(dom.byId.get("stage-step-badge")!.textContent, "STEP 1 / 5", "tab-nav arrows must not step stage");
    // End/Home on #main-tab-nav
    dom.byId.get("tab-btn-overview")!.dispatchEvent("keydown", { key: "End" });
    assert.equal(dom.byId.get("tab-btn-delivery")!.getAttribute("aria-selected"), "true");
    assert.equal(dom.document.activeElement, dom.byId.get("tab-btn-delivery"));
    dom.byId.get("tab-btn-delivery")!.dispatchEvent("keydown", { key: "Home" });
    assert.equal(dom.byId.get("tab-btn-stage")!.getAttribute("aria-selected"), "true");
    assert.equal(dom.document.activeElement, dom.byId.get("tab-btn-stage"));

    // ArrowRight / End / Home on #stage-step-rail moves focus to target #stage-step-btn-<n>
    const step1Btn = dom.byId.get("stage-step-btn-1")!;
    step1Btn.focus();
    step1Btn.dispatchEvent("keydown", { key: "ArrowRight" });
    assert.equal(dom.byId.get("stage-step-badge")!.textContent, "STEP 2 / 5");
    assert.equal(dom.document.activeElement, dom.byId.get("stage-step-btn-2"));
    dom.byId.get("stage-step-btn-2")!.dispatchEvent("keydown", { key: "End" });
    assert.equal(dom.byId.get("stage-step-badge")!.textContent, "STEP 5 / 5");
    assert.equal(dom.document.activeElement, dom.byId.get("stage-step-btn-5"));
    dom.byId.get("stage-step-btn-5")!.dispatchEvent("keydown", { key: "Home" });
    assert.equal(dom.byId.get("stage-step-badge")!.textContent, "STEP 1 / 5");
    assert.equal(dom.document.activeElement, dom.byId.get("stage-step-btn-1"));

    // Global arrows on BODY still work when focus is outside #main-tab-nav
    dom.document.activeElement = null;
    dom.dispatchDocEvent("keydown", { key: "ArrowRight", target: { tagName: "BODY" } });
    assert.equal(dom.byId.get("stage-step-badge")!.textContent, "STEP 2 / 5");
    dom.dispatchDocEvent("keydown", { key: "ArrowLeft", target: { tagName: "BODY" } });
    assert.equal(dom.byId.get("stage-step-badge")!.textContent, "STEP 1 / 5");

    dom.byId.get("stage-autoplay-btn")!.click();
    await flushMicrotasks();
    assert.equal(dom.byId.get("stage-step-badge")!.textContent, "STEP 5 / 5");
    assert.equal(dom.byId.get("stage-autoplay-btn")!.getAttribute("aria-pressed"), "false");
  });

  it("W2.5-STAGE R1 hardening: non-offline real /api/outbound bytes, negative health delta sign, empty tamper status guard, autoplay stop on interactive click, and launcher Col 2 path error", async () => {
    const token = "99887766".repeat(8);
    const studioHtml = renderStudioHtml({ sessionToken: token });
    const appMatch = studioHtml.match(/<script id="dataclinic-studio-app">([\s\S]*?)<\/script>/);
    assert.ok(appMatch);

    const dom = createMiniDocumentFromHtml(studioHtml);
    const pendingTimers = new Map<number, () => void>();
    let nextTimerId = 1;
    let hasSession = false;

    const sandbox: Record<string, unknown> = {
      document: dom.document,
      fetch: async (url: string) => {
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
        if (url === "/api/state") {
          if (!hasSession) {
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
          return jsonRes(200, {
            hasSession: true,
            sessionId: "sess-r1-redacted",
            runId: "run-r1-redacted",
            sourceFile: "redacted_case.csv",
            sourceSha256: "d".repeat(64),
            privacyMode: "redacted",
            gateAvailable: true,
            healthIndex: {
              score: 80.0,
              grade: "B",
              afterEstimate: { score: 78.0, grade: "B" },
              dimensions: [{ key: "format_consistency", label: "格式一致性", score: 80 }],
            },
            conservation: { raw: 10, clean: 9, quarantined: 1, deduplicated: 0 },
            excludedColumns: ["手机号"],
            cases: [],
            rules: [],
            backtests: {},
            auditSummary: { entryCount: 2, headHash: "e".repeat(64), valid: true },
          });
        }
        if (url === "/api/sources/inspect-path") {
          return jsonRes(400, { ok: false, error: { code: "SCHEMA_INVALID", message: "文件不存在：bad.csv" } });
        }
        if (url === "/api/outbound") {
          return jsonRes(200, {
            ok: true,
            mode: "redacted",
            totalBytes: 412,
            files: [{ filename: "outbound_payload.json", bytes: 412, valid: true, zeroRawRowsAsserted: true, redactedColumnsCount: 1 }],
          });
        }
        if (url === "/api/tamper-drill") {
          return jsonRes(200, {
            ok: true,
            data: {
              intactBefore: true,
              tamperedDetected: true,
              originalHeadHash: "e".repeat(64),
              errorCode: "CONTENT_HASH_MISMATCH",
              steps: [{ step: "verify_data_tamper", status: "" }],
            },
          });
        }
        if (url === "/api/compile") {
          return jsonRes(200, { ok: true, conservation: { raw: 10, clean: 9, quarantined: 1, deduplicated: 0 } });
        }
        if (url === "/api/runs") return jsonRes(200, { ok: true, data: { runs: [] } });
        if (url === "/api/demo-presets") return jsonRes(200, { ok: true, data: { datasets: [], sqlProbes: [] } });
        if (url === "/api/verify") return jsonRes(200, { ok: true, valid: true, nodes: [], gate: { available: true, ok: true, allChecksPassed: true, checks: [] } });
        return jsonRes(200, { ok: true, data: {} });
      },
      localStorage: { getItem: () => null, setItem: () => {} },
      setTimeout: (fn: () => void) => {
        const id = nextTimerId++;
        pendingTimers.set(id, fn);
        return id;
      },
      clearTimeout: (id: number) => {
        pendingTimers.delete(id);
      },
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

    vm.runInNewContext(appMatch[1], sandbox, { filename: "studio-w25-r1-hardening.js" });
    await flushMicrotasks();

    // 1. Launcher Col 2 local feedback when path inspection fails
    const pathInp = dom.document.getElementById("launcher-path-input")!;
    pathInp.value = "bad.csv";
    dom.document.getElementById("launcher-inspect-btn")!.click();
    await flushMicrotasks();
    const col2Err = dom.document.getElementById("launcher-path-err");
    assert.ok(col2Err && col2Err.textContent.includes("文件不存在：bad.csv"), "Launcher Col 2 must display local path inspect error");

    // 2. Switch to redacted session via reload
    hasSession = true;
    dom.byId.get("alert-reload")!.click();
    await flushMicrotasks();

    // Negative health delta renders (-2.0), never (+-2.0)
    const gateText = dom.byId.get("stage-gate-body")!.textContent;
    assert.ok(gateText.includes("80.0 → 78.0 (-2.0)"), `Expected (-2.0), got: ${gateText}`);
    assert.equal(gateText.includes("+-"), false, "Must never render +- for negative health delta");

    // Step 2 in non-offline `redacted` mode fetches real /api/outbound bytes (412), NEVER hardcoded 0
    dom.byId.get("stage-step-btn-2")!.click();
    await flushMicrotasks();
    const codeText = dom.byId.get("stage-code-body")!.textContent;
    assert.ok(codeText.includes("outbound_bytes: 412 (redacted)"), `Expected real outbound bytes 412, got: ${codeText}`);
    assert.equal(codeText.includes("outbound_bytes: 0"), false, "Non-offline mode must NEVER hardcode outbound_bytes: 0");
    assert.ok(dom.byId.get("stage-telemetry-body")!.textContent.includes("412 B"));

    // Empty tamper step status guard (never trailing "· ")
    dom.byId.get("stage-step-btn-5")!.click();
    dom.document.getElementById("stage-tamper-btn")!.click();
    await flushMicrotasks();
    const tamperText = dom.document.getElementById("stage-tamper-live-result")!.textContent;
    assert.ok(tamperText.includes("SHA-256 瞬间拦截 · UNKNOWN"));
    assert.equal(tamperText.endsWith("· "), false);

    // Autoplay stops immediately when an interactive stage button (#stage-compile-btn) is clicked
    dom.byId.get("stage-step-btn-3")!.click();
    dom.byId.get("stage-autoplay-btn")!.click();
    assert.equal(dom.byId.get("stage-autoplay-btn")!.getAttribute("aria-pressed"), "true");
    dom.document.getElementById("stage-compile-btn")!.click();
    assert.equal(dom.byId.get("stage-autoplay-btn")!.getAttribute("aria-pressed"), "false", "Clicking interactive stage button must stop autoplay");
    await flushMicrotasks();
  });
});
