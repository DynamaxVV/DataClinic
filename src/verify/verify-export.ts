import fs from "node:fs";
import { createHash } from "node:crypto";
import { Value } from "typebox/value";
import { canonicalJson } from "../contracts/case.js";
import {
  AuditEntrySchema,
  type AuditEntry,
} from "../contracts/envelope.js";
import {
  AuditChainSchema,
  ReplaySchema,
  type AuditChain,
  type Replay,
} from "../contracts/replay.js";

/**
 * Zero-DuckDB offline export verifier.
 *
 * Reads `dataclinic.audit-chain/v1` or `dataclinic.replay/v1` JSON directly,
 * or extracts the embedded JSON block from a single-file `replay.html`
 * (`<script id="dataclinic-replay-data" type="application/json">...`).
 * Any mutation of the hash chain yields `CHAIN_BROKEN`.
 */

export const REPLAY_DATA_SCRIPT_ID = "dataclinic-replay-data";
export const EXPORT_GENESIS_HASH = "0".repeat(64);

export class ExportVerifyError extends Error {
  readonly code = "CHAIN_BROKEN" as const;
  constructor(message: string) {
    super(`CHAIN_BROKEN: ${message}`);
    this.name = "ExportVerifyError";
  }
}

function fail(message: string): never {
  throw new ExportVerifyError(message);
}

export interface VerifyExportResult {
  ok: true;
  kind: "audit-chain" | "replay";
  schema: "dataclinic.audit-chain/v1" | "dataclinic.replay/v1";
  entryCount: number;
  chainHeadHash: string;
}

export function computeAuditEntryHash(entry: AuditEntry): string {
  const { entryHash: _ignored, ...body } = entry;
  return createHash("sha256").update(canonicalJson(body)).digest("hex");
}

export function verifyAuditEntries(
  entries: readonly AuditEntry[],
  label = "audit chain",
): { entryCount: number; chainHeadHash: string } {
  if (entries.length < 1) {
    fail(`${label} must contain at least one entry`);
  }
  let expectedPrevious = EXPORT_GENESIS_HASH;
  let chainHeadHash = EXPORT_GENESIS_HASH;
  entries.forEach((entry, index) => {
    if (!Value.Check(AuditEntrySchema, entry)) {
      fail(`${label} schema invalid at entry ${index + 1}`);
    }
    if (entry.seq !== index + 1) {
      fail(`${label} sequence gap at entry ${index + 1}`);
    }
    if (entry.previousHash !== expectedPrevious) {
      fail(`${label} previousHash discontinuity at entry ${entry.seq}`);
    }
    if (computeAuditEntryHash(entry) !== entry.entryHash) {
      fail(`${label} entryHash mismatch at entry ${entry.seq}`);
    }
    expectedPrevious = entry.entryHash;
    chainHeadHash = entry.entryHash;
  });
  return { entryCount: entries.length, chainHeadHash };
}

interface ParsedScriptBlock {
  content: string;
  attributes: Map<string, string>;
}

const RAWTEXT_IGNORE_TAGS = new Set([
  "textarea",
  "title",
  "style",
  "noscript",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
]);

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  dash: "\u2010",
  hyphen: "\u2010",
  lowbar: "_",
};

/**
 * Decode HTML5 character references (numeric decimal `&#...` with or without `;`,
 * hexadecimal `&#x...` with or without `;`, and common named entities) inside attribute values
 * so obfuscated attributes like `id="dataclinic&#45replay&#45data"` or
 * `id="dataclinic&#x2d;replay&#x2d;data"` are canonicalized before matching and duplicate detection.
 */
function decodeHtmlCharRefs(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(
    /&(?:#([0-9]+);?|#[xX]([0-9a-fA-F]+);?|([A-Za-z][A-Za-z0-9]*);)/g,
    (full, dec, hex, named) => {
    if (dec !== undefined || hex !== undefined) {
      const codePoint = dec !== undefined ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16);
      if (
        !Number.isInteger(codePoint) ||
        codePoint <= 0 ||
        codePoint > 0x10ffff ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff)
      ) {
        return "\ufffd";
      }
      return String.fromCodePoint(codePoint);
    }
    if (named !== undefined) {
      const hit = NAMED_HTML_ENTITIES[String(named).toLowerCase()];
      if (hit !== undefined) return hit;
    }
    return full;
  });
}

function isAsciiWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

function isTagNameChar(ch: string): boolean {
  return /[A-Za-z0-9:-]/.test(ch);
}

/**
 * Parse an HTML5 start tag starting at `<tagName` (index `start` points at `<`).
 * Respects `>` inside quoted attribute values. Returns null if not a valid start tag.
 */
function scanStartTag(
  html: string,
  start: number,
): { tagName: string; attributes: Map<string, string>; end: number } | null {
  let i = start + 1;
  if (i >= html.length || !/[A-Za-z]/.test(html[i])) return null;
  const nameStart = i;
  while (i < html.length && isTagNameChar(html[i])) i += 1;
  const tagName = html.slice(nameStart, i).toLowerCase();
  const attributes = new Map<string, string>();

  while (i < html.length) {
    while (i < html.length && (isAsciiWhitespace(html[i]) || html[i] === "/")) i += 1;
    if (i >= html.length) return null;
    if (html[i] === ">") {
      return { tagName, attributes, end: i + 1 };
    }
    const attrStart = i;
    while (
      i < html.length &&
      !isAsciiWhitespace(html[i]) &&
      html[i] !== "=" &&
      html[i] !== ">" &&
      html[i] !== "/"
    ) {
      i += 1;
    }
    const attrName = html.slice(attrStart, i).toLowerCase();
    while (i < html.length && isAsciiWhitespace(html[i])) i += 1;
    let attrValue = "";
    if (i < html.length && html[i] === "=") {
      i += 1;
      while (i < html.length && isAsciiWhitespace(html[i])) i += 1;
      if (i >= html.length) return null;
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        i += 1;
        const valStart = i;
        while (i < html.length && html[i] !== quote) i += 1;
        if (i >= html.length) return null;
        attrValue = html.slice(valStart, i);
        i += 1;
      } else {
        const valStart = i;
        while (i < html.length && !isAsciiWhitespace(html[i]) && html[i] !== ">") i += 1;
        attrValue = html.slice(valStart, i);
      }
    }
    if (attrName && !attributes.has(attrName)) {
      attributes.set(attrName, decodeHtmlCharRefs(attrValue));
    }
  }
  return null;
}

/**
 * Find the matching closing tag `</tagName...>` (HTML5 rawtext/rcdata/script termination).
 */
function findClosingTag(
  html: string,
  from: number,
  tagName: string,
): { contentEnd: number; tagEnd: number } | null {
  const lower = html.toLowerCase();
  const needle = `</${tagName}`;
  let idx = lower.indexOf(needle, from);
  while (idx !== -1) {
    const afterName = idx + needle.length;
    const boundary = html[afterName];
    if (
      boundary === ">" ||
      boundary === "/" ||
      (boundary !== undefined && isAsciiWhitespace(boundary))
    ) {
      const closeGt = html.indexOf(">", afterName);
      if (closeGt === -1) return null;
      return { contentEnd: idx, tagEnd: closeGt + 1 };
    }
    idx = lower.indexOf(needle, afterName);
  }
  return null;
}

/** Check whether an HTML comment body contains a decoy `<script id="dataclinic-replay-data">`. */
function commentContainsReplayDecoy(commentBody: string): boolean {
  let i = 0;
  while (i < commentBody.length) {
    const lt = commentBody.indexOf("<", i);
    if (lt === -1) break;
    const tag = scanStartTag(commentBody, lt);
    if (tag && tag.tagName === "script" && tag.attributes.get("id") === REPLAY_DATA_SCRIPT_ID) {
      return true;
    }
    i = tag ? tag.end : lt + 1;
  }
  return false;
}

/**
 * Compliant HTML5 tag/rawtext scanner extracting the single genuine
 * `<script id="dataclinic-replay-data" type="application/json">` block and its data-* anchors.
 * Ignores `<textarea>`, `<title>`, `<style>`, and `<noscript>`, handles `>` inside quoted
 * attribute values, does not false-trigger on `"<!--"` inside script strings, and rejects
 * comment decoys, `data-id` decoys, and duplicate/malformed blocks.
 */
