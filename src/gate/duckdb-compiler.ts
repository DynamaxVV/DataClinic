import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DuckDBInstance } from "@duckdb/node-api";
import { quoteIdent } from "../csv-loader.js";
import {
  compileRepairedColumnProjections,
  previewRepairOpsWithSavepoint,
  sqlStringLiteral,
  type RepairDryRunResult,
} from "../dsl.js";
import { detectSensitiveColumns } from "../redaction.js";
import { computeRulesetSha256 } from "../rules/schema.js";
import { collectApprovedRepairOps } from "../state-machine.js";
import type {
  DataGateMeta,
  DataHealthIndex,
  GateCaseFile,
  PrivacyMode,
  TableProfile,
} from "../types.js";
import { GATE_CHAIN_GENESIS, computeGateEntryHash } from "./hash-chain.js";
import {
  buildGateReceipt,
  defaultReceiptPath,
  writeGateReceipt,
  type GateReceipt,
} from "./receipt.js";

export const GATE_VERSION = "0.3.0";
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
}

export interface GateChainMeta {
  chain_head_hash: string;
  rules_sha256: string;
  deduplicated_rows: number;
  audit_entry_count: number;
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
  const rulesSha256 = params.rulesSha256 ?? computeRulesetSha256([]);

  // Step 1: Validate & preview all approved ops in a SQLite SAVEPOINT sandbox first
  const dryRun = previewRepairOpsWithSavepoint(sqlitePath, profile, approvedOps);
  if (!dryRun.ok) {
    throw new Error(`Repair DSL validation failed during SAVEPOINT dry-run: ${dryRun.error}`);
  }

  // Conservation four-tuple: raw = clean + quarantined + deduplicated.
  const deduplicatedRows = Math.max(
    0,
    profile.rowCount - dryRun.cleanRowCount - dryRun.quarantinedRowCount,
  );

  // Step 2: Compute physical column exclusions (sensitive PII columns + dropped redundant columns)
  const detectedSensitive = detectSensitiveColumns(profile);
  for (const col of extraSensitiveColumns) {
    if (col !== "_row_id" && col !== profile.primaryKey) {
      detectedSensitive.add(col);
    }
  }
  const excludedSensitiveCols = profile.columns
    .map((c) => c.name)
    .filter((name) => detectedSensitive.has(name) && name !== profile.primaryKey);

  const droppedRedundantCols = profile.columns
    .map((c) => c.name)
    .filter(
      (name) =>
        dryRun.droppedColumns.includes(name) &&
        name !== profile.primaryKey &&
        !excludedSensitiveCols.includes(name),
    );

  const allExcludedColumns = ["_source_sha256", ...excludedSensitiveCols, ...droppedRedundantCols];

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
  for (const suffix of ["", ".wal", ".tmp"]) {
    const target = `${absDuckPath}${suffix}`;
    if (fs.existsSync(target)) {
      fs.rmSync(target, { force: true });
    }
  }

  const verifiedAt = new Date().toISOString();
  const colNames = profile.columns.map((c) => c.name);

  const roSqlite = new DatabaseSync(sqlitePath, { readOnly: true });
  const inst = await DuckDBInstance.create(absDuckPath);
  const conn = await inst.connect();

