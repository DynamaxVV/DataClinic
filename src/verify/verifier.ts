import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { DuckDBInstance } from "@duckdb/node-api";

/**
 * Independent verifier (RevGuard ADR-0002).
 *
 * This module opens `verified_gate.duckdb` strictly through DuckDB `READ_ONLY`
 * and recomputes the hash chain, row conservation and clean-view stripping from
 * scratch. It deliberately does not import anything from `src/gate/*`, and must
 * not trust the compiler's self-reported success.
 */

export const GATE_CHAIN_GENESIS = "GENESIS";

export type VerifyErrorCode = "CHAIN_BROKEN" | "CONSERVATION_VIOLATED";

export class VerifyError extends Error {
  constructor(
    readonly code: VerifyErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "VerifyError";
  }
}

function fail(code: VerifyErrorCode, message: string): never {
  throw new VerifyError(code, message);
}

function gateChainPayload(fields: {
  prevHash: string;
  seq: number;
  occurredAtIso: string;
  stage: string;
  actor: string;
  sourceSha256: string;
  actionOp: string;
  affectedRows: number;
  detailJson: string;
}): string {
  return [
    fields.prevHash,
    String(fields.seq),
    fields.occurredAtIso,
    fields.stage,
    fields.actor,
    fields.sourceSha256,
    fields.actionOp,
    String(fields.affectedRows),
    fields.detailJson,
  ].join("|");
}

function computeGateEntryHash(fields: Parameters<typeof gateChainPayload>[0]): string {
  return createHash("sha256").update(gateChainPayload(fields)).digest("hex");
}

function toNumber(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : NaN;
}

interface ChainRow {
  seq_id?: unknown;
  seq?: unknown;
  occurred_at_iso?: unknown;
  stage?: unknown;
  actor?: unknown;
  source_sha256?: unknown;
  action_op?: unknown;
  affected_rows?: unknown;
  detail_json?: unknown;
  prev_hash?: unknown;
  entry_hash?: unknown;
}

interface GateMetadataRow {
  meta_json?: unknown;
  chain_head_hash?: unknown;
  rules_sha256?: unknown;
  deduplicated_rows?: unknown;
}

interface GateMetaJson {
  source_sha256?: string;
  raw_row_count?: number;
  clean_row_count?: number;
  quarantined_conflict_rows?: number;
  excluded_sensitive_columns?: string[];
  dropped_redundant_columns?: string[];
}

export interface VerifyGateOptions {
  duckdbPath: string;
  receiptPath?: string;
}

export interface VerifyGateReport {
  ok: true;
  duckdbPath: string;
  chain: {
    valid: true;
    entryCount: number;
    headHash: string;
  };
  conservation: {
    valid: true;
    raw: number;
    clean: number;
    quarantined: number;
    deduplicated: number;
    balanced: true;
  };
  strippedSensitiveColumns: string[];
  strippedRedundantColumns: string[];
  receipt?: {
    checked: true;
    path: string;
    chainHeadHash: string;
  };
  checks: string[];
}

function assertReceiptString(
  value: unknown,
  field: string,
  expected?: string,
): string {
  if (typeof value !== "string") {
    fail("CHAIN_BROKEN", `gate_receipt.json field '${field}' is not a string`);
  }
  if (expected !== undefined && value !== expected) {
    fail(
      "CHAIN_BROKEN",
      `gate_receipt.json field '${field}' does not match the DuckDB file`,
    );
  }
  return value;
}

function assertReceiptNumber(value: unknown, field: string, expected: number): number {
  const n = toNumber(value);
  if (!Number.isFinite(n) || n !== expected) {
    fail(
      "CHAIN_BROKEN",
      `gate_receipt.json conservation field '${field}' does not match measured value ${expected}`,
    );
  }
  return n;
}

function assertSameStringSet(
  actual: unknown,
  expected: readonly string[],
  field: string,
): void {
  if (!Array.isArray(actual) || actual.some((v) => typeof v !== "string")) {
    fail("CHAIN_BROKEN", `gate_receipt.json field '${field}' is not a string array`);
  }
  const actualSet = new Set(actual as string[]);
  const expectedSet = new Set(expected);
  if (
    actualSet.size !== expectedSet.size ||
    [...expectedSet].some((v) => !actualSet.has(v))
  ) {
    fail(
      "CHAIN_BROKEN",
      `gate_receipt.json field '${field}' does not match the DuckDB file`,
    );
  }
}

