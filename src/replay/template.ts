import { Value } from "typebox/value";
import { ContractError, ReplaySchema, type Replay } from "../contracts/index.js";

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
 * Pure ES2020 browser/WebCrypto hash-chain verifier matching `src/engine.ts:42-43` and
 * `src/contracts/case.ts:39-57` byte-for-byte. Has zero DOM dependency so it runs identically
 * in offline browsers and in Node's `globalThis.crypto.subtle` test harness.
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
      const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    }
    return sha256JsBytes(bytes);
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

  globalThis.DataClinicReplayVerifier = { ZERO_HASH, canonicalJson, sha256Hex, verifyAuditChain };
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
        c.caseId;
      const evItems = Array.isArray(c.evidence) ? c.evidence : [];
      const card = el("article", { className: "case-card" }, [
        el("div", { className: "case-head" }, [
          el("div", { className: "case-title-wrap" }, [
            el("span", { className: "case-title", textContent: titleText }),
            el("code", { className: "mono-tag", textContent: c.caseId })
          ]),
          el("span", { className: "pill " + badgeCls, textContent: STATUS_LABELS[c.status] || c.status })
        ]),
        el("div", { className: "case-meta" }, [
          el("span", { textContent: "源哈希 " + shortHash(c.sourceSha256) }),
          c.findingId ? el("span", { textContent: "病灶 " + c.findingId }) : null,
          el("span", { textContent: c.updatedAt })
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
      const e = entries[i];
      const seqNum = Number.isInteger(e.seq) ? e.seq : i + 1;
      const isBroken = !verification.valid && verification.firstBrokenSeq === seqNum;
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
    if (!banner || !badge || !detail || !head) return;

    if (result.valid) {
      banner.className = "verify-banner ok";
      banner.setAttribute("data-verify-state", "verified");
      badge.className = "pill ok";
      badge.textContent = "哈希链已离线验真";
      detail.textContent = "已离线重算 " + result.entryCount + " 条记录并核对导出锚点（可检出未重算哈希的就地篡改与尾截断）";
      head.textContent = "链头 " + result.headHash;
    } else {
      banner.className = "verify-banner bad";
      banner.setAttribute("data-verify-state", "CHAIN_BROKEN");
      badge.className = "pill bad";
      badge.textContent = "CHAIN_BROKEN";
      detail.textContent = "首个断链序号 seq = #" + String(result.firstBrokenSeq) + (result.reason ? " · " + result.reason : "");
      head.textContent = "最后完整链头 " + result.headHash;
    }
  }

  async function boot() {
    initTheme();
    const dataEl = document.getElementById("dataclinic-replay-data");
    if (!dataEl) return;
    let replay;
    try {
      replay = JSON.parse(dataEl.textContent || "{}");
    } catch (err) {
      renderVerifyBanner({
        valid: false,
        code: "CHAIN_BROKEN",
        firstBrokenSeq: 1,
        headHash: "0".repeat(64),
        entryCount: 0,
        reason: "Embedded JSON parse failed"
      });
      return;
    }

    renderConservation(replay.conservation || { raw: 0, clean: 0, quarantined: 0, deduplicated: 0 });
    renderExcluded(Array.isArray(replay.excludedColumns) ? replay.excludedColumns : []);
    renderMetering(replay.meteringSummary || {});
    renderCases(Array.isArray(replay.cases) ? replay.cases : []);

    const verifier = globalThis.DataClinicReplayVerifier;
    const anchor = {
      entryCount: dataEl.dataset ? dataEl.dataset.entryCount : dataEl.getAttribute("data-entry-count"),
      headHash: dataEl.dataset ? dataEl.dataset.headHash : dataEl.getAttribute("data-head-hash")
    };
    let verification;
    try {
      verification = await verifier.verifyAuditChain(replay.auditChain, anchor);
    } catch (err) {
      verification = {
        valid: false,
        code: "CHAIN_BROKEN",
        firstBrokenSeq: 1,
        headHash: "0".repeat(64),
        entryCount: 0,
        reason: err instanceof Error ? err.message : String(err)
      };
    }

    renderVerifyBanner(verification);
    renderAuditChain(
      replay.auditChain && Array.isArray(replay.auditChain.entries) ? replay.auditChain.entries : [],
      verification
    );
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => { void boot(); });
  } else {
    void boot();
  }
})();`;

const REPLAY_STYLES = `:root {
  --bg: #f6f7f9;
  --surface: #ffffff;
  --surface-alt: #f0f2f6;
  --border: #dde2ea;
  --fg: #111827;
  --muted: #5b6472;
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
  --border: #2a3441;
  --fg: #ecf0f5;
  --muted: #93a0b2;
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
.page {
  max-width: 1120px;
  margin: 0 auto;
  padding: 16px;
  display: grid;
  gap: 16px;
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
.brand { font-weight: 700; font-size: 16px; letter-spacing: -0.01em; }
.brand span { color: var(--muted); font-weight: 500; margin-left: 6px; font-size: 13px; }
.meta-group { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
.topbar-right { margin-left: auto; display: flex; align-items: center; gap: 8px; }
.btn {
  appearance: none;
  border: 1px solid var(--border);
  background: var(--surface-alt);
  color: var(--fg);
  border-radius: 7px;
  padding: 5px 11px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}
.btn:hover { border-color: var(--muted); }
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
.verify-banner {
  padding: 14px 16px;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: var(--surface);
  display: grid;
  gap: 6px;
}
.verify-banner.ok { border-color: var(--ok); background: var(--ok-bg); }
.verify-banner.bad { border-color: var(--bad); background: var(--bad-bg); }
.verify-top { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.verify-detail { font-weight: 600; font-size: 14px; }
.verify-head {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
}
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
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
}
.card-title { font-weight: 700; font-size: 15px; margin: 0; }
.count { font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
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
.legend { display: flex; flex-wrap: wrap; gap: 10px 16px; font-size: 12px; color: var(--muted); }
.legend-item { display: inline-flex; align-items: center; gap: 6px; }
.dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; }
.chip, .mono-tag {
  font-family: var(--font-mono);
  font-size: 12px;
  padding: 2px 7px;
  border-radius: 6px;
  background: var(--surface-alt);
  border: 1px solid var(--border);
  overflow-wrap: anywhere;
}
.metric-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: 8px;
}
.metric-cell {
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--surface-alt);
  min-width: 0;
}
.metric-key { font-size: 12px; color: var(--muted); overflow-wrap: anywhere; }
.metric-val { font-size: 17px; font-weight: 700; font-variant-numeric: tabular-nums; margin-top: 2px; }
.cases-list, .chain-list { display: grid; gap: 10px; }
.case-card, .chain-row {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 12px;
  display: grid;
  gap: 8px;
  min-width: 0;
}
.chain-row.broken {
  border-color: var(--bad);
  background: var(--bad-bg);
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
  padding: 10px;
  border-radius: 6px;
  background: var(--surface-alt);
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
  background: var(--surface-alt);
}
.seq-badge.bad { background: var(--bad); color: #fff; }
.chain-cmd { font-family: var(--font-mono); font-size: 13px; }
.chain-ts { margin-left: auto; font-size: 12px; font-family: var(--font-mono); }
.chain-hashes { display: grid; gap: 4px; font-family: var(--font-mono); font-size: 12px; }
.hash-line { overflow-wrap: anywhere; }
.broken-alert {
  font-size: 12px;
  font-weight: 700;
  color: var(--bad);
  overflow-wrap: anywhere;
}
.muted { color: var(--muted); }
.empty { color: var(--muted); font-size: 13px; padding: 8px 0; }
@media (max-width: 720px) {
  .page { padding: 10px; gap: 12px; }
  .topbar { padding: 10px 12px; }
  .topbar-right { margin-left: 0; width: 100%; justify-content: space-between; }
  .grid-2 { grid-template-columns: minmax(0, 1fr); }
  .chain-ts { margin-left: 0; width: 100%; }
  .eq { font-size: 19px; }
}`;

/**
 * Render a completely self-contained, zero-external-link offline `replay.html`.
 * Embeds the validated `dataclinic.replay/v1` JSON in `<script id="dataclinic-replay-data" type="application/json">`
 * and verifies `auditChain.entries` live on load via WebCrypto SHA-256.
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
  const pageTitle = escapeHtml(options.title?.trim() || "数诊 DataClinic · 离线回放");
  const sourceFile = options.sourceFile?.trim() ? escapeHtml(options.sourceFile.trim()) : "";
  const healthBadge =
    typeof options.healthScore === "number" && Number.isFinite(options.healthScore)
      ? `${options.healthScore.toFixed(1)}${options.healthGrade ? ` · ${escapeHtml(options.healthGrade)}` : ""}`
      : "";
  const embeddedJson = serializeEmbeddedJson(payload);

  return `<!doctype html>
<html lang="zh-CN">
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
    <div class="brand">数诊<span>DataClinic Replay</span></div>
    <div class="meta-group">
      ${sourceFile ? `<code class="mono-tag">${sourceFile}</code>` : ""}
      ${healthBadge ? `<span class="pill neutral">健康度 ${healthBadge}</span>` : ""}
    </div>
    <div class="topbar-right">
      <span class="pill neutral">离线只读</span>
      <button type="button" class="btn" id="theme-toggle" aria-label="切换主题">暗色</button>
    </div>
  </header>

  <section class="verify-banner" id="verify-banner" data-verify-state="pending" aria-live="polite">
    <div class="verify-top">
      <span class="pill neutral" id="verify-badge">验真中</span>
      <span class="verify-detail" id="verify-detail">正在离线重算 SHA-256 哈希链</span>
    </div>
    <div class="verify-head" id="verify-head"></div>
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
</div>

<script id="dataclinic-replay-data" type="application/json" data-entry-count="${entryCount}" data-head-hash="${escapeHtml(headHash)}">${embeddedJson}</script>
<script id="dataclinic-replay-verifier">${REPLAY_VERIFIER_SCRIPT}</script>
<script id="dataclinic-replay-app">${REPLAY_APP_SCRIPT}</script>
</body>
</html>
`;
}
