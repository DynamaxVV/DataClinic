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

type TransformedPiiKind =
  | "PHONE"
  | "EMAIL"
  | "ID_CARD"
  | "BANK_CARD"
  | "NAME"
  | "ADDRESS"
  | "ACCOUNT";

export interface VerifiedTransformedColumn {
  column: string;
  decision: "pseudonymize" | "mask_partial";
  kind: TransformedPiiKind;
  key_scope?: "ephemeral" | "external_key";
  key_fingerprint?: string;
}

const TRANSFORMED_PII_KINDS = new Set<string>([
  "PHONE",
  "EMAIL",
  "ID_CARD",
  "BANK_CARD",
  "NAME",
  "ADDRESS",
  "ACCOUNT",
]);
const MASK_PARTIAL_KINDS = new Set<string>(["PHONE", "ID_CARD", "BANK_CARD", "EMAIL"]);
const TRANSFORMED_ALLOWED_KEYS = new Set([
  "column",
  "decision",
  "kind",
  "key_scope",
  "key_fingerprint",
]);
const KEY_FINGERPRINT_RE = /^[a-f0-9]{12}$/;
const PSEUDONYM_EXACT_RE =
  /^\{\{(PHONE|EMAIL|ID_CARD|BANK_CARD|NAME|ADDRESS|ACCOUNT)_[a-z2-7]{8}\}\}$/;
const PHONE_MASKED_RE =
  /^(?:1(?:3\d|4[5-9]|5[0-35-9]|6[2567]|7[0-8]|8\d|9[0-35-9])\*{4}\d{4}|0(?:10|2\d|[3-9]\d{2})-\*{3,4}\d{4})$/;
const ID_CARD_MASKED_RE = /^[1-9]\d{5}\*{12}$/;
const BANK_CARD_MASKED_RE = /^\d{6}\*{6,9}\d{4}$/;
const EMAIL_MASKED_RE = /^[A-Za-z0-9_.+%-]\*\*\*@[a-z0-9.-]+\.[a-z]{2,}$/;

function isValidTransformedCell(
  value: string,
  decision: "pseudonymize" | "mask_partial",
  kind: TransformedPiiKind,
): boolean {
  if (decision === "pseudonymize") {
    const match = PSEUDONYM_EXACT_RE.exec(value);
    return Boolean(match && match[1] === kind);
  }
  if (value === "[MASKED]") return true;
  switch (kind) {
    case "PHONE":
      return PHONE_MASKED_RE.test(value);
    case "ID_CARD":
      return ID_CARD_MASKED_RE.test(value);
    case "BANK_CARD":
      return BANK_CARD_MASKED_RE.test(value);
    case "EMAIL":
      return EMAIL_MASKED_RE.test(value);
    case "NAME":
    case "ADDRESS":
    case "ACCOUNT":
      return false;
  }
}