export async function verifyGate(options: VerifyGateOptions): Promise<VerifyGateReport> {
  const absDb = path.resolve(options.duckdbPath);
  if (!fs.existsSync(absDb)) {
    fail("CHAIN_BROKEN", `DuckDB file not found: ${absDb}`);
  }
  if (!fs.statSync(absDb).isFile()) {
    fail("CHAIN_BROKEN", `DuckDB path is not a file: ${absDb}`);
  }

  const instance = await DuckDBInstance.create(absDb, { access_mode: "READ_ONLY" });
  const conn = await instance.connect();
  try {
    const checks: string[] = [];

    let metadataRow: GateMetadataRow;
    try {
      const reader = await conn.runAndReadAll(
        "SELECT meta_json, chain_head_hash, rules_sha256, deduplicated_rows FROM _gate_metadata LIMIT 1;",
      );
      metadataRow = (reader.getRowObjectsJson()[0] ?? {}) as GateMetadataRow;
    } catch (err) {
      fail(
        "CHAIN_BROKEN",
        `Unable to read _gate_metadata: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (typeof metadataRow.meta_json !== "string") {
      fail("CHAIN_BROKEN", "Missing or malformed _gate_metadata.meta_json");
    }
    let meta: GateMetaJson;
    try {
      meta = JSON.parse(metadataRow.meta_json) as GateMetaJson;
    } catch {
      fail("CHAIN_BROKEN", "_gate_metadata.meta_json is not valid JSON");
    }
    const metadataChainHead = String(metadataRow.chain_head_hash ?? "");
    const metadataRulesSha = String(metadataRow.rules_sha256 ?? "");
    const deduplicated = toNumber(metadataRow.deduplicated_rows);
    if (metadataChainHead.length !== 64) {
      fail("CHAIN_BROKEN", "_gate_metadata.chain_head_hash is not a SHA-256 digest");
    }
    if (metadataRulesSha.length !== 64) {
      fail("CHAIN_BROKEN", "_gate_metadata.rules_sha256 is not a SHA-256 digest");
    }
    if (!Number.isFinite(deduplicated) || deduplicated < 0) {
      fail("CHAIN_BROKEN", "_gate_metadata.deduplicated_rows is not a non-negative integer");
    }

    // 1. Recompute the whole `audit_lineage_log` hash chain from scratch.
    const chainReader = await conn.runAndReadAll(
      "SELECT seq_id, seq, occurred_at_iso, stage, actor, source_sha256, action_op, " +
        "affected_rows, detail_json, prev_hash, entry_hash " +
        "FROM audit_lineage_log ORDER BY seq_id ASC;",
    );
    const rows = chainReader.getRowObjectsJson() as ChainRow[];
    if (rows.length === 0) {
      fail("CHAIN_BROKEN", "audit_lineage_log is empty");
    }
    let expectedPrevious = GATE_CHAIN_GENESIS;
    let computedHead = GATE_CHAIN_GENESIS;
    rows.forEach((row, index) => {
      const seqId = toNumber(row.seq_id);
      const seq = toNumber(row.seq);
      if (seqId !== index + 1 || seq !== index + 1) {
        fail("CHAIN_BROKEN", `audit_lineage_log sequence gap at row ${index + 1}`);
      }
      if (String(row.prev_hash) !== expectedPrevious) {
        fail("CHAIN_BROKEN", `audit_lineage_log prev_hash discontinuity at seq ${seq}`);
      }
      const entryHash = computeGateEntryHash({
        prevHash: expectedPrevious,
        seq,
        occurredAtIso: String(row.occurred_at_iso),
        stage: String(row.stage),
        actor: String(row.actor),
        sourceSha256: String(row.source_sha256),
        actionOp: String(row.action_op),
        affectedRows: toNumber(row.affected_rows),
        detailJson: String(row.detail_json),
      });
      if (entryHash !== String(row.entry_hash)) {
        fail("CHAIN_BROKEN", `audit_lineage_log entry_hash mismatch at seq ${seq}`);
      }
      expectedPrevious = entryHash;
      computedHead = entryHash;
    });
    if (computedHead !== metadataChainHead) {
      fail(
        "CHAIN_BROKEN",
        "_gate_metadata.chain_head_hash does not match the recomputed audit chain head",
      );
    }
    checks.push("audit_lineage_log hash chain");

    // 2. Measure the conservation four-tuple from the live tables.
    const countReader = await conn.runAndReadAll(
      "SELECT " +
        "(SELECT COUNT(*) FROM raw_immutable_snapshot) AS raw, " +
        "(SELECT COUNT(*) FROM clean_verified_view) AS clean, " +
        "(SELECT COUNT(*) FROM quarantine_conflicts) AS quarantined;",
    );
    const counts = (countReader.getRowObjectsJson()[0] ?? {}) as Record<string, unknown>;
    const raw = toNumber(counts.raw);
    const clean = toNumber(counts.clean);
    const quarantined = toNumber(counts.quarantined);
    if (![raw, clean, quarantined, deduplicated].every((n) => Number.isFinite(n) && n >= 0)) {
      fail("CONSERVATION_VIOLATED", "Row counts are not non-negative integers");
    }
    if (raw !== clean + quarantined + deduplicated) {
      fail(
        "CONSERVATION_VIOLATED",
        `raw (${raw}) != clean (${clean}) + quarantined (${quarantined}) + deduplicated (${deduplicated})`,
      );
    }
    const leakedQuarantine = await conn.runAndReadAll(
      "SELECT COUNT(*) AS cnt FROM clean_verified_view c " +
        "JOIN quarantine_conflicts q ON c._row_id = q._row_id;",
    );
    if (toNumber((leakedQuarantine.getRowObjectsJson()[0] as { cnt?: unknown }).cnt) !== 0) {
      fail("CONSERVATION_VIOLATED", "clean_verified_view still contains quarantined rows");
    }
    checks.push("raw / clean / quarantine / dedup conservation");

    // 3. Independently confirm PII & redundant columns are physically absent.
    const describeReader = await conn.runAndReadAll("DESCRIBE clean_verified_view;");
    const cleanColumns = new Set(
      describeReader
        .getRowObjectsJson()
        .map((r) => String((r as Record<string, unknown>).column_name ?? "")),
    );
    const excludedSensitiveColumns = Array.isArray(meta.excluded_sensitive_columns)
      ? meta.excluded_sensitive_columns.filter((c): c is string => typeof c === "string")
      : [];
    const droppedRedundantColumns = Array.isArray(meta.dropped_redundant_columns)
      ? meta.dropped_redundant_columns.filter((c): c is string => typeof c === "string")
      : [];
    for (const column of excludedSensitiveColumns) {
      if (cleanColumns.has(column)) {
        fail("CHAIN_BROKEN", `clean_verified_view still exposes sensitive column '${column}'`);
      }
    }
    for (const column of droppedRedundantColumns) {
      if (cleanColumns.has(column)) {
        fail("CHAIN_BROKEN", `clean_verified_view still exposes dropped column '${column}'`);
      }
    }
    checks.push("clean_verified_view physical column exclusion");

    // 4. If a receipt is supplied, compare every anchor against the recomputed truth.
    let receiptReport: VerifyGateReport["receipt"];
    if (options.receiptPath) {
      const absReceipt = path.resolve(options.receiptPath);
      if (!fs.existsSync(absReceipt)) {
        fail("CHAIN_BROKEN", `gate_receipt.json not found: ${absReceipt}`);
      }
      let receipt: Record<string, unknown>;
      try {
        receipt = JSON.parse(fs.readFileSync(absReceipt, "utf8")) as Record<string, unknown>;
      } catch {
        fail("CHAIN_BROKEN", "gate_receipt.json is not valid JSON");
      }
      assertReceiptString(receipt.chain_head_hash, "chain_head_hash", computedHead);
      assertReceiptString(receipt.source_sha256, "source_sha256", String(meta.source_sha256));
      assertReceiptString(receipt.rules_sha256, "rules_sha256", metadataRulesSha);
      assertReceiptNumber(receipt.audit_entry_count, "audit_entry_count", rows.length);
      const conservation = receipt.row_conservation;
      if (!conservation || typeof conservation !== "object") {
        fail("CHAIN_BROKEN", "gate_receipt.json is missing row_conservation");
      }
      const conservationRecord = conservation as Record<string, unknown>;
      assertReceiptNumber(conservationRecord.raw, "row_conservation.raw", raw);
      assertReceiptNumber(conservationRecord.clean, "row_conservation.clean", clean);
      assertReceiptNumber(
        conservationRecord.quarantined,
        "row_conservation.quarantined",
        quarantined,
      );
      assertReceiptNumber(
        conservationRecord.deduplicated,
        "row_conservation.deduplicated",
        deduplicated,
      );
      if (conservationRecord.balanced !== true) {
        fail("CHAIN_BROKEN", "gate_receipt.json row_conservation.balanced is not true");
      }
      assertSameStringSet(
        receipt.excluded_sensitive_columns,
        excludedSensitiveColumns,
        "excluded_sensitive_columns",
      );
      assertSameStringSet(
        receipt.dropped_redundant_columns,
        droppedRedundantColumns,
        "dropped_redundant_columns",
      );
      checks.push("gate_receipt.json anchors");
      receiptReport = { checked: true, path: absReceipt, chainHeadHash: computedHead };
    }

    return {
      ok: true,
      duckdbPath: absDb,
      chain: { valid: true, entryCount: rows.length, headHash: computedHead },
      conservation: {
        valid: true,
        raw,
        clean,
        quarantined,
        deduplicated,
        balanced: true,
      },
      strippedSensitiveColumns: excludedSensitiveColumns,
      strippedRedundantColumns: droppedRedundantColumns,
      ...(receiptReport ? { receipt: receiptReport } : {}),
      checks,
    };
  } finally {
    conn.closeSync();
    const maybeClose = (instance as unknown as { closeSync?: () => void }).closeSync;
    maybeClose?.call(instance);
  }
}

export async function verifyGateSafe(
  options: VerifyGateOptions,
): Promise<{ ok: true; report: VerifyGateReport } | { ok: false; code: VerifyErrorCode; message: string }> {
  try {
    return { ok: true, report: await verifyGate(options) };
  } catch (err) {
    if (err instanceof VerifyError) {
      return { ok: false, code: err.code, message: err.message };
    }
    throw err;
  }
}
