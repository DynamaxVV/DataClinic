import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { ContractError } from "../contracts/envelope.js";
import { HEALTH_INDEX_COMPLIANCE_NOTICE, computeDataHealthIndex } from "../health-index.js";
import {
  PLACEHOLDER_EXACT_RE,
  PrivacyChain,
  columnKind,
  columnRules,
  detectAutoFreeTextColumnsFromRows,
  detectValueDrivenShortPiiColumns,
  freeTextColumn,
  isMaskedValue,
  isPrivacySentinel,
  isValidTransformedValue,
  pseudonymWithDigest,
  valueRules,
  type LocalNerBackend,
} from "../privacy/index.js";
import { detectSensitiveColumns } from "../redaction.js";
import { redactRowsForDisplay, redactStringValue } from "../replay/builder.js";
import { RuleStore } from "../rules/store.js";
import { verifyGate } from "../verify/verifier.js";
import type {
  DataGateMeta,
  DiagnosticReport,
  TableProfile,
  TransformedSensitiveColumnMeta,
} from "../types.js";
import { buildXlsxBuffer, escapeFormulaCell, type XlsxSheetInput } from "./xlsx-writer.js";

export type DeliveryExportFormat = "xlsx" | "csv" | "both";

/**
 * Deduplicate colliding display headers before emitting CSV / XLSX Sheet 1 while avoiding
 * both already-emitted headers and reserved later headers (e.g. `["A", "A", "A_2"] -> ["A", "A_3", "A_2"]`).
 */
export function deduplicateDisplayHeaders(headers: readonly string[]): string[] {
  const normalized = headers.map((h) => (h.trim().length > 0 ? h : "unnamed_col"));
  const reserved = new Set<string>(normalized);
  const used = new Set<string>();
  return normalized.map((base) => {
    if (!used.has(base)) {
      used.add(base);
      return base;
    }
    let suffix = 2;
    let candidate = `${base}_${suffix}`;
    while (used.has(candidate) || reserved.has(candidate)) {
      suffix += 1;
      candidate = `${base}_${suffix}`;
    }
    used.add(candidate);
    return candidate;
  });
}

export interface DeliveryPackOptions {
  /** Compiled gate run directory containing `verified_gate.duckdb`. */
  runDir: string;
  /** Output format(s): `xlsx`, `csv`, or `both` (default `both`). */
  format?: DeliveryExportFormat;
  /** Output directory or explicit file path (when format is `xlsx` or `csv`). */
  out?: string;
  /** Allow overwriting an existing regular file at an explicit `--out` file path (default false). */
  overwrite?: boolean;
  /** Escape leading formula triggers (=, +, -, @) in string cells (default true). */
  escapeFormulas?: boolean;
  /** Optional 32+ byte ephemeral key for deterministic HMAC pseudonyms during redaction. */
  pseudonymKey?: Buffer;
  /** Optional local NER backend for free-text quarantine redaction. */
  nerBackend?: LocalNerBackend;
  /** Internal opt-out for minimal unit fixtures without full audit chains (default false). */
  skipVerify?: boolean;
}

export interface DeliveryPackResult {
  runDir: string;
  outDir: string;
  xlsxPath?: string;
  csvPath?: string;
  cleanRowCount: number;
  quarantinedRowCount: number;
  deduplicatedRowCount: number;
  excludedSensitiveColumns: string[];
  transformedSensitiveColumns?: TransformedSensitiveColumnMeta[];
  activeRulesCount: number;
  beforeHealthScore: number;
  beforeHealthGrade: string;
  afterHealthScore: number;
  afterHealthGrade: string;
  chainHeadHash: string;
  sourceSha256: string;
  freeTextNerApplied: boolean;
  freeTextNerStatus: string;
}

interface GateMetaRecord extends DataGateMeta {
  chain_head_hash?: string;
  rules_sha256?: string;
  deduplicated_rows?: number;
}