export function extractReplayBlockFromHtml(html: string): {
  content: string;
  entryCount?: string;
  headHash?: string;
  payloadSha256?: string;
} {
  const matching: ParsedScriptBlock[] = [];
  let i = 0;

  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) break;

    // Top-level HTML comment: `<!-- ... -->` (HTML5 also closes `<!-->` and `<!--->`)
    if (html.startsWith("<!--", lt)) {
      let bodyStart = lt + 4;
      let commentEnd: number;
      if (html[bodyStart] === ">") {
        commentEnd = bodyStart + 1;
      } else if (html.startsWith("->", bodyStart)) {
        commentEnd = bodyStart + 2;
      } else {
        const closeIdx = html.indexOf("-->", bodyStart);
        commentEnd = closeIdx === -1 ? html.length : closeIdx + 3;
      }
      const commentBody = html.slice(bodyStart, Math.max(bodyStart, commentEnd - 3));
      if (commentContainsReplayDecoy(commentBody)) {
        fail("dataclinic-replay-data block is hidden inside an HTML comment");
      }
      i = commentEnd;
      continue;
    }

    // Declarations / DOCTYPE / CDATA / processing instructions
    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const gt = html.indexOf(">", lt + 2);
      i = gt === -1 ? html.length : gt + 1;
      continue;
    }

    // End tags at top level
    if (html[lt + 1] === "/") {
      const gt = html.indexOf(">", lt + 2);
      i = gt === -1 ? html.length : gt + 1;
      continue;
    }

    const tag = scanStartTag(html, lt);
    if (!tag) {
      i = lt + 1;
      continue;
    }

    if (tag.tagName === "script") {
      const closed = findClosingTag(html, tag.end, "script");
      if (!closed) {
        if (tag.attributes.get("id") === REPLAY_DATA_SCRIPT_ID) {
          fail(`unterminated <script id="${REPLAY_DATA_SCRIPT_ID}"> block`);
        }
        break;
      }
      if (tag.attributes.get("id") === REPLAY_DATA_SCRIPT_ID) {
        matching.push({
          content: html.slice(tag.end, closed.contentEnd),
          attributes: tag.attributes,
        });
      }
      i = closed.tagEnd;
      continue;
    }

    if (RAWTEXT_IGNORE_TAGS.has(tag.tagName)) {
      const closed = findClosingTag(html, tag.end, tag.tagName);
      i = closed ? closed.tagEnd : html.length;
      continue;
    }

    i = tag.end;
  }

  if (matching.length !== 1) {
    fail(
      `expected exactly one <script id="${REPLAY_DATA_SCRIPT_ID}"> block, found ${matching.length}`,
    );
  }
  const block = matching[0];
  const type = block.attributes.get("type")?.trim().toLowerCase();
  if (type !== "application/json") {
    fail(`<script id="${REPLAY_DATA_SCRIPT_ID}"> must declare type="application/json"`);
  }
  return {
    content: block.content,
    ...(block.attributes.has("data-entry-count")
      ? { entryCount: block.attributes.get("data-entry-count")! }
      : {}),
    ...(block.attributes.has("data-head-hash")
      ? { headHash: block.attributes.get("data-head-hash")! }
      : {}),
    ...(block.attributes.has("data-payload-sha256")
      ? { payloadSha256: block.attributes.get("data-payload-sha256")! }
      : {}),
  };
}

/**
 * Pull the JSON text out of exactly one genuine
 * `<script id="dataclinic-replay-data" type="application/json">` block.
 * Comments, `data-id` decoys and duplicate/malformed blocks are rejected.
 */
export function extractReplayDataFromHtml(html: string): string {
  return extractReplayBlockFromHtml(html).content;
}

export function computeReplayPayloadSha256(replay: Replay): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        schema: replay.schema,
        cases: replay.cases,
        conservation: replay.conservation,
        excludedColumns: replay.excludedColumns,
        meteringSummary: replay.meteringSummary,
      }),
    )
    .digest("hex");
}

export interface VerifyExportAnchors {
  entryCount?: string;
  headHash?: string;
  payloadSha256?: string;
}

const SHA256_RE = /^[a-f0-9]{64}$/;

