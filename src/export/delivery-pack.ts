import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { HEALTH_INDEX_COMPLIANCE_NOTICE, computeDataHealthIndex } from "../health-index.js";
import { PrivacyChain, columnKind, type LocalNerBackend } from "../privacy/index.js";
import { redactRowsForDisplay } from "../replay/builder.js";
import { RuleStore } from "../rules/store.js";
import type { DataGateMeta, DiagnosticReport, TableProfile } from "../types.js";
import { buildXlsxBuffer, escapeFormulaCell, type XlsxSheetInput } from "./xlsx-writer.js";

export type DeliveryExportFormat = "xlsx" | "csv" | "both";

export interface DeliveryPackOptions {
  /** Compiled gate run directory containing `verified_gate.duckdb`. */
  runDir: string;
  /** Output format(s): `xlsx`, `csv`, or `both` (default `both`). */
  format?: DeliveryExportFormat;
  /** Output directory or explicit file path (when format is `xlsx` or `csv`). */
  out?: string;
  /** Escape leading formula triggers (=, +, -, @) in string cells (default true). */
  escapeFormulas?: boolean;
  /** Optional 32+ byte ephemeral key for deterministic HMAC pseudonyms during redaction. */
  pseudonymKey?: Buffer;
  /** Optional local NER backend for free-text quarantine redaction. */
  nerBackend?: LocalNerBackend;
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
  activeRulesCount: number;
  beforeHealthScore: number;
  beforeHealthGrade: string;
  afterHealthScore: number;
  afterHealthGrade: string;
  chainHeadHash: string;
  sourceSha256: string;
}

interface GateMetaRecord extends DataGateMeta {
  chain_head_hash?: string;
  rules_sha256?: string;
  deduplicated_rows?: number;
}

