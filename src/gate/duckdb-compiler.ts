import fs from "node:fs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { ContractError } from "../contracts/envelope.js";
import type { PiiKind } from "../contracts/privacy.js";
import { quoteIdent } from "../csv-loader.js";
import {
  compileRepairedColumnProjections,
  previewRepairOpsWithSavepoint,
  sqlStringLiteral,
  type CellDiffSample,
  type RepairDryRunResult,
} from "../dsl.js";
import {
  columnKind,
  columnRules,
  freeTextColumn,
  isNonPiiColumn,
  isPrivacySentinel,
  nonPiiSuffix,
  validBankCard,
} from "../privacy/detectors/column-rules.js";
import {
  detectAutoFreeTextColumns,
  detectValueDrivenShortPiiColumns,
  hasOpaqueShortCjkNameCandidates,
} from "../privacy/detectors/free-text.js";
import { valueRules } from "../privacy/detectors/value-rules.js";
import { KnownValues } from "../privacy/detectors/known-values.js";
import { loadOrCreateKey } from "../privacy/pseudonym.js";
import {
  computePseudonymKeyFingerprint,
  createColumnPseudonymizer,
  inferStructuredPiiKindFromValues,
  isMaskPartialKind,
  isValidTransformedValue,
  maskPartialValue,
} from "../privacy/transforms.js";
import {
  createLocalAstrLinkNer,
  resolveAstrLinkModelDir,
  type LocalNerBackend,
} from "../privacy/ner/runtime.js";
import {
  queryActiveCdcRiskRowIdsFromSqlite,
  type ProbePolicyOverlays,
} from "../inspect/probes.js";
import {
  loadSemanticConfig,
  type DimensionSpec,
  type NonAdditiveRule,
} from "../query-gate/semantic.js";
import { computeRulesetSha256 } from "../rules/schema.js";
import { collectApprovedRepairOps, withCasePrivacyOverlays } from "../state-machine.js";
import type {
  DataGateMeta,
  DataHealthIndex,
  GateCaseFile,
  MetricMixSemanticSpec,
  PrivacyMode,
  RepairOp,
  TableProfile,
  TransformedSensitiveColumnMeta,
  VerifiedFinding,
} from "../types.js";
import {
  GATE_CHAIN_GENESIS,
  computeGateEntryHash,
  createTableContentHasher,
  normalizeViewSql,
} from "./hash-chain.js";
import {
  buildGateReceipt,
  defaultReceiptPath,
  type GateReceipt,
} from "./receipt.js";

export const GATE_VERSION = "0.4.1";
export const DEFAULT_MAX_MCP_ROWS = 50;

export interface CompileDuckDbGateParams {
  sqlitePath: string;
  profile: TableProfile;
  healthIndex: DataHealthIndex;
  cases: GateCaseFile[];
  privacyMode: PrivacyMode;
  duckdbPath: string;
  extraSensitiveColumns?: string[];
  outboundPayloadHash?: string;
  /** Active ruleset digest; defaults to the canonical empty ruleset. */
  rulesSha256?: string;
  /** Override the receipt destination; defaults to `gate_receipt.json` next to the DuckDB file. */
  receiptPath?: string;
  checkerName?: string;
  policyOverlays?: ProbePolicyOverlays;
  findings?: readonly VerifiedFinding[];
  /** Optional local NER backend used for opaque short-PII column discovery. */
  nerBackend?: LocalNerBackend;
  /** Optional external 32+ byte HMAC key buffer for deterministic cross-table pseudonym linkage. */
  pseudonymKey?: Buffer;
  /** Optional path to a 0600 32-byte key file (created if absent) for cross-table pseudonym linkage. */
  pseudonymKeyPath?: string;
}

function mergeUnionSpans(
  spans: readonly { start: number; end: number }[],
): { start: number; end: number }[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: { start: number; end: number }[] = [];
  for (const span of sorted) {
    if (!Number.isInteger(span.start) || !Number.isInteger(span.end) || span.start < 0 || span.end <= span.start) {
      continue;
    }
    const prev = merged[merged.length - 1];
    if (prev && span.start <= prev.end) {
      prev.end = Math.max(prev.end, span.end);
    } else {
      merged.push({ start: span.start, end: span.end });
    }
  }
  return merged;
}

interface ShortPiiMatcher {
  readonly asciiWords: ReadonlySet<string>;
  readonly prefix2: ReadonlyMap<string, readonly string[]>;
  readonly size: number;
}

function addShortPiiValue(target: Set<string>, raw: string): void {
  const trimmed = raw.trim();
  if (trimmed.length < 2 || trimmed.length > 128) return;
  if (isPrivacySentinel(trimmed)) return;
  // Skip 1–3 digit purely numeric tokens (e.g. "12", "100") to avoid masking counts;
  // 2-char alphabetic PII names like "Li", "Yu", "Lu" and 2-char CJK names like "张三"
  // ARE tracked without any artificial row-count cap.
  if (/^\d{1,3}$/.test(trimmed)) return;
  target.add(trimmed);
}

function createShortPiiMatcher(values: ReadonlySet<string>): ShortPiiMatcher {
  const asciiWords = new Set<string>();
  const prefixBuckets = new Map<string, string[]>();
  for (const tok of values) {
    if (!tok || tok.length < 2) continue;
    if (/^[A-Za-z0-9]+$/.test(tok)) {
      asciiWords.add(tok);
    } else {
      const key = tok.slice(0, 2);
      const list = prefixBuckets.get(key);
      if (list) list.push(tok);
      else prefixBuckets.set(key, [tok]);
    }
  }
  for (const list of prefixBuckets.values()) {
    list.sort((a, b) => b.length - a.length);
  }
  return { asciiWords, prefix2: prefixBuckets, size: values.size };
}

function findShortPiiSpans(
  text: string,
  shortPiiValues?: ShortPiiMatcher | readonly string[],
): { start: number; end: number }[] {
  if (!text || !shortPiiValues || text.length < 2) return [];
  const matcher: ShortPiiMatcher = Array.isArray(shortPiiValues)
    ? createShortPiiMatcher(new Set(shortPiiValues))
    : (shortPiiValues as ShortPiiMatcher);
  if (matcher.size === 0) return [];
  const spans: { start: number; end: number }[] = [];

  // O(text.length) word-boundary lookup for ASCII alphanumeric PII (e.g. "Li", "Yu", "Lu", "Alice")
  if (matcher.asciiWords.size > 0) {
    let i = 0;
    while (i < text.length) {
      if (/[A-Za-z0-9]/.test(text[i])) {
        const start = i;
        while (i < text.length && /[A-Za-z0-9]/.test(text[i])) i += 1;
        const end = i;
        if (end - start >= 2) {
          const beforeOk = start === 0 || text[start - 1] !== "_";
          const afterOk = end === text.length || text[end] !== "_";
          if (beforeOk && afterOk && matcher.asciiWords.has(text.slice(start, end))) {
            spans.push({ start, end });
          }
        }
      } else {
        i += 1;
      }
    }
  }

  // O(text.length) 2-char prefix-indexed lookup for CJK / multi-word / symbol PII (e.g. "张三", "Li Wei")
  if (matcher.prefix2.size > 0) {
    for (let i = 0; i <= text.length - 2; i += 1) {
      const bucket = matcher.prefix2.get(text.slice(i, i + 2));
      if (!bucket) continue;
      for (const tok of bucket) {
        if (i + tok.length <= text.length && text.startsWith(tok, i)) {
          spans.push({ start: i, end: i + tok.length });
        }
      }
    }
  }

  return spans;
}

/**
 * Fail-closed redaction of ALL single-quoted SQL string literals `'...'` -> `'[REDACTED]'`
 * before persisting `whereSql` or SQL selector text into audit logs / `gate_summary.md` / `opPreviews`.
 */