function assertExportAnchors(
  anchors: VerifyExportAnchors | undefined,
  verified: { entryCount: number; chainHeadHash: string },
  replay?: Replay,
): void {
  if (!anchors) return;
  if (anchors.entryCount !== undefined) {
    const trimmed = anchors.entryCount.trim();
    if (!/^\d+$/.test(trimmed) || Number(trimmed) !== verified.entryCount) {
      fail(
        `dataclinic-replay-data data-entry-count (${JSON.stringify(anchors.entryCount)}) does not match audit chain entry count (${verified.entryCount})`,
      );
    }
  }
  if (anchors.headHash !== undefined) {
    const trimmed = anchors.headHash.trim();
    if (!SHA256_RE.test(trimmed) || trimmed !== verified.chainHeadHash) {
      fail(
        `dataclinic-replay-data data-head-hash (${trimmed}) does not match audit chain head hash (${verified.chainHeadHash})`,
      );
    }
  }
  if (anchors.payloadSha256 !== undefined) {
    if (!replay) {
      fail("data-payload-sha256 is only valid for dataclinic.replay/v1 exports");
    }
    const trimmed = anchors.payloadSha256.trim();
    const expected = computeReplayPayloadSha256(replay);
    if (!SHA256_RE.test(trimmed) || trimmed !== expected) {
      fail(
        `dataclinic-replay-data data-payload-sha256 (${trimmed}) does not match replay payload digest (${expected})`,
      );
    }
  }
}

export function verifyExportJsonText(
  text: string,
  sourceLabel = "export",
  anchors?: VerifyExportAnchors,
): VerifyExportResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    fail(`${sourceLabel} is not valid JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail(`${sourceLabel} is not a JSON object`);
  }
  const schema = (parsed as { schema?: unknown }).schema;

  if (schema === "dataclinic.audit-chain/v1") {
    if (!Value.Check(AuditChainSchema, parsed)) {
      fail(`${sourceLabel} does not match dataclinic.audit-chain/v1`);
    }
    const chain = parsed as AuditChain;
    if (chain.entries.length < 1) {
      fail("dataclinic.audit-chain/v1 must contain at least one entry");
    }
    const verified = verifyAuditEntries(chain.entries, "dataclinic.audit-chain/v1");
    assertExportAnchors(anchors, verified);
    return {
      ok: true,
      kind: "audit-chain",
      schema: "dataclinic.audit-chain/v1",
      ...verified,
    };
  }

  if (schema === "dataclinic.replay/v1") {
    if (!Value.Check(ReplaySchema, parsed)) {
      fail(`${sourceLabel} does not match dataclinic.replay/v1`);
    }
    const replay = parsed as Replay;
    if (replay.auditChain.entries.length < 1) {
      fail("dataclinic.replay/v1 auditChain must contain at least one entry");
    }
    const conservation = replay.conservation;
    if (
      conservation.raw !==
      conservation.clean + conservation.quarantined + conservation.deduplicated
    ) {
      fail(
        `dataclinic.replay/v1 conservation violated: raw ${conservation.raw} != ` +
          `clean ${conservation.clean} + quarantined ${conservation.quarantined} + ` +
          `deduplicated ${conservation.deduplicated}`,
      );
    }
    const verified = verifyAuditEntries(
      replay.auditChain.entries,
      "dataclinic.replay/v1.auditChain",
    );
    assertExportAnchors(anchors, verified, replay);
    return {
      ok: true,
      kind: "replay",
      schema: "dataclinic.replay/v1",
      ...verified,
    };
  }

  fail(`${sourceLabel} has unsupported schema: ${String(schema)}`);
}

/** Verify a `.json` export or a `replay.html` with an embedded replay data block. */
export function verifyExportFile(filePath: string): VerifyExportResult {
  if (!fs.existsSync(filePath)) {
    fail(`export file not found: ${filePath}`);
  }
  if (!fs.statSync(filePath).isFile()) {
    fail(`export path is not a regular file: ${filePath}`);
  }
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  const trimmed = raw.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return verifyExportJsonText(raw, filePath);
  }
  const block = extractReplayBlockFromHtml(raw);
  return verifyExportJsonText(block.content, filePath, {
    ...(block.entryCount !== undefined ? { entryCount: block.entryCount } : {}),
    ...(block.headHash !== undefined ? { headHash: block.headHash } : {}),
    ...(block.payloadSha256 !== undefined ? { payloadSha256: block.payloadSha256 } : {}),
  });
}