function parseTransformedSensitiveColumns(
  raw: unknown,
  label: string,
): VerifiedTransformedColumn[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    fail("CHAIN_BROKEN", `${label} must be a non-empty array when present`);
  }
  const seenLower = new Set<string>();
  const out: VerifiedTransformedColumn[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = requireObject(raw[i], `${label}[${i}]`);
    for (const key of Object.keys(item)) {
      if (!TRANSFORMED_ALLOWED_KEYS.has(key)) {
        fail("CHAIN_BROKEN", `${label}[${i}] contains unexpected key '${key}'`);
      }
    }
    const column = requireString(item.column, `${label}[${i}].column`);
    if (!column.trim()) {
      fail("CHAIN_BROKEN", `${label}[${i}].column must be non-empty`);
    }
    const lower = column.toLowerCase();
    if (seenLower.has(lower)) {
      fail("CHAIN_BROKEN", `${label} contains duplicate column '${column}'`);
    }
    seenLower.add(lower);

    const decisionRaw = requireString(item.decision, `${label}[${i}].decision`);
    if (decisionRaw !== "pseudonymize" && decisionRaw !== "mask_partial") {
      fail("CHAIN_BROKEN", `${label}[${i}].decision '${decisionRaw}' is invalid`);
    }
    const kindRaw = requireString(item.kind, `${label}[${i}].kind`);
    if (!TRANSFORMED_PII_KINDS.has(kindRaw)) {
      fail("CHAIN_BROKEN", `${label}[${i}].kind '${kindRaw}' is invalid`);
    }
    const kind = kindRaw as TransformedPiiKind;

    if (decisionRaw === "pseudonymize") {
      const keyScopeRaw = requireString(item.key_scope, `${label}[${i}].key_scope`);
      if (keyScopeRaw !== "ephemeral" && keyScopeRaw !== "external_key") {
        fail("CHAIN_BROKEN", `${label}[${i}].key_scope '${keyScopeRaw}' is invalid`);
      }
      let keyFingerprint: string | undefined;
      if (keyScopeRaw === "external_key") {
        keyFingerprint = requireString(item.key_fingerprint, `${label}[${i}].key_fingerprint`);
        if (!KEY_FINGERPRINT_RE.test(keyFingerprint)) {
          fail("CHAIN_BROKEN", `${label}[${i}].key_fingerprint must be 12 hex characters`);
        }
      } else if (item.key_fingerprint !== undefined) {
        fail("CHAIN_BROKEN", `${label}[${i}] ephemeral scope must not include key_fingerprint`);
      }
      out.push({
        column,
        decision: decisionRaw,
        kind,
        key_scope: keyScopeRaw,
        ...(keyFingerprint ? { key_fingerprint: keyFingerprint } : {}),
      });
    } else {
      if (!MASK_PARTIAL_KINDS.has(kind)) {
        fail("CHAIN_BROKEN", `${label}[${i}] mask_partial cannot target kind '${kind}'`);
      }
      if (item.key_scope !== undefined || item.key_fingerprint !== undefined) {
        fail("CHAIN_BROKEN", `${label}[${i}] mask_partial must not declare key_scope or key_fingerprint`);
      }
      out.push({
        column,
        decision: decisionRaw,
        kind,
      });
    }
  }
  return out;
}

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
  estimated_raw_csv_tokens?: unknown;
}

const EXPECTED_MAIN_OBJECTS: Readonly<Record<string, "BASE TABLE" | "VIEW">> = {
  raw_immutable_snapshot: "BASE TABLE",
  quarantine_conflicts: "BASE TABLE",
  audit_lineage_log: "BASE TABLE",
  _repaired_stage_table: "BASE TABLE",
  _deduplicated_rows: "BASE TABLE",
  _gate_metadata: "BASE TABLE",
  clean_verified_view: "VIEW",
  quarantine_summary_view: "VIEW",
};

const FIXED_TABLE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  audit_lineage_log: [
    "seq_id",
    "seq",
    "occurred_at",
    "occurred_at_iso",
    "stage",
    "actor",
    "source_sha256",
    "action_op",
    "affected_rows",
    "detail_json",
    "prev_hash",
    "entry_hash",
    "rules_sha256",
  ],
  quarantine_summary_view: [
    "_row_id",
    "primary_key_value",
    "finding_id",
    "conflict_kind",
    "quarantine_reason",
    "quarantined_at",
  ],
  quarantine_conflicts: [
    "_row_id",
    "primary_key_value",
    "finding_id",
    "conflict_kind",
    "quarantine_reason",
    "quarantined_at",
    "raw_record_json",
  ],
  _deduplicated_rows: ["_row_id"],
  _gate_metadata: [
    "meta_json",
    "clean_view_ddl",
    "estimated_raw_csv_tokens",
    "chain_head_hash",
    "rules_sha256",
    "deduplicated_rows",
  ],
};

