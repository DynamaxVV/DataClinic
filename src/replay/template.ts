import { Value } from "typebox/value";
import { ContractError, ReplaySchema, type Replay } from "../contracts/index.js";
import { computeReplayPayloadSha256 } from "../verify/verify-export.js";

export interface RenderReplayHtmlOptions {
  title?: string;
  sourceFile?: string;
  healthScore?: number;
  healthGrade?: string;
  generatedAt?: string;
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Serialize JSON safely for embedding inside `<script type="application/json">`.
 * Escaping `<`, `>`, `&`, U+2028, and U+2029 guarantees `</script>` and `<!--` cannot break out.
 */
export function serializeEmbeddedJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * Pure ES2020 browser/WebCrypto hash-chain & payload digest verifier matching `src/engine.ts`,
 * `src/contracts/case.ts`, and `src/verify/verify-export.ts` byte-for-byte.
 * Has zero DOM dependency and automatically falls back to pure-JS FIPS 180-4 SHA-256
 * when `crypto.subtle` is absent or rejects in insecure `file://` contexts.
 */
export const REPLAY_VERIFIER_SCRIPT = `(() => {
  const ZERO_HASH = "0".repeat(64);
  const SHA256_RE = /^[a-f0-9]{64}$/;

  function canonicalJson(value) {
    const ancestors = new Set();
    function encode(item) {
      if (item === null || typeof item !== "object") {
        if (typeof item === "number" && !Number.isFinite(item)) {
          throw new TypeError("Not a JSON number");
        }
        const json = JSON.stringify(item);
        if (json === undefined) {
          throw new TypeError("Not a JSON value");
        }
        return json;
      }
      if (ancestors.has(item)) {
        throw new TypeError("Circular JSON value");
      }
      ancestors.add(item);
      try {
        if (Array.isArray(item)) {
          return "[" + Array.from(item, encode).join(",") + "]";
        }
        const keys = Object.keys(item).sort().filter((k) => item[k] !== undefined);
        return "{" + keys.map((k) => JSON.stringify(k) + ":" + encode(item[k])).join(",") + "}";
      } finally {
        ancestors.delete(item);
      }
    }
    return encode(value);
  }

  const SHA256_K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];

  function encodeUtf8(text) {
    if (typeof TextEncoder !== "undefined") {
      return new TextEncoder().encode(text);
    }
    const out = [];
    for (let i = 0; i < text.length; i += 1) {
      let cp = text.charCodeAt(i);
      if (cp >= 0xd800 && cp <= 0xdbff) {
        if (i + 1 < text.length) {
          const lo = text.charCodeAt(i + 1);
          if (lo >= 0xdc00 && lo <= 0xdfff) {
            cp = ((cp - 0xd800) << 10) + (lo - 0xdc00) + 0x10000;
            i += 1;
          } else {
            cp = 0xfffd;
          }
        } else {
          cp = 0xfffd;
        }
      } else if (cp >= 0xdc00 && cp <= 0xdfff) {
        cp = 0xfffd;
      }
      if (cp < 0x80) out.push(cp);
      else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
      else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    }
    return new Uint8Array(out);
  }

  function sha256JsBytes(bytes) {
    const len = bytes.length;
    const paddedLen = ((len + 9 + 63) >>> 6) << 6;
    const padded = new Uint8Array(paddedLen);
    padded.set(bytes);
    padded[len] = 0x80;
    const bitHi = (len / 0x20000000) >>> 0;
    const bitLo = (len << 3) >>> 0;
    padded[paddedLen - 8] = (bitHi >>> 24) & 0xff;
    padded[paddedLen - 7] = (bitHi >>> 16) & 0xff;
    padded[paddedLen - 6] = (bitHi >>> 8) & 0xff;
    padded[paddedLen - 5] = bitHi & 0xff;
    padded[paddedLen - 4] = (bitLo >>> 24) & 0xff;
    padded[paddedLen - 3] = (bitLo >>> 16) & 0xff;
    padded[paddedLen - 2] = (bitLo >>> 8) & 0xff;
    padded[paddedLen - 1] = bitLo & 0xff;

    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    const w = new Array(64);

    for (let off = 0; off < paddedLen; off += 64) {
      for (let i = 0; i < 16; i += 1) {
        const j = off + i * 4;
        w[i] = ((padded[j] << 24) | (padded[j + 1] << 16) | (padded[j + 2] << 8) | padded[j + 3]) | 0;
      }
      for (let i = 16; i < 64; i += 1) {
        const x = w[i - 15], y = w[i - 2];
        const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
        const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (let i = 0; i < 64; i += 1) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) | 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0;
        d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
      h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
    }
    return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => (v >>> 0).toString(16).padStart(8, "0")).join("");
  }

  async function sha256Hex(text) {
    const bytes = encodeUtf8(text);
    if (globalThis.crypto && globalThis.crypto.subtle && typeof globalThis.crypto.subtle.digest === "function") {
      try {
        const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
        return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
      } catch {
        // Fall back cleanly to pure-JS FIPS 180-4 SHA-256 when WebCrypto rejects on file:// or insecure origins
      }
    }
    return sha256JsBytes(bytes);
  }

  async function computeReplayPayloadSha256(replay) {
    return sha256Hex(canonicalJson({
      schema: replay.schema,
      cases: replay.cases,
      conservation: replay.conservation,
      excludedColumns: replay.excludedColumns,
      meteringSummary: replay.meteringSummary
    }));
  }

  async function verifyReplayPayload(replay, anchor) {
    if (!replay || typeof replay !== "object" || Array.isArray(replay)) {
      return {
        valid: false,
        code: "CHAIN_BROKEN",
        payloadSha256: null,
        expectedPayloadSha256: null,
        reason: "Missing replay object"
      };
    }
    if (
      replay.cases !== undefined &&
      (!Array.isArray(replay.cases) || replay.cases.some((c) => !c || typeof c !== "object" || Array.isArray(c)))
    ) {
      return {
        valid: false,
        code: "CHAIN_BROKEN",
        payloadSha256: null,
        expectedPayloadSha256: null,
        reason: "Malformed replay.cases array"
      };
    }
    const computed = await computeReplayPayloadSha256(replay);
    const expectedRaw = anchor && typeof anchor === "object" ? anchor.payloadSha256 : undefined;
    if (expectedRaw === undefined || expectedRaw === null || String(expectedRaw).trim() === "") {
      return {
        valid: false,
        code: "CHAIN_BROKEN",
        payloadSha256: computed,
        expectedPayloadSha256: null,
        reason: "Missing required data-payload-sha256 export anchor"
      };
    }
    const trimmed = String(expectedRaw).trim();
    if (!SHA256_RE.test(trimmed) || trimmed !== computed) {
      return {
        valid: false,
        code: "CHAIN_BROKEN",
        payloadSha256: computed,
        expectedPayloadSha256: trimmed,
        reason: "Replay payload SHA-256 mismatch against data-payload-sha256 anchor"
      };
    }
    return {
      valid: true,
      code: null,
      payloadSha256: computed,
      expectedPayloadSha256: trimmed,
      reason: null
    };
  }

  async function verifyAuditChain(auditChain, anchor) {
    if (!auditChain || typeof auditChain !== "object" || Array.isArray(auditChain)) {
      return { valid: false, code: "CHAIN_BROKEN", firstBrokenSeq: 1, headHash: ZERO_HASH, entryCount: 0, reason: "Missing auditChain object" };
    }
    if (auditChain.schema !== "dataclinic.audit-chain/v1" || !Array.isArray(auditChain.entries)) {
      return { valid: false, code: "CHAIN_BROKEN", firstBrokenSeq: 1, headHash: ZERO_HASH, entryCount: 0, reason: "Invalid auditChain schema" };
    }
    const entries = auditChain.entries;
    if (entries.length === 0) {
      return { valid: false, code: "CHAIN_BROKEN", firstBrokenSeq: 1, headHash: ZERO_HASH, entryCount: 0, reason: "Empty audit chain is not permitted" };
    }
    let prevHash = ZERO_HASH;

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      const expectedSeq = i + 1;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return { valid: false, code: "CHAIN_BROKEN", firstBrokenSeq: expectedSeq, headHash: prevHash, entryCount: entries.length, reason: "Malformed entry at #" + expectedSeq };
      }
      if (!Number.isInteger(entry.seq) || entry.seq !== expectedSeq) {
        return { valid: false, code: "CHAIN_BROKEN", firstBrokenSeq: expectedSeq, headHash: prevHash, entryCount: entries.length, reason: "Sequence mismatch at #" + expectedSeq + " (got " + String(entry.seq) + ")" };
      }
      if (typeof entry.previousHash !== "string" || !SHA256_RE.test(entry.previousHash) || entry.previousHash !== prevHash) {
        return { valid: false, code: "CHAIN_BROKEN", firstBrokenSeq: entry.seq, headHash: prevHash, entryCount: entries.length, reason: "previousHash mismatch at seq #" + entry.seq };
      }
      if (typeof entry.entryHash !== "string" || !SHA256_RE.test(entry.entryHash)) {
        return { valid: false, code: "CHAIN_BROKEN", firstBrokenSeq: entry.seq, headHash: prevHash, entryCount: entries.length, reason: "Invalid entryHash format at seq #" + entry.seq };
      }
      const { entryHash, ...body } = entry;
      const recomputed = await sha256Hex(canonicalJson(body));
      if (recomputed !== entryHash) {
        return { valid: false, code: "CHAIN_BROKEN", firstBrokenSeq: entry.seq, headHash: prevHash, entryCount: entries.length, reason: "entryHash digest mismatch at seq #" + entry.seq };
      }
      prevHash = entryHash;
    }

    if (anchor && typeof anchor === "object") {
      const expectedCount = Number(anchor.entryCount);
      if (!Number.isInteger(expectedCount) || expectedCount < 1 || entries.length !== expectedCount) {
        const brokenSeq = Number.isInteger(expectedCount) && expectedCount > entries.length
          ? entries.length + 1
          : entries.length;
        return {
          valid: false,
          code: "CHAIN_BROKEN",
          firstBrokenSeq: brokenSeq,
          headHash: prevHash,
          entryCount: entries.length,
          reason: "Audit chain truncated or resized against export anchor (expected " + String(anchor.entryCount) + ", got " + entries.length + ")"
        };
      }
      if (typeof anchor.headHash !== "string" || !SHA256_RE.test(anchor.headHash) || prevHash !== anchor.headHash) {
        return {
          valid: false,
          code: "CHAIN_BROKEN",
          firstBrokenSeq: entries.length,
          headHash: prevHash,
          entryCount: entries.length,
          reason: "Chain head hash mismatch against export anchor"
        };
      }
    }

    return { valid: true, code: null, firstBrokenSeq: null, headHash: prevHash, entryCount: entries.length, reason: null };
  }

  async function verifyReplay(replay, anchor) {
    const chainRes = await verifyAuditChain(replay && replay.auditChain, anchor);
    const payloadRes = await verifyReplayPayload(replay, anchor);
    const c = replay && replay.conservation ? replay.conservation : null;
    const conservationBalanced = Boolean(
      c && Number(c.raw) === Number(c.clean) + Number(c.quarantined) + Number(c.deduplicated)
    );
    if (!chainRes.valid) {
      return {
        ...chainRes,
        payloadValid: payloadRes.valid,
        payloadSha256: payloadRes.payloadSha256,
        conservationBalanced
      };
    }
    if (!payloadRes.valid) {
      return {
        valid: false,
        code: "CHAIN_BROKEN",
        firstBrokenSeq: chainRes.entryCount || 1,
        headHash: chainRes.headHash,
        entryCount: chainRes.entryCount,
        payloadValid: false,
        payloadSha256: payloadRes.payloadSha256,
        conservationBalanced,
        reason: payloadRes.reason
      };
    }
    if (!conservationBalanced) {
      return {
        valid: false,
        code: "CHAIN_BROKEN",
        firstBrokenSeq: chainRes.entryCount || 1,
        headHash: chainRes.headHash,
        entryCount: chainRes.entryCount,
        payloadValid: true,
        payloadSha256: payloadRes.payloadSha256,
        conservationBalanced: false,
        reason: "Row conservation equation violated (raw != clean + quarantined + deduplicated)"
      };
    }
    return {
      ...chainRes,
      payloadValid: true,
      payloadSha256: payloadRes.payloadSha256,
      conservationBalanced: true
    };
  }

  globalThis.DataClinicReplayVerifier = {
    ZERO_HASH,
    canonicalJson,
    sha256Hex,
    computeReplayPayloadSha256,
    verifyAuditChain,
    verifyReplayPayload,
    verifyReplay
  };
})();`;

const REPLAY_APP_SCRIPT = `(() => {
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

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null) continue;
        if (k === "className") node.className = String(v);
        else if (k === "textContent") node.textContent = String(v);
        else if (k.startsWith("data-")) node.setAttribute(k, String(v));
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

  function shortHash(h) {
    return typeof h === "string" && h.length > 16 ? h.slice(0, 12) + "…" + h.slice(-6) : String(h || "");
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

  function initPrint() {
    const btn = document.getElementById("print-report-btn");
    if (btn) {
      btn.addEventListener("click", () => {
        if (typeof globalThis.print === "function") globalThis.print();
      });
    }
  }

  function renderConservation(c) {
    const eq = document.getElementById("conservation-eq");
    const bar = document.getElementById("conservation-bar");
    const status = document.getElementById("conservation-status");
    const legend = document.getElementById("conservation-legend");
    if (!eq || !bar || !status || !legend) return;

    const total = c.raw || 0;
    const sum = (c.clean || 0) + (c.quarantined || 0) + (c.deduplicated || 0);
    const balanced = total === sum;

    clearNode(eq);
    eq.appendChild(el("span", { className: "num", textContent: fmtNum(c.raw) }));
    eq.appendChild(el("span", { className: "op", textContent: "=" }));
    eq.appendChild(el("span", { className: "num ok", textContent: fmtNum(c.clean) }));
    eq.appendChild(el("span", { className: "op", textContent: "+" }));
    eq.appendChild(el("span", { className: "num warn", textContent: fmtNum(c.quarantined) }));
    eq.appendChild(el("span", { className: "op", textContent: "+" }));
    eq.appendChild(el("span", { className: "num info", textContent: fmtNum(c.deduplicated) }));

    status.textContent = balanced ? "守恒校验通过" : "守恒偏差";
    status.className = "pill " + (balanced ? "ok" : "bad");

    clearNode(bar);
    const denom = Math.max(1, total);
    const segs = [
      { cls: "seg-clean", pct: ((c.clean || 0) / denom) * 100 },
      { cls: "seg-quar", pct: ((c.quarantined || 0) / denom) * 100 },
      { cls: "seg-dedup", pct: ((c.deduplicated || 0) / denom) * 100 }
    ];
    for (const seg of segs) {
      if (seg.pct <= 0) continue;
      const div = el("div", { className: seg.cls });
      div.style.width = seg.pct.toFixed(2) + "%";
      bar.appendChild(div);
    }

    clearNode(legend);
    const items = [
      ["seg-clean", "洁净 " + fmtNum(c.clean)],
      ["seg-quar", "隔离 " + fmtNum(c.quarantined)],
      ["seg-dedup", "精确去重 " + fmtNum(c.deduplicated)]
    ];
    for (const [cls, label] of items) {
      legend.appendChild(el("span", { className: "legend-item" }, [
        el("i", { className: "dot " + cls }),
        label
      ]));
    }
  }

  function renderExcluded(cols) {
    const box = document.getElementById("excluded-cols");
    const count = document.getElementById("excluded-count");
    if (!box || !count) return;
    count.textContent = String(cols.length);
    clearNode(box);
    if (!cols.length) {
      box.appendChild(el("span", { className: "muted", textContent: "无剥离列" }));
      return;
    }
    for (const col of cols) {
      box.appendChild(el("code", { className: "chip", textContent: col }));
    }
  }

  function renderMetering(summary) {
    const box = document.getElementById("metering-grid");
    if (!box) return;
    clearNode(box);
    const entries = Object.entries(summary || {});
    if (!entries.length) {
      box.appendChild(el("span", { className: "muted", textContent: "暂无计量记录" }));
      return;
    }
    for (const [k, v] of entries) {
      box.appendChild(el("div", { className: "metric-cell" }, [
        el("div", { className: "metric-key", textContent: k }),
        el("div", { className: "metric-val", textContent: fmtNum(v) })
      ]));
    }
  }

  function renderCases(cases) {
    const list = document.getElementById("cases-list");
    const count = document.getElementById("cases-count");
    if (!list || !count) return;
    count.textContent = String(cases.length);
    clearNode(list);
    if (!cases.length) {
      list.appendChild(el("div", { className: "empty", textContent: "无案卷记录" }));
      return;
    }
    for (const c of cases) {
      if (!c || typeof c !== "object" || Array.isArray(c)) {
        list.appendChild(el("article", { className: "case-card" }, [
          el("span", { className: "pill bad", textContent: "异常案卷条目（非对象）" })
        ]));
        continue;
      }
      const badgeCls =
        c.status === "APPROVED" || c.status === "AUTO_APPROVED" || c.status === "COMPILED"
          ? "ok"
          : c.status === "QUARANTINED" || c.status === "AWAITING_HUMAN" || c.status === "RULE_DRAFTED"
            ? "warn"
            : c.status === "REJECTED" || c.status === "STALE"
              ? "bad"
              : "neutral";
      const titleText =
        (c.uiHints && typeof c.uiHints.title === "string" && c.uiHints.title) ||
        c.findingId ||
        c.caseId ||
        "未命名案卷";
      const evItems = Array.isArray(c.evidence) ? c.evidence : [];
      const card = el("article", { className: "case-card" }, [
        el("div", { className: "case-head" }, [
          el("div", { className: "case-title-wrap" }, [
            el("span", { className: "case-title", textContent: String(titleText) }),
            el("code", { className: "mono-tag", textContent: String(c.caseId || "—") })
          ]),
          el("span", { className: "pill " + badgeCls, textContent: STATUS_LABELS[c.status] || String(c.status || "UNKNOWN") })
        ]),
        el("div", { className: "case-meta" }, [
          el("span", { textContent: "源哈希 " + shortHash(c.sourceSha256) }),
          c.findingId ? el("span", { textContent: "病灶 " + String(c.findingId) }) : null,
          c.updatedAt ? el("span", { textContent: String(c.updatedAt) }) : null
        ])
      ]);
      if (evItems.length) {
        const pre = el("pre", { className: "code-box", textContent: JSON.stringify(evItems, null, 2) });
        card.appendChild(pre);
      }
      list.appendChild(card);
    }
  }

  function renderAuditChain(entries, verification) {
    const list = document.getElementById("chain-list");
    const count = document.getElementById("chain-count");
    if (!list || !count) return;
    count.textContent = String(entries.length);
    clearNode(list);
    if (!entries.length) {
      list.appendChild(el("div", { className: "empty", textContent: "空审计链" }));
      return;
    }
    for (let i = 0; i < entries.length; i += 1) {
      const rawEntry = entries[i];
      const e = rawEntry && typeof rawEntry === "object" && !Array.isArray(rawEntry) ? rawEntry : {};
      const seqNum = Number.isInteger(e.seq) ? e.seq : i + 1;
      const isBroken = !verification.valid && verification.payloadValid !== false && verification.firstBrokenSeq === seqNum;
      const row = el("div", {
        className: "chain-row" + (isBroken ? " broken" : ""),
        "data-seq": String(seqNum),
        "data-chain-broken": isBroken ? "true" : "false"
      }, [
        el("div", { className: "chain-top" }, [
          el("code", { className: "seq-badge" + (isBroken ? " bad" : ""), textContent: "#" + seqNum }),
          el("strong", { className: "chain-cmd", textContent: String(e.command || "") }),
          el("span", { className: "pill " + (e.ok ? "ok" : "bad"), textContent: e.ok ? "OK" : (e.errorCode || "ERR") }),
          el("span", { className: "muted chain-principal", textContent: String(e.principal || "") }),
          el("span", { className: "muted chain-ts", textContent: String(e.timestamp || "") })
        ]),
        el("div", { className: "chain-hashes" }, [
          el("div", { className: "hash-line" }, [
            el("span", { className: "muted", textContent: "entryHash " }),
            el("code", { textContent: String(e.entryHash || "") })
          ]),
          el("div", { className: "hash-line" }, [
            el("span", { className: "muted", textContent: "prevHash  " }),
            el("code", { textContent: String(e.previousHash || "") })
          ])
        ]),
        isBroken
          ? el("div", { className: "broken-alert", textContent: "CHAIN_BROKEN · 首个断链序号 seq = #" + seqNum + " · " + (verification.reason || "") })
          : null
      ]);
      list.appendChild(row);
    }
  }

  function renderVerifyBanner(result) {
    const banner = document.getElementById("verify-banner");
    const badge = document.getElementById("verify-badge");
    const detail = document.getElementById("verify-detail");
    const head = document.getElementById("verify-head");
    const payloadLine = document.getElementById("verify-payload");
    if (!banner || !badge || !detail || !head) return;

    if (result.valid) {
      banner.className = "verify-banner ok";
      banner.setAttribute("data-verify-state", "verified");
      badge.className = "pill ok";
      badge.textContent = "哈希链与载荷已离线验真";
      detail.textContent = "已离线重算 " + result.entryCount + " 条审计记录与受检载荷 SHA-256，与导出锚点完全一致";
      head.textContent = "链头哈希 " + result.headHash;
      if (payloadLine && result.payloadSha256) {
        payloadLine.textContent = "载荷摘要 " + result.payloadSha256;
      }
    } else {
      banner.className = "verify-banner bad";
      banner.setAttribute("data-verify-state", "CHAIN_BROKEN");
      badge.className = "pill bad";
      badge.textContent = "CHAIN_BROKEN";
      detail.textContent = (result.payloadValid === false ? "载荷摘要失配" : ("首个断链序号 seq = #" + String(result.firstBrokenSeq))) + (result.reason ? " · " + result.reason : "");
      head.textContent = "最后完整链头 " + result.headHash;
      if (payloadLine && result.payloadSha256) {
        payloadLine.textContent = "实算载荷摘要 " + result.payloadSha256;
      }
    }
  }

  function renderSignOffSummary(replay, verification) {
    const stateEl = document.getElementById("signoff-verify-state");
    const headEl = document.getElementById("signoff-head-hash");
    const payloadEl = document.getElementById("signoff-payload-hash");
    const eqEl = document.getElementById("signoff-conservation");
    if (stateEl) {
      stateEl.textContent = verification.valid ? "VERIFIED (PASS)" : "CHAIN_BROKEN (BLOCKED)";
      stateEl.className = "pill " + (verification.valid ? "ok" : "bad");
    }
    if (headEl) headEl.textContent = verification.headHash || "—";
    if (payloadEl) payloadEl.textContent = verification.payloadSha256 || "—";
    const c =
      replay && typeof replay === "object" && !Array.isArray(replay) && replay.conservation && typeof replay.conservation === "object"
        ? replay.conservation
        : { raw: 0, clean: 0, quarantined: 0, deduplicated: 0 };
    if (eqEl) {
      eqEl.textContent = fmtNum(c.raw) + " = " + fmtNum(c.clean) + " + " + fmtNum(c.quarantined) + " + " + fmtNum(c.deduplicated);
    }
  }

  function failBoot(reason) {
    const broken = {
      valid: false,
      code: "CHAIN_BROKEN",
      firstBrokenSeq: 1,
      headHash: "0".repeat(64),
      entryCount: 0,
      payloadValid: false,
      payloadSha256: null,
      reason: String(reason || "Malformed replay export")
    };
    renderVerifyBanner(broken);
    renderSignOffSummary(null, broken);
    renderAuditChain([], broken);
  }

  async function boot() {
    initTheme();
    initPrint();
    const dataEl = document.getElementById("dataclinic-replay-data");
    if (!dataEl) {
      failBoot("Missing #dataclinic-replay-data script block");
      return;
    }
    try {
      let replay;
      try {
        replay = JSON.parse(dataEl.textContent || "");
      } catch {
        failBoot("Embedded JSON parse failed");
        return;
      }
      if (!replay || typeof replay !== "object" || Array.isArray(replay)) {
        failBoot("Embedded replay JSON must be a non-null object");
        return;
      }

      const safeConservation =
        replay.conservation && typeof replay.conservation === "object" && !Array.isArray(replay.conservation)
          ? replay.conservation
          : { raw: 0, clean: 0, quarantined: 0, deduplicated: 0 };
      renderConservation(safeConservation);
      renderExcluded(Array.isArray(replay.excludedColumns) ? replay.excludedColumns.map((x) => String(x)) : []);
      renderMetering(
        replay.meteringSummary && typeof replay.meteringSummary === "object" && !Array.isArray(replay.meteringSummary)
          ? replay.meteringSummary
          : {}
      );
      renderCases(Array.isArray(replay.cases) ? replay.cases : []);

      const verifier = globalThis.DataClinicReplayVerifier;
      const anchor = {
        entryCount: dataEl.dataset ? dataEl.dataset.entryCount : dataEl.getAttribute("data-entry-count"),
        headHash: dataEl.dataset ? dataEl.dataset.headHash : dataEl.getAttribute("data-head-hash"),
        payloadSha256: dataEl.dataset ? dataEl.dataset.payloadSha256 : dataEl.getAttribute("data-payload-sha256")
      };
      const verification = await verifier.verifyReplay(replay, anchor);
      renderVerifyBanner(verification);
      renderSignOffSummary(replay, verification);
      renderAuditChain(
        replay.auditChain && Array.isArray(replay.auditChain.entries) ? replay.auditChain.entries : [],
        verification
      );
    } catch (err) {
      failBoot(err instanceof Error ? err.message : String(err));
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => { void boot(); });
  } else {
    void boot();
  }
})();`;

const REPLAY_STYLES = `:root {
  --bg: #f3f0e9;
  --surface: #fbfaf6;
  --face: #fffdf9;
  --surface-2: #f5f2eb;
  --surface-3: #ece8de;
  --ink: #1f1d1a;
  --ink-2: #47443e;
  --muted: #6f6a60;
  --edge: #1f1d1a;
  --line: #e5e0d5;
  --line-2: #d6d0c3;
  --a: #e8714f;
  --a-2: #d65d3b;
  --a-soft: #fde6dd;
  --a-ink: #b94a2a;
  --b: #2e9387;
  --b-soft: #d7eeea;
  --b-ink: #1e6e64;
  --c: #e0a030;
  --c-soft: #fbeecf;
  --c-ink: #94650f;
  --ok: #3f9a62;
  --ok-ink: #276e42;
  --ok-soft: #dcf1e3;
  --bad: #d6544a;
  --bad-ink: #a62f26;
  --bad-soft: #fbe1de;
  --code-bg: #24221f;
  --code-ink: #ebe5d9;
  --code-line: #2f2c28;
  --grid-minor: rgba(31, 29, 26, 0.045);
  --grid-major: rgba(31, 29, 26, 0.085);
  --radius: 14px;
  --radius-sm: 8px;
  --shadow: 0 1px 0 rgba(31, 29, 26, 0.05), 0 8px 24px -16px rgba(31, 29, 26, 0.22);

  --surface-alt: var(--surface-2);
  --border: var(--line);
  --border-strong: var(--line-2);
  --fg: var(--ink);
  --primary: var(--b);
  --ok-bg: var(--ok-soft);
  --warn: var(--c-ink);
  --warn-bg: var(--c-soft);
  --bad-bg: var(--bad-soft);
  --info: var(--b-ink);
  --font-sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
:root[data-theme="dark"] {
  --bg: #171614;
  --surface: #211f1c;
  --face: #282522;
  --surface-2: #2f2c28;
  --surface-3: #393530;
  --ink: #f3efe6;
  --ink-2: #cec8bc;
  --muted: #9f988b;
  --edge: #e7e1d5;
  --line: #36322d;
  --line-2: #4a453e;
  --a: #f08261;
  --a-2: #e06d4a;
  --a-soft: #3a231c;
  --a-ink: #ffb59e;
  --b: #44b5a7;
  --b-soft: #173330;
  --b-ink: #84dfd4;
  --c: #ebb248;
  --c-soft: #382b14;
  --c-ink: #f5cd79;
  --ok: #52be7a;
  --ok-ink: #8be0a9;
  --ok-soft: #173222;
  --bad: #ea6c63;
  --bad-ink: #ffaca5;
  --bad-soft: #3b1c1a;
  --code-bg: #141311;
  --code-ink: #ebe5d9;
  --code-line: #292622;
  --grid-minor: rgba(243, 239, 230, 0.04);
  --grid-major: rgba(243, 239, 230, 0.075);
  --shadow: 0 1px 0 rgba(0, 0, 0, 0.35), 0 10px 28px -16px rgba(0, 0, 0, 0.65);

  --primary: var(--b);
  --warn: var(--c-ink);
  --info: var(--b-ink);
}
@keyframes bar-grow {
  from { transform: scaleX(0); }
  to { transform: scaleX(1); }
}
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background-color: var(--bg);
  background-image:
    linear-gradient(to right, var(--grid-major) 1px, transparent 1px),
    linear-gradient(to bottom, var(--grid-major) 1px, transparent 1px),
    linear-gradient(to right, var(--grid-minor) 1px, transparent 1px),
    linear-gradient(to bottom, var(--grid-minor) 1px, transparent 1px);
  background-size: 100px 100px, 100px 100px, 20px 20px, 20px 20px;
  color: var(--ink);
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.5;
  -webkit-text-size-adjust: 100%;
  overflow-x: clip;
}
.page {
  max-width: 1080px;
  margin: 0 auto;
  padding: 18px 16px 32px;
  display: grid;
  gap: 14px;
}
.topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 14px;
  padding: 12px 16px;
  background: var(--face);
  border: 1.5px solid var(--edge);
  border-top: 4px solid var(--b);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
}
.brand {
  font-weight: 800;
  font-size: 16px;
  letter-spacing: -0.02em;
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
}
.brand span { color: var(--muted); font-weight: 600; font-size: 13px; }
.meta-group { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
.topbar-right { margin-left: auto; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.btn {
  appearance: none;
  border: 1px solid var(--line-2);
  background: var(--face);
  color: var(--ink);
  border-radius: var(--radius-sm);
  padding: 5px 12px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  font-family: inherit;
}
.btn:hover { background: var(--surface-2); border-color: var(--edge); }
.btn.primary {
  background: var(--a);
  color: #fffdf9;
  border: 1.5px solid var(--edge);
  box-shadow: 0 2px 0 var(--edge);
}
.btn.primary:hover { background: var(--a-2); }
:root[data-theme="dark"] .btn.primary { color: #171614; }
.pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.pill.ok { background: var(--ok-soft); color: var(--ok-ink); }
.pill.warn { background: var(--c-soft); color: var(--c-ink); }
.pill.bad { background: var(--bad-soft); color: var(--bad-ink); }
.pill.neutral { background: var(--surface-2); color: var(--muted); border: 1px solid var(--line); }
.verify-banner {
  padding: 14px 16px;
  border-radius: var(--radius);
  border: 1.5px solid var(--edge);
  border-left: 5px solid var(--b);
  background: var(--face);
  box-shadow: var(--shadow);
  display: grid;
  gap: 6px;
}
.verify-banner.ok { border-color: var(--ok); border-left-color: var(--b); background: var(--ok-soft); }
.verify-banner.bad { border-color: var(--bad); border-left-color: var(--bad); background: var(--bad-soft); }
.verify-top { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.verify-detail { font-weight: 700; font-size: 14px; color: var(--ink); }
.verify-head {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--ink-2);
  overflow-wrap: anywhere;
}
.grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}
.card {
  background: var(--surface);
  border: 1.5px solid var(--edge);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  padding: 16px;
  min-width: 0;
  display: grid;
  gap: 12px;
  align-content: start;
}
.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--line);
}
.card-title { font-weight: 700; font-size: 15px; margin: 0; color: var(--ink); }
.count { font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; font-family: var(--font-mono); }
.eq {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
  font-size: 22px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}
.eq .op { color: var(--muted); font-weight: 400; font-size: 17px; }
.eq .ok { color: var(--ok-ink); }
.eq .warn { color: var(--c-ink); }
.eq .info { color: var(--b-ink); }
.bar {
  display: flex;
  height: 9px;
  border-radius: 4px;
  overflow: hidden;
  background: var(--surface-3);
}
.bar > div { transform-origin: left center; animation: bar-grow 500ms cubic-bezier(0.22, 1, 0.36, 1); }
.seg-clean { background: var(--ok); }
.seg-quar { background: var(--c); }
.seg-dedup { background: var(--b); }
.legend { display: flex; flex-wrap: wrap; gap: 10px 16px; font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
.legend-item { display: inline-flex; align-items: center; gap: 6px; }
.dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; }
.chip, .mono-tag {
  font-family: var(--font-mono);
  font-size: 12px;
  padding: 2px 7px;
  border-radius: 6px;
  background: var(--surface-2);
  border: 1px solid var(--line-2);
  color: var(--ink);
  overflow-wrap: anywhere;
}
.metric-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: 8px;
}
.metric-cell {
  padding: 9px 11px;
  border-radius: var(--radius-sm);
  background: var(--face);
  border: 1px solid var(--line);
  min-width: 0;
}
.metric-key { font-size: 12px; color: var(--muted); overflow-wrap: anywhere; }
.metric-val { font-size: 17px; font-weight: 700; font-variant-numeric: tabular-nums; margin-top: 2px; color: var(--ink); }
.cases-list, .chain-list { display: grid; gap: 10px; }
.case-card, .chain-row {
  border: 1px solid var(--line-2);
  border-radius: var(--radius-sm);
  background: var(--face);
  padding: 12px;
  display: grid;
  gap: 8px;
  min-width: 0;
}
.chain-row.broken {
  border-color: var(--bad);
  background: var(--bad-soft);
}
.case-head, .chain-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.chain-top { justify-content: flex-start; }
.case-title-wrap { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
.case-title { font-weight: 600; overflow-wrap: anywhere; }
.case-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  font-size: 12px;
  color: var(--muted);
}
.code-box {
  margin: 0;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--code-bg);
  color: var(--code-ink);
  border: 1px solid var(--code-line);
  font-family: var(--font-mono);
  font-size: 12px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 220px;
  overflow-y: auto;
}
.seq-badge {
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 700;
  padding: 2px 7px;
  border-radius: 6px;
  background: var(--b-soft);
  color: var(--b-ink);
}
.seq-badge.bad { background: var(--bad); color: #ffffff; }
.chain-cmd { font-family: var(--font-mono); font-size: 13px; }
.chain-ts { margin-left: auto; font-size: 12px; font-family: var(--font-mono); }
.chain-hashes { display: grid; gap: 4px; font-family: var(--font-mono); font-size: 12px; }
.hash-line { overflow-wrap: anywhere; }
.broken-alert {
  font-size: 12px;
  font-weight: 700;
  color: var(--bad-ink);
  overflow-wrap: anywhere;
}
.signoff-card {
  border-top: 4px solid var(--b);
}
.signoff-meta {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px 16px;
  font-size: 12px;
}
.signoff-kv { display: grid; gap: 2px; min-width: 0; }
.signoff-kv-label { color: var(--muted); font-weight: 600; }
.signoff-kv-val { font-family: var(--font-mono); overflow-wrap: anywhere; font-variant-numeric: tabular-nums; color: var(--ink); }
.signoff-lines {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 18px;
  padding-top: 12px;
  border-top: 1px solid var(--line);
}
.signoff-slot {
  display: grid;
  gap: 28px;
}
.signoff-slot-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
}
.signoff-rule {
  border-bottom: 1.5px solid var(--edge);
  height: 1px;
}
.muted { color: var(--muted); }
.empty { color: var(--muted); font-size: 13px; padding: 8px 0; }

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    transition: none !important;
    animation: none !important;
  }
}

@media (max-width: 720px) {
  .page { padding: 10px; gap: 12px; }
  .topbar { padding: 10px 12px; }
  .topbar-right { margin-left: 0; width: 100%; justify-content: flex-start; }
  .grid-2, .signoff-meta, .signoff-lines { grid-template-columns: minmax(0, 1fr); }
  .chain-ts { margin-left: 0; width: 100%; }
  .eq { font-size: 19px; }
}

@media print {
  @page { margin: 14mm; }
  :root, :root[data-theme="dark"] {
    --bg: #ffffff;
    --surface: #ffffff;
    --face: #ffffff;
    --surface-2: #f6f8fa;
    --surface-3: #e8ecf0;
    --surface-alt: #f6f8fa;
    --ink: #1f1d1a;
    --ink-2: #47443e;
    --fg: #1f1d1a;
    --muted: #55524b;
    --edge: #1f1d1a;
    --line: #d6d0c3;
    --line-2: #9f988b;
    --border: #d6d0c3;
    --border-strong: #9f988b;
    --b: #1e6e64;
    --b-soft: #e6f4f2;
    --b-ink: #1e6e64;
    --primary: #1e6e64;
    --ok: #276e42;
    --ok-ink: #276e42;
    --ok-soft: #e6f5ec;
    --ok-bg: #e6f5ec;
    --c: #94650f;
    --c-soft: #fbf2de;
    --c-ink: #94650f;
    --warn: #94650f;
    --warn-bg: #fbf2de;
    --bad: #a62f26;
    --bad-ink: #a62f26;
    --bad-soft: #fbe5e3;
    --bad-bg: #fbe5e3;
    --code-bg: #f6f8fa;
    --code-ink: #1f1d1a;
    --code-line: #d6d0c3;
  }
  html, body {
    background: #ffffff !important;
    background-image: none !important;
    color: #1f1d1a !important;
    font-size: 11.5pt;
    print-color-adjust: exact;
    -webkit-print-color-adjust: exact;
  }
  .page { max-width: none; padding: 0; gap: 10pt; }
  .no-print { display: none !important; }
  .topbar, .card, .verify-banner, .case-card, .chain-row, .signoff-card {
    break-inside: avoid;
    page-break-inside: avoid;
    box-shadow: none !important;
  }
  .code-box {
    max-height: none;
    overflow: visible;
    background: #f6f8fa !important;
    color: #1f1d1a !important;
  }
}`;

/**
 * Render a completely self-contained, zero-external-link offline `replay.html`.
 * Embeds the validated `dataclinic.replay/v1` JSON in `<script id="dataclinic-replay-data" type="application/json">`
 * with `data-entry-count`, `data-head-hash`, and `data-payload-sha256` cryptographic anchors,
 * verifies both `auditChain.entries` and the full replay payload digest live on load via WebCrypto (with pure-JS SHA-256 fallback),
 * and formats cleanly for printable governance sign-off via `@media print`.
 */
export function renderReplayHtml(
  payload: Replay,
  options: RenderReplayHtmlOptions = {},
): string {
  if (!Value.Check(ReplaySchema, payload)) {
    throw new ContractError("SCHEMA_INVALID", "Cannot render replay.html: payload failed ReplaySchema");
  }
  if (payload.auditChain.entries.length === 0) {
    throw new ContractError("CHAIN_BROKEN", "Cannot render replay.html with an empty audit chain");
  }

  const entryCount = payload.auditChain.entries.length;
  const headHash = payload.auditChain.entries[entryCount - 1].entryHash;
  const payloadSha256 = computeReplayPayloadSha256(payload);
  const pageTitle = escapeHtml(options.title?.trim() || "DataClinic 数诊 · 治理签核回放单");
  const sourceFile = options.sourceFile?.trim() ? escapeHtml(options.sourceFile.trim()) : "";
  const exportedAt = escapeHtml(options.generatedAt?.trim() || new Date().toISOString());
  const lastAuditAt = escapeHtml(payload.auditChain.entries[entryCount - 1].timestamp || "");
  const healthBadge =
    typeof options.healthScore === "number" && Number.isFinite(options.healthScore)
      ? `${options.healthScore.toFixed(1)}${options.healthGrade ? ` · ${escapeHtml(options.healthGrade)}` : ""}`
      : "";
  const embeddedJson = serializeEmbeddedJson(payload);

  return `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none';">
<title>${pageTitle}</title>
<style>${REPLAY_STYLES}</style>
</head>
<body>
<div class="page">
  <header class="topbar">
    <div class="brand">DataClinic 数诊<span>治理签核回放单</span></div>
    <div class="meta-group">
      ${sourceFile ? `<code class="mono-tag">${sourceFile}</code>` : ""}
      ${healthBadge ? `<span class="pill neutral">健康度 ${healthBadge}</span>` : ""}
      <span class="mono-tag">导出 ${exportedAt}</span>
    </div>
    <div class="topbar-right">
      <span class="pill neutral">离线只读</span>
      <button type="button" class="btn primary no-print" id="print-report-btn">打印 / 另存 PDF</button>
      <button type="button" class="btn no-print" id="theme-toggle" aria-label="切换主题">暗色</button>
    </div>
  </header>

  <section class="verify-banner" id="verify-banner" data-verify-state="pending" aria-live="polite">
    <div class="verify-top">
      <span class="pill neutral" id="verify-badge">验真中</span>
      <span class="verify-detail" id="verify-detail">正在离线重算 SHA-256 哈希链与载荷摘要</span>
    </div>
    <div class="verify-head" id="verify-head"></div>
    <div class="verify-head" id="verify-payload"></div>
  </section>

  <div class="grid-2">
    <section class="card">
      <div class="card-head">
        <h2 class="card-title">行守恒</h2>
        <span class="pill neutral" id="conservation-status">—</span>
      </div>
      <div class="eq" id="conservation-eq"></div>
      <div class="bar" id="conservation-bar"></div>
      <div class="legend" id="conservation-legend"></div>
    </section>

    <section class="card">
      <div class="card-head">
        <h2 class="card-title">敏感列剥离与计量</h2>
        <span class="count" id="excluded-count">0</span>
      </div>
      <div class="chips" id="excluded-cols"></div>
      <div class="metric-grid" id="metering-grid"></div>
    </section>
  </div>

  <section class="card">
    <div class="card-head">
      <h2 class="card-title">案卷记录</h2>
      <span class="count" id="cases-count">0</span>
    </div>
    <div class="cases-list" id="cases-list"></div>
  </section>

  <section class="card">
    <div class="card-head">
      <h2 class="card-title">审计哈希链</h2>
      <span class="count" id="chain-count">0</span>
    </div>
    <div class="chain-list" id="chain-list"></div>
  </section>

  <section class="card signoff-card" id="signoff-section" aria-label="治理签核栏">
    <div class="card-head">
      <h2 class="card-title">治理签核凭证</h2>
      <span class="pill neutral" id="signoff-verify-state">验真中</span>
    </div>
    <div class="signoff-meta">
      <div class="signoff-kv">
        <span class="signoff-kv-label">审计链头哈希 (Chain Head SHA-256)</span>
        <span class="signoff-kv-val" id="signoff-head-hash">—</span>
      </div>
      <div class="signoff-kv">
        <span class="signoff-kv-label">载荷摘要 (Payload SHA-256)</span>
        <span class="signoff-kv-val" id="signoff-payload-hash">—</span>
      </div>
      <div class="signoff-kv">
        <span class="signoff-kv-label">行守恒等式 (raw = clean + quarantined + deduplicated)</span>
        <span class="signoff-kv-val" id="signoff-conservation">—</span>
      </div>
      <div class="signoff-kv">
        <span class="signoff-kv-label">校验范围（已锚定）</span>
        <span class="signoff-kv-val">载荷摘要覆盖 schema / cases / conservation / excludedColumns / meteringSummary，并逐条验算审计哈希链</span>
      </div>
      <div class="signoff-kv">
        <span class="signoff-kv-label">导出元信息（不计入载荷摘要）</span>
        <span class="signoff-kv-val">${sourceFile || "未命名数据源"} · 导出时间 ${exportedAt}${lastAuditAt ? ` · 末条审计 ${lastAuditAt}` : ""}</span>
      </div>
    </div>
    <div class="signoff-lines">
      <div class="signoff-slot">
        <span class="signoff-slot-label">操作人 (Operator)</span>
        <div class="signoff-rule"></div>
      </div>
      <div class="signoff-slot">
        <span class="signoff-slot-label">复核人 (Reviewer)</span>
        <div class="signoff-rule"></div>
      </div>
      <div class="signoff-slot">
        <span class="signoff-slot-label">签核日期 / 时间戳 (Timestamp)</span>
        <div class="signoff-rule"></div>
      </div>
    </div>
  </section>
</div>

<script id="dataclinic-replay-data" type="application/json" data-entry-count="${entryCount}" data-head-hash="${escapeHtml(headHash)}" data-payload-sha256="${escapeHtml(payloadSha256)}">${embeddedJson}</script>
<script id="dataclinic-replay-verifier">${REPLAY_VERIFIER_SCRIPT}</script>
<script id="dataclinic-replay-app">${REPLAY_APP_SCRIPT}</script>
</body>
</html>
`;
}