function atomicWriteBuffer(targetPath: string, data: Buffer | string, overwrite: boolean): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${randomUUID()}.tmp`;
  try {
    if (typeof data === "string") {
      fs.writeFileSync(tmp, data, { encoding: "utf8", flag: "wx", mode: 0o600 });
    } else {
      fs.writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
    }
    if (overwrite) {
      fs.renameSync(tmp, targetPath);
    } else {
      try {
        fs.linkSync(tmp, targetPath);
        fs.unlinkSync(tmp);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "EEXIST") {
          throw new Error(
            `Refusing to overwrite existing file '${targetPath}'. Pass --force (or overwrite: true) to allow overwriting.`,
          );
        }
        if (code === "EXDEV") {
          const stageTmp = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
          try {
            if (typeof data === "string") {
              fs.writeFileSync(stageTmp, data, { encoding: "utf8", flag: "wx", mode: 0o600 });
            } else {
              fs.writeFileSync(stageTmp, data, { flag: "wx", mode: 0o600 });
            }
            try {
              fs.linkSync(stageTmp, targetPath);
            } catch (linkErr) {
              if ((linkErr as NodeJS.ErrnoException)?.code === "EEXIST") {
                throw new Error(
                  `Refusing to overwrite existing file '${targetPath}'. Pass --force (or overwrite: true) to allow overwriting.`,
                );
              }
              throw linkErr;
            }
          } finally {
            if (fs.existsSync(stageTmp)) fs.unlinkSync(stageTmp);
          }
        } else {
          throw err;
        }
      }
    }
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
  }
}

function formatCsvField(raw: unknown, escapeFormulas: boolean): string {
  if (raw === null || raw === undefined) return "";
  const str = typeof raw === "string" && escapeFormulas ? escapeFormulaCell(raw) : String(raw);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

export function buildUtf8BomCsv(
  headers: readonly string[],
  rows: readonly (readonly unknown[])[],
  escapeFormulas = true,
): Buffer {
  const lines: string[] = [
    headers.map((h) => formatCsvField(h, escapeFormulas)).join(","),
    ...rows.map((row) =>
      headers.map((_, i) => formatCsvField(row[i], escapeFormulas)).join(","),
    ),
  ];
  return Buffer.from(`\uFEFF${lines.join("\r\n")}\r\n`, "utf8");
}

function setOwnProp(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function quoteDuckDbIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function resolveCanonicalTarget(filePath: string): string {
  const abs = path.resolve(filePath);
  if (fs.existsSync(abs)) {
    try {
      return fs.realpathSync(abs);
    } catch {
      return abs;
    }
  }
  const dir = path.dirname(abs);
  if (fs.existsSync(dir)) {
    try {
      return path.join(fs.realpathSync(dir), path.basename(abs));
    } catch {
      return abs;
    }
  }
  return abs;
}

interface ManifestCaseSummary {
  status: string;
  approvedOps: Array<{ op?: string }>;
}

function loadManifestCases(runDir: string): {
  hasManifest: boolean;
  casesByFinding: Map<string, ManifestCaseSummary>;
} {
  const manifestPath = path.join(runDir, "cases_manifest.json");
  const casesByFinding = new Map<string, ManifestCaseSummary>();
  if (!fs.existsSync(manifestPath)) {
    return { hasManifest: false, casesByFinding };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as unknown;
    const list = Array.isArray(raw)
      ? raw
      : raw && typeof raw === "object" && Array.isArray((raw as { cases?: unknown }).cases)
        ? (raw as { cases: unknown[] }).cases
        : [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const rec = item as {
        findingId?: unknown;
        status?: unknown;
        approvedOps?: unknown;
        uiHints?: { approvedOps?: unknown };
      };
      if (typeof rec.findingId !== "string" || typeof rec.status !== "string") continue;
      const rawOps = Array.isArray(rec.approvedOps)
        ? rec.approvedOps
        : Array.isArray(rec.uiHints?.approvedOps)
          ? rec.uiHints.approvedOps
          : [];
      const approvedOps = rawOps.filter(
        (o): o is { op?: string } => Boolean(o) && typeof o === "object",
      );
      casesByFinding.set(rec.findingId, { status: rec.status, approvedOps });
    }
    return { hasManifest: true, casesByFinding };
  } catch {
    return { hasManifest: false, casesByFinding };
  }
}

function clampHealthScore(value: number): number {
  return Math.max(0, Math.min(100, Number(value.toFixed(1))));
}

function healthGradeFromScore(score: number): "A" | "B" | "C" | "D" {
  if (score >= 90) return "A";
  if (score >= 75) return "B";
  if (score >= 60) return "C";
  return "D";
}

function resolveAfterHealth(
  runDir: string,
  meta: GateMetaRecord,
  report?: DiagnosticReport,
  quarantinedCountByFinding?: ReadonlyMap<string, number>,
): { score: number; grade: string } {
  if (!report) {
    return { score: meta.data_health_index, grade: meta.health_grade };
  }
  const droppedCols = new Set(meta.dropped_redundant_columns ?? []);
  const { hasManifest, casesByFinding } = loadManifestCases(runDir);
  const hasAnyQuarantine = Boolean(quarantinedCountByFinding && quarantinedCountByFinding.size > 0);

  // Without a manifest or any concrete structural/quarantine/dedup remediation evidence,
  // keep the conservative audited pre-governance score instead of inflating heuristically.
  const hasConcreteRemediation =
    hasManifest ||
    hasAnyQuarantine ||
    droppedCols.size > 0 ||
    (meta.deduplicated_rows ?? 0) > 0;
  if (!hasConcreteRemediation) {
    return { score: meta.data_health_index, grade: meta.health_grade };
  }

  const remediatedStatuses = new Set([
    "AUTO_APPROVED",
    "APPROVED",
    "QUARANTINED",
    "COMPILED",
    "approved_auto",
    "approved_human",
    "quarantined",
  ]);

  const remainingFindings = report.findings.filter((f) => {
    const quarantinedForFinding = quarantinedCountByFinding?.get(f.id) ?? 0;
    const mc = casesByFinding.get(f.id);
    const isMetricMix = f.id.startsWith("nonai-metric-mix-") || f.id.startsWith("rule-metric-mix-");

    if (mc && remediatedStatuses.has(mc.status)) {
      const ops = mc.approvedOps;
      const isQuarantineOnly =
        mc.status === "QUARANTINED" ||
        mc.status === "quarantined" ||
        (ops.length > 0 && ops.every((o) => o.op === "QuarantineRows"));
      if (isQuarantineOnly) {
        // Never mark a partial quarantine as 100% resolved.
        if (quarantinedForFinding >= f.affectedCount && f.affectedCount > 0) return false;
        return true;
      }
      if (ops.length > 0) return false;
      if (isMetricMix && (mc.status === "APPROVED" || mc.status === "approved_human")) return false;
    }

    if (quarantinedForFinding > 0 && quarantinedForFinding >= f.affectedCount && f.affectedCount > 0) {
      return false;
    }
    if (f.id === "nonai-exact-dup-rows" && (meta.deduplicated_rows ?? 0) > 0) return false;
    if (
      (f.id === "nonai-empty-or-unnamed-cols" ||
        f.id === "nonai-all-sentinel-empty-col" ||
        f.id === "nonai-exposed-cdc-cols") &&
      f.columns.length > 0 &&
      f.columns.every((c) => droppedCols.has(c))
    ) {
      return false;
    }
    return true;
  });

  if (remainingFindings.length === report.findings.length && droppedCols.size === 0) {
    return { score: meta.data_health_index, grade: meta.health_grade };
  }

  const postProfile = {
    ...report.profile,
    columns: report.profile.columns.filter((c) => !droppedCols.has(c.name)),
  };
  const postHealth = computeDataHealthIndex(postProfile, remainingFindings);

  // Preserve unclamped catalog metadata penalties directly from report.healthIndex.metadata_check.
  const metaCheck = report.healthIndex?.metadata_check;
  if (metaCheck?.catalog_matched) {
    const rowPenalty =
      metaCheck.declared_row_count !== undefined &&
      metaCheck.declared_row_count > 0 &&
      metaCheck.row_count_diff !== undefined &&
      Math.abs(metaCheck.row_count_diff) / metaCheck.declared_row_count > 0.05
        ? 15
        : 0;
    const nonUnnamedMismatches = (metaCheck.header_mismatches ?? []).filter(
      (m) => !m.startsWith("字典外溢空表头列:"),
    ).length;
    const headerPenalty = Math.min(30, nonUnnamedMismatches * 6);
    const stalePenalty = metaCheck.stale_warning ? 10 : 0;
    const catalogPenalty = rowPenalty + headerPenalty + stalePenalty;
    if (catalogPenalty > 0) {
      const adjustedMeta = clampHealthScore(
        postHealth.sub_metrics.metadata_alignment - catalogPenalty,
      );
      const composite = clampHealthScore(
        adjustedMeta * 0.2 +
          postHealth.sub_metrics.schema_completeness * 0.25 +
          postHealth.sub_metrics.format_consistency * 0.25 +
          postHealth.sub_metrics.topology_integrity * 0.3,
      );
      return {
        score: composite,
        grade: healthGradeFromScore(composite),
      };
    }
  }

  return {
    score: postHealth.data_health_index,
    grade: postHealth.grade,
  };
}

function countActiveRules(runDir: string, rulesPathHint?: string, includeCanary = false): number {
  const candidates = [rulesPathHint, runDir].filter((p): p is string => Boolean(p));
  for (const target of candidates) {
    try {
      const store = new RuleStore(target);
      if (fs.existsSync(store.rulesPath)) {
        return store.getActiveRules({ includeCanary }).length;
      }
    } catch {
      // Ignore unreadable or missing optional rules file
    }
  }
  return 0;
}

/**
 * Generate the domestic delivery pack from a compiled gate run directory:
 * - 3-sheet WPS/Excel `.xlsx`: `洁净数据_已脱敏`, `隔离冲突核查表`, `体检与守恒验收单`
 * - UTF-8-with-BOM `.csv` clean table for zero-mojibake domestic Excel/WPS opening
 */
export async function exportDeliveryPack(
  options: DeliveryPackOptions,
): Promise<DeliveryPackResult> {
  const runDir = path.resolve(options.runDir);
  const format: DeliveryExportFormat = options.format ?? "both";
  const escapeFormulas = options.escapeFormulas !== false;
  const duckdbPath = path.join(runDir, "verified_gate.duckdb");
  if (!fs.existsSync(duckdbPath)) {
    throw new Error(`Compiled gate database not found: ${duckdbPath}`);
  }
  if (options.skipVerify !== true) {
    const receiptPath = path.join(runDir, "gate_receipt.json");
    await verifyGate({
      duckdbPath,
      receiptPath: fs.existsSync(receiptPath) ? receiptPath : undefined,
    });
  }

  let outDir: string;
  let explicitXlsxPath: string | undefined;
  let explicitCsvPath: string | undefined;
  if (options.out) {
    const resolvedOut = path.resolve(options.out);
    if (format === "xlsx" && resolvedOut.toLowerCase().endsWith(".xlsx")) {
      explicitXlsxPath = resolvedOut;
      outDir = path.dirname(resolvedOut);
    } else if (format === "csv" && resolvedOut.toLowerCase().endsWith(".csv")) {
      explicitCsvPath = resolvedOut;
      outDir = path.dirname(resolvedOut);
    } else {
      outDir = resolvedOut;
    }
  } else {
    outDir = path.join(runDir, "delivery");
  }

  const reportPath = path.join(runDir, "report.json");
  const report = fs.existsSync(reportPath)
    ? (JSON.parse(fs.readFileSync(reportPath, "utf8")) as DiagnosticReport)
    : undefined;
  const summaryPath = path.join(runDir, "gate_summary.json");
  const summary = fs.existsSync(summaryPath)
    ? (JSON.parse(fs.readFileSync(summaryPath, "utf8")) as {
        rulesPath?: string;
        includeCanary?: boolean;
      })
    : undefined;

  const instance = await DuckDBInstance.create(duckdbPath, {
    access_mode: "READ_ONLY",
    enable_external_access: "false",
    lock_configuration: "true",
  });

  let meta!: GateMetaRecord;
  let cleanCols: string[] = [];
  let rawCleanRows: Record<string, unknown>[] = [];
  let rawSnapshotSeedPairs: Array<{ col: string; values: string[] }> = [];
  let rawQuarantineRows: Array<{
    _row_id: unknown;
    primary_key_value: unknown;
    finding_id: unknown;
    conflict_kind: unknown;
    quarantine_reason: unknown;
    quarantined_at: unknown;
    raw_record_json: unknown;
  }> = [];

  try {
    const conn = await instance.connect();
    try {
      const metaReader = await conn.runAndReadAll("SELECT meta_json FROM _gate_metadata LIMIT 1;");
      const metaRow = metaReader.getRowObjectsJson()[0] as { meta_json?: string } | undefined;
      metaReader.closeSync();
      if (!metaRow?.meta_json) {
        throw new Error(`Missing _gate_metadata in ${duckdbPath}`);
      }
      meta = JSON.parse(metaRow.meta_json) as GateMetaRecord;

      const cleanReader = await conn.runAndReadAll(
        "SELECT * FROM clean_verified_view ORDER BY _row_id ASC;",
      );
      cleanCols = cleanReader.columnNames();
      const rawCleanRowArrays = cleanReader.getRowsJson() as unknown[][];
      cleanReader.closeSync();
      rawCleanRows = rawCleanRowArrays.map((arr) => {
        const obj: Record<string, unknown> = {};
        for (let i = 0; i < cleanCols.length; i += 1) {
          setOwnProp(obj, cleanCols[i], arr[i] ?? null);
        }
        return obj;
      });

      const qReader = await conn.runAndReadAll(
        "SELECT _row_id, primary_key_value, finding_id, conflict_kind, quarantine_reason, CAST(quarantined_at AS VARCHAR) AS quarantined_at, raw_record_json FROM quarantine_conflicts ORDER BY _row_id ASC;",
      );
      rawQuarantineRows = qReader.getRowObjectsJson() as typeof rawQuarantineRows;
      qReader.closeSync();

      // Seed sensitive/PII column values directly from raw_immutable_snapshot (including clean rows
      // whose sensitive columns were excluded from clean_verified_view) via SELECT DISTINCT per column.
      const snapSchemaReader = await conn.runAndReadAll("SELECT * FROM raw_immutable_snapshot LIMIT 0;");
      const snapCols = snapSchemaReader.columnNames();
      snapSchemaReader.closeSync();

      const seedColSet = new Set<string>();
      const excludedLowerTmp = new Set((meta.excluded_sensitive_columns ?? []).map((c) => c.toLowerCase()));
      const transformedLowerTmp = new Set(
        (meta.transformed_sensitive_columns ?? [])
          .map((t) => t.column.toLowerCase())
          .filter((lower) => !excludedLowerTmp.has(lower)),
      );
      const profileSensTmp = report?.profile
        ? new Set([...detectSensitiveColumns(report.profile)].map((c) => c.toLowerCase()))
        : new Set<string>();
      for (const col of snapCols) {
        if (col === "_row_id" || col === "_source_sha256") continue;
        const lower = col.toLowerCase();
        if (
          excludedLowerTmp.has(lower) ||
          transformedLowerTmp.has(lower) ||
          Boolean(columnKind(col)) ||
          profileSensTmp.has(lower) ||
          (meta.primary_key && lower === meta.primary_key.toLowerCase() && Boolean(columnKind(meta.primary_key)))
        ) {
          seedColSet.add(col);
        }
      }
      for (const col of seedColSet) {
        const qCol = quoteDuckDbIdent(col);
        const distinctReader = await conn.runAndReadAll(
          `SELECT DISTINCT CAST(${qCol} AS VARCHAR) AS v FROM raw_immutable_snapshot WHERE ${qCol} IS NOT NULL AND TRIM(CAST(${qCol} AS VARCHAR)) <> '';`,
        );
        const vals = (distinctReader.getRowsJson() as unknown[][])
          .map((r) => (r[0] === null || r[0] === undefined ? "" : String(r[0])))
          .filter(Boolean);
        distinctReader.closeSync();
        if (vals.length > 0) {
          rawSnapshotSeedPairs.push({ col, values: vals });
        }
      }
    } finally {
      conn.closeSync();
    }
  } finally {
    const maybeClose = (instance as unknown as { closeSync?: () => void }).closeSync;
    if (typeof maybeClose === "function") maybeClose.call(instance);
  }

  // Guard against accidentally overwriting source files, gate artifacts, or existing explicit targets.
  const plannedXlsxPath =
    format === "xlsx" || format === "both"
      ? (explicitXlsxPath ?? path.join(outDir, "delivery_pack.xlsx"))
      : undefined;
  const plannedCsvPath =
    format === "csv" || format === "both"
      ? (explicitCsvPath ?? path.join(outDir, "clean_verified.csv"))
      : undefined;

  const protectedCanonical = new Set<string>([
    resolveCanonicalTarget(duckdbPath),
    resolveCanonicalTarget(path.join(runDir, "gate_receipt.json")),
    resolveCanonicalTarget(path.join(runDir, "report.json")),
    resolveCanonicalTarget(path.join(runDir, "cases_manifest.json")),
    resolveCanonicalTarget(path.join(runDir, "gate_summary.json")),
    resolveCanonicalTarget(path.join(runDir, "engine_audit.jsonl")),
  ]);
  if (report?.sourcePath) {
    protectedCanonical.add(resolveCanonicalTarget(report.sourcePath));
  }
  if (meta.source_file && path.isAbsolute(meta.source_file)) {
    protectedCanonical.add(resolveCanonicalTarget(meta.source_file));
  }

  const assertSafeDeliveryTarget = (targetPath: string): void => {
    const canonical = resolveCanonicalTarget(targetPath);
    if (protectedCanonical.has(canonical)) {
      throw new Error(`Refusing to overwrite protected source or gate artifact: ${targetPath}`);
    }
    if (fs.existsSync(targetPath)) {
      const stat = fs.lstatSync(targetPath);
      if (stat.isDirectory()) {
        throw new Error(`Delivery target path is a directory: ${targetPath}`);
      }
      if (meta.source_sha256 && path.basename(targetPath) === path.basename(meta.source_file)) {
        const existingSha = createHash("sha256").update(fs.readFileSync(targetPath)).digest("hex");
        if (existingSha === meta.source_sha256) {
          throw new Error(`Refusing to overwrite source dataset file: ${targetPath}`);
        }
      }
      if (!options.overwrite) {
        throw new Error(
          `Refusing to overwrite existing file '${targetPath}'. Pass --force (or overwrite: true) to allow overwriting.`,
        );
      }
    }
  };

  if (options.out) {
    const rawOut = path.resolve(options.out);
    if (protectedCanonical.has(resolveCanonicalTarget(rawOut))) {
      throw new Error(`Refusing to overwrite protected source or gate artifact: ${rawOut}`);
    }
    if (!explicitXlsxPath && !explicitCsvPath && fs.existsSync(rawOut) && !fs.statSync(rawOut).isDirectory()) {
      throw new Error(`Refusing to overwrite existing file '${rawOut}': expected an output directory path.`);
    }
  }

  if (plannedXlsxPath) assertSafeDeliveryTarget(plannedXlsxPath);
  if (plannedCsvPath) assertSafeDeliveryTarget(plannedCsvPath);

  const excludedSensitiveCols = [...(meta.excluded_sensitive_columns ?? [])];
  const excludedLower = new Set(excludedSensitiveCols.map((c) => c.toLowerCase()));
  const allowedExposedLower = new Set(
    (meta.allowed_exposed_columns ?? [])
      .map((c) => c.toLowerCase())
      .filter((c) => !excludedLower.has(c)),
  );
  const transformedSensitiveCols = [...(meta.transformed_sensitive_columns ?? [])].filter(
    (t) => !excludedLower.has(t.column.toLowerCase()),
  );
  const transformedMap = new Map<string, TransformedSensitiveColumnMeta>(
    transformedSensitiveCols.map((t) => [t.column.toLowerCase(), t]),
  );
  const skipAutoDetectLower = new Set<string>([
    ...allowedExposedLower,
    ...transformedMap.keys(),
  ]);
  const pseudonymKey = options.pseudonymKey ?? randomBytes(32);
  const sharedChain = new PrivacyChain(options.nerBackend);

  // Parse raw quarantine records BEFORE dropping excludedSensitiveCols so the shared PrivacyChain
  // learns all known PII values (names, phones, IDs, etc.) across Sheet 1 and Sheet 2.
  const quarantinedCountByFinding = new Map<string, number>();
  const rawUnfilteredQuarantineRecords: Record<string, unknown>[] = [];
  const quarantineParsedRecords: Record<string, unknown>[] = [];
  const quarantineMetaRows: Array<{
    rowId: string;
    pkVal: string;
    findingId: string;
    conflictKind: string;
    reason: string;
    quarantinedAt: string;
  }> = [];

  for (const q of rawQuarantineRows) {
    const findingId = String(q.finding_id ?? "");
    for (const fid of findingId.split(",").map((s) => s.trim()).filter(Boolean)) {
      quarantinedCountByFinding.set(fid, (quarantinedCountByFinding.get(fid) ?? 0) + 1);
    }
    let rawRec: Record<string, unknown> = {};
    const parsedRec: Record<string, unknown> = {};
    try {
      const rawJson = JSON.parse(String(q.raw_record_json ?? "{}")) as unknown;
      if (rawJson && typeof rawJson === "object" && !Array.isArray(rawJson)) {
        rawRec = rawJson as Record<string, unknown>;
        for (const [k, v] of Object.entries(rawRec)) {
          if (k === "_source_sha256") continue;
          if (excludedLower.has(k.toLowerCase())) continue;
          setOwnProp(parsedRec, k, v);
        }
      }
    } catch {
      rawRec = {};
    }
    rawUnfilteredQuarantineRecords.push(rawRec);
    quarantineParsedRecords.push(parsedRec);
    quarantineMetaRows.push({
      rowId: String(q._row_id ?? ""),
      pkVal: String(q.primary_key_value ?? ""),
      findingId,
      conflictKind: String(q.conflict_kind ?? ""),
      reason: String(q.quarantine_reason ?? ""),
      quarantinedAt: String(q.quarantined_at ?? ""),
    });
  }

  // Synthesize minimal TableProfile when report.json is absent so sensitive-column detection stays active.
  const effectiveProfile: Pick<TableProfile, "columns" | "primaryKey" | "sampleRows"> =
    report?.profile ?? {
      primaryKey: meta.primary_key,
      columns: [
        ...new Set([
          ...cleanCols,
          ...(meta.primary_key ? [meta.primary_key] : []),
          ...excludedSensitiveCols,
          ...rawUnfilteredQuarantineRecords.flatMap((r) => Object.keys(r)),
        ]),
      ].map((name) => ({
        name,
        inferredType: "text" as const,
        nullCount: 0,
        emptyCount: 0,
        distinctCount: 0,
        uniqueRatio: 0,
        topValues: [],
        patternSketch: [],
      })),
      sampleRows: [],
    };

  // Batch-seed shared PrivacyChain.known BEFORE any detect() pass so the Aho-Corasick trie builds once.
  // Sources: raw_immutable_snapshot sensitive cols, clean rows, unfiltered quarantine records, PK values, sampleRows.
  const seedCell = (text: string, col: string): void => {
    for (const s of columnRules(text, col)) {
      sharedChain.known.add(text.slice(s.start, s.end), s.kind);
    }
    for (const s of valueRules(text, col)) {
      sharedChain.known.add(text.slice(s.start, s.end), s.kind);
    }
    // For explicitly excluded sensitive columns (e.g. `--sensitive-cols patient_alias`),
    // register every non-sentinel trimmed value (>= 2 UTF-16 chars, including ASCII aliases like `AliceSmith` and 2-char CJK names like `张三`)
    // via addExplicit so they are also caught when repeated in free-text columns.
    const transformedMetaForSeed = transformedMap.get(col.toLowerCase());
    if (excludedLower.has(col.toLowerCase()) || transformedMetaForSeed) {
      const trimmed = text.trim();
      if (
        trimmed.length >= 2 &&
        !PLACEHOLDER_EXACT_RE.test(trimmed) &&
        !isPrivacySentinel(trimmed) &&
        !isMaskedValue(trimmed)
      ) {
        sharedChain.known.addExplicit(
          trimmed,
          transformedMetaForSeed?.kind ?? columnKind(col) ?? "NAME",
        );
      }
    }
  };
  const seedRow = (row: Record<string, unknown>): void => {
    for (const [k, v] of Object.entries(row)) {
      if (typeof v === "string" || typeof v === "number") {
        seedCell(String(v), k);
      }
    }
  };
  for (const { col, values } of rawSnapshotSeedPairs) {
    for (const v of values) seedCell(v, col);
  }
  for (const r of rawCleanRows) seedRow(r);
  for (const r of rawUnfilteredQuarantineRecords) seedRow(r);
  if (meta.primary_key) {
    for (const m of quarantineMetaRows) {
      if (m.pkVal) seedCell(m.pkVal, meta.primary_key);
    }
  }
  if (report?.profile?.sampleRows) {
    for (const r of report.profile.sampleRows) seedRow(r);
  }

  // Sheet 1: 洁净数据_已脱敏
  const visibleCleanHeaders = cleanCols.filter((c) => {
    if (c === "_source_sha256") return false;
    if (c === "_row_id" && meta.primary_key !== "_row_id") return false;
    if (excludedLower.has(c.toLowerCase())) return false;
    return true;
  });

  const fingerprints = new Map<string, string>();
  const trackPseudonym = (kind: Parameters<typeof pseudonymWithDigest>[0], raw: string): string => {
    const { placeholder, digest } = pseudonymWithDigest(kind, raw, pseudonymKey);
    const existing = fingerprints.get(placeholder);
    if (existing !== undefined && existing !== digest) {
      throw new ContractError("OUTBOUND_BLOCKED", "Pseudonym collision");
    }
    fingerprints.set(placeholder, digest);
    return placeholder;
  };

  const profileSensitiveLower = new Set<string>();
  for (const col of detectSensitiveColumns(effectiveProfile as TableProfile, rawCleanRows)) {
    profileSensitiveLower.add(col.toLowerCase());
  }
  const valueDrivenShortPii = await detectValueDrivenShortPiiColumns(
    visibleCleanHeaders,
    rawCleanRows.slice(0, 60),
    {
      profile: {
        columns: effectiveProfile.columns,
        primaryKey: effectiveProfile.primaryKey,
        rowCount: meta.clean_row_count ?? rawCleanRows.length,
      },
      nerBackend: options.nerBackend,
      allowedExposedColumns: skipAutoDetectLower,
    },
  );
  for (const [col, kind] of valueDrivenShortPii) {
    if (skipAutoDetectLower.has(col.toLowerCase())) continue;
    profileSensitiveLower.add(col.toLowerCase());
    for (const row of rawCleanRows) {
      const raw = row[col];
      if (raw !== null && raw !== undefined) {
        sharedChain.known.addExplicit(String(raw), kind);
      }
    }
  }
  for (const col of effectiveProfile.columns) {
    if (columnKind(col.name)) profileSensitiveLower.add(col.name.toLowerCase());
  }
  if (effectiveProfile.primaryKey && columnKind(effectiveProfile.primaryKey)) {
    profileSensitiveLower.add(effectiveProfile.primaryKey.toLowerCase());
  }

  const visibleCleanHeaderSet = new Set(visibleCleanHeaders);
  const autoFreeTextCols = detectAutoFreeTextColumnsFromRows(
    visibleCleanHeaders,
    rawCleanRows.slice(0, 60),
    {
      profile: { columns: effectiveProfile.columns, rowCount: meta.clean_row_count ?? rawCleanRows.length },
      allowedExposedColumns: skipAutoDetectLower,
    },
  );
  for (const col of meta.auto_free_text_columns ?? []) {
    if (skipAutoDetectLower.has(col.toLowerCase())) continue;
    if (visibleCleanHeaderSet.has(col)) {
      autoFreeTextCols.add(col);
    }
  }

  const redactCleanCell = async (
    val: unknown,
    origCol: string,
  ): Promise<string | number | boolean | null> => {
    if (val === null || val === undefined) return null;
    if (typeof val === "boolean") return val;
    const rawStr = String(val);
    if (rawStr === "") return "";
    const lower = origCol.toLowerCase();
    const kind = columnKind(origCol);
    if (excludedLower.has(lower)) {
      return "[REDACTED]";
    }
    const transformedMeta = transformedMap.get(lower);
    if (transformedMeta) {
      return isValidTransformedValue(rawStr, transformedMeta.decision, transformedMeta.kind)
        ? rawStr
        : "[REDACTED]";
    }
    if (allowedExposedLower.has(lower)) {
      return typeof val === "number" ? val : rawStr;
    }
    if (kind) {
      const trimmed = rawStr.trim();
      if (
        trimmed &&
        !PLACEHOLDER_EXACT_RE.test(trimmed) &&
        !isPrivacySentinel(trimmed) &&
        columnRules(rawStr, origCol).length === 0
      ) {
        return trackPseudonym(kind, trimmed);
      }
    } else if (profileSensitiveLower.has(lower)) {
      return "[REDACTED]";
    }
    const redacted = await redactStringValue(rawStr, {
      pseudonymKey,
      chain: sharedChain,
      column: origCol,
      freeText: freeTextColumn.test(origCol) || autoFreeTextCols.has(origCol),
      fingerprints,
    });
    return typeof val === "number" && redacted === rawStr ? val : redacted;
  };

  // Redact headers directly via redactStringValue (no wrapper object keys and immune to header key collisions),
  // then deduplicate colliding display headers before emitting CSV and XLSX Sheet 1.
  const rawSafeCleanHeaders: string[] = [];
  for (const origCol of visibleCleanHeaders) {
    rawSafeCleanHeaders.push(
      await redactStringValue(origCol, {
        pseudonymKey,
        chain: sharedChain,
        column: "",
        freeText: true,
        fingerprints,
      }),
    );
  }
  const preparedHeaders = escapeFormulas
    ? rawSafeCleanHeaders.map((h) => escapeFormulaCell(h))
    : rawSafeCleanHeaders;
  const safeCleanHeaders = deduplicateDisplayHeaders(preparedHeaders);

  // Redact Sheet 1 clean cells positionally per (row, origCol) so every column preserves its exact 1-to-1 values
  // even when two distinct raw headers redact or NER-mask to colliding display strings.
  const cleanMatrix: Array<Array<string | number | boolean | null>> = [];
  for (const row of rawCleanRows) {
    const outRow: Array<string | number | boolean | null> = [];
    for (const origCol of visibleCleanHeaders) {
      const rawVal = Object.hasOwn(row, origCol) ? (row[origCol] ?? null) : null;
      outRow.push(await redactCleanCell(rawVal, origCol));
    }
    cleanMatrix.push(outRow);
  }

  // Sheet 2: 隔离冲突核查表 (strictly redacted; zero raw PII and zero wrapper-key mutation)
  const redactedQuarantineRecords = await redactRowsForDisplay(
    quarantineParsedRecords,
    effectiveProfile,
    {
      pseudonymKey,
      chain: sharedChain,
      nerBackend: options.nerBackend,
      extraSensitiveColumns: [
        ...excludedSensitiveCols,
        ...transformedSensitiveCols.map((t) => t.column),
      ],
      allowedExposedColumns: [...allowedExposedLower],
      freeTextColumns: autoFreeTextCols,
    },
  );
  const pkIsSensitive =
    Boolean(meta.primary_key) &&
    (Boolean(columnKind(meta.primary_key)) ||
      excludedLower.has(meta.primary_key.toLowerCase()) ||
      transformedMap.has(meta.primary_key.toLowerCase()));
  const redactPkVal = async (pkVal: string): Promise<string> => {
    if (!pkVal) return "";
    if (pkIsSensitive) {
      const kind = meta.primary_key ? columnKind(meta.primary_key) : undefined;
      if (kind) {
        const trimmed = pkVal.trim();
        if (
          trimmed &&
          !PLACEHOLDER_EXACT_RE.test(trimmed) &&
          !isPrivacySentinel(trimmed) &&
          columnRules(pkVal, meta.primary_key).length === 0
        ) {
          return trackPseudonym(kind, trimmed);
        }
        return redactStringValue(pkVal, {
          pseudonymKey,
          chain: sharedChain,
          column: meta.primary_key,
          freeText: false,
          fingerprints,
        });
      }
      return "[REDACTED]";
    }
    return redactStringValue(pkVal, {
      pseudonymKey,
      chain: sharedChain,
      column: meta.primary_key || "",
      freeText: Boolean(meta.primary_key && freeTextColumn.test(meta.primary_key)),
      fingerprints,
    });
  };

  const quarantineHeaders = [
    "_row_id",
    "主键值",
    "病灶ID",
    "冲突类型",
    "隔离原因",
    "隔离时间",
    "脱敏记录摘要",
  ];
  const quarantineMatrix: Array<Array<string | number>> = [];
  for (let idx = 0; idx < quarantineMetaRows.length; idx += 1) {
    const m = quarantineMetaRows[idx];
    const safePkVal = await redactPkVal(m.pkVal);
    const safeFindingId = await redactStringValue(m.findingId, {
      pseudonymKey,
      chain: sharedChain,
      column: "findingId",
      freeText: true,
      fingerprints,
    });
    const safeReason = await redactStringValue(m.reason, {
      pseudonymKey,
      chain: sharedChain,
      column: "reason",
      freeText: true,
      fingerprints,
    });
    quarantineMatrix.push([
      m.rowId,
      safePkVal,
      safeFindingId,
      m.conflictKind,
      safeReason,
      m.quarantinedAt,
      JSON.stringify(redactedQuarantineRecords[idx] ?? {}),
    ]);
  }

  // Sheet 3: 体检与守恒验收单 (redact free-text metadata strings directly via redactStringValue + NER)
  const deduplicatedRowCount = meta.deduplicated_rows ?? 0;
  const conservationBalanced =
    meta.raw_row_count ===
    meta.clean_row_count + meta.quarantined_conflict_rows + deduplicatedRowCount;
  const activeRulesCount = countActiveRules(runDir, summary?.rulesPath, Boolean(summary?.includeCanary));
  const afterHealth = resolveAfterHealth(runDir, meta, report, quarantinedCountByFinding);
  const chainHeadHash = meta.chain_head_hash ?? "";
  const freeTextNerApplied = Boolean(options.nerBackend);
  const freeTextNerStatus = freeTextNerApplied
    ? "已启用本地离线 NER 扫描自由文本"
    : "未启用本地 NER（仅执行确定性正则与已知敏感值匹配，自由文本中未出现在敏感列的未知姓名未经模型扫描）";

  const safeSourceFile = await redactStringValue(path.basename(meta.source_file), {
    pseudonymKey,
    chain: sharedChain,
    column: "sourceFile",
    freeText: true,
    fingerprints,
  });
  const safeExcludedCols =
    excludedSensitiveCols.length > 0
      ? await redactStringValue(excludedSensitiveCols.join(", "), {
          pseudonymKey,
          chain: sharedChain,
          column: "excludedCols",
          freeText: true,
          fingerprints,
        })
      : "无";
  const safeDroppedCols =
    meta.dropped_redundant_columns.length > 0
      ? await redactStringValue(meta.dropped_redundant_columns.join(", "), {
          pseudonymKey,
          chain: sharedChain,
          column: "droppedCols",
          freeText: true,
          fingerprints,
        })
      : "无";
  const safeTransformedCols =
    transformedSensitiveCols.length > 0
      ? await redactStringValue(
          transformedSensitiveCols
            .map((t) =>
              `${t.column} (${t.decision}:${t.kind}${
                t.key_scope
                  ? `, key=${t.key_scope}${t.key_fingerprint ? `:${t.key_fingerprint}` : ""}`
                  : ""
              })`,
            )
            .join("; "),
          {
            pseudonymKey,
            chain: sharedChain,
            column: "transformedCols",
            freeText: true,
            fingerprints,
          },
        )
      : undefined;

  const receiptHeaders = ["核验项目", "验收结果", "说明"];
  const receiptMatrix: Array<[string, string | number, string]> = [
    ["源文件", safeSourceFile, "原始输入数据文件名（已脱敏）"],
    ["源表 SHA-256", meta.source_sha256, "原始源文件内容指纹（防漂移钉版）"],
    ["审计哈希链头 (chain_head_hash)", chainHeadHash, "audit_lineage_log 最终链头摘要，可用于离线验真"],
    ["原始总行数 (raw)", meta.raw_row_count, "导入快照的有效结构化记录总数"],
    ["洁净供数行数 (clean)", meta.clean_row_count, "洁净数据_已脱敏 工作表实际交付行数"],
    ["隔离冲突行数 (quarantined)", meta.quarantined_conflict_rows, "隔离冲突核查表 物理隔离行数"],
    [
      "待人工复核冲突案卷",
      meta.pending_review_case_count ?? 0,
      meta.pending_pk_conflict_findings?.length
        ? `存在未自动隔离的主键冲突 [${meta.pending_pk_conflict_findings.join(", ")}]（须人工复核裁决，0 隔离不代表 0 冲突）`
        : "全部冲突均已裁决或无未决主键冲突",
    ],
    ["精确去重行数 (deduplicated)", deduplicatedRowCount, "全业务列精确去重剔除的冗余副本行数"],
    ["语法坏行数 (malformed)", meta.malformed_syntax_rows, "导入阶段旁路隔离的语法损坏行"],
    [
      "四元组行守恒校验",
      conservationBalanced ? "通过 (PASS)" : "失败 (FAIL)",
      `${meta.raw_row_count} == ${meta.clean_row_count} + ${meta.quarantined_conflict_rows} + ${deduplicatedRowCount}`,
    ],
    [
      "治理前数据健康度指数",
      `${meta.data_health_index} (${meta.health_grade} 级)`,
      "本地确定性体检初始得分",
    ],
    [
      "治理后数据健康度指数",
      `${afterHealth.score} (${afterHealth.grade} 级)`,
      "执行脱敏、去重与冲突隔离后的净视图健康度",
    ],
    [
      "物理剥离敏感列",
      safeExcludedCols,
      "已从 clean_verified_view 与交付表中物理移除",
    ],
    ...(safeTransformedCols
      ? [
          [
            "特征保留脱敏列",
            safeTransformedCols,
            "经 enforced 规则在编译期确定性转换（假名化/部分掩码），原始明文不出闸",
          ] as [string, string, string],
        ]
      : []),
    [
      "剥离冗余/技术列",
      safeDroppedCols,
      "全空列、全伪空列或 CDC 技术列",
    ],
    ["已生效规则数", activeRulesCount, `规则集 SHA-256: ${meta.rules_sha256 ?? "default"}`],
    ["隐私档位", meta.privacy_mode, "编译时的隐私运行模式"],
    ["自由文本 NER 扫描状态", freeTextNerApplied ? "已启用 (ON)" : "未启用 (OFF)", freeTextNerStatus],
    ["闸门验收时间", meta.verified_at, `DataClinic Gate v${meta.gate_version}`],
    ["合规与口径声明", HEALTH_INDEX_COMPLIANCE_NOTICE, "非持牌机构官方测评结论"],
  ];

  let xlsxPath: string | undefined;
  let csvPath: string | undefined;

  if (plannedXlsxPath) {
    const sheets: XlsxSheetInput[] = [
      {
        name: "洁净数据_已脱敏",
        headers: safeCleanHeaders,
        rows: cleanMatrix,
        escapeFormulas,
      },
      {
        name: "隔离冲突核查表",
        headers: quarantineHeaders,
        rows: quarantineMatrix,
        escapeFormulas,
      },
      {
        name: "体检与守恒验收单",
        headers: receiptHeaders,
        rows: receiptMatrix,
        escapeFormulas,
      },
    ];
    const buf = buildXlsxBuffer(sheets, { escapeFormulas });
    xlsxPath = plannedXlsxPath;
    atomicWriteBuffer(xlsxPath, buf, Boolean(options.overwrite));
  }

  if (plannedCsvPath) {
    const csvBuf = buildUtf8BomCsv(safeCleanHeaders, cleanMatrix, escapeFormulas);
    csvPath = plannedCsvPath;
    atomicWriteBuffer(csvPath, csvBuf, Boolean(options.overwrite));
  }

  return {
    runDir,
    outDir,
    ...(xlsxPath ? { xlsxPath } : {}),
    ...(csvPath ? { csvPath } : {}),
    cleanRowCount: meta.clean_row_count,
    quarantinedRowCount: meta.quarantined_conflict_rows,
    deduplicatedRowCount,
    excludedSensitiveColumns: excludedSensitiveCols,
    ...(transformedSensitiveCols.length > 0
      ? { transformedSensitiveColumns: transformedSensitiveCols }
      : {}),
    activeRulesCount,
    beforeHealthScore: meta.data_health_index,
    beforeHealthGrade: meta.health_grade,
    afterHealthScore: afterHealth.score,
    afterHealthGrade: afterHealth.grade,
    chainHeadHash,
    sourceSha256: meta.source_sha256,
    freeTextNerApplied,
    freeTextNerStatus,
  };
}
