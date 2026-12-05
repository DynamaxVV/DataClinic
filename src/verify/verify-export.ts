import fs from "node:fs";
import { createHash } from "node:crypto";
import { Value } from "typebox/value";
import { canonicalJson } from "../contracts/case.js";
import {
  AuditChainSchema,
  ReplaySchema,
  type AuditChain,
  type Replay,
} from "../contracts/replay.js";
import type { AuditEntry } from "../contracts/envelope.js";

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
  let expectedPrevious = EXPORT_GENESIS_HASH;
  let chainHeadHash = EXPORT_GENESIS_HASH;
  entries.forEach((entry, index) => {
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

/** Pull the JSON text out of a `dataclinic-replay-data` script block. */
export function extractReplayDataFromHtml(html: string): string | undefined {
  const pattern = new RegExp(
    `<script\\b[^>]*\\bid\\s*=\\s*(["'])${REPLAY_DATA_SCRIPT_ID}\\1[^>]*>([\\s\\S]*?)<\\/script\\s*>`,
    "i",
  );
  const match = pattern.exec(html);
  return match?.[2];
}

export function verifyExportJsonText(text: string, sourceLabel = "export"): VerifyExportResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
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
  const raw = fs.readFileSync(filePath, "utf8");
  const trimmed = raw.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return verifyExportJsonText(raw, filePath);
  }
  const embedded = extractReplayDataFromHtml(raw);
  if (!embedded) {
    fail(`no embedded <script id="${REPLAY_DATA_SCRIPT_ID}"> block in ${filePath}`);
  }
  return verifyExportJsonText(embedded, filePath);
}