function atomicWriteBuffer(targetPath: string, data: Buffer | string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${randomUUID()}.tmp`;
  try {
    if (typeof data === "string") {
      fs.writeFileSync(tmp, data, { encoding: "utf8", flag: "wx", mode: 0o600 });
    } else {
      fs.writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
    }
    fs.renameSync(tmp, targetPath);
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

function resolveAfterHealth(
  meta: GateMetaRecord,
  report?: DiagnosticReport,
  quarantinedFindings?: ReadonlySet<string>,
): { score: number; grade: string } {
  if (!report) {
    return { score: meta.data_health_index, grade: meta.health_grade };
  }
  const droppedCols = new Set(meta.dropped_redundant_columns ?? []);
  const remainingFindings = report.findings.filter((f) => {
    if (quarantinedFindings?.has(f.id)) return false;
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
    if (
      (f.id.startsWith("nonai-float-drift-") || f.id.startsWith("nonai-sentinel-")) &&
      meta.applied_repair_ops > 0
    ) {
      return false;
    }
    return true;
  });
  const postProfile = {
    ...report.profile,
    columns: report.profile.columns.filter((c) => !droppedCols.has(c.name)),
    malformedRowCount: 0,
  };
  const postHealth = computeDataHealthIndex(postProfile, remainingFindings);
  return {
    score: Math.max(meta.data_health_index, postHealth.data_health_index),
    grade: postHealth.data_health_index >= meta.data_health_index ? postHealth.grade : meta.health_grade,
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
      rawCleanRows = cleanReader.getRowObjectsJson() as Record<string, unknown>[];
      cleanReader.closeSync();

      const qReader = await conn.runAndReadAll(
        "SELECT _row_id, primary_key_value, finding_id, conflict_kind, quarantine_reason, CAST(quarantined_at AS VARCHAR) AS quarantined_at, raw_record_json FROM quarantine_conflicts ORDER BY _row_id ASC;",
      );
      rawQuarantineRows = qReader.getRowObjectsJson() as typeof rawQuarantineRows;
      qReader.closeSync();
    } finally {
      conn.closeSync();
    }
  } finally {
    const maybeClose = (instance as unknown as { closeSync?: () => void }).closeSync;
    if (typeof maybeClose === "function") maybeClose.call(instance);
  }

  const excludedSensitiveCols = [...(meta.excluded_sensitive_columns ?? [])];
  const excludedLower = new Set(excludedSensitiveCols.map((c) => c.toLowerCase()));
  const pseudonymKey = options.pseudonymKey ?? randomBytes(32);
  const sharedChain = new PrivacyChain(options.nerBackend);

  // Parse raw quarantine records BEFORE dropping excludedSensitiveCols so the shared PrivacyChain
  // learns all known PII values (names, phones, IDs, etc.) across Sheet 1 and Sheet 2.
  const quarantinedFindingIds = new Set<string>();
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
    if (findingId) quarantinedFindingIds.add(findingId);
    let rawRec: Record<string, unknown> = {};
    const parsedRec: Record<string, unknown> = {};
    try {
      const rawJson = JSON.parse(String(q.raw_record_json ?? "{}")) as unknown;
      if (rawJson && typeof rawJson === "object" && !Array.isArray(rawJson)) {
        rawRec = rawJson as Record<string, unknown>;
        for (const [k, v] of Object.entries(rawRec)) {
          if (k === "_source_sha256") continue;
          if (excludedLower.has(k.toLowerCase())) continue;
          parsedRec[k] = v;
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

  // Pre-seed shared PrivacyChain from raw clean rows, raw unfiltered quarantine records,
  // quarantine PK values under meta.primary_key, and report sampleRows.
  const seedRow = async (row: Record<string, unknown>): Promise<void> => {
    for (const [k, v] of Object.entries(row)) {
      if (typeof v === "string" || typeof v === "number") {
        await sharedChain.detect(String(v), k, false, true);
      }
    }
  };
  for (const r of rawCleanRows) await seedRow(r);
  for (const r of rawUnfilteredQuarantineRecords) await seedRow(r);
  if (meta.primary_key) {
    for (const m of quarantineMetaRows) {
      if (m.pkVal) await sharedChain.detect(m.pkVal, meta.primary_key, false, true);
    }
  }
  if (report?.profile?.sampleRows) {
    for (const r of report.profile.sampleRows) await seedRow(r);
  }

  // Sheet 1: 洁净数据_已脱敏
  const visibleCleanHeaders = cleanCols.filter((c) => {
    if (c === "_source_sha256") return false;
    if (c === "_row_id" && meta.primary_key !== "_row_id") return false;
    if (excludedLower.has(c.toLowerCase())) return false;
    return true;
  });

  const cleanProjectionRows = rawCleanRows.map((r) => {
    const obj: Record<string, unknown> = {};
    for (const col of visibleCleanHeaders) {
      obj[col] = r[col] ?? null;
    }
    return obj;
  });

  // Defense-in-depth redaction on clean rows so no inline PII or PII-named PK slips into exports
  const safeCleanRows = await redactRowsForDisplay(cleanProjectionRows, effectiveProfile, {
    pseudonymKey,
    chain: sharedChain,
    nerBackend: options.nerBackend,
    extraSensitiveColumns: excludedSensitiveCols,
  });
  const cleanMatrix = safeCleanRows.map((row) =>
    visibleCleanHeaders.map((col) => {
      const val = row[col];
      return val === undefined ? null : (val as string | number | boolean | null);
    }),
  );

  // Sheet 2: 隔离冲突核查表 (strictly redacted; zero raw PII)
  const redactedQuarantineRecords = await redactRowsForDisplay(
    quarantineParsedRecords,
    effectiveProfile,
    {
      pseudonymKey,
      chain: sharedChain,
      nerBackend: options.nerBackend,
      extraSensitiveColumns: excludedSensitiveCols,
    },
  );
  const pkIsSensitive =
    Boolean(meta.primary_key) &&
    (Boolean(columnKind(meta.primary_key)) || excludedLower.has(meta.primary_key.toLowerCase()));
  const pkDisplayKey = pkIsSensitive ? meta.primary_key : "主键值";
  const metaExtraSensitive = pkIsSensitive && columnKind(meta.primary_key)
    ? excludedSensitiveCols.filter((c) => c.toLowerCase() !== meta.primary_key.toLowerCase())
    : excludedSensitiveCols;
  const redactedQuarantineMeta = await redactRowsForDisplay(
    quarantineMetaRows.map((m) => ({
      [pkDisplayKey]: m.pkVal,
      隔离原因: m.reason,
    })),
    effectiveProfile,
    {
      pseudonymKey,
      chain: sharedChain,
      nerBackend: options.nerBackend,
      extraSensitiveColumns: metaExtraSensitive,
    },
  );

  const quarantineHeaders = [
    "_row_id",
    "主键值",
    "病灶ID",
    "冲突类型",
    "隔离原因",
    "隔离时间",
    "脱敏记录摘要",
  ];
  const quarantineMatrix = quarantineMetaRows.map((m, idx) => [
    m.rowId,
    String(redactedQuarantineMeta[idx]?.[pkDisplayKey] ?? (pkIsSensitive ? "[REDACTED]" : m.pkVal)),
    m.findingId,
    m.conflictKind,
    String(redactedQuarantineMeta[idx]?.["隔离原因"] ?? m.reason),
    m.quarantinedAt,
    JSON.stringify(redactedQuarantineRecords[idx] ?? {}),
  ]);

  // Sheet 3: 体检与守恒验收单
  const deduplicatedRowCount = meta.deduplicated_rows ?? 0;
  const conservationBalanced =
    meta.raw_row_count ===
    meta.clean_row_count + meta.quarantined_conflict_rows + deduplicatedRowCount;
  const activeRulesCount = countActiveRules(runDir, summary?.rulesPath, Boolean(summary?.includeCanary));
  const afterHealth = resolveAfterHealth(meta, report, quarantinedFindingIds);
  const chainHeadHash = meta.chain_head_hash ?? "";

  const receiptHeaders = ["核验项目", "验收结果", "说明"];
  const receiptMatrix: Array<[string, string | number, string]> = [
    ["源文件", meta.source_file, "原始输入数据文件名"],
    ["源表 SHA-256", meta.source_sha256, "原始源文件内容指纹（防漂移钉版）"],
    ["审计哈希链头 (chain_head_hash)", chainHeadHash, "audit_lineage_log 最终链头摘要，可用于离线验真"],
    ["原始总行数 (raw)", meta.raw_row_count, "导入快照的有效结构化记录总数"],
    ["洁净供数行数 (clean)", meta.clean_row_count, "洁净数据_已脱敏 工作表实际交付行数"],
    ["隔离冲突行数 (quarantined)", meta.quarantined_conflict_rows, "隔离冲突核查表 物理隔离行数"],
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
      excludedSensitiveCols.length > 0 ? excludedSensitiveCols.join(", ") : "无",
      "已从 clean_verified_view 与交付表中物理移除",
    ],
    [
      "剥离冗余/技术列",
      meta.dropped_redundant_columns.length > 0 ? meta.dropped_redundant_columns.join(", ") : "无",
      "全空列、全伪空列或 CDC 技术列",
    ],
    ["已生效规则数", activeRulesCount, `规则集 SHA-256: ${meta.rules_sha256 ?? "default"}`],
    ["隐私档位", meta.privacy_mode, "编译时的隐私运行模式"],
    ["闸门验收时间", meta.verified_at, `DataClinic Gate v${meta.gate_version}`],
    ["合规与口径声明", HEALTH_INDEX_COMPLIANCE_NOTICE, "非持牌机构官方测评结论"],
  ];

  let xlsxPath: string | undefined;
  let csvPath: string | undefined;

  if (format === "xlsx" || format === "both") {
    const sheets: XlsxSheetInput[] = [
      {
        name: "洁净数据_已脱敏",
        headers: visibleCleanHeaders,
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
    xlsxPath = explicitXlsxPath ?? path.join(outDir, "delivery_pack.xlsx");
    atomicWriteBuffer(xlsxPath, buf);
  }

  if (format === "csv" || format === "both") {
    const csvBuf = buildUtf8BomCsv(visibleCleanHeaders, cleanMatrix, escapeFormulas);
    csvPath = explicitCsvPath ?? path.join(outDir, "clean_verified.csv");
    atomicWriteBuffer(csvPath, csvBuf);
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
    activeRulesCount,
    beforeHealthScore: meta.data_health_index,
    beforeHealthGrade: meta.health_grade,
    afterHealthScore: afterHealth.score,
    afterHealthGrade: afterHealth.grade,
    chainHeadHash,
    sourceSha256: meta.source_sha256,
  };
}