  try {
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

    for (const rawRow of sqliteStmt.iterate()) {
      const rec = rawRow as Record<string, unknown>;
      const rowId = Number(rec._row_id);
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
      qTuples.push(
        `(${q.rowId}, ${sqlStringLiteral(q.primaryKeyValue)}, ${sqlStringLiteral(q.findingId)}, ` +
          `${sqlStringLiteral(q.conflictKind)}, ${sqlStringLiteral(q.reason)}, ` +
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

    const excludeClause =
      allExcludedColumns.length > 0
        ? ` EXCLUDE (${allExcludedColumns.map(quoteIdent).join(", ")})`
        : "";

    const cleanViewDdl =
      `CREATE VIEW clean_verified_view AS\n` +
      `SELECT *${excludeClause}\n` +
      `FROM _repaired_stage_table\n` +
      `WHERE _row_id NOT IN (SELECT DISTINCT _row_id FROM quarantine_conflicts);`;

    await conn.run(cleanViewDdl);

    // Verify clean row count directly from DuckDB view
    const countReader = await conn.runAndReadAll(
      "SELECT COUNT(*) AS cnt FROM clean_verified_view;",
    );
    const cleanRowCount = Number(
      (countReader.getRowObjectsJson()[0] as { cnt?: unknown } | undefined)?.cnt ?? 0,
    );
    if (cleanRowCount !== dryRun.cleanRowCount) {
      throw new Error(
        `DuckDB clean_verified_view count mismatch: expected ${dryRun.cleanRowCount}, got ${cleanRowCount}`,
      );
    }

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
        entry_hash VARCHAR NOT NULL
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
          ...(outboundPayloadHash ? { outboundPayloadSha256: outboundPayloadHash } : {}),
        },
      },
    ];

    dryRun.opPreviews.forEach((preview) => {
      const parentCase = cases.find((c) => c.findingId === preview.op.findingId);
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
          op: preview.op,
          sampleDiffs: preview.cellDiffSamples,
        },
      });
    });

    logs.push({
      occurredAt: verifiedAt,
      stage: "COMPILE_VIEW",
      actor: "duckdb-gate-compiler",
      actionOp: "CreateCleanVerifiedView",
      affectedRows: cleanRowCount,
      detail: {
        cleanRowCount,
        quarantinedConflictRows: dryRun.quarantinedRowCount,
        deduplicatedRows,
        excludedSensitiveColumns: excludedSensitiveCols,
        droppedRedundantColumns: droppedRedundantCols,
        cleanViewDdl,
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
          `action_op, affected_rows, detail_json, prev_hash, entry_hash` +
          `) VALUES (` +
          `${seq}, ${seq}, CAST(${sqlStringLiteral(entry.occurredAt)} AS TIMESTAMP), ` +
          `${sqlStringLiteral(entry.occurredAt)}, ` +
          `${sqlStringLiteral(entry.stage)}, ${sqlStringLiteral(entry.actor)}, ` +
          `${sqlStringLiteral(profile.sourceHash)}, ${sqlStringLiteral(entry.actionOp)}, ` +
          `${entry.affectedRows}, ${sqlStringLiteral(detailJson)}, ` +
          `${sqlStringLiteral(prevHash)}, ${sqlStringLiteral(entryHash)}` +
          `);`,
      );
    }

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
      dropped_redundant_columns: droppedRedundantCols,
      applied_repair_ops: approvedOps.length,
      privacy_mode: privacyMode,
      read_only_enforced: true,
      max_rows_cap: DEFAULT_MAX_MCP_ROWS,
      verified_at: verifiedAt,
      chain_head_hash: chainHeadHash,
      rules_sha256: rulesSha256,
      deduplicated_rows: deduplicatedRows,
      audit_entry_count: logs.length,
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
      droppedRedundantColumns: droppedRedundantCols,
      appliedRepairOps: approvedOps.length,
      privacyMode,
      humanReviewedCases: cases.filter((c) => c.actor === "human-operator").length,
      checker: params.checkerName,
    });
    const receiptPath = writeGateReceipt(
      params.receiptPath ?? defaultReceiptPath(absDuckPath),
      receipt,
    );

    return {
      duckdbPath: absDuckPath,
      meta,
      dryRun,
      cleanViewDdl,
      estimatedRawCsvTokens,
      receipt,
      receiptPath,
      chainHeadHash,
      rulesSha256,
      deduplicatedRows,
    };
  } catch (err) {
    try {
      await conn.run("ROLLBACK;");
    } catch {
      // Ignore rollback failure
    }
    throw err;
  } finally {
    conn.closeSync();
    closeDuckInstanceSafe(inst);
    roSqlite.close();
  }
}
