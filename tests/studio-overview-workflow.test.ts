import assert from "node:assert/strict";
import { describe, it } from "node:test";
import vm from "node:vm";
import { renderStudioHtml } from "../src/surfaces/studio/index.js";

// Adapted from the MiniDOM harness in studio-ui-replay-upgrade.test.ts.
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

// Unlike the flat MiniDOM used by older tests, retain the static HTML hierarchy so
// the tests can verify that the preview and disclosures belong to the overview.
function createMiniDocument(html: string) {
  const markup = html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<script\b[^>]*id="dataclinic-studio-app"[^>]*>[\s\S]*?<\/script>/i, "");
  const root = new MiniElement("#document");
  const stack = [root];
  const voidTags = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
  for (const token of markup.match(/<!--[\s\S]*?-->|<![^>]*>|<\/?[^>]+>|[^<]+/g) ?? []) {
    if (token.startsWith("<!")) continue;
    if (token.startsWith("</")) {
      const closeName = token.slice(2).match(/^[a-zA-Z][\w:-]*/)?.[0].toUpperCase();
      const index = stack.findLastIndex((node) => node.tagName === closeName);
      if (index > 0) stack.length = index;
      continue;
    }
    if (!token.startsWith("<")) {
      if (token.trim()) {
        const text = new MiniElement("#text");
        text.textContent = token;
        stack[stack.length - 1]!.appendChild(text);
      }
      continue;
    }
    const match = token.match(/^<([a-zA-Z][\w:-]*)([\s\S]*?)\/?\s*>$/);
    if (!match) continue;
    const node = new MiniElement(match[1]!);
    for (const attr of match[2]!.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      node.setAttribute(attr[1]!, attr[2] ?? attr[3] ?? attr[4] ?? "");
    }
    stack[stack.length - 1]!.appendChild(node);
    if (!voidTags.has(match[1]!.toLowerCase()) && !/\/\s*>$/.test(token)) stack.push(node);
  }
  const byTag = (tag: string) => root.findAll((node) => node.tagName === tag.toUpperCase())[0]!;
  const documentElement = byTag("html");
  const body = byTag("body");
  const document = {
    readyState: "complete",
    documentElement,
    body,
    activeElement: null as MiniElement | null,
    getElementById(id: string): MiniElement | null {
      return root.findAll((node) => node.id === id)[0] ?? null;
    },
    createElement(tag: string): MiniElement {
      const node = new MiniElement(tag);
      node.onFocus = (focused) => { document.activeElement = focused; };
      return node;
    },
    createElementNS(ns: string, tag: string): MiniElement {
      const node = new MiniElement(tag, ns);
      node.onFocus = (focused) => { document.activeElement = focused; };
      return node;
    },
    createTextNode(text: string): MiniElement {
      const node = new MiniElement("#text");
      node.textContent = text;
      return node;
    },
    addEventListener() {},
  };
  return document;
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function inside(node: MiniElement, ancestor: MiniElement): boolean {
  for (let current: MiniElement | null = node; current; current = current.parentNode) {
    if (current === ancestor) return true;
  }
  return false;
}

function visible(node: MiniElement): boolean {
  for (let current: MiniElement | null = node; current; current = current.parentNode) {
    if (current.classList.contains("hidden")) return false;
  }
  return true;
}

