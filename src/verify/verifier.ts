import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { canonicalJson } from "../contracts/case.js";

/**
 * Independent verifier (RevGuard ADR-0002).
 *
 * This module opens `verified_gate.duckdb` strictly through DuckDB `READ_ONLY`
 * and recomputes the hash chain, row conservation, table content hashes and
 * clean-view stripping from scratch. It deliberately does not import anything
 * from `src/gate/*`, and must not trust the compiler's self-reported success.
 */

export const GATE_CHAIN_GENESIS = "GENESIS";
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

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

function isSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256_PATTERN.test(value);
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string") {
    fail("CHAIN_BROKEN", `${label} is not a string`);
  }
  return value;
}

function requireSha256(value: unknown, label: string): string {
  if (!isSha256(value)) {
    fail("CHAIN_BROKEN", `${label} is not a 64-character SHA-256 digest`);
  }
  return value;
}

function requireSafeInteger(value: unknown, label: string, min = 0): number {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : NaN;
  if (!Number.isSafeInteger(n) || n < min) {
    fail("CHAIN_BROKEN", `${label} is not a safe integer >= ${min}`);
  }
  return n;
}

function requireStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    fail("CHAIN_BROKEN", `${label} is not a string array`);
  }
  return [...(value as string[])];
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail("CHAIN_BROKEN", `${label} is not a JSON object`);
  }
  return value as Record<string, unknown>;
}

function assertSameStringSet(
  actual: unknown,
  expected: readonly string[],
  label: string,
): void {
  const actualSet = new Set(requireStringArray(actual, label));
  const expectedSet = new Set(expected);
  if (
    actualSet.size !== expectedSet.size ||
    [...expectedSet].some((item) => !actualSet.has(item))
  ) {
    fail("CHAIN_BROKEN", `${label} does not match the audited column set`);
  }
}

/** Deterministic audit-lineage payload shared with `src/gate/hash-chain.ts`. */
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
  rulesSha256: string;
}): string {
  return JSON.stringify([
    fields.prevHash,
    fields.seq,
    fields.occurredAtIso,
    fields.stage,
    fields.actor,
    fields.sourceSha256,
    fields.actionOp,
    fields.affectedRows,
    fields.detailJson,
    fields.rulesSha256,
  ]);
}

function computeGateEntryHash(fields: Parameters<typeof gateChainPayload>[0]): string {
  return createHash("sha256").update(gateChainPayload(fields)).digest("hex");
}

interface ContentHasher {
  update(row: Record<string, unknown>): void;
  digest(): string;
}

function createTableContentHasher(tableName: string): ContentHasher {
  const hash = createHash("sha256");
  hash.update(`table:${tableName}\n`);
  return {
    update(row: Record<string, unknown>): void {
      hash.update(canonicalJson(row));
      hash.update("\n");
    },
    digest(): string {
      return hash.digest("hex");
    },
  };
}

