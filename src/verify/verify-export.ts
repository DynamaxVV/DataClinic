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

interface HtmlAttribute {
  name: string;
  value: string;
}

function parseHtmlAttributes(source: string): HtmlAttribute[] {
  const attributes: HtmlAttribute[] = [];
  const pattern =
    /([^\s"'=<>`\/]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    attributes.push({
      name: match[1].toLowerCase(),
      value: match[2] ?? match[3] ?? match[4] ?? "",
    });
  }
  return attributes;
}

function findHtmlComments(html: string): { start: number; end: number }[] {
  const ranges: { start: number; end: number }[] = [];
  const pattern = /<!--[\s\S]*?(?:-->|$)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    ranges.push({ start: match.index, end: match.index + match[0].length });
  }
  return ranges;
}

/**
 * Pull the JSON text out of exactly one genuine
 * `<script id="dataclinic-replay-data" type="application/json">` block.
 * Comments, `data-id` decoys and duplicate/malformed blocks are rejected.
 */
export function extractReplayDataFromHtml(html: string): string {
  const comments = findHtmlComments(html);
  const scriptPattern = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  const matching: { start: number; content: string; hasType: boolean }[] = [];
  let match: RegExpExecArray | null;
  while ((match = scriptPattern.exec(html)) !== null) {
    const attributes = parseHtmlAttributes(match[1]);
    const id = attributes.find((attr) => attr.name === "id")?.value;
    if (id !== REPLAY_DATA_SCRIPT_ID) continue;
    const inComment = comments.some(
      (range) => match!.index >= range.start && match!.index < range.end,
    );
    if (inComment) {
      fail("dataclinic-replay-data block is hidden inside an HTML comment");
    }
    const type = attributes.find((attr) => attr.name === "type")?.value;
    matching.push({
      start: match.index,
      content: match[2],
      hasType: type === "application/json",
    });
  }
  if (matching.length !== 1) {
    fail(
      `expected exactly one <script id="${REPLAY_DATA_SCRIPT_ID}"> block, found ${matching.length}`,
    );
  }
  if (!matching[0].hasType) {
    fail(`<script id="${REPLAY_DATA_SCRIPT_ID}"> must declare type="application/json"`);
  }
  return matching[0].content;
}

export function verifyExportJsonText(text: string, sourceLabel = "export"): VerifyExportResult {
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
  const embedded = extractReplayDataFromHtml(raw);
  return verifyExportJsonText(embedded, filePath);
}