function fixtureState(runId: string, noPending = false, premasked = false) {
  const second = runId === "run-b";
  const cases = premasked ? [
    {
      caseId: "case-a-pending",
      status: "AWAITING_HUMAN",
      findingId: "privacy-premasked-代理机构电话",
      title: "列「代理机构电话」已整列掩码，交付时保留还是删除？",
      columns: ["代理机构电话"],
      affectedCount: 5000,
      canApprove: true,
      canQuarantine: true,
      uiHints: {
        privacyReview: {
          column: "代理机构电话",
          kind: "PHONE",
          distinctNonEmpty: 5000,
          weakMaskCount: 0,
          sampleValues: ["0571-********", "0572-********"],
        },
      },
    },
    { caseId: "case-a-resolved", status: "APPROVED", findingId: "finding-resolved", title: "已处理问题", columns: ["订单号"], affectedCount: 1 },
  ] : [
    { caseId: "case-a-pending", status: "AWAITING_HUMAN", findingId: "finding-pending", title: "待处理问题", columns: ["备注"], affectedCount: 2, canApprove: true, canQuarantine: true },
    { caseId: "case-a-trialed", status: "TRIALED", findingId: "finding-trialed", title: "待复核问题", columns: ["备注"], affectedCount: 1, canApprove: true, canQuarantine: true },
    { caseId: "case-a-resolved", status: "APPROVED", findingId: "finding-resolved", title: "已处理问题", columns: ["订单号"], affectedCount: 1 },
  ];
  return {
    hasSession: true,
    sessionId: "session-" + runId,
    runId,
    sourceFile: second ? "客户.csv" : "订单.csv",
    sourceFormat: "csv",
    sourceSha256: (second ? "b" : "a").repeat(64),
    privacyMode: "offline",
    distillMode: "offline",
    gateAvailable: true,
    tableGroup: {
      activeRunId: runId,
      tables: [
        { runId: "run-a", fileName: "订单.csv", healthScore: 81, pendingCount: noPending ? 0 : 2 },
        { runId: "run-b", fileName: "客户.csv", healthScore: 94, pendingCount: 0 },
      ],
    },
    healthIndex: { score: second ? 94 : 81, grade: "B", dimensions: [] },
    conservation: { raw: 3, clean: 3, quarantined: 0, deduplicated: 0 },
    excludedColumns: ["电话"],
    columnSummaries: [
      { name: "订单号", inferredType: "text", nullCount: 0, emptyCount: 0, distinctCount: 3, privacyDisposition: "safe", topValues: [{ value: second ? "B1" : "A1", count: 1 }] },
      { name: "电话", inferredType: "text", nullCount: 0, emptyCount: 0, distinctCount: 3, isSensitive: true, privacyDisposition: "excluded", privacyReasons: ["列规则命中电话"] },
    ],
    tablePreview: {
      columns: ["订单号", "电话", "备注"],
      excludedColumns: ["电话"],
      rawRedactedRows: [{ 订单号: second ? "B1" : "A1", 电话: "[EXCLUDED]", 备注: "已脱敏" }],
      cleanColumns: ["订单号", "备注"],
      cleanPreviewRows: [{ 订单号: second ? "B1" : "A1", 备注: "洁净样本" }],
    },
    cases: second || noPending ? cases.filter((item) => item.status === "APPROVED") : cases,
    rules: [],
    backtests: {},
  };
}