function requireFiniteNumber(value: unknown, label: string, min?: number, max?: number): number {
  const n = typeof value === "number" ? value : NaN;
  if (!Number.isFinite(n)) {
    fail("CHAIN_BROKEN", `${label} is not a finite number`);
  }
  if (min !== undefined && n < min) {
    fail("CHAIN_BROKEN", `${label} is below minimum ${min}`);
  }
  if (max !== undefined && n > max) {
    fail("CHAIN_BROKEN", `${label} exceeds maximum ${max}`);
  }
  return n;
}

function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") {
    fail("CHAIN_BROKEN", `${label} is not a boolean`);
  }
  return value;
}

function assertExactColumnList(
  actual: readonly string[],
  expected: readonly string[],
  label: string,
): void {
  if (
    actual.length !== expected.length ||
    actual.some((col, idx) => col !== expected[idx])
  ) {
    fail(
      "CHAIN_BROKEN",
      `${label} columns [${actual.join(", ")}] do not match expected [${expected.join(", ")}]`,
    );
  }
}

async function describeColumnNames(
  conn: DuckDBConnection,
  relationName: string,
): Promise<string[]> {
  const reader = await conn.runAndReadAll(`DESCRIBE ${quoteIdent(relationName)};`);
  return reader
    .getRowObjectsJson()
    .map((row) => String((row as Record<string, unknown>).column_name ?? ""));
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

interface ExpectedColumnsMap {
  audit_lineage_log: string[];
  quarantine_summary_view: string[];
  raw_immutable_snapshot: string[];
  quarantine_conflicts: string[];
  _repaired_stage_table: string[];
  _deduplicated_rows: string[];
  _gate_metadata: string[];
}

interface CompileAuthority {
  gateVersion: string;
  verifiedAt: string;
  sourceFile: string;
  sourceSha256: string;
  primaryKey: string;
  dataHealthIndex: number;
  healthGrade: "A" | "B" | "C" | "D";
  malformedSyntaxRows: number;
  readOnlyEnforced: boolean;
  maxRowsCap: number;
  estimatedRawCsvTokens: number;
  rulesSha256: string;
  outboundPayloadSha256?: string;
  rawRowCount: number;
  cleanRowCount: number;
  quarantinedRowCount: number;
  deduplicatedRows: number;
  excludedSensitiveColumns: string[];
  transformedSensitiveColumns?: VerifiedTransformedColumn[];
  droppedRedundantColumns: string[];
  appliedRepairOps: number;
  privacyMode: string;
  makerChecker: MakerChecker;
  cleanViewDdl: string;
  cleanViewSql: string;
  quarantineSummaryViewSql: string;
  expectedColumns: ExpectedColumnsMap;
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
  transformedSensitiveColumns?: VerifiedTransformedColumn[];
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
  const primaryKey = requireString(detail.primaryKey, "COMPILE_VIEW primaryKey");
  const dataHealthIndex = requireFiniteNumber(
    detail.dataHealthIndex,
    "COMPILE_VIEW dataHealthIndex",
    0,
    100,
  );
  const healthGradeRaw = requireString(detail.healthGrade, "COMPILE_VIEW healthGrade");
  if (!["A", "B", "C", "D"].includes(healthGradeRaw)) {
    fail("CHAIN_BROKEN", `COMPILE_VIEW healthGrade '${healthGradeRaw}' is invalid`);
  }
  const healthGrade = healthGradeRaw as "A" | "B" | "C" | "D";
  const malformedSyntaxRows = requireSafeInteger(
    detail.malformedSyntaxRows,
    "COMPILE_VIEW malformedSyntaxRows",
  );
  const readOnlyEnforced = requireBoolean(
    detail.readOnlyEnforced,
    "COMPILE_VIEW readOnlyEnforced",
  );
  if (!readOnlyEnforced) {
    fail("CHAIN_BROKEN", "COMPILE_VIEW readOnlyEnforced must be true");
  }
  const maxRowsCap = requireSafeInteger(detail.maxRowsCap, "COMPILE_VIEW maxRowsCap", 1);
  const estimatedRawCsvTokens = requireSafeInteger(
    detail.estimatedRawCsvTokens,
    "COMPILE_VIEW estimatedRawCsvTokens",
    1,
  );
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
  const transformedSensitiveColumns =
    detail.transformedSensitiveColumns === undefined
      ? undefined
      : parseTransformedSensitiveColumns(
          detail.transformedSensitiveColumns,
          "COMPILE_VIEW transformedSensitiveColumns",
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
  const quarantineSummaryViewSql = requireString(
    detail.quarantineSummaryViewSql,
    "COMPILE_VIEW quarantineSummaryViewSql",
  );
  const expectedColsRaw = requireObject(detail.expectedColumns, "COMPILE_VIEW expectedColumns");
  const expectedColumns: ExpectedColumnsMap = {
    audit_lineage_log: requireStringArray(
      expectedColsRaw.audit_lineage_log,
      "COMPILE_VIEW expectedColumns.audit_lineage_log",
    ),
    quarantine_summary_view: requireStringArray(
      expectedColsRaw.quarantine_summary_view,
      "COMPILE_VIEW expectedColumns.quarantine_summary_view",
    ),
    raw_immutable_snapshot: requireStringArray(
      expectedColsRaw.raw_immutable_snapshot,
      "COMPILE_VIEW expectedColumns.raw_immutable_snapshot",
    ),
    quarantine_conflicts: requireStringArray(
      expectedColsRaw.quarantine_conflicts,
      "COMPILE_VIEW expectedColumns.quarantine_conflicts",
    ),
    _repaired_stage_table: requireStringArray(
      expectedColsRaw._repaired_stage_table,
      "COMPILE_VIEW expectedColumns._repaired_stage_table",
    ),
    _deduplicated_rows: requireStringArray(
      expectedColsRaw._deduplicated_rows,
      "COMPILE_VIEW expectedColumns._deduplicated_rows",
    ),
    _gate_metadata: requireStringArray(
      expectedColsRaw._gate_metadata,
      "COMPILE_VIEW expectedColumns._gate_metadata",
    ),
  };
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
    primaryKey,
    dataHealthIndex,
    healthGrade,
    malformedSyntaxRows,
    readOnlyEnforced,
    maxRowsCap,
    estimatedRawCsvTokens,
    rulesSha256,
    ...(outboundPayloadSha256 ? { outboundPayloadSha256 } : {}),
    rawRowCount,
    cleanRowCount,
    quarantinedRowCount,
    deduplicatedRows,
    excludedSensitiveColumns,
    ...(transformedSensitiveColumns ? { transformedSensitiveColumns } : {}),
    droppedRedundantColumns,
    appliedRepairOps,
    privacyMode,
    makerChecker,
    cleanViewDdl,
    cleanViewSql,
    quarantineSummaryViewSql,
    expectedColumns,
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
  expect("primary_key", authority.primaryKey);
  expect("data_health_index", authority.dataHealthIndex);
  expect("health_grade", authority.healthGrade);
  expect("malformed_syntax_rows", authority.malformedSyntaxRows);
  expect("read_only_enforced", authority.readOnlyEnforced);
  expect("max_rows_cap", authority.maxRowsCap);
  expect("rules_sha256", authority.rulesSha256);
  expect("raw_row_count", authority.rawRowCount);
  expect("clean_row_count", authority.cleanRowCount);
  expect("quarantined_conflict_rows", authority.quarantinedRowCount);
  expect("deduplicated_rows", authority.deduplicatedRows);
  expect("excluded_sensitive_columns", authority.excludedSensitiveColumns);
  if (authority.transformedSensitiveColumns) {
    expect("transformed_sensitive_columns", authority.transformedSensitiveColumns);
  } else if (meta.transformed_sensitive_columns !== undefined) {
    fail("CHAIN_BROKEN", "_gate_metadata.meta_json has unexpected transformed_sensitive_columns");
  }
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
  if (authority.transformedSensitiveColumns) {
    expect("transformed_sensitive_columns", authority.transformedSensitiveColumns);
  } else if (receipt.transformed_sensitive_columns !== undefined) {
    fail("CHAIN_BROKEN", "gate_receipt.json has unexpected transformed_sensitive_columns");
  }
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

    // 0. Enforce exact relation inventory (BASE TABLE vs VIEW) in `main` before querying anything.
    const objReader = await conn.runAndReadAll(
      "SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = 'main';",
    );
    const liveObjects = new Map<string, string>();
    for (const row of objReader.getRowObjectsJson() as { table_name?: unknown; table_type?: unknown }[]) {
      const name = String(row.table_name ?? "");
      const type = String(row.table_type ?? "");
      liveObjects.set(name, type);
    }
    const expectedNames = Object.keys(EXPECTED_MAIN_OBJECTS);
    for (const name of liveObjects.keys()) {
      if (!Object.hasOwn(EXPECTED_MAIN_OBJECTS, name)) {
        fail("CHAIN_BROKEN", `Unexpected table or view '${name}' in schema 'main'`);
      }
    }
    for (const name of expectedNames) {
      const liveType = liveObjects.get(name);
      if (liveType !== EXPECTED_MAIN_OBJECTS[name]) {
        fail(
          "CHAIN_BROKEN",
          `Relation '${name}' must be a ${EXPECTED_MAIN_OBJECTS[name]}, got '${liveType ?? "MISSING"}'`,
        );
      }
    }
    for (const [relName, expectedCols] of Object.entries(FIXED_TABLE_COLUMNS)) {
      const actualCols = await describeColumnNames(conn, relName);
      assertExactColumnList(actualCols, expectedCols, relName);
    }
    checks.push("main schema object inventory and fixed table schemas");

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
      "SELECT meta_json, chain_head_hash, rules_sha256, deduplicated_rows, clean_view_ddl, estimated_raw_csv_tokens " +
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
    let expectedChainSourceSha: string | undefined;
    let expectedChainRulesSha: string | undefined;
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
      if (expectedChainSourceSha === undefined) {
        expectedChainSourceSha = sourceSha256;
      } else if (sourceSha256 !== expectedChainSourceSha) {
        fail("CHAIN_BROKEN", `audit_lineage_log source_sha256 drift at seq ${seq}`);
      }
      if (expectedChainRulesSha === undefined) {
        expectedChainRulesSha = rulesSha256;
      } else if (rulesSha256 !== expectedChainRulesSha) {
        fail("CHAIN_BROKEN", `audit_lineage_log rules_sha256 drift at seq ${seq}`);
      }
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
    if (expectedChainSourceSha !== authority.sourceSha256) {
      fail("CHAIN_BROKEN", "audit_lineage_log source_sha256 does not match COMPILE_VIEW authority");
    }
    if (expectedChainRulesSha !== authority.rulesSha256) {
      fail("CHAIN_BROKEN", "audit_lineage_log rules_sha256 does not match COMPILE_VIEW authority");
    }
    const redactionRows = rows.filter((r) => String(r.stage) === "REDACTION_GATE");
    if (redactionRows.length !== 1) {
      fail("CHAIN_BROKEN", `Expected exactly 1 REDACTION_GATE audit row, found ${redactionRows.length}`);
    }
    let redactionDetail: Record<string, unknown>;
    try {
      redactionDetail = requireObject(
        JSON.parse(String(redactionRows[0].detail_json)),
        "REDACTION_GATE detail_json",
      );
    } catch (err) {
      if (err instanceof VerifyError) throw err;
      fail("CHAIN_BROKEN", "REDACTION_GATE detail_json is not valid JSON");
    }
    assertSameStringSet(
      redactionDetail.excludedSensitiveColumns,
      authority.excludedSensitiveColumns,
      "REDACTION_GATE excludedSensitiveColumns",
    );
    if (authority.transformedSensitiveColumns) {
      const redactionTransformed = parseTransformedSensitiveColumns(
        redactionDetail.transformedSensitiveColumns,
        "REDACTION_GATE transformedSensitiveColumns",
      );
      if (
        canonicalJson(redactionTransformed) !== canonicalJson(authority.transformedSensitiveColumns)
      ) {
        fail(
          "CHAIN_BROKEN",
          "REDACTION_GATE transformedSensitiveColumns does not match COMPILE_VIEW authority",
        );
      }
    } else if (redactionDetail.transformedSensitiveColumns !== undefined) {
      fail("CHAIN_BROKEN", "REDACTION_GATE has unexpected transformedSensitiveColumns");
    }
    if (requireString(redactionDetail.privacyMode, "REDACTION_GATE privacyMode") !== authority.privacyMode) {
      fail("CHAIN_BROKEN", "REDACTION_GATE privacyMode does not match COMPILE_VIEW authority");
    }
    if (authority.outboundPayloadSha256) {
      if (redactionDetail.outboundPayloadSha256 !== authority.outboundPayloadSha256) {
        fail("CHAIN_BROKEN", "REDACTION_GATE outboundPayloadSha256 does not match COMPILE_VIEW authority");
      }
    } else if (redactionDetail.outboundPayloadSha256 !== undefined) {
      fail("CHAIN_BROKEN", "REDACTION_GATE has unexpected outboundPayloadSha256");
    }
    let profileDetail: Record<string, unknown>;
    try {
      profileDetail = requireObject(JSON.parse(String(rows[0].detail_json)), "PROFILE detail_json");
    } catch (err) {
      if (err instanceof VerifyError) throw err;
      fail("CHAIN_BROKEN", "PROFILE detail_json is not valid JSON");
    }
    if (
      requireFiniteNumber(profileDetail.dataHealthIndex, "PROFILE dataHealthIndex", 0, 100) !==
        authority.dataHealthIndex ||
      requireString(profileDetail.grade, "PROFILE grade") !== authority.healthGrade ||
      requireSafeInteger(profileDetail.malformedRows, "PROFILE malformedRows") !==
        authority.malformedSyntaxRows
    ) {
      fail("CHAIN_BROKEN", "PROFILE audit entry does not match COMPILE_VIEW health/malformed anchors");
    }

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
    if (
      requireSafeInteger(
        metadataRow.estimated_raw_csv_tokens,
        "_gate_metadata.estimated_raw_csv_tokens",
        1,
      ) !== authority.estimatedRawCsvTokens
    ) {
      fail("CHAIN_BROKEN", "_gate_metadata.estimated_raw_csv_tokens does not match audit chain");
    }
    assertMetadataMatches(meta, authority, computedHead, rows.length);
    checks.push("_gate_metadata cross-check");

    // 2b. Verify anchored expected column lists for all 7 non-clean relations.
    for (const [relName, expectedCols] of Object.entries(authority.expectedColumns)) {
      const actualCols = await describeColumnNames(conn, relName);
      assertExactColumnList(actualCols, expectedCols, `anchored ${relName}`);
    }
    checks.push("anchored table and view column schemas");

    // 3. Measure live row counts and content hashes independently.
    const rawContent = await computeDuckTableContent(conn, "raw_immutable_snapshot");
    const cleanContent = await computeDuckTableContent(conn, "clean_verified_view");
    const quarantineContent = await computeDuckTableContent(conn, "quarantine_conflicts");
    const { rowCount: raw, hash: rawHash } = rawContent;
    const { rowCount: clean, hash: cleanHash } = cleanContent;
    const { rowCount: quarantined, hash: quarantineHash } = quarantineContent;

    const dedupCountReader = await conn.runAndReadAll(
      "SELECT COUNT(*) AS total, COUNT(_row_id) AS non_null_rows, COUNT(DISTINCT _row_id) AS distinct_rows FROM _deduplicated_rows;",
    );
    const dedupCounts = dedupCountReader.getRowObjectsJson()[0] as {
      total?: unknown;
      non_null_rows?: unknown;
      distinct_rows?: unknown;
    };
    const dedupTotal = requireSafeInteger(dedupCounts.total, "_deduplicated_rows total");
    if (
      dedupTotal !== requireSafeInteger(dedupCounts.non_null_rows, "_deduplicated_rows non-null") ||
      dedupTotal !== requireSafeInteger(dedupCounts.distinct_rows, "_deduplicated_rows distinct")
    ) {
      fail("CHAIN_BROKEN", "_deduplicated_rows contains null or duplicate _row_id values");
    }

    if (
      raw !== authority.rawRowCount ||
      clean !== authority.cleanRowCount ||
      quarantined !== authority.quarantinedRowCount ||
      dedupTotal !== authority.deduplicatedRows ||
      raw !== clean + quarantined + dedupTotal
    ) {
      fail(
        "CONSERVATION_VIOLATED",
        `measured raw ${raw} / clean ${clean} / quarantined ${quarantined} / deduplicated ${dedupTotal} do not match ` +
          `audited ${authority.rawRowCount}/${authority.cleanRowCount}/${authority.quarantinedRowCount}/${authority.deduplicatedRows}`,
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

    // 4. Enforce structural invariants around source binding, _row_id disjoint partition, and view definitions.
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

    for (const relName of ["raw_immutable_snapshot", "clean_verified_view", "quarantine_conflicts"] as const) {
      const idCheckReader = await conn.runAndReadAll(
        `SELECT COUNT(*) AS total, COUNT(_row_id) AS non_null_rows, COUNT(DISTINCT _row_id) AS distinct_rows FROM ${relName};`,
      );
      const idCounts = idCheckReader.getRowObjectsJson()[0] as {
        total?: unknown;
        non_null_rows?: unknown;
        distinct_rows?: unknown;
      };
      const total = requireSafeInteger(idCounts.total, `${relName} total`);
      const nonNull = requireSafeInteger(idCounts.non_null_rows, `${relName} non_null`);
      const distinct = requireSafeInteger(idCounts.distinct_rows, `${relName} distinct`);
      if (total !== nonNull) {
        fail("CHAIN_BROKEN", `${relName} contains NULL _row_id values`);
      }
      if (total !== distinct) {
        fail("CHAIN_BROKEN", `${relName} contains duplicate _row_id values`);
      }
    }

    for (const [partName, label] of [
      ["clean_verified_view", "clean"],
      ["quarantine_conflicts", "quarantine"],
      ["_deduplicated_rows", "dedup"],
    ] as const) {
      const orphanReader = await conn.runAndReadAll(
        `SELECT COUNT(*) AS cnt FROM ${partName} p ` +
          `LEFT JOIN raw_immutable_snapshot r ON p._row_id = r._row_id WHERE r._row_id IS NULL;`,
      );
      if (
        requireSafeInteger(
          (orphanReader.getRowObjectsJson()[0] as { cnt?: unknown }).cnt,
          `${label} orphans`,
        ) !== 0
      ) {
        fail("CHAIN_BROKEN", `${partName} contains _row_id values absent from raw snapshot`);
      }
    }

    for (const [left, right] of [
      ["clean_verified_view", "quarantine_conflicts"],
      ["clean_verified_view", "_deduplicated_rows"],
      ["quarantine_conflicts", "_deduplicated_rows"],
    ] as const) {
      const overlapReader = await conn.runAndReadAll(
        `SELECT COUNT(*) AS cnt FROM ${left} a INNER JOIN ${right} b ON a._row_id = b._row_id;`,
      );
      if (
        requireSafeInteger(
          (overlapReader.getRowObjectsJson()[0] as { cnt?: unknown }).cnt,
          `${left} vs ${right} overlap`,
        ) !== 0
      ) {
        fail("CONSERVATION_VIOLATED", `${left} and ${right} share overlapping _row_id values`);
      }
    }
    checks.push("disjoint _row_id partition (raw = clean ⊔ quarantine ⊔ dedup)");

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

    const qViewSqlReader = await conn.runAndReadAll(
      "SELECT sql FROM duckdb_views() " +
        "WHERE schema_name = 'main' AND view_name = 'quarantine_summary_view' LIMIT 1;",
    );
    const liveQViewSql = normalizeViewSql(
      String((qViewSqlReader.getRowObjectsJson()[0] as { sql?: unknown } | undefined)?.sql ?? ""),
    );
    if (liveQViewSql !== authority.quarantineSummaryViewSql) {
      fail("CHAIN_BROKEN", "quarantine_summary_view definition does not match the audited definition");
    }

    const cleanColumnNames = await describeColumnNames(conn, "clean_verified_view");
    const cleanColumnsLower = new Set(cleanColumnNames.map((c) => c.toLowerCase()));
    for (const column of authority.excludedSensitiveColumns) {
      if (cleanColumnsLower.has(column.toLowerCase())) {
        fail("CHAIN_BROKEN", `clean_verified_view still exposes sensitive column '${column}'`);
      }
    }
    for (const column of authority.droppedRedundantColumns) {
      if (cleanColumnsLower.has(column.toLowerCase())) {
        fail("CHAIN_BROKEN", `clean_verified_view still exposes dropped column '${column}'`);
      }
    }
    if (cleanColumnsLower.has("_source_sha256")) {
      fail("CHAIN_BROKEN", "clean_verified_view still exposes _source_sha256");
    }
    checks.push("clean_verified_view definition and physical column exclusion");
    checks.push("quarantine_summary_view definition and column schema");

    if (authority.transformedSensitiveColumns) {
      const excludedAndDroppedLower = new Set(
        [...authority.excludedSensitiveColumns, ...authority.droppedRedundantColumns].map((c) =>
          c.toLowerCase(),
        ),
      );
      const cleanColumnExact = new Set(cleanColumnNames);
      for (const tCol of authority.transformedSensitiveColumns) {
        const lower = tCol.column.toLowerCase();
        if (lower === "_row_id" || lower === "_source_sha256" || excludedAndDroppedLower.has(lower)) {
          fail(
            "CHAIN_BROKEN",
            `transformed_sensitive_columns entry '${tCol.column}' overlaps excluded/system columns`,
          );
        }
        if (!cleanColumnExact.has(tCol.column)) {
          fail(
            "CHAIN_BROKEN",
            `clean_verified_view is missing declared transformed column '${tCol.column}'`,
          );
        }
      }
      const selectAliases = authority.transformedSensitiveColumns
        .map((t, idx) => `${quoteIdent(t.column)} AS c${idx}`)
        .join(", ");
      const grammarStream = await conn.stream(
        `SELECT ${selectAliases} FROM clean_verified_view ORDER BY _row_id ASC;`,
      );
      let rowIdx = 0;
      try {
        for await (const batch of grammarStream.yieldRowObjectJson()) {
          for (const row of batch) {
            rowIdx += 1;
            const rec = row as Record<string, unknown>;
            for (let idx = 0; idx < authority.transformedSensitiveColumns.length; idx += 1) {
              const tCol = authority.transformedSensitiveColumns[idx];
              const cell = rec[`c${idx}`];
              if (cell === null || cell === undefined) continue;
              const str = String(cell);
              if (str === "") continue;
              if (!isValidTransformedCell(str, tCol.decision, tCol.kind)) {
                fail(
                  "CHAIN_BROKEN",
                  `clean_verified_view column '${tCol.column}' violates declared '${tCol.decision}' (${tCol.kind}) output grammar at row ${rowIdx}`,
                );
              }
            }
          }
        }
      } finally {
        grammarStream.closeSync();
      }
      checks.push("transformed_sensitive_columns grammar verification");
    }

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
      ...(authority.transformedSensitiveColumns
        ? { transformedSensitiveColumns: authority.transformedSensitiveColumns }
        : {}),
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