function redactSqlStringLiteralsForAudit(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += "'[REDACTED]'";
      continue;
    }
    if (ch === '"') {
      out += ch;
      i += 1;
      while (i < sql.length) {
        out += sql[i];
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            out += sql[i + 1];
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Scrub inline PII spans (columnRules + valueRules + KnownValues + short sensitive-column values) using 100% union span merging. */
export function redactAuditText(
  value: string,
  column = "",
  known?: KnownValues,
  shortPiiValues?: ShortPiiMatcher | readonly string[],
): string {
  if (!value) return value;
  const hits = mergeUnionSpans([
    ...(column ? columnRules(value, column) : []),
    ...valueRules(value, column),
    ...(known ? known.detect(value, column) : []),
    ...findShortPiiSpans(value, shortPiiValues),
  ]);
  if (hits.length === 0) return value;
  let out = "";
  let cursor = 0;
  for (const hit of hits) {
    if (hit.start > cursor) out += value.slice(cursor, hit.start);
    out += "[REDACTED]";
    cursor = Math.max(cursor, hit.end);
  }
  if (cursor < value.length) out += value.slice(cursor);
  return out;
}

/** Scrub excluded sensitive columns and inline PII spans before persisting audit details. */
export function redactAuditCellValue(
  value: string | null,
  column: string,
  excludedSensitiveColumns: ReadonlySet<string>,
  known?: KnownValues,
  shortPiiValues?: ShortPiiMatcher | readonly string[],
): string | null {
  if (value === null) return null;
  if (excludedSensitiveColumns.has(column)) return "[REDACTED]";
  return redactAuditText(value, column, known, shortPiiValues);
}

/** Sanitize RepairOp payloads and diff samples so audit logs never leak excluded or inline PII. */
export function sanitizeAuditOpAndDiffs(
  op: RepairOp,
  cellDiffSamples: readonly CellDiffSample[],
  excludedSensitiveColumns: ReadonlySet<string>,
  primaryKey: string,
  known?: KnownValues,
  shortPiiValues?: ShortPiiMatcher | readonly string[],
): { op: RepairOp; sampleDiffs: CellDiffSample[] } {
  const safeReason = redactAuditText(op.reason, "", known, shortPiiValues);
  let safeOp: RepairOp;

  switch (op.op) {
    case "MapDictionaryValue": {
      if (excludedSensitiveColumns.has(op.column)) {
        safeOp = {
          ...op,
          reason: safeReason,
          mapping: Object.fromEntries(
            Object.entries(op.mapping).map(([, v], idx) => [
              `[REDACTED_${idx + 1}]`,
              v === null ? null : "[REDACTED]",
            ]),
          ),
          ...(op.whereSql !== undefined ? { whereSql: "[REDACTED]" } : {}),
        };
      } else {
        const safeMapping: Record<string, string | null> = {};
        let dupIdx = 0;
        for (const [k, v] of Object.entries(op.mapping)) {
          let safeKey = redactAuditText(k, op.column, known, shortPiiValues);
          if (Object.hasOwn(safeMapping, safeKey)) {
            dupIdx += 1;
            safeKey = `${safeKey}_${dupIdx}`;
          }
          safeMapping[safeKey] =
            v === null ? null : redactAuditText(v, op.column, known, shortPiiValues);
        }
        safeOp = {
          ...op,
          reason: safeReason,
          mapping: safeMapping,
          ...(op.whereSql !== undefined
            ? {
                whereSql: redactAuditText(
                  redactSqlStringLiteralsForAudit(op.whereSql),
                  "",
                  known,
                  shortPiiValues,
                ),
              }
            : {}),
        };
      }
      break;
    }

    case "NormalizeColumnFormat": {
      const colExcluded = excludedSensitiveColumns.has(op.column);
      safeOp = {
        ...op,
        reason: safeReason,
        ...(op.sentinelValues
          ? {
              sentinelValues: op.sentinelValues.map((tok) =>
                colExcluded ? "[REDACTED]" : redactAuditText(tok, op.column, known, shortPiiValues),
              ),
            }
          : {}),
        ...(op.excludeSentinels
          ? {
              excludeSentinels: op.excludeSentinels.map((tok) =>
                colExcluded ? "[REDACTED]" : redactAuditText(tok, op.column, known, shortPiiValues),
              ),
            }
          : {}),
      };
      break;
    }

    case "QuarantineRows": {
      const pkExcluded = excludedSensitiveColumns.has(primaryKey);
      const safeSelector =
        op.selector.type === "ids"
          ? {
              type: "ids" as const,
              rowIds: op.selector.rowIds.map((rid) => {
                if (pkExcluded) return "[REDACTED]";
                const str = String(rid);
                const scrubbed = redactAuditText(str, primaryKey, known, shortPiiValues);
                return scrubbed !== str ? scrubbed : rid;
              }),
            }
          : {
              type: "sql" as const,
              query: redactAuditText(
                redactSqlStringLiteralsForAudit(op.selector.query),
                "",
                known,
                shortPiiValues,
              ),
            };
      safeOp = {
        ...op,
        reason: safeReason,
        selector: safeSelector,
      };
      break;
    }

    case "DropRedundantColumns":
    case "DeduplicateExactRows": {
      safeOp = {
        ...op,
        reason: safeReason,
      };
      break;
    }
  }

  const sampleDiffs = cellDiffSamples.map((diff) => ({
    ...diff,
    primaryKeyValue: excludedSensitiveColumns.has(primaryKey)
      ? "[REDACTED]"
      : (redactAuditCellValue(
          diff.primaryKeyValue,
          primaryKey,
          excludedSensitiveColumns,
          known,
          shortPiiValues,
        ) ?? diff.primaryKeyValue),
    before: redactAuditCellValue(
      diff.before,
      diff.column,
      excludedSensitiveColumns,
      known,
      shortPiiValues,
    ),
    after: redactAuditCellValue(
      diff.after,
      diff.column,
      excludedSensitiveColumns,
      known,
      shortPiiValues,
    ),
  }));

  return { op: safeOp, sampleDiffs };
}

function sensitiveColumnsAndKnown(
  profile: TableProfile,
  overlays?: ProbePolicyOverlays,
): { sensitive: Set<string>; known: KnownValues; shortPiiSet: Set<string> } {
  const candidates = new Map(profile.columns.map((c) => [c.name, [
    ...c.topValues.map((v) => v.value), ...c.patternSketch.flatMap((p) => p.examples),
    ...profile.sampleRows.map((r) => String(r[c.name] ?? "")),
  ]]));
  const known = new KnownValues();
  const shortPiiSet = new Set<string>();
  for (const [column, values] of candidates) {
    const hasKind = columnKind(column) !== undefined;
    for (const value of values) {
      if (hasKind) addShortPiiValue(shortPiiSet, value);
      for (const hit of columnRules(value, column)) {
        known.add(value.slice(hit.start, hit.end), hit.kind);
      }
      for (const hit of valueRules(value, column)) {
        known.add(value.slice(hit.start, hit.end), hit.kind);
      }
    }
  }
  const sensitive = new Set<string>();
  for (const [column, values] of candidates) {
    if (columnKind(column) || values.some((value) =>
      columnRules(value, column).length || valueRules(value, column).length || known.detect(value, column).length)) sensitive.add(column);
    if (
      !sensitive.has(column) &&
      column !== profile.primaryKey &&
      !freeTextColumn.test(column) &&
      !isNonPiiColumn(column) &&
      !nonPiiSuffix.test(column)
    ) {
      const uniqueClean = [
        ...new Set(values.map((v) => v.trim()).filter((v) => v && !isPrivacySentinel(v))),
      ].slice(0, 24);
      if (uniqueClean.length >= 3) {
        const cardHits = uniqueClean.filter((v) => validBankCard(v)).length;
        if (cardHits >= 3 && cardHits / uniqueClean.length >= 0.6) {
          sensitive.add(column);
          for (const v of uniqueClean) {
            if (validBankCard(v)) known.add(v, "BANK_CARD");
          }
        }
      }
    }
    const policy = overlays?.columnPrivacy[column];
    const decision = policy?.decision;
    if (decision === "allow_expose" && policy?.stage === "enforced") sensitive.delete(column);
    // Keep non-enforced or transformed PII columns tracked as sensitive during snapshot seeding
    // so raw values are still captured in shortPiiSet/known for free-text & quarantine scrubbing.
    if (
      decision === "force_exclude" ||
      decision === "pseudonymize" ||
      decision === "mask_partial"
    ) {
      sensitive.add(column);
    }
    if (sensitive.has(column)) {
      for (const value of values) addShortPiiValue(shortPiiSet, value);
    }
  }
  return { sensitive, known, shortPiiSet };
}

interface PreparedSemanticGuard {
  file: string;
  tmpFile?: string;
  shouldDelete: boolean;
}

function addDimensionSpec(dimensions: DimensionSpec[], spec: DimensionSpec): void {
  const incoming = (Array.isArray(spec) ? spec : [spec]).map((s) => s.trim()).filter(Boolean);
  if (incoming.length === 0) return;
  const incomingLower = new Set(incoming.map((s) => s.toLowerCase()));

  for (let i = 0; i < dimensions.length; i += 1) {
    const existing = dimensions[i];
    const existingList = Array.isArray(existing) ? existing : [existing];
    const existingLower = new Set(existingList.map((s) => s.toLowerCase()));
    const overlaps = incoming.some((s) => existingLower.has(s.toLowerCase()));
    if (!overlaps) continue;
    if (Array.isArray(spec)) {
      const merged = [...existingList];
      for (const item of incoming) {
        if (!existingLower.has(item.toLowerCase())) {
          merged.push(item);
          existingLower.add(item.toLowerCase());
        }
      }
      dimensions[i] = merged.length === 1 ? merged[0] : merged;
    } else if (existingLower.size === 1 && !incomingLower.has(existingList[0].toLowerCase())) {
      dimensions[i] = existingList[0];
    }
    return;
  }
  dimensions.push(Array.isArray(spec) ? (incoming.length === 1 ? incoming[0] : incoming) : incoming[0]);
}

function mergeNonAdditiveRules(
  target: NonAdditiveRule[],
  incoming: readonly NonAdditiveRule[],
): void {
  for (const r of incoming) {
    const dimLower = r.dimension.trim().toLowerCase();
    const existing = target.find((item) => item.dimension.trim().toLowerCase() === dimLower);
    if (!existing) {
      target.push({
        dimension: r.dimension,
        values: [...new Set(r.values)],
        ...(r.equivalentValues
          ? {
              equivalentValues: Object.fromEntries(
                Object.entries(r.equivalentValues).map(([k, vals]) => [k, [...new Set(vals)]]),
              ),
            }
          : {}),
        ...(r.forbiddenAggregates ? { forbiddenAggregates: [...new Set(r.forbiddenAggregates)] } : {}),
        ...(r.reason ? { reason: r.reason } : {}),
      });
      continue;
    }
    const mergedVals = new Set(existing.values);
    for (const v of r.values) mergedVals.add(v);
    existing.values = [...mergedVals];
    if (r.equivalentValues) {
      existing.equivalentValues ??= {};
      for (const [k, vals] of Object.entries(r.equivalentValues)) {
        existing.equivalentValues[k] = [...new Set([...(existing.equivalentValues[k] ?? []), ...vals])];
      }
    }
    if (r.forbiddenAggregates) {
      existing.forbiddenAggregates = [
        ...new Set([...(existing.forbiddenAggregates ?? []), ...r.forbiddenAggregates]),
      ];
    }
    if (!existing.reason && r.reason) existing.reason = r.reason;
  }
}

function prepareSemanticGuards(
  duckdbPath: string,
  findings: readonly VerifiedFinding[],
  overlays?: ProbePolicyOverlays,
): PreparedSemanticGuard {
  const specs: MetricMixSemanticSpec[] = [];
  for (const f of findings) {
    if (!f.id.startsWith("nonai-metric-mix-") && !f.id.startsWith("rule-metric-mix-")) continue;
    if (f.metricMixSpec) {
      specs.push(f.metricMixSpec);
    } else if (f.columns.length >= 2) {
      specs.push({
        valueColumn: f.columns[1],
        dimensions: [f.columns[0], ...f.columns.slice(2)],
      });
    }
  }
  for (const g of overlays?.metricMixGuards ?? []) {
    if (!g.requireFilterOnAggregate) continue;
    specs.push({
      valueColumn: g.valueColumn,
      dimensions: [g.dimensionColumn, ...(g.dimensionColumns ?? [])],
    });
  }

  const file = path.join(path.dirname(duckdbPath), "clinic.semantic.yaml");
  const previous = fs.existsSync(file) ? loadSemanticConfig(file) : { metrics: {}, templates: {} };
  // `dc_auto_` is reserved for compiler-managed guards; preserve all hand-authored metrics.
  const metrics: typeof previous.metrics = Object.fromEntries(
    Object.entries(previous.metrics).filter(
      ([key, metric]) => metric.filters !== undefined || !key.startsWith("dc_auto_"),
    ),
  );
  for (const spec of specs) {
    const base = `dc_auto_${createHash("sha256").update(spec.valueColumn).digest("hex")}`;
    const key = metrics[base]?.filters ? `${base}_guard` : base;
    const metric = (metrics[key] ??= { column: spec.valueColumn, dimensions: [] });
    for (const dimSpec of spec.dimensions) {
      addDimensionSpec(metric.dimensions, dimSpec);
    }
    if (spec.nonAdditive && spec.nonAdditive.length > 0) {
      metric.nonAdditive ??= [];
      mergeNonAdditiveRules(metric.nonAdditive, spec.nonAdditive);
    }
  }
  if (!Object.keys(metrics).length && !Object.keys(previous.templates).length) {
    return { file, shouldDelete: true };
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmpFile = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    // JSON is a supported YAML subset and safely preserves arbitrary Unicode names.
    fs.writeFileSync(tmpFile, JSON.stringify({ metrics, templates: previous.templates }, null, 2) + "\n");
    loadSemanticConfig(tmpFile);
    return { file, tmpFile, shouldDelete: false };
  } catch (err) {
    fs.rmSync(tmpFile, { force: true });
    throw err;
  }
}

export interface GateContentHashes {
  raw_immutable_snapshot: string;
  clean_verified_view: string;
  quarantine_conflicts: string;
}

export interface GateTableRowCounts {
  raw_immutable_snapshot: number;
  clean_verified_view: number;
  quarantine_conflicts: number;
}

export interface GateMakerCheckerMeta {
  maker: string;
  checker: string;
  human_reviewed_cases: number;
}

export interface GateChainMeta {
  chain_head_hash: string;
  rules_sha256: string;
  deduplicated_rows: number;
  audit_entry_count: number;
  content_hashes: GateContentHashes;
  table_row_counts: GateTableRowCounts;
  clean_view_sql: string;
  maker_checker: GateMakerCheckerMeta;
  outbound_payload_sha256?: string;
}

export interface CompileDuckDbGateResult {
  duckdbPath: string;
  meta: DataGateMeta & GateChainMeta;
  dryRun: RepairDryRunResult;
  cleanViewDdl: string;
  estimatedRawCsvTokens: number;
  receipt: GateReceipt;
  receiptPath: string;
  chainHeadHash: string;
  rulesSha256: string;
  deduplicatedRows: number;
}

interface AuditLogEntry {
  occurredAt: string;
  stage: "PROFILE" | "REDACTION_GATE" | "HITL_DECISION" | "QUARANTINE" | "COMPILE_VIEW";
  actor: string;
  actionOp: string;
  affectedRows: number;
  detail: Record<string, unknown>;
}

function duckCellLiteral(val: unknown): string {
  if (val === null || val === undefined) return "NULL";
  return sqlStringLiteral(String(val));
}

function closeDuckInstanceSafe(inst: DuckDBInstance): void {
  const maybeClose = (inst as unknown as { closeSync?: () => void }).closeSync;
  if (typeof maybeClose === "function") {
    maybeClose.call(inst);
  }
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

/**
 * Compile a Verified DuckDB single-file container implementing the 4-table/view Data Gate contract:
 * 1. `raw_immutable_snapshot`: immutable raw table bound to `source_sha256`
 * 2. `quarantine_conflicts`: physical isolation table for cross-row entity/constraint conflicts
 * 3. `audit_lineage_log`: append-only provenance trail of every deterministic & HITL action
 * 4. `clean_verified_view`: DuckDB native `SELECT * EXCLUDE (...)` view stripping PII & redundant cols and excluding quarantined rows
 */
export async function compileVerifiedDuckDbGate(
  params: CompileDuckDbGateParams,
): Promise<CompileDuckDbGateResult> {
  const {
    sqlitePath,
    profile,
    healthIndex,
    cases,
    privacyMode,
    duckdbPath,
    extraSensitiveColumns = [],
    outboundPayloadHash,
  } = params;

  const approvedOps = collectApprovedRepairOps(cases);
  const policyOverlays = withCasePrivacyOverlays(params.policyOverlays, cases);
  const rulesSha256 = params.rulesSha256 ?? computeRulesetSha256([]);

  // Step 1: Validate & preview all approved ops in a SQLite SAVEPOINT sandbox first
  const dryRun = previewRepairOpsWithSavepoint(sqlitePath, profile, approvedOps);
  if (!dryRun.ok) {
    throw new Error(`Repair DSL validation failed during SAVEPOINT dry-run: ${dryRun.error}`);
  }

  // Deduplicated rows come only from the explicit operator's SAVEPOINT preview.
  const deduplicatedRows = dryRun.deduplicatedRowIds.length;
  if (
    profile.rowCount !==
    dryRun.cleanRowCount + dryRun.quarantinedRowCount + deduplicatedRows
  ) {
    throw new ContractError(
      "CONSERVATION_VIOLATED",
      `raw ${profile.rowCount} != clean ${dryRun.cleanRowCount} + quarantined ${dryRun.quarantinedRowCount} + deduplicated ${deduplicatedRows}`,
    );
  }

  // Enforce global active soft-deleted/mirror CDC row isolation before creating any DuckDB/receipt artifacts
  // so CLI, Studio, and Engine all fail closed consistently.
  const activeCdcRiskRowIds = queryActiveCdcRiskRowIdsFromSqlite(sqlitePath, profile);
  if (activeCdcRiskRowIds.length > 0) {
    const isolatedRowIds = new Set<number>([
      ...dryRun.quarantineEntries.map((entry) => entry.rowId),
      ...dryRun.deduplicatedRowIds,
    ]);
    const escapedRowIds = activeCdcRiskRowIds.filter((rowId) => !isolatedRowIds.has(rowId));
    if (escapedRowIds.length > 0) {
      throw new ContractError(
        "ILLEGAL_TRANSITION",
        `Active soft-deleted/mirror CDC rows cannot enter clean_verified_view unquarantined (${escapedRowIds.length} row(s) escaped).`,
        { escapedRowCount: escapedRowIds.length },
      );
    }
  }

  // Step 2: Seed sensitive columns & KnownValues from schema, sampled values, policy overlays, and explicit CLI overrides.
  // Non-sensitive columns without an enforced `allow_expose` policy are further checked via a single-pass
  // deterministic `valueRules` early-exit scan while streaming `raw_immutable_snapshot`.
  const { sensitive: detectedSensitive, known, shortPiiSet } = sensitiveColumnsAndKnown(
    profile,
    policyOverlays,
  );
  for (const col of extraSensitiveColumns) {
    if (col !== "_row_id") {
      detectedSensitive.add(col);
    }
  }
  const allowedExposedCandidates = profile.columns
    .map((c) => c.name)
    .filter((name) => {
      const policy = policyOverlays.columnPrivacy[name];
      return policy?.decision === "allow_expose" && policy.stage === "enforced";
    });
  let ownedCompilerNer: LocalNerBackend | undefined;
  let activeCompilerNer = params.nerBackend;
  let shortPiiDiscovered = new Map<string, "NAME" | "ACCOUNT">();
  try {
    if (!activeCompilerNer && hasOpaqueShortCjkNameCandidates(profile, allowedExposedCandidates)) {
      const modelDir = resolveAstrLinkModelDir();
      if (modelDir) {
        ownedCompilerNer = await createLocalAstrLinkNer({ modelDir, mode: "offline" }).catch(
          () => undefined,
        );
        activeCompilerNer = ownedCompilerNer;
      }
    }
    shortPiiDiscovered = await detectValueDrivenShortPiiColumns(
      profile.columns.map((c) => c.name),
      profile.sampleRows,
      {
        profile,
        nerBackend: activeCompilerNer,
        allowedExposedColumns: allowedExposedCandidates,
      },
    );
    for (const [col, kind] of shortPiiDiscovered) {
      if (col === "_row_id" || col === profile.primaryKey) continue;
      detectedSensitive.add(col);
      const colStats = profile.columns.find((c) => c.name === col);
      if (colStats) {
        for (const tv of colStats.topValues) {
          addShortPiiValue(shortPiiSet, tv.value);
          known.addExplicit(tv.value, kind);
        }
        for (const pb of colStats.patternSketch) {
          for (const ex of pb.examples) {
            addShortPiiValue(shortPiiSet, ex);
            known.addExplicit(ex, kind);
          }
        }
      }
      for (const r of profile.sampleRows) {
        const val = r[col];
        if (val !== null && val !== undefined) {
          const txt = String(val);
          addShortPiiValue(shortPiiSet, txt);
          known.addExplicit(txt, kind);
        }
      }
    }
  } finally {
    await ownedCompilerNer?.close?.().catch(() => {});
  }
  const shortPiiSourceCols = new Set<string>(
    profile.columns
      .map((c) => c.name)
      .filter((name) => {
        if (name === "_row_id") return false;
        const policy = policyOverlays.columnPrivacy[name];
        if (policy?.decision === "allow_expose" && policy.stage === "enforced") return false;
        return Boolean(columnKind(name)) || detectedSensitive.has(name);
      }),
  );
  const columnKindCols = new Set<string>(
    profile.columns
      .map((c) => c.name)
      .filter((name) => {
        if (name === "_row_id" || !columnKind(name)) return false;
        const policy = policyOverlays.columnPrivacy[name];
        return !(policy?.decision === "allow_expose" && policy.stage === "enforced");
      }),
  );
  const scanRemainingCols = new Set<string>(
    profile.columns
      .map((c) => c.name)
      .filter((name) => {
        if (name === "_row_id" || detectedSensitive.has(name)) return false;
        const policy = policyOverlays.columnPrivacy[name];
        return !(policy?.decision === "allow_expose" && policy.stage === "enforced");
      }),
  );

  // Estimate raw CSV token footprint so MCP metering can compute token savings per query
  let estimatedRawBytes = 0;
  try {
    estimatedRawBytes = fs.statSync(profile.sourcePath).size;
  } catch {
    estimatedRawBytes = profile.rowCount * Math.max(1, profile.columns.length) * 12;
  }
  const estimatedRawCsvTokens = Math.max(1, Math.ceil(estimatedRawBytes / 3.5));

  const absDuckPath = path.resolve(duckdbPath);
  fs.mkdirSync(path.dirname(absDuckPath), { recursive: true });

  // Validate and load external pseudonym key (if provided) BEFORE touching gate temp files
  // so missing/symlink/wrong-mode keys fail fast cleanly.
  let externalPseudonymKey: Buffer | undefined;
  if (params.pseudonymKey !== undefined) {
    if (params.pseudonymKey.length < 32) {
      throw new ContractError(
        "SCHEMA_INVALID",
        "Pseudonym key must contain at least 32 bytes",
      );
    }
    externalPseudonymKey = Buffer.from(params.pseudonymKey);
  } else if (params.pseudonymKeyPath) {
    const resolvedKeyPath = path.resolve(params.pseudonymKeyPath);
    fs.mkdirSync(path.dirname(resolvedKeyPath), { recursive: true });
    externalPseudonymKey = await loadOrCreateKey(resolvedKeyPath);
  }
  let ephemeralPseudonymKey: Buffer | undefined;

  // Prepare and validate semantic guards BEFORE touching or committing the target gate.
  const preparedSemantic = prepareSemanticGuards(
    absDuckPath,
    params.findings ?? [],
    policyOverlays,
  );
  const tmpDuckPath = `${absDuckPath}.${process.pid}.${randomUUID()}.tmp.duckdb`;

  const verifiedAt = new Date().toISOString();
  const colNames = profile.columns.map((c) => c.name);

  let roSqliteMaybe: DatabaseSync | undefined;
  let instMaybe: DuckDBInstance | undefined;
  let connMaybe: DuckDBConnection | undefined;
  let handlesClosed = false;
  let committed = false;

  const cleanupTmpFiles = (): void => {
    for (const suffix of ["", ".wal", ".tmp"]) {
      fs.rmSync(`${tmpDuckPath}${suffix}`, { force: true });
    }
    if (!committed && preparedSemantic.tmpFile) {
      fs.rmSync(preparedSemantic.tmpFile, { force: true });
    }
  };

  try {
    roSqliteMaybe = new DatabaseSync(sqlitePath, { readOnly: true });
    instMaybe = await DuckDBInstance.create(tmpDuckPath);
    connMaybe = await instMaybe.connect();
  } catch (err) {
    try {
      roSqliteMaybe?.close();
    } catch {
      // Ignore cleanup failure
    }
    if (instMaybe) closeDuckInstanceSafe(instMaybe);
    cleanupTmpFiles();
    throw err;
  }
  if (!roSqliteMaybe || !instMaybe || !connMaybe) {
    cleanupTmpFiles();
    throw new Error("Failed to open SQLite snapshot or DuckDB gate workspace");
  }
  const roSqlite = roSqliteMaybe;
  const inst = instMaybe;
  const conn = connMaybe;

  const closeHandles = (): void => {
    if (handlesClosed) return;
    handlesClosed = true;
    try {
      conn.closeSync();
    } catch {
      // Ignore close error
    }
    try {
      closeDuckInstanceSafe(inst);
    } catch {
      // Ignore close error
    }
    try {
      roSqlite.close();
    } catch {
      // Ignore close error
    }
  };

  try {
    // Hard-lock DuckDB external access & configuration immediately after connect.
    await conn.run("SET enable_external_access = false;");
    await conn.run("SET lock_configuration = true;");
    await conn.run("BEGIN TRANSACTION;");

    // 1. Create `raw_immutable_snapshot`
    const rawColDefs = [
      "_row_id BIGINT NOT NULL",
      "_source_sha256 VARCHAR NOT NULL",
      ...colNames.map((c) => `${quoteIdent(c)} VARCHAR`),
    ].join(", ");
    await conn.run(`CREATE TABLE raw_immutable_snapshot (${rawColDefs});`);

    // Stream rows from SQLite snapshot in batches of 250
    const selectColsSql = ["_row_id", ...colNames.map(quoteIdent)].join(", ");
    const sqliteStmt = roSqlite.prepare(
      `SELECT ${selectColsSql} FROM dataset ORDER BY _row_id ASC`,
    );
    let batchTuples: string[] = [];
    const flushRawBatch = async (): Promise<void> => {
      if (batchTuples.length === 0) return;
      await conn.run(
        `INSERT INTO raw_immutable_snapshot VALUES ${batchTuples.join(", ")};`,
      );
      batchTuples = [];
    };

    const lateDiscoveredSensitiveCols: string[] = [];

    for (const rawRow of sqliteStmt.iterate()) {
      const rec = rawRow as Record<string, unknown>;
      const rowId = Number(rec._row_id);
      for (const col of shortPiiSourceCols) {
        const val = rec[col];
        if (val === null || val === undefined) continue;
        const text = String(val);
        addShortPiiValue(shortPiiSet, text);
        if (!columnKind(col)) {
          const trimmed = text.trim();
          if (trimmed && validBankCard(trimmed)) {
            known.add(trimmed, "BANK_CARD");
          }
        }
      }
      for (const col of columnKindCols) {
        const val = rec[col];
        if (val === null || val === undefined) continue;
        const text = String(val);
        for (const hit of columnRules(text, col)) {
          known.add(text.slice(hit.start, hit.end), hit.kind);
        }
      }
      if (scanRemainingCols.size > 0) {
        for (const col of scanRemainingCols) {
          const val = rec[col];
          if (val === null || val === undefined) continue;
          const text = String(val);
          if (text.length >= 6 && (text.includes("@") || /\d/.test(text))) {
            const hits = valueRules(text, col);
            if (hits.length > 0) {
              for (const hit of hits) {
                known.add(text.slice(hit.start, hit.end), hit.kind);
              }
              addShortPiiValue(shortPiiSet, text);
              detectedSensitive.add(col);
              shortPiiSourceCols.add(col);
              lateDiscoveredSensitiveCols.push(col);
              scanRemainingCols.delete(col);
            }
          }
        }
      }
      const cells = [
        String(rowId),
        sqlStringLiteral(profile.sourceHash),
        ...colNames.map((c) => duckCellLiteral(rec[c])),
      ];
      batchTuples.push(`(${cells.join(", ")})`);
      if (batchTuples.length >= 250) {
        await flushRawBatch();
      }
    }
    await flushRawBatch();

    // Backfill earlier rows for any column newly discovered as sensitive mid-stream so early short
    // PII values (e.g. "Li" on row 1 before a phone number on row 200) are masked everywhere.
    for (const lateCol of lateDiscoveredSensitiveCols) {
      const colIdent = quoteIdent(lateCol);
      const backfillStmt = roSqlite.prepare(
        `SELECT ${colIdent} AS v FROM dataset WHERE ${colIdent} IS NOT NULL`,
      );
      for (const bfRow of backfillStmt.iterate()) {
        const val = (bfRow as { v?: unknown }).v;
        if (val === null || val === undefined) continue;
        const text = String(val);
        addShortPiiValue(shortPiiSet, text);
        for (const hit of valueRules(text, lateCol)) {
          known.add(text.slice(hit.start, hit.end), hit.kind);
        }
      }
    }

    // Also register any PII values present in quarantined raw records so KnownValues & shortPiiValues catch them in reasons/diffs
    for (const q of dryRun.quarantineEntries) {
      try {
        const parsedRaw = JSON.parse(q.rawRecordJson) as Record<string, unknown>;
        for (const [col, val] of Object.entries(parsedRaw)) {
          if (val === null || val === undefined || col === "_row_id") continue;
          const text = String(val);
          if (shortPiiSourceCols.has(col) || detectedSensitive.has(col)) {
            addShortPiiValue(shortPiiSet, text);
          }
          for (const hit of columnRules(text, col)) {
            known.add(text.slice(hit.start, hit.end), hit.kind);
          }
          for (const hit of valueRules(text, col)) {
            known.add(text.slice(hit.start, hit.end), hit.kind);
          }
        }
      } catch {
        // Ignore non-JSON raw record
      }
    }

    // Build indexed short-PII matcher once across all tracked sensitive values (no row cap)
    const shortPiiValues = createShortPiiMatcher(shortPiiSet);

    // Resolve enforced feature-preserving column transforms (`pseudonymize` / `mask_partial`).
    // Explicit `--sensitive-cols`, narrative free-text columns, dropped columns, non-enforced stages
    // (draft/backtested/canary), and unsupported kinds for `mask_partial` ALWAYS stay excluded fail-closed.
    const extraSensitiveSet = new Set(extraSensitiveColumns);
    const droppedColCandidateSet = new Set(
      dryRun.droppedColumns.filter((name) => name !== profile.primaryKey),
    );
    const transformedSensitiveCols: TransformedSensitiveColumnMeta[] = [];
    let activePseudonymKey: Buffer | undefined;
    let activeKeyScope: "ephemeral" | "external_key" | undefined;
    let activeKeyFingerprint: string | undefined;

    for (const colName of colNames) {
      if (colName === "_row_id") continue;
      if (extraSensitiveSet.has(colName)) continue;
      if (droppedColCandidateSet.has(colName)) continue;
      if (freeTextColumn.test(colName)) continue;

      const policy = policyOverlays.columnPrivacy[colName];
      if (!policy || policy.stage !== "enforced") continue;
      if (policy.decision !== "pseudonymize" && policy.decision !== "mask_partial") continue;

      let kind: PiiKind | undefined =
        columnKind(colName) ?? shortPiiDiscovered.get(colName);
      if (!kind) {
        const qCol = quoteIdent(colName);
        const sampleReader = await conn.runAndReadAll(
          `SELECT CAST(${qCol} AS VARCHAR) AS v FROM raw_immutable_snapshot ` +
            `WHERE ${qCol} IS NOT NULL AND TRIM(CAST(${qCol} AS VARCHAR)) <> '' LIMIT 50;`,
        );
        const sampleVals = (sampleReader.getRowsJson() as unknown[][])
          .map((r) => (r[0] === null || r[0] === undefined ? "" : String(r[0])))
          .filter(Boolean);
        sampleReader.closeSync();
        kind = inferStructuredPiiKindFromValues(sampleVals);
      }
      if (!kind && policy.decision === "pseudonymize") {
        kind = "ACCOUNT";
      }
      if (!kind) continue;

      if (policy.decision === "mask_partial" && !isMaskPartialKind(kind)) {
        detectedSensitive.add(colName);
        continue;
      }

      if (policy.decision === "pseudonymize") {
        if (!activePseudonymKey) {
          if (externalPseudonymKey) {
            activePseudonymKey = externalPseudonymKey;
            activeKeyScope = "external_key";
            activeKeyFingerprint = computePseudonymKeyFingerprint(externalPseudonymKey);
          } else {
            ephemeralPseudonymKey = randomBytes(32);
            activePseudonymKey = ephemeralPseudonymKey;
            activeKeyScope = "ephemeral";
          }
        }
        transformedSensitiveCols.push({
          column: colName,
          decision: "pseudonymize",
          kind,
          key_scope: activeKeyScope,
          ...(activeKeyFingerprint ? { key_fingerprint: activeKeyFingerprint } : {}),
        });
      } else {
        transformedSensitiveCols.push({
          column: colName,
          decision: "mask_partial",
          kind,
        });
      }
    }

    const transformedColSet = new Set(transformedSensitiveCols.map((c) => c.column));
    const transformedLowerSet = new Set(transformedSensitiveCols.map((c) => c.column.toLowerCase()));

    // Finalize physical column exclusions after resolving enforced transforms
    const excludedSensitiveCols = colNames.filter(
      (name) => detectedSensitive.has(name) && !transformedColSet.has(name),
    );
    const allSensitiveColSet = new Set([...excludedSensitiveCols, ...transformedColSet]);
    const excludedLowerSet = new Set(excludedSensitiveCols.map((c) => c.toLowerCase()));
    const allowedExposedCols = colNames.filter((name) => {
      if (
        name === "_row_id" ||
        excludedLowerSet.has(name.toLowerCase()) ||
        transformedLowerSet.has(name.toLowerCase())
      ) {
        return false;
      }
      const policy = policyOverlays.columnPrivacy[name];
      return policy?.decision === "allow_expose" && policy.stage === "enforced";
    });
    const droppedRedundantCols = colNames.filter(
      (name) =>
        dryRun.droppedColumns.includes(name) &&
        name !== profile.primaryKey &&
        !excludedSensitiveCols.includes(name) &&
        !transformedColSet.has(name),
    );
    const allExcludedColumns = ["_source_sha256", ...excludedSensitiveCols, ...droppedRedundantCols];
    const allExcludedLowerSet = new Set(allExcludedColumns.map((c) => c.toLowerCase()));
    const autoFreeTextCols = [
      ...detectAutoFreeTextColumns(profile, {
        allowedExposedColumns: [...allowedExposedCols, ...transformedColSet],
      }),
    ].filter(
      (c) =>
        !allExcludedLowerSet.has(c.toLowerCase()) &&
        !transformedLowerSet.has(c.toLowerCase()),
    );

    // 2. Create & populate `quarantine_conflicts` + PII-safe `quarantine_summary_view`
    await conn.run(`
      CREATE TABLE quarantine_conflicts (
        _row_id BIGINT NOT NULL,
        primary_key_value VARCHAR NOT NULL,
        finding_id VARCHAR NOT NULL,
        conflict_kind VARCHAR NOT NULL,
        quarantine_reason VARCHAR NOT NULL,
        quarantined_at TIMESTAMP NOT NULL,
        raw_record_json VARCHAR NOT NULL
      );
    `);

    let qTuples: string[] = [];
    const flushQuarantineBatch = async (): Promise<void> => {
      if (qTuples.length === 0) return;
      await conn.run(`INSERT INTO quarantine_conflicts VALUES ${qTuples.join(", ")};`);
      qTuples = [];
    };

    for (const q of dryRun.quarantineEntries) {
      const safePkVal = allSensitiveColSet.has(profile.primaryKey)
        ? String(q.rowId)
        : redactAuditText(q.primaryKeyValue, profile.primaryKey, known, shortPiiValues);
      const safeReason = redactAuditText(q.reason, "", known, shortPiiValues);
      qTuples.push(
        `(${q.rowId}, ${sqlStringLiteral(safePkVal)}, ${sqlStringLiteral(q.findingId)}, ` +
          `${sqlStringLiteral(q.conflictKind)}, ${sqlStringLiteral(safeReason)}, ` +
          `CAST(${sqlStringLiteral(verifiedAt)} AS TIMESTAMP), ${sqlStringLiteral(q.rawRecordJson)})`,
      );
      if (qTuples.length >= 200) {
        await flushQuarantineBatch();
      }
    }
    await flushQuarantineBatch();

    await conn.run(`
      CREATE VIEW quarantine_summary_view AS
      SELECT
        _row_id,
        primary_key_value,
        finding_id,
        conflict_kind,
        quarantine_reason,
        quarantined_at
      FROM quarantine_conflicts;
    `);

    // 3. Materialize `_repaired_stage_table` and DuckDB native `SELECT * EXCLUDE (...)` `clean_verified_view`
    const repairedProjections = compileRepairedColumnProjections(profile, approvedOps);
    const stageSelectList = [
      "_row_id",
      "_source_sha256",
      ...repairedProjections.map(
        (p) => `${p.sqlExpr} AS ${quoteIdent(p.columnName)}`,
      ),
    ].join(",\n  ");

    await conn.run(`
      CREATE TABLE _repaired_stage_table AS
      SELECT
        ${stageSelectList}
      FROM raw_immutable_snapshot;
    `);

    // 3a. Materialize enforced feature-preserving column transforms inside `_repaired_stage_table`
    // (`raw_immutable_snapshot` stays 100% immutable raw backup, and `cleanViewSql` stays free of keys).
    if (transformedSensitiveCols.length > 0) {
      const colTransformers = transformedSensitiveCols.map((entry) => {
        if (entry.decision === "pseudonymize") {
          if (!activePseudonymKey) {
            throw new ContractError("OUTBOUND_BLOCKED", "Missing pseudonym key during compilation");
          }
          return {
            entry,
            transform: createColumnPseudonymizer(entry.kind, activePseudonymKey),
          };
        }
        const maskKind = entry.kind;
        if (!isMaskPartialKind(maskKind)) {
          throw new ContractError(
            "OUTBOUND_BLOCKED",
            `mask_partial does not support PII kind '${maskKind}' on column '${entry.column}'`,
          );
        }
        return {
          entry,
          transform: (raw: string | null | undefined) => maskPartialValue(raw, maskKind),
        };
      });

      const tColSelect = transformedSensitiveCols.map((c) => quoteIdent(c.column)).join(", ");
      const setClause = colTransformers
        .map(({ entry }, idx) => `${quoteIdent(entry.column)} = CAST(v.c${idx} AS VARCHAR)`)
        .join(", ");
      const vColDefs = ["_row_id", ...colTransformers.map((_, idx) => `c${idx}`)].join(", ");

      let lastRowId: bigint | undefined;
      for (;;) {
        const whereClause =
          lastRowId === undefined ? "" : `WHERE _row_id > ${lastRowId.toString()} `;
        const pageReader = await conn.runAndReadAll(
          `SELECT _row_id, ${tColSelect} FROM _repaired_stage_table ` +
            `${whereClause}ORDER BY _row_id ASC LIMIT 5000;`,
        );
        const pageRows = pageReader.getRowsJson() as unknown[][];
        pageReader.closeSync();
        if (pageRows.length === 0) break;

        let updateTuples: string[] = [];
        const flushUpdateBatch = async (): Promise<void> => {
          if (updateTuples.length === 0) return;
          await conn.run(
            `UPDATE _repaired_stage_table SET ${setClause} ` +
              `FROM (VALUES ${updateTuples.join(", ")}) AS v(${vColDefs}) ` +
              `WHERE _repaired_stage_table._row_id = CAST(v._row_id AS BIGINT);`,
          );
          updateTuples = [];
        };

        for (const rowArr of pageRows) {
          const rowId = BigInt(String(rowArr[0]));
          lastRowId = rowId;
          const nextLiterals: string[] = [];
          for (let idx = 0; idx < colTransformers.length; idx += 1) {
            const rawCell = rowArr[idx + 1];
            const rawStr = rawCell === null || rawCell === undefined ? null : String(rawCell);
            const { entry, transform } = colTransformers[idx];
            const nextVal = transform(rawStr);
            if (
              nextVal !== null &&
              nextVal !== "" &&
              !isValidTransformedValue(nextVal, entry.decision, entry.kind)
            ) {
              throw new ContractError(
                "OUTBOUND_BLOCKED",
                `Transformed cell in column '${entry.column}' failed output grammar check`,
              );
            }
            nextLiterals.push(duckCellLiteral(nextVal));
          }
          updateTuples.push(`(${rowId.toString()}, ${nextLiterals.join(", ")})`);
          if (updateTuples.length >= 250) {
            await flushUpdateBatch();
          }
        }
        await flushUpdateBatch();
        if (pageRows.length < 5000) break;
      }
    }

    await conn.run("CREATE TABLE _deduplicated_rows (_row_id BIGINT PRIMARY KEY);");
    for (let i = 0; i < dryRun.deduplicatedRowIds.length; i += 500) {
      await conn.run(`INSERT INTO _deduplicated_rows VALUES ${dryRun.deduplicatedRowIds.slice(i, i + 500).map((id) => `(${id})`).join(", ")}`);
    }

    const excludeClause =
      allExcludedColumns.length > 0
        ? ` EXCLUDE (${allExcludedColumns.map(quoteIdent).join(", ")})`
        : "";

    const cleanViewDdl =
      `CREATE VIEW clean_verified_view AS\n` +
      `SELECT *${excludeClause}\n` +
      `FROM _repaired_stage_table\n` +
      `WHERE _row_id NOT IN (SELECT DISTINCT _row_id FROM quarantine_conflicts)\n` +
      `AND _row_id NOT IN (SELECT _row_id FROM _deduplicated_rows);`;

    await conn.run(cleanViewDdl);

    // Verify clean row count directly from DuckDB view
    const countReader = await conn.runAndReadAll(
      "SELECT COUNT(*) AS cnt FROM clean_verified_view;",
    );
    const cleanRowCount = Number(
      (countReader.getRowObjectsJson()[0] as { cnt?: unknown } | undefined)?.cnt ?? 0,
    );
    if (cleanRowCount !== dryRun.cleanRowCount) {
      throw new ContractError(
        "CONSERVATION_VIOLATED",
        `DuckDB clean_verified_view count mismatch: expected ${dryRun.cleanRowCount}, got ${cleanRowCount}`,
      );
    }

    // 3b. Compute authoritative content hashes and normalized DuckDB view definitions.
    const rawContent = await computeDuckTableContent(conn, "raw_immutable_snapshot");
    const cleanContent = await computeDuckTableContent(conn, "clean_verified_view");
    const quarantineContent = await computeDuckTableContent(conn, "quarantine_conflicts");
    if (rawContent.rowCount !== profile.rowCount) {
      throw new ContractError(
        "CONSERVATION_VIOLATED",
        `raw_immutable_snapshot row count ${rawContent.rowCount} != profile ${profile.rowCount}`,
      );
    }
    if (cleanContent.rowCount !== cleanRowCount) {
      throw new ContractError(
        "CONSERVATION_VIOLATED",
        `clean_verified_view row count ${cleanContent.rowCount} != measured ${cleanRowCount}`,
      );
    }
    if (quarantineContent.rowCount !== dryRun.quarantinedRowCount) {
      throw new ContractError(
        "CONSERVATION_VIOLATED",
        `quarantine_conflicts row count ${quarantineContent.rowCount} != expected ${dryRun.quarantinedRowCount}`,
      );
    }
    const contentHashes: GateContentHashes = {
      raw_immutable_snapshot: rawContent.hash,
      clean_verified_view: cleanContent.hash,
      quarantine_conflicts: quarantineContent.hash,
    };
    const tableRowCounts: GateTableRowCounts = {
      raw_immutable_snapshot: rawContent.rowCount,
      clean_verified_view: cleanContent.rowCount,
      quarantine_conflicts: quarantineContent.rowCount,
    };

    const viewTypeReader = await conn.runAndReadAll(
      "SELECT table_type FROM information_schema.tables " +
        "WHERE table_schema = 'main' AND table_name = 'clean_verified_view' LIMIT 1;",
    );
    const viewType = String(
      (viewTypeReader.getRowObjectsJson()[0] as { table_type?: unknown } | undefined)
        ?.table_type ?? "",
    );
    if (viewType !== "VIEW") {
      throw new ContractError(
        "CONSERVATION_VIOLATED",
        "clean_verified_view must be a DuckDB VIEW",
      );
    }
    const viewSqlReader = await conn.runAndReadAll(
      "SELECT sql FROM duckdb_views() " +
        "WHERE schema_name = 'main' AND view_name = 'clean_verified_view' LIMIT 1;",
    );
    const cleanViewSqlRaw = String(
      (viewSqlReader.getRowObjectsJson()[0] as { sql?: unknown } | undefined)?.sql ?? "",
    );
    if (!cleanViewSqlRaw) {
      throw new ContractError(
        "CONSERVATION_VIOLATED",
        "Unable to resolve clean_verified_view from duckdb_views()",
      );
    }
    const cleanViewSql = normalizeViewSql(cleanViewSqlRaw);

    const qViewTypeReader = await conn.runAndReadAll(
      "SELECT table_type FROM information_schema.tables " +
        "WHERE table_schema = 'main' AND table_name = 'quarantine_summary_view' LIMIT 1;",
    );
    const qViewType = String(
      (qViewTypeReader.getRowObjectsJson()[0] as { table_type?: unknown } | undefined)
        ?.table_type ?? "",
    );
    if (qViewType !== "VIEW") {
      throw new ContractError(
        "CONSERVATION_VIOLATED",
        "quarantine_summary_view must be a DuckDB VIEW",
      );
    }
    const qViewSqlReader = await conn.runAndReadAll(
      "SELECT sql FROM duckdb_views() " +
        "WHERE schema_name = 'main' AND view_name = 'quarantine_summary_view' LIMIT 1;",
    );
    const quarantineSummaryViewSqlRaw = String(
      (qViewSqlReader.getRowObjectsJson()[0] as { sql?: unknown } | undefined)?.sql ?? "",
    );
    if (!quarantineSummaryViewSqlRaw) {
      throw new ContractError(
        "CONSERVATION_VIOLATED",
        "Unable to resolve quarantine_summary_view from duckdb_views()",
      );
    }
    const quarantineSummaryViewSql = normalizeViewSql(quarantineSummaryViewSqlRaw);

    const expectedColumns = {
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
      raw_immutable_snapshot: ["_row_id", "_source_sha256", ...colNames],
      quarantine_conflicts: [
        "_row_id",
        "primary_key_value",
        "finding_id",
        "conflict_kind",
        "quarantine_reason",
        "quarantined_at",
        "raw_record_json",
      ],
      _repaired_stage_table: ["_row_id", "_source_sha256", ...colNames],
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

    const humanReviewedCases = cases.filter((c) => c.actor === "human-operator").length;
    const makerChecker: GateMakerCheckerMeta = {
      maker: "dataclinic-gate-compiler",
      checker:
        params.checkerName ??
        (humanReviewedCases > 0 ? "human-operator" : "deterministic-auto"),
      human_reviewed_cases: humanReviewedCases,
    };

    // 4. Create & populate `audit_lineage_log` with a SHA-256 hash chain
    await conn.run(`
      CREATE TABLE audit_lineage_log (
        seq_id BIGINT PRIMARY KEY,
        seq BIGINT NOT NULL,
        occurred_at TIMESTAMP NOT NULL,
        occurred_at_iso VARCHAR NOT NULL,
        stage VARCHAR NOT NULL,
        actor VARCHAR NOT NULL,
        source_sha256 VARCHAR NOT NULL,
        action_op VARCHAR NOT NULL,
        affected_rows BIGINT NOT NULL,
        detail_json VARCHAR NOT NULL,
        prev_hash VARCHAR NOT NULL,
        entry_hash VARCHAR NOT NULL,
        rules_sha256 VARCHAR NOT NULL
      );
    `);

    const logs: AuditLogEntry[] = [
      {
        occurredAt: verifiedAt,
        stage: "PROFILE",
        actor: "deterministic-profiler",
        actionOp: "SnapshotProfileAndHealthIndex",
        affectedRows: profile.rowCount,
        detail: {
          encoding: profile.detectedEncoding ?? "utf-8",
          malformedRows: profile.malformedRowCount,
          dataHealthIndex: healthIndex.data_health_index,
          grade: healthIndex.grade,
        },
      },
      {
        occurredAt: verifiedAt,
        stage: "REDACTION_GATE",
        actor: "redaction-gate",
        actionOp: "ClassifySensitiveColumns",
        affectedRows: profile.rowCount,
        detail: {
          privacyMode,
          excludedSensitiveColumns: excludedSensitiveCols,
          ...(transformedSensitiveCols.length > 0
            ? { transformedSensitiveColumns: transformedSensitiveCols }
            : {}),
          ...(outboundPayloadHash ? { outboundPayloadSha256: outboundPayloadHash } : {}),
        },
      },
    ];

    const sanitizedOpPreviews = dryRun.opPreviews.map((preview) => {
      const parentCase = cases.find((c) => c.findingId === preview.op.findingId);
      const sanitized = sanitizeAuditOpAndDiffs(
        preview.op,
        preview.cellDiffSamples,
        allSensitiveColSet,
        profile.primaryKey,
        known,
        shortPiiValues,
      );
      logs.push({
        occurredAt: parentCase?.updatedAt ?? verifiedAt,
        stage: preview.op.op === "QuarantineRows" ? "QUARANTINE" : "HITL_DECISION",
        actor: parentCase?.actor ?? "deterministic-auto",
        actionOp: preview.op.op,
        affectedRows: preview.affectedRows,
        detail: {
          caseId: parentCase?.caseId ?? null,
          findingId: preview.op.findingId,
          selectedOption: parentCase?.selectedOptionKey ?? null,
          op: sanitized.op,
          sampleDiffs: sanitized.sampleDiffs,
        },
      });
      return {
        ...preview,
        op: sanitized.op,
        cellDiffSamples: sanitized.sampleDiffs,
      };
    });

    const sanitizedDryRun: RepairDryRunResult = {
      ...dryRun,
      opPreviews: sanitizedOpPreviews,
    };

    logs.push({
      occurredAt: verifiedAt,
      stage: "COMPILE_VIEW",
      actor: "duckdb-gate-compiler",
      actionOp: "CreateCleanVerifiedView",
      affectedRows: cleanRowCount,
      detail: {
        gateVersion: GATE_VERSION,
        verifiedAt,
        sourceFile: path.basename(profile.sourcePath),
        sourceSha256: profile.sourceHash,
        primaryKey: profile.primaryKey,
        dataHealthIndex: healthIndex.data_health_index,
        healthGrade: healthIndex.grade,
        malformedSyntaxRows: profile.malformedRowCount,
        readOnlyEnforced: true,
        maxRowsCap: DEFAULT_MAX_MCP_ROWS,
        estimatedRawCsvTokens,
        rulesSha256,
        ...(outboundPayloadHash ? { outboundPayloadSha256: outboundPayloadHash } : {}),
        rawRowCount: profile.rowCount,
        cleanRowCount,
        quarantinedRowCount: dryRun.quarantinedRowCount,
        deduplicatedRows,
        excludedSensitiveColumns: excludedSensitiveCols,
        ...(transformedSensitiveCols.length > 0
          ? { transformedSensitiveColumns: transformedSensitiveCols }
          : {}),
        droppedRedundantColumns: droppedRedundantCols,
        appliedRepairOps: approvedOps.length,
        privacyMode,
        makerChecker,
        cleanViewDdl,
        cleanViewSql,
        quarantineSummaryViewSql,
        expectedColumns,
        contentHashes,
        tableRowCounts,
      },
    });

    let previousHash = GATE_CHAIN_GENESIS;
    let chainHeadHash = GATE_CHAIN_GENESIS;
    const chainedLogs = logs.map((entry, index) => {
      const seq = index + 1;
      const detailJson = JSON.stringify(entry.detail);
      const entryHash = computeGateEntryHash({
        seq,
        occurredAtIso: entry.occurredAt,
        stage: entry.stage,
        actor: entry.actor,
        sourceSha256: profile.sourceHash,
        actionOp: entry.actionOp,
        affectedRows: entry.affectedRows,
        detailJson,
        prevHash: previousHash,
        rulesSha256,
      });
      const link = { entry, seq, detailJson, prevHash: previousHash, entryHash };
      previousHash = entryHash;
      chainHeadHash = entryHash;
      return link;
    });

    for (const link of chainedLogs) {
      const { entry, seq, detailJson, prevHash, entryHash } = link;
      await conn.run(
        `INSERT INTO audit_lineage_log (` +
          `seq_id, seq, occurred_at, occurred_at_iso, stage, actor, source_sha256, ` +
          `action_op, affected_rows, detail_json, prev_hash, entry_hash, rules_sha256` +
          `) VALUES (` +
          `${seq}, ${seq}, CAST(${sqlStringLiteral(entry.occurredAt)} AS TIMESTAMP), ` +
          `${sqlStringLiteral(entry.occurredAt)}, ` +
          `${sqlStringLiteral(entry.stage)}, ${sqlStringLiteral(entry.actor)}, ` +
          `${sqlStringLiteral(profile.sourceHash)}, ${sqlStringLiteral(entry.actionOp)}, ` +
          `${entry.affectedRows}, ${sqlStringLiteral(detailJson)}, ` +
          `${sqlStringLiteral(prevHash)}, ${sqlStringLiteral(entryHash)}, ` +
          `${sqlStringLiteral(rulesSha256)}` +
          `);`,
      );
    }

    const pendingCases = cases.filter((c) => c.status === "pending_review");
    const pendingPkConflictFindings = pendingCases
      .filter((c) => c.findingId.startsWith("nonai-dup-pk-"))
      .map((c) => c.findingId);

    const meta: DataGateMeta & GateChainMeta = {
      gate_version: GATE_VERSION,
      source_sha256: profile.sourceHash,
      source_file: path.basename(profile.sourcePath),
      primary_key: profile.primaryKey,
      data_health_index: healthIndex.data_health_index,
      health_grade: healthIndex.grade,
      raw_row_count: profile.rowCount,
      clean_row_count: cleanRowCount,
      quarantined_conflict_rows: dryRun.quarantinedRowCount,
      malformed_syntax_rows: profile.malformedRowCount,
      excluded_sensitive_columns: excludedSensitiveCols,
      ...(transformedSensitiveCols.length > 0
        ? { transformed_sensitive_columns: transformedSensitiveCols }
        : {}),
      ...(allowedExposedCols.length > 0 ? { allowed_exposed_columns: allowedExposedCols } : {}),
      ...(autoFreeTextCols.length > 0 ? { auto_free_text_columns: autoFreeTextCols } : {}),
      dropped_redundant_columns: droppedRedundantCols,
      applied_repair_ops: approvedOps.length,
      ...(pendingCases.length > 0 ? { pending_review_case_count: pendingCases.length } : {}),
      ...(pendingPkConflictFindings.length > 0
        ? { pending_pk_conflict_findings: pendingPkConflictFindings }
        : {}),
      privacy_mode: privacyMode,
      read_only_enforced: true,
      max_rows_cap: DEFAULT_MAX_MCP_ROWS,
      verified_at: verifiedAt,
      chain_head_hash: chainHeadHash,
      rules_sha256: rulesSha256,
      deduplicated_rows: deduplicatedRows,
      audit_entry_count: logs.length,
      content_hashes: contentHashes,
      table_row_counts: tableRowCounts,
      clean_view_sql: cleanViewSql,
      maker_checker: makerChecker,
      ...(outboundPayloadHash ? { outbound_payload_sha256: outboundPayloadHash } : {}),
    };

    // Embed self-contained metadata so `dataclinic mcp --db verified_gate.duckdb` works standalone
    await conn.run(`
      CREATE TABLE _gate_metadata (
        meta_json VARCHAR NOT NULL,
        clean_view_ddl VARCHAR NOT NULL,
        estimated_raw_csv_tokens BIGINT NOT NULL,
        chain_head_hash VARCHAR NOT NULL,
        rules_sha256 VARCHAR NOT NULL,
        deduplicated_rows BIGINT NOT NULL
      );
    `);
    await conn.run(
      `INSERT INTO _gate_metadata VALUES (` +
        `${sqlStringLiteral(JSON.stringify(meta))}, ` +
        `${sqlStringLiteral(cleanViewDdl)}, ` +
        `${estimatedRawCsvTokens}, ` +
        `${sqlStringLiteral(chainHeadHash)}, ` +
        `${sqlStringLiteral(rulesSha256)}, ` +
        `${deduplicatedRows}` +
        `);`,
    );

    await conn.run("COMMIT;");
    await conn.run("CHECKPOINT;");

    // Close handles cleanly before transactionally publishing all 3 gate artifacts
    // (verified_gate.duckdb, clinic.semantic.yaml, gate_receipt.json) with backup + rollback on any failure.
    closeHandles();
    fs.rmSync(`${tmpDuckPath}.wal`, { force: true });

    const receipt = buildGateReceipt({
      gateVersion: GATE_VERSION,
      verifiedAt,
      sourceFile: path.basename(profile.sourcePath),
      sourceSha256: profile.sourceHash,
      rulesSha256,
      outboundPayloadSha256: outboundPayloadHash,
      chainHeadHash,
      auditEntryCount: logs.length,
      rawRows: profile.rowCount,
      cleanRows: cleanRowCount,
      quarantinedRows: dryRun.quarantinedRowCount,
      deduplicatedRows,
      excludedSensitiveColumns: excludedSensitiveCols,
      ...(transformedSensitiveCols.length > 0
        ? { transformedSensitiveColumns: transformedSensitiveCols }
        : {}),
      droppedRedundantColumns: droppedRedundantCols,
      appliedRepairOps: approvedOps.length,
      privacyMode,
      humanReviewedCases,
      maker: makerChecker.maker,
      checker: makerChecker.checker,
    });

    const targetReceiptPath = path.resolve(params.receiptPath ?? defaultReceiptPath(absDuckPath));
    fs.mkdirSync(path.dirname(targetReceiptPath), { recursive: true });
    const publishNonce = `${process.pid}.${randomUUID()}`;
    const tmpReceiptPath = `${targetReceiptPath}.${publishNonce}.tmp`;
    const bakDuckPath = `${absDuckPath}.${publishNonce}.bak`;
    const bakSemanticPath = `${preparedSemantic.file}.${publishNonce}.bak`;
    const bakReceiptPath = `${targetReceiptPath}.${publishNonce}.bak`;

    // Stage receipt JSON to temp file and fsync before moving any live artifact
    const receiptFd = fs.openSync(tmpReceiptPath, "wx", 0o600);
    try {
      fs.writeFileSync(receiptFd, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
      fs.fsyncSync(receiptFd);
    } finally {
      fs.closeSync(receiptFd);
    }

    let movedDuckBak = false;
    let movedSemanticBak = false;
    let movedReceiptBak = false;
    let placedDuck = false;
    let placedSemantic = false;
    let placedReceipt = false;

    try {
      // Phase 1: Back up any pre-existing live artifacts
      if (fs.existsSync(absDuckPath)) {
        fs.renameSync(absDuckPath, bakDuckPath);
        movedDuckBak = true;
      }
      if (fs.existsSync(preparedSemantic.file)) {
        fs.renameSync(preparedSemantic.file, bakSemanticPath);
        movedSemanticBak = true;
      }
      if (fs.existsSync(targetReceiptPath)) {
        if (fs.statSync(targetReceiptPath).isDirectory()) {
          throw new Error(`EISDIR: receipt path is a directory: ${targetReceiptPath}`);
        }
        fs.renameSync(targetReceiptPath, bakReceiptPath);
        movedReceiptBak = true;
      }

      // Phase 2: Publish all three staged artifacts
      fs.renameSync(tmpDuckPath, absDuckPath);
      placedDuck = true;
      fs.rmSync(`${absDuckPath}.wal`, { force: true });

      if (!preparedSemantic.shouldDelete && preparedSemantic.tmpFile) {
        fs.renameSync(preparedSemantic.tmpFile, preparedSemantic.file);
        placedSemantic = true;
      }

      fs.renameSync(tmpReceiptPath, targetReceiptPath);
      placedReceipt = true;
      committed = true;
    } catch (publishErr) {
      // Transactional rollback: undo any placed artifacts and restore all backups cleanly
      const restoreFile = (placed: boolean, target: string, hadBak: boolean, bak: string): void => {
        try {
          if (placed && fs.existsSync(target)) {
            fs.rmSync(target, { force: true });
          }
          if (hadBak && fs.existsSync(bak)) {
            fs.renameSync(bak, target);
          }
        } catch {
          // Best-effort rollback for remaining files
        }
      };
      restoreFile(placedReceipt, targetReceiptPath, movedReceiptBak, bakReceiptPath);
      restoreFile(placedSemantic, preparedSemantic.file, movedSemanticBak, bakSemanticPath);
      restoreFile(placedDuck, absDuckPath, movedDuckBak, bakDuckPath);
      fs.rmSync(tmpReceiptPath, { force: true });
      throw publishErr;
    }

    // Phase 3: Best-effort backup cleanup OUTSIDE rollback catch so a post-commit unlink error
    // can never trigger rollback of the newly committed DuckDB container.
    for (const [moved, bakPath] of [
      [movedDuckBak, bakDuckPath],
      [movedSemanticBak, bakSemanticPath],
      [movedReceiptBak, bakReceiptPath],
    ] as const) {
      if (!moved) continue;
      try {
        fs.rmSync(bakPath, { force: true });
      } catch {
        // Best-effort post-commit cleanup
      }
    }

    const receiptPath = targetReceiptPath;

    return {
      duckdbPath: absDuckPath,
      meta,
      dryRun: sanitizedDryRun,
      cleanViewDdl,
      estimatedRawCsvTokens,
      receipt,
      receiptPath,
      chainHeadHash,
      rulesSha256,
      deduplicatedRows,
    };
  } catch (err) {
    if (!handlesClosed) {
      try {
        await conn.run("ROLLBACK;");
      } catch {
        // Ignore rollback failure
      }
    }
    throw err;
  } finally {
    ephemeralPseudonymKey?.fill(0);
    externalPseudonymKey?.fill(0);
    closeHandles();
    cleanupTmpFiles();
  }
}