async function createOverviewHarness(options: { noPending?: boolean; premasked?: boolean } = {}) {
  const html = renderStudioHtml({ sessionToken: "overview-test-token" });
  const app = html.match(/<script id="dataclinic-studio-app">([\s\S]*?)<\/script>/);
  assert.ok(app);
  const document = createMiniDocument(html);
  const calls: Array<{ url: string; body?: string; token?: string }> = [];
  let runId = "run-a";
  const jsonRes = (data: unknown) => ({ ok: true, status: 200, async json() { return data; }, async text() { return JSON.stringify(data); } });
  const fetch = async (url: string, init?: { body?: string; headers?: Record<string, string> }) => {
    calls.push({ url, body: init?.body, token: init?.headers?.["X-Studio-Token"] });
    if (url === "/api/state") return jsonRes(fixtureState(runId, options.noPending, options.premasked));
    if (url === "/api/session/switch-table") {
      runId = String((JSON.parse(init?.body ?? "{}") as { runId?: string }).runId);
      return jsonRes({ ok: true, data: { runId } });
    }
    if (url.startsWith("/api/session/raw-rows")) {
      return jsonRes({ ok: true, data: {
        totalRows: 3, filteredRows: 3, offset: 0, limit: 50,
        columns: ["订单号", "电话", "备注"], excludedColumns: ["电话"], hasLocalFile: true,
        rows: [{ _row_id: 1, 订单号: runId === "run-b" ? "B1" : "A1", 电话: runId === "run-b" ? "13900002222" : "13812345678", 备注: "原始内容" }],
      } });
    }
    if (url.startsWith("/api/cases/") && url.endsWith("/evidence")) {
      const id = decodeURIComponent(url.slice("/api/cases/".length, -"/evidence".length));
      const selected = fixtureState(runId, options.noPending, options.premasked).cases.find((item) => item.caseId === id);
      return jsonRes({ ok: true, data: { view: selected } });
    }
    if (url === "/api/outbound") return jsonRes({ ok: true, mode: "offline", totalBytes: 0, files: [] });
    if (url === "/api/runs") return jsonRes({ ok: true, data: { runs: [] } });
    if (url === "/api/demo-presets") return jsonRes({ ok: true, data: { datasets: [], sqlProbes: [] } });
    return jsonRes({ ok: true, data: {} });
  };
  const sandbox: Record<string, unknown> = {
    document, fetch,
    localStorage: { getItem: () => null, setItem: () => {} },
    setTimeout: (fn: () => void) => { fn(); return 1; }, clearTimeout: () => {},
    encodeURIComponent, JSON, Array, Object, Map, Set, Number, String, Boolean, Math, Date, Error, Promise,
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.runInNewContext(app[1]!, sandbox, { filename: "studio-overview-app.js" });
  await flushMicrotasks();
  const get = (id: string) => {
    const node = document.getElementById(id);
    assert.ok(node, `Missing UI element #${id}`);
    return node;
  };
  return { document, calls, get };
}

describe("Studio overview workflow", () => {
  it("keeps the three workflow stages and puts preview, column quality and privacy on the same overview", async () => {
    const { document, get } = await createOverviewHarness();
    const overview = get("tab-panel-overview");
    const preview = get("overview-pane-preview");
    const matrix = get("overview-pane-matrix");
    const privacy = get("overview-pane-privacy");
    assert.equal(get("tab-btn-overview").getAttribute("aria-selected"), "true");
    assert.ok(visible(preview) && inside(preview, overview));
    assert.ok(inside(get("table-preview-body"), preview));
    assert.ok(get("table-preview-body").textContent.includes("A1"));
    for (const disclosure of [matrix, privacy]) {
      assert.equal(disclosure.tagName, "DETAILS");
      assert.ok(inside(disclosure, overview) && visible(disclosure));
      assert.equal(disclosure.children.find((child) => child.tagName !== "#TEXT")?.tagName, "SUMMARY");
    }
    assert.ok(inside(get("column-quality-matrix"), matrix));
    assert.ok(inside(get("outbound-card"), privacy));
    assert.equal(document.getElementById("overview-subnav"), null);
    assert.equal(document.getElementById("jump-to-matrix-btn"), null);
    assert.equal(document.getElementById("jump-to-preview-btn"), null);
    assert.equal(document.getElementById("jump-to-privacy-btn"), null);
    assert.equal(document.getElementById("top-raw-view-btn"), null);

    // The native disclosures expose existing interactive controls without changing stages.
    matrix.setAttribute("open", "");
    const matrixBox = get("column-quality-matrix");
    const expand = matrixBox.findAll((node) => node.classList.contains("matrix-expand-btn"))[0];
    assert.ok(expand);
    expand.click();
    assert.ok(matrixBox.findAll((node) => node.classList.contains("matrix-detail-tr")).length > 0);
    privacy.setAttribute("open", "");
    get("toggle-outbound").click();
    await flushMicrotasks();
    assert.equal(get("tab-btn-overview").getAttribute("aria-selected"), "true");
    assert.ok(visible(preview));

    get("tab-btn-review").click();
    assert.equal(get("tab-btn-review").getAttribute("aria-selected"), "true");
    get("tab-btn-delivery").click();
    assert.equal(get("tab-btn-delivery").getAttribute("aria-selected"), "true");
    get("tab-btn-overview").click();
    assert.equal(get("tab-btn-overview").getAttribute("aria-selected"), "true");
    assert.ok(visible(preview));
  });

  it("previews redacted, clean and local raw data in place and hides raw values after switching back", async () => {
    const { calls, get } = await createOverviewHarness();
    const body = get("table-preview-body");
    assert.equal(get("preview-mode-raw").getAttribute("aria-selected"), "true");
    assert.ok(body.textContent.includes("[EXCLUDED]"));
    assert.equal(body.textContent.includes("13812345678"), false);
    assert.equal(calls.some((call) => call.url.startsWith("/api/session/raw-rows")), false);

    get("preview-mode-clean").click();
    assert.equal(get("preview-mode-clean").getAttribute("aria-selected"), "true");
    assert.ok(body.textContent.includes("洁净样本"));
    assert.equal(body.textContent.includes("电话"), false);
    assert.equal(body.textContent.includes("[EXCLUDED]"), false);
    assert.equal(calls.some((call) => call.url.startsWith("/api/session/raw-rows")), false);

    get("preview-mode-source").click();
    await flushMicrotasks();
    assert.equal(get("preview-mode-source").getAttribute("aria-selected"), "true");
    assert.ok(body.textContent.includes("13812345678"));
    assert.ok(body.textContent.includes("仅本机查看"));
    const rawRequest = calls.find((call) => call.url.startsWith("/api/session/raw-rows"));
    assert.ok(rawRequest);
    assert.equal(rawRequest.token, "overview-test-token");

    get("preview-mode-raw").click();
    assert.equal(get("preview-mode-raw").getAttribute("aria-selected"), "true");
    assert.ok(body.textContent.includes("[EXCLUDED]"));
    assert.equal(body.textContent.includes("13812345678"), false);
    assert.equal(get("tab-btn-overview").getAttribute("aria-selected"), "true");
  });

  it("shows each table's score and pending count in the only switcher and loads the selected table", async () => {
    const { document, calls, get } = await createOverviewHarness();
    const select = get("active-table-select");
    assert.ok(visible(select));
    assert.equal(document.getElementById("table-group-bar"), null);
    const options = select.children.filter((node) => node.tagName === "OPTION");
    assert.equal(options.length, 2);
    assert.match(options[0]!.textContent, /订单\.csv.*81.*待裁.*2/);
    assert.match(options[1]!.textContent, /客户\.csv.*94.*待裁.*0/);

    select.value = "run-b";
    select.dispatchEvent("change");
    await flushMicrotasks();
    const switchCall = calls.find((call) => call.url === "/api/session/switch-table");
    assert.ok(switchCall);
    assert.equal((JSON.parse(switchCall.body ?? "{}") as { runId: string }).runId, "run-b");
    assert.equal(select.value, "run-b");
    assert.ok(get("table-preview-body").textContent.includes("B1"));
    assert.equal(get("table-preview-body").textContent.includes("A1"), false);
    get("preview-mode-source").click();
    await flushMicrotasks();
    assert.ok(get("table-preview-body").textContent.includes("13900002222"));
    assert.equal(get("table-preview-body").textContent.includes("13812345678"), false);
  });

  it("opens review filtered to pending cases and selects a pending case", async () => {
    const { calls, get } = await createOverviewHarness();
    get("overview-next-review-btn").click();
    await flushMicrotasks();
    assert.equal(get("tab-btn-review").getAttribute("aria-selected"), "true");
    assert.equal(get("filter-btn-pending").getAttribute("aria-selected"), "true");
    const shownCases = get("case-queue").findAll((node) => node.classList.contains("queue-item"));
    assert.deepEqual(shownCases.map((node) => node.getAttribute("data-case-id")), ["case-a-pending", "case-a-trialed"]);
    assert.ok(shownCases[0]!.classList.contains("active"));
    assert.ok(calls.some((call) => call.url === "/api/cases/case-a-pending/evidence"));
  });

  it("explains a pre-masked privacy decision and shows sample values without waiting for evidence", async () => {
    const { document, get } = await createOverviewHarness({ premasked: true });
    get("overview-next-review-btn").click();
    await flushMicrotasks();
    const plan = get("detail-pane-plan");
    assert.match(plan.textContent, /源表已有掩码，但掩码不等于一定可以直接外发/);
    assert.match(plan.textContent, /为什么还要你决定/);
    assert.match(plan.textContent, /保留掩码列/);
    assert.match(plan.textContent, /删除该列/);
    assert.match(plan.textContent, /源表掩码样本/);
    assert.match(plan.textContent, /0571-\*{8}/);
    assert.equal(document.getElementById("detail-toggle-raw-eye-btn"), null);
  });

  it("opens all cases from the overview when there is nothing pending", async () => {
    const { get } = await createOverviewHarness({ noPending: true });
    get("overview-next-review-btn").click();
    await flushMicrotasks();
    assert.equal(get("tab-btn-review").getAttribute("aria-selected"), "true");
    assert.equal(get("filter-btn-all").getAttribute("aria-selected"), "true");
    const shownCases = get("case-queue").findAll((node) => node.classList.contains("queue-item"));
    assert.deepEqual(shownCases.map((node) => node.getAttribute("data-case-id")), ["case-a-resolved"]);
  });
});