async function computeDuckTableContent(
  conn: DuckDBConnection,
  tableName: string,
): Promise<{ hash: string; rowCount: number }> {
  const result = await conn.stream(
    `SELECT * FROM ${quoteIdent(tableName)} ORDER BY _row_id ASC;`,
  );
  const hasher = createTableContentHasher(tableName);
  let hashedRows = 0;
  try {
    for await (const batch of result.yieldRowObjectJson()) {
      for (const row of batch) {
        hasher.update(row as Record<string, unknown>);
        hashedRows += 1;
      }
    }
  } finally {
    result.closeSync();
  }
  return { hash: hasher.digest(), rowCount: hashedRows };
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}
function normalizeViewSql(sql: string): string {
  const collapsed = sql.replace(/;\s*$/, "").replace(/\s+/g, " ").trim();
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < collapsed.length; i++) {
    const ch = collapsed[i];
    if (inSingle) {
      if (ch === "'") {
        if (collapsed[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        if (collapsed[i + 1] === '"') i += 1;
        else inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    const prev = i > 0 ? collapsed[i - 1] : " ";
    if (!/[A-Za-z0-9_$]/.test(prev) && /^EXCLUDE\s*\(/i.test(collapsed.slice(i))) {
      const openIdx = collapsed.indexOf("(", i);
      const columns: string[] = [];
      let current = "";
      let depth = 1;
      let quote = false;
      let closeIdx = -1;
      for (let j = openIdx + 1; j < collapsed.length; j++) {
        const c = collapsed[j];
        if (quote) {
          current += c;
          if (c === '"') {
            if (collapsed[j + 1] === '"') {
              current += '"';
              j += 1;
            } else {
              quote = false;
            }
          }
          continue;
        }
        if (c === '"') {
          quote = true;
          current += c;
        } else if (c === "(") {
          depth += 1;
          current += c;
        } else if (c === ")") {
          depth -= 1;
          if (depth === 0) {
            closeIdx = j;
            break;
          }
          current += c;
        } else if (c === "," && depth === 1) {
          if (current.trim()) columns.push(current.trim());
          current = "";
        } else {
          current += c;
        }
      }
      if (closeIdx !== -1) {
        if (current.trim()) columns.push(current.trim());
        columns.sort();
        return (
          collapsed.slice(0, i) +
          `EXCLUDE (${columns.join(", ")})` +
          collapsed.slice(closeIdx + 1)
        );
      }
      break;
    }
  }
  return collapsed;
}


interface ChainRow {
  seq_id?: unknown;
  seq?: unknown;
  occurred_at_iso?: unknown;
  occurred_at_matches?: unknown;
  stage?: unknown;
  actor?: unknown;
  source_sha256?: unknown;
  action_op?: unknown;
  affected_rows?: unknown;
  detail_json?: unknown;
  prev_hash?: unknown;
  entry_hash?: unknown;
  rules_sha256?: unknown;
}

interface GateMetadataRow {
  meta_json?: unknown;
  chain_head_hash?: unknown;
  rules_sha256?: unknown;
  deduplicated_rows?: unknown;
  clean_view_ddl?: unknown;
}

interface ContentHashes {
  raw_immutable_snapshot: string;
  clean_verified_view: string;
  quarantine_conflicts: string;
}

interface TableRowCounts {
  raw_immutable_snapshot: number;
  clean_verified_view: number;
  quarantine_conflicts: number;
}

interface MakerChecker {
  maker: string;
  checker: string;
  human_reviewed_cases: number;
}

interface CompileAuthority {
  gateVersion: string;
  verifiedAt: string;
  sourceFile: string;
  sourceSha256: string;
  rulesSha256: string;
  outboundPayloadSha256?: string;
  rawRowCount: number;
  cleanRowCount: number;
  quarantinedRowCount: number;
  deduplicatedRows: number;
  excludedSensitiveColumns: string[];
  droppedRedundantColumns: string[];
  appliedRepairOps: number;
  privacyMode: string;
  makerChecker: MakerChecker;
  cleanViewDdl: string;
  cleanViewSql: string;
  contentHashes: ContentHashes;
  tableRowCounts: TableRowCounts;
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
  contentHashes: ContentHashes;
  strippedSensitiveColumns: string[];
  strippedRedundantColumns: string[];
  receipt?: {
    checked: true;
    path: string;
    chainHeadHash: string;
  };
  checks: string[];
}

function parseCompileAuthority(detailJson: string, chainRow: ChainRow): CompileAuthority {
  let parsed: unknown;
  try {
    parsed = JSON.parse(detailJson);
  } catch {
    fail("CHAIN_BROKEN", "COMPILE_VIEW detail_json is not valid JSON");
  }
  const detail = requireObject(parsed, "COMPILE_VIEW detail");
  const gateVersion = requireString(detail.gateVersion, "COMPILE_VIEW gateVersion");
  const verifiedAt = requireString(detail.verifiedAt, "COMPILE_VIEW verifiedAt");
  if (String(chainRow.occurred_at_iso) !== verifiedAt) {
    fail("CHAIN_BROKEN", "COMPILE_VIEW verifiedAt != occurred_at_iso");
  }
  const sourceFile = requireString(detail.sourceFile, "COMPILE_VIEW sourceFile");
  const sourceSha256 = requireSha256(detail.sourceSha256, "COMPILE_VIEW sourceSha256");
  const rulesSha256 = requireSha256(detail.rulesSha256, "COMPILE_VIEW rulesSha256");
  if (String(chainRow.rules_sha256) !== rulesSha256) {
    fail("CHAIN_BROKEN", "COMPILE_VIEW rulesSha256 != audit_lineage_log.rules_sha256");
  }
  const outboundPayloadSha256 =
    detail.outboundPayloadSha256 === undefined
      ? undefined
      : requireSha256(detail.outboundPayloadSha256, "COMPILE_VIEW outboundPayloadSha256");
  const rawRowCount = requireSafeInteger(detail.rawRowCount, "COMPILE_VIEW rawRowCount");
  const cleanRowCount = requireSafeInteger(detail.cleanRowCount, "COMPILE_VIEW cleanRowCount");
  const quarantinedRowCount = requireSafeInteger(
    detail.quarantinedRowCount,
    "COMPILE_VIEW quarantinedRowCount",
  );
  const deduplicatedRows = requireSafeInteger(
    detail.deduplicatedRows,
    "COMPILE_VIEW deduplicatedRows",
  );
  const excludedSensitiveColumns = requireStringArray(
    detail.excludedSensitiveColumns,
    "COMPILE_VIEW excludedSensitiveColumns",
  );
  const droppedRedundantColumns = requireStringArray(
    detail.droppedRedundantColumns,
    "COMPILE_VIEW droppedRedundantColumns",
  );
  const appliedRepairOps = requireSafeInteger(
    detail.appliedRepairOps,
    "COMPILE_VIEW appliedRepairOps",
  );
  const privacyMode = requireString(detail.privacyMode, "COMPILE_VIEW privacyMode");
  const makerCheckerRaw = requireObject(detail.makerChecker, "COMPILE_VIEW makerChecker");
  const makerChecker: MakerChecker = {
    maker: requireString(makerCheckerRaw.maker, "COMPILE_VIEW makerChecker.maker"),
    checker: requireString(makerCheckerRaw.checker, "COMPILE_VIEW makerChecker.checker"),
    human_reviewed_cases: requireSafeInteger(
      makerCheckerRaw.human_reviewed_cases,
      "COMPILE_VIEW makerChecker.human_reviewed_cases",
    ),
  };
  const cleanViewDdl = requireString(detail.cleanViewDdl, "COMPILE_VIEW cleanViewDdl");
  const cleanViewSql = requireString(detail.cleanViewSql, "COMPILE_VIEW cleanViewSql");
  const contentHashesRaw = requireObject(detail.contentHashes, "COMPILE_VIEW contentHashes");
  const tableRowCountsRaw = requireObject(detail.tableRowCounts, "COMPILE_VIEW tableRowCounts");
  const contentHashes: ContentHashes = {
    raw_immutable_snapshot: requireSha256(
      contentHashesRaw.raw_immutable_snapshot,
      "COMPILE_VIEW contentHashes.raw_immutable_snapshot",
    ),
    clean_verified_view: requireSha256(
      contentHashesRaw.clean_verified_view,
      "COMPILE_VIEW contentHashes.clean_verified_view",
    ),
    quarantine_conflicts: requireSha256(
      contentHashesRaw.quarantine_conflicts,
      "COMPILE_VIEW contentHashes.quarantine_conflicts",
    ),
  };
  const tableRowCounts: TableRowCounts = {
    raw_immutable_snapshot: requireSafeInteger(
      tableRowCountsRaw.raw_immutable_snapshot,
      "COMPILE_VIEW tableRowCounts.raw_immutable_snapshot",
    ),
    clean_verified_view: requireSafeInteger(
      tableRowCountsRaw.clean_verified_view,
      "COMPILE_VIEW tableRowCounts.clean_verified_view",
    ),
    quarantine_conflicts: requireSafeInteger(
      tableRowCountsRaw.quarantine_conflicts,
      "COMPILE_VIEW tableRowCounts.quarantine_conflicts",
    ),
  };
  return {
    gateVersion,
    verifiedAt,
    sourceFile,
    sourceSha256,
    rulesSha256,
    ...(outboundPayloadSha256 ? { outboundPayloadSha256 } : {}),
    rawRowCount,
    cleanRowCount,
    quarantinedRowCount,
    deduplicatedRows,
    excludedSensitiveColumns,
    droppedRedundantColumns,
    appliedRepairOps,
    privacyMode,
    makerChecker,
    cleanViewDdl,
    cleanViewSql,
    contentHashes,
    tableRowCounts,
  };
}

function assertMetadataMatches(
  meta: Record<string, unknown>,
  authority: CompileAuthority,
  computedHead: string,
  auditEntryCount: number,
): void {
  const expect = (key: string, expected: unknown) => {
    if (canonicalJson(meta[key]) !== canonicalJson(expected)) {
      fail("CHAIN_BROKEN", `_gate_metadata.meta_json field '${key}' does not match audit chain`);
    }
  };
  expect("gate_version", authority.gateVersion);
  expect("verified_at", authority.verifiedAt);
  expect("source_file", authority.sourceFile);
  expect("source_sha256", authority.sourceSha256);
  expect("rules_sha256", authority.rulesSha256);
  expect("raw_row_count", authority.rawRowCount);
  expect("clean_row_count", authority.cleanRowCount);
  expect("quarantined_conflict_rows", authority.quarantinedRowCount);
  expect("deduplicated_rows", authority.deduplicatedRows);
  expect("excluded_sensitive_columns", authority.excludedSensitiveColumns);
  expect("dropped_redundant_columns", authority.droppedRedundantColumns);
  expect("applied_repair_ops", authority.appliedRepairOps);
  expect("privacy_mode", authority.privacyMode);
  expect("chain_head_hash", computedHead);
  expect("audit_entry_count", auditEntryCount);
  expect("content_hashes", authority.contentHashes);
  expect("table_row_counts", authority.tableRowCounts);
  expect("clean_view_sql", authority.cleanViewSql);
  expect("maker_checker", authority.makerChecker);
  if (authority.outboundPayloadSha256) {
    expect("outbound_payload_sha256", authority.outboundPayloadSha256);
  } else if (meta.outbound_payload_sha256 !== undefined) {
    fail("CHAIN_BROKEN", "_gate_metadata.meta_json has unexpected outbound_payload_sha256");
  }
}

function assertReceipt(
  receiptRaw: unknown,
  authority: CompileAuthority,
  computedHead: string,
  auditEntryCount: number,
): void {
  const receipt = requireObject(receiptRaw, "gate_receipt.json");
  const expect = (key: string, expected: unknown) => {
    if (canonicalJson(receipt[key]) !== canonicalJson(expected)) {
      fail("CHAIN_BROKEN", `gate_receipt.json field '${key}' does not match audit chain`);
    }
  };
  expect("gate_version", authority.gateVersion);
  expect("verified_at", authority.verifiedAt);
  expect("source_file", authority.sourceFile);
  expect("source_sha256", authority.sourceSha256);
  expect("rules_sha256", authority.rulesSha256);
  expect("chain_head_hash", computedHead);
  expect("audit_entry_count", auditEntryCount);
  expect("excluded_sensitive_columns", authority.excludedSensitiveColumns);
  expect("dropped_redundant_columns", authority.droppedRedundantColumns);
  expect("applied_repair_ops", authority.appliedRepairOps);
  expect("privacy_mode", authority.privacyMode);
  expect("maker_checker", authority.makerChecker);
  if (authority.outboundPayloadSha256) {
    expect("outbound_payload_sha256", authority.outboundPayloadSha256);
  } else if (receipt.outbound_payload_sha256 !== undefined) {
    fail("CHAIN_BROKEN", "gate_receipt.json has unexpected outbound_payload_sha256");
  }

  const conservation = requireObject(receipt.row_conservation, "gate_receipt.json row_conservation");
  expect("row_conservation", {
    raw: authority.rawRowCount,
    clean: authority.cleanRowCount,
    quarantined: authority.quarantinedRowCount,
    deduplicated: authority.deduplicatedRows,
    balanced: true,
  });
  if (conservation.balanced !== true) {
    fail("CHAIN_BROKEN", "gate_receipt.json row_conservation.balanced is not true");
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

  let instance: DuckDBInstance | undefined;
  let conn: DuckDBConnection | undefined;
  try {
    instance = await DuckDBInstance.create(absDb, { access_mode: "READ_ONLY" });
    conn = await instance.connect();
    // Lock external access before touching any attacker-controlled view.
    await conn.run("SET enable_external_access = false");
    await conn.run("SET lock_configuration = true");

    const checks: string[] = [];

    const metaCountReader = await conn.runAndReadAll(
      "SELECT COUNT(*) AS cnt FROM _gate_metadata;",
    );
    const metaCount = requireSafeInteger(
      (metaCountReader.getRowObjectsJson()[0] as { cnt?: unknown } | undefined)?.cnt,
      "_gate_metadata row count",
    );
    if (metaCount !== 1) {
      fail("CHAIN_BROKEN", `_gate_metadata must contain exactly 1 row, found ${metaCount}`);
    }
    const metaReader = await conn.runAndReadAll(
      "SELECT meta_json, chain_head_hash, rules_sha256, deduplicated_rows, clean_view_ddl " +
        "FROM _gate_metadata LIMIT 1;",
    );
    const metadataRow = (metaReader.getRowObjectsJson()[0] ?? {}) as GateMetadataRow;
    if (typeof metadataRow.meta_json !== "string") {
      fail("CHAIN_BROKEN", "Missing or malformed _gate_metadata.meta_json");
    }
    let meta: Record<string, unknown>;
    try {
      meta = requireObject(JSON.parse(metadataRow.meta_json), "_gate_metadata.meta_json");
    } catch (err) {
      if (err instanceof VerifyError) throw err;
      fail("CHAIN_BROKEN", "_gate_metadata.meta_json is not valid JSON");
    }

    // 1. Recompute the whole `audit_lineage_log` hash chain from scratch.
    const chainReader = await conn.runAndReadAll(
      "SELECT seq_id, seq, occurred_at_iso, (occurred_at = CAST(occurred_at_iso AS TIMESTAMP)) AS occurred_at_matches, " +
        "stage, actor, source_sha256, action_op, affected_rows, detail_json, prev_hash, entry_hash, rules_sha256 " +
        "FROM audit_lineage_log ORDER BY seq_id ASC;",
    );
    const rows = chainReader.getRowObjectsJson() as ChainRow[];
    if (rows.length === 0) {
      fail("CHAIN_BROKEN", "audit_lineage_log is empty");
    }
    if (String(rows[0].stage) !== "PROFILE") {
      fail("CHAIN_BROKEN", "audit_lineage_log must start with a PROFILE entry");
    }
    if (String(rows[rows.length - 1].stage) !== "COMPILE_VIEW") {
      fail("CHAIN_BROKEN", "audit_lineage_log must end with a COMPILE_VIEW entry");
    }

    let expectedPrevious = GATE_CHAIN_GENESIS;
    let computedHead = GATE_CHAIN_GENESIS;
    rows.forEach((row, index) => {
      const seqId = requireSafeInteger(row.seq_id, "audit_lineage_log.seq_id", 1);
      const seq = requireSafeInteger(row.seq, "audit_lineage_log.seq", 1);
      if (seqId !== index + 1 || seq !== index + 1) {
        fail("CHAIN_BROKEN", `audit_lineage_log sequence gap at row ${index + 1}`);
      }
      const occurredAtIso = requireString(row.occurred_at_iso, "audit_lineage_log.occurred_at_iso");
      const stage = requireString(row.stage, "audit_lineage_log.stage");
      const actor = requireString(row.actor, "audit_lineage_log.actor");
      const sourceSha256 = requireSha256(
        row.source_sha256,
        "audit_lineage_log.source_sha256",
      );
      const actionOp = requireString(row.action_op, "audit_lineage_log.action_op");
      const affectedRows = requireSafeInteger(
        row.affected_rows,
        "audit_lineage_log.affected_rows",
      );
      const detailJson = requireString(row.detail_json, "audit_lineage_log.detail_json");
      const prevHash = requireString(row.prev_hash, "audit_lineage_log.prev_hash");
      const entryHash = requireSha256(row.entry_hash, "audit_lineage_log.entry_hash");
      const rulesSha256 = requireSha256(row.rules_sha256, "audit_lineage_log.rules_sha256");
      if (prevHash !== GATE_CHAIN_GENESIS && !isSha256(prevHash)) {
        fail("CHAIN_BROKEN", `audit_lineage_log.prev_hash is invalid at seq ${seq}`);
      }
      if (prevHash !== expectedPrevious) {
        fail("CHAIN_BROKEN", `audit_lineage_log prev_hash discontinuity at seq ${seq}`);
      }
      if (row.occurred_at_matches !== true) {
        fail("CHAIN_BROKEN", `audit_lineage_log occurred_at mismatch at seq ${seq}`);
      }
      const entryHashRecomputed = computeGateEntryHash({
        prevHash,
        seq,
        occurredAtIso,
        stage,
        actor,
        sourceSha256,
        actionOp,
        affectedRows,
        detailJson,
        rulesSha256,
      });
      if (entryHashRecomputed !== entryHash) {
        fail("CHAIN_BROKEN", `audit_lineage_log entry_hash mismatch at seq ${seq}`);
      }
      expectedPrevious = entryHash;
      computedHead = entryHash;
    });
    if (String(metadataRow.chain_head_hash) !== computedHead) {
      fail(
        "CHAIN_BROKEN",
        "_gate_metadata.chain_head_hash does not match the recomputed audit chain head",
      );
    }
    checks.push("audit_lineage_log hash chain");

    // 2. Extract authoritative compile metadata from the verified COMPILE_VIEW entry.
    const compileRow = rows[rows.length - 1];
    const authority = parseCompileAuthority(String(compileRow.detail_json), compileRow);
    if (String(metadataRow.rules_sha256) !== authority.rulesSha256) {
      fail("CHAIN_BROKEN", "_gate_metadata.rules_sha256 does not match audit chain");
    }
    if (
      requireSafeInteger(metadataRow.deduplicated_rows, "_gate_metadata.deduplicated_rows") !==
      authority.deduplicatedRows
    ) {
      fail("CHAIN_BROKEN", "_gate_metadata.deduplicated_rows does not match audit chain");
    }
    if (String(metadataRow.clean_view_ddl) !== authority.cleanViewDdl) {
      fail("CHAIN_BROKEN", "_gate_metadata.clean_view_ddl does not match audit chain");
    }
    assertMetadataMatches(meta, authority, computedHead, rows.length);
    checks.push("_gate_metadata cross-check");

    // 3. Measure live row counts and content hashes independently.
    const rawContent = await computeDuckTableContent(conn, "raw_immutable_snapshot");
    const cleanContent = await computeDuckTableContent(conn, "clean_verified_view");
    const quarantineContent = await computeDuckTableContent(conn, "quarantine_conflicts");
    const { rowCount: raw, hash: rawHash } = rawContent;
    const { rowCount: clean, hash: cleanHash } = cleanContent;
    const { rowCount: quarantined, hash: quarantineHash } = quarantineContent;

    if (
      raw !== authority.rawRowCount ||
      clean !== authority.cleanRowCount ||
      quarantined !== authority.quarantinedRowCount ||
      raw !== clean + quarantined + authority.deduplicatedRows
    ) {
      fail(
        "CONSERVATION_VIOLATED",
        `measured raw ${raw} / clean ${clean} / quarantined ${quarantined} do not match ` +
          `audited ${authority.rawRowCount}/${authority.cleanRowCount}/${authority.quarantinedRowCount}`,
      );
    }
    checks.push("raw / clean / quarantine / dedup conservation");

    if (
      rawHash !== authority.contentHashes.raw_immutable_snapshot ||
      cleanHash !== authority.contentHashes.clean_verified_view ||
      quarantineHash !== authority.contentHashes.quarantine_conflicts
    ) {
      fail("CHAIN_BROKEN", "Live table content hashes do not match the audited content hashes");
    }
    checks.push("table content hashes");

    // 4. Enforce structural invariants around source binding, quarantine and view shape.
    const sourceRows = await conn.runAndReadAll(
      "SELECT _source_sha256, COUNT(*) AS cnt FROM raw_immutable_snapshot GROUP BY _source_sha256;",
    );
    const sourceHashes = sourceRows.getRowObjectsJson() as {
      _source_sha256?: unknown;
      cnt?: unknown;
    }[];
    if (raw > 0) {
      if (
        sourceHashes.length !== 1 ||
        String(sourceHashes[0]._source_sha256) !== authority.sourceSha256 ||
        requireSafeInteger(sourceHashes[0].cnt, "raw source row count") !== raw
      ) {
        fail("CHAIN_BROKEN", "raw_immutable_snapshot._source_sha256 does not match audited source");
      }
    }

    const quarantineDup = await conn.runAndReadAll(
      "SELECT COUNT(*) AS total, COUNT(DISTINCT _row_id) AS distinct_rows FROM quarantine_conflicts;",
    );
    const quarantineCounts = quarantineDup.getRowObjectsJson()[0] as {
      total?: unknown;
      distinct_rows?: unknown;
    };
    if (
      requireSafeInteger(quarantineCounts.total, "quarantine_conflicts total") !==
      requireSafeInteger(quarantineCounts.distinct_rows, "quarantine_conflicts distinct")
    ) {
      fail("CHAIN_BROKEN", "quarantine_conflicts contains duplicate _row_id values");
    }

    const cleanOrphans = await conn.runAndReadAll(
      "SELECT COUNT(*) AS cnt FROM clean_verified_view c " +
        "LEFT JOIN raw_immutable_snapshot r ON c._row_id = r._row_id WHERE r._row_id IS NULL;",
    );
    if (requireSafeInteger((cleanOrphans.getRowObjectsJson()[0] as { cnt?: unknown }).cnt, "clean orphans") !== 0) {
      fail("CHAIN_BROKEN", "clean_verified_view contains _row_id values absent from raw snapshot");
    }

    const viewTypeReader = await conn.runAndReadAll(
      "SELECT table_type FROM information_schema.tables " +
        "WHERE table_schema = 'main' AND table_name = 'clean_verified_view' LIMIT 1;",
    );
    if (
      String(
        (viewTypeReader.getRowObjectsJson()[0] as { table_type?: unknown } | undefined)
          ?.table_type ?? "",
      ) !== "VIEW"
    ) {
      fail("CHAIN_BROKEN", "clean_verified_view must be a DuckDB VIEW");
    }
    const viewSqlReader = await conn.runAndReadAll(
      "SELECT sql FROM duckdb_views() " +
        "WHERE schema_name = 'main' AND view_name = 'clean_verified_view' LIMIT 1;",
    );
    const liveViewSql = normalizeViewSql(
      String((viewSqlReader.getRowObjectsJson()[0] as { sql?: unknown } | undefined)?.sql ?? ""),
    );
    if (liveViewSql !== authority.cleanViewSql) {
      fail("CHAIN_BROKEN", "clean_verified_view definition does not match the audited definition");
    }

    const describeReader = await conn.runAndReadAll("DESCRIBE clean_verified_view;");
    const cleanColumns = new Set(
      describeReader
        .getRowObjectsJson()
        .map((row) => String((row as Record<string, unknown>).column_name ?? "")),
    );
    for (const column of authority.excludedSensitiveColumns) {
      if (cleanColumns.has(column)) {
        fail("CHAIN_BROKEN", `clean_verified_view still exposes sensitive column '${column}'`);
      }
    }
    for (const column of authority.droppedRedundantColumns) {
      if (cleanColumns.has(column)) {
        fail("CHAIN_BROKEN", `clean_verified_view still exposes dropped column '${column}'`);
      }
    }
    if (cleanColumns.has("_source_sha256")) {
      fail("CHAIN_BROKEN", "clean_verified_view still exposes _source_sha256");
    }
    checks.push("clean_verified_view definition and physical column exclusion");

    // 5. If a receipt is supplied, compare every field against the audited truth.
    let receiptReport: VerifyGateReport["receipt"];
    if (options.receiptPath) {
      const absReceipt = path.resolve(options.receiptPath);
      if (!fs.existsSync(absReceipt)) {
        fail("CHAIN_BROKEN", `gate_receipt.json not found: ${absReceipt}`);
      }
      let receipt: unknown;
      try {
        receipt = JSON.parse(fs.readFileSync(absReceipt, "utf8").replace(/^\uFEFF/, ""));
      } catch {
        fail("CHAIN_BROKEN", "gate_receipt.json is not valid JSON");
      }
      assertReceipt(receipt, authority, computedHead, rows.length);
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
        deduplicated: authority.deduplicatedRows,
        balanced: true,
      },
      contentHashes: authority.contentHashes,
      strippedSensitiveColumns: authority.excludedSensitiveColumns,
      strippedRedundantColumns: authority.droppedRedundantColumns,
      ...(receiptReport ? { receipt: receiptReport } : {}),
      checks,
    };
  } catch (err) {
    if (err instanceof VerifyError) throw err;
    throw new VerifyError(
      "CHAIN_BROKEN",
      err instanceof Error ? err.message : String(err),
    );
  } finally {
    try {
      conn?.closeSync();
    } catch {
      // Ignore close failure
    }
    try {
      (instance as unknown as { closeSync?: () => void })?.closeSync?.();
    } catch {
      // Ignore close failure
    }
  }
}

export async function verifyGateSafe(
  options: VerifyGateOptions,
): Promise<
  { ok: true; report: VerifyGateReport } | { ok: false; code: VerifyErrorCode; message: string }
> {
  try {
    return { ok: true, report: await verifyGate(options) };
  } catch (err) {
    if (err instanceof VerifyError) {
      return { ok: false, code: err.code, message: err.message };
    }
    return {
      ok: false,
      code: "CHAIN_BROKEN",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
