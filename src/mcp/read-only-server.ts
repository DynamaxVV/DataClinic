import {DataClinicEngine} from '../engine.js';
import {CommandInputs, ContractError, type CommandName} from '../contracts/index.js';
import fs from "node:fs";
import path from "node:path";
import { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { DEFAULT_MAX_MCP_ROWS } from "../gate/duckdb-compiler.js";
import {
  GATE_CHAIN_GENESIS,
  computeGateEntryHash,
  createTableContentHasher,
  normalizeViewSql,
} from "../gate/hash-chain.js";
import { quoteIdent } from "../csv-loader.js";
import type { DataGateMeta, MeteringReceipt } from "../types.js";
import { verifyGateSafe } from "../verify/verifier.js";
import { GateMeteringLedger } from "./metering.js";

import {runQueryGate, lockQueryConnection, loadSemanticConfig, rowCap, type SemanticConfig, type QueryRequest, type Provenance} from '../query-gate/index.js';
export {validateGateMcpSql} from '../query-gate/index.js';

export interface GateQueryEnvelope {
  columns: string[];
  rows: Record<string, unknown>[];
  returned_rows: number;
  truncated: boolean;
  data_gate_meta: DataGateMeta;
  metering_receipt: MeteringReceipt;
}

export interface OpenGateEngineOptions {
  duckdbPath: string;
  meteringPath?: string;
  maxRows?: number;
  semanticPath?: string;
  queryTimeoutMs?: number;
  receiptPath?: string;
  /** Explicit opt-out for minimal synthetic unit fixtures; all real gates must remain verified (default false). */
  skipVerify?: boolean;
}

export interface ExpectedOpenedGateIdentity {
  statBefore: { dev: number; ino: number; size: number; mtimeMs: number };
  canonicalDbPath: string;
  chainHeadHash: string;
  chainEntryCount: number;
  conservation: { raw: number; clean: number; quarantined: number };
  contentHashes: {
    raw_immutable_snapshot: string;
    clean_verified_view: string;
    quarantine_conflicts: string;
  };
}

function statRegularFileNoFollow(filePath: string): fs.Stats {
  let ls: fs.Stats;
  try {
    ls = fs.lstatSync(filePath);
  } catch {
    throw new ContractError(
      "CHAIN_BROKEN",
      `DuckDB gate file disappeared or is inaccessible: ${filePath}`,
    );
  }
  if (ls.isSymbolicLink() || !ls.isFile()) {
    throw new ContractError(
      "CHAIN_BROKEN",
      `DuckDB gate path must be a regular file (symlinks rejected): ${filePath}`,
    );
  }
  let fd: number;
  try {
    fd = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ELOOP") {
      throw new ContractError(
        "CHAIN_BROKEN",
        `Refusing to follow symlinked DuckDB gate file: ${filePath}`,
      );
    }
    throw new ContractError(
      "CHAIN_BROKEN",
      `Failed to open DuckDB gate file for identity verification: ${filePath}`,
    );
  }
  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile() || fstat.dev !== ls.dev || fstat.ino !== ls.ino) {
      throw new ContractError(
        "CHAIN_BROKEN",
        "DuckDB gate file identity changed during symlink-safe stat check",
      );
    }
    return fstat;
  } finally {
    fs.closeSync(fd);
  }
}

async function computeLiveTableContentHash(
  conn: DuckDBConnection,
  tableName: string,
): Promise<{ hash: string; rowCount: number }> {
  const result = await conn.stream(
    `SELECT * FROM ${quoteIdent(tableName)} ORDER BY _row_id ASC;`,
  );
  const hasher = createTableContentHasher(tableName);
  let rowCount = 0;
  try {
    for await (const batch of result.yieldRowObjectJson()) {
      for (const row of batch) {
        hasher.update(row as Record<string, unknown>);
        rowCount += 1;
      }
    }
  } finally {
    result.closeSync();
  }
  return { hash: hasher.digest(), rowCount };
}

const EXPECTED_QUARANTINE_SUMMARY_COLUMNS = [
  "_row_id",
  "primary_key_value",
  "finding_id",
  "conflict_kind",
  "quarantine_reason",
  "quarantined_at",
] as const;

async function describeOpenedRelationColumns(
  conn: DuckDBConnection,
  relationName: string,
): Promise<string[]> {
  const reader = await conn.runAndReadAll(`DESCRIBE ${quoteIdent(relationName)};`);
  return (reader.getRowObjectsJson() as Array<{ column_name?: unknown }>).map((r) =>
    String(r.column_name ?? ""),
  );
}

/**
 * Re-verify file identity (`O_RDONLY | O_NOFOLLOW` + `lstat`/`fstat`), `PRAGMA database_list`
 * canonical path, `_gate_metadata`, full `audit_lineage_log` hash chain recomputation, AND
 * full streaming content hashes of `raw_immutable_snapshot`, `clean_verified_view`, and
 * `quarantine_conflicts` directly on the live opened read-only DuckDB connection to eliminate
 * any TOCTOU swap between `verifyGateSafe` and `DuckDBInstance.create`.
 */
export async function verifyOpenedGateIdentity(
  conn: DuckDBConnection,
  absDb: string,
  expected: ExpectedOpenedGateIdentity,
): Promise<{
  meta: DataGateMeta;
  cleanViewDdl: string;
  estimatedRawCsvTokens: number;
}> {
  const statAfter = statRegularFileNoFollow(absDb);
  if (
    statAfter.dev !== expected.statBefore.dev ||
    statAfter.ino !== expected.statBefore.ino ||
    statAfter.size !== expected.statBefore.size ||
    statAfter.mtimeMs !== expected.statBefore.mtimeMs
  ) {
    throw new ContractError(
      "CHAIN_BROKEN",
      "DuckDB gate file changed between verification and open (file identity mismatch)",
    );
  }

  // Verify the DuckDB connection's attached file matches the verified canonical path
  const dbListReader = await conn.runAndReadAll("PRAGMA database_list;");
  const dbListRows = dbListReader.getRowObjectsJson() as Array<{ file?: unknown }>;
  const attachedFiles = dbListRows
    .map((r) => (typeof r.file === "string" ? r.file.trim() : ""))
    .filter((f) => f.length > 0);
  const canonicalMatches = attachedFiles.some((f) => {
    try {
      return fs.realpathSync(f) === expected.canonicalDbPath;
    } catch {
      return false;
    }
  });
  if (!canonicalMatches) {
    throw new ContractError(
      "CHAIN_BROKEN",
      "Opened DuckDB connection PRAGMA database_list path does not match verified gate file",
    );
  }

  const metaReader = await conn.runAndReadAll(
    "SELECT meta_json, clean_view_ddl, estimated_raw_csv_tokens, chain_head_hash FROM _gate_metadata LIMIT 1;",
  );
  const row = metaReader.getRowObjectsJson()[0] as
    | {
        meta_json?: string;
        clean_view_ddl?: string;
        estimated_raw_csv_tokens?: string | number;
        chain_head_hash?: string;
      }
    | undefined;
  if (!row?.meta_json) {
    throw new ContractError("CHAIN_BROKEN", "Opened DuckDB gate is missing _gate_metadata row");
  }
  const parsedMeta = JSON.parse(String(row.meta_json)) as DataGateMeta;
  const metaChainHead = String(row.chain_head_hash ?? "");
  if (metaChainHead !== expected.chainHeadHash) {
    throw new ContractError(
      "CHAIN_BROKEN",
      `Opened DuckDB gate _gate_metadata.chain_head_hash mismatch (expected ${expected.chainHeadHash}, got ${metaChainHead})`,
    );
  }
  if (
    parsedMeta.raw_row_count !== expected.conservation.raw ||
    parsedMeta.clean_row_count !== expected.conservation.clean ||
    parsedMeta.quarantined_conflict_rows !== expected.conservation.quarantined
  ) {
    throw new ContractError(
      "CHAIN_BROKEN",
      "Opened DuckDB gate conservation metadata changed between verification and open",
    );
  }

  // Walk and recompute the entire audit_lineage_log hash chain directly on the opened connection
  const chainReader = await conn.runAndReadAll(
    "SELECT seq, occurred_at_iso, stage, actor, source_sha256, action_op, affected_rows, detail_json, prev_hash, entry_hash, rules_sha256 FROM audit_lineage_log ORDER BY seq ASC;",
  );
  const chainRows = chainReader.getRowObjectsJson() as Array<{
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
    rules_sha256?: unknown;
  }>;
  if (chainRows.length !== expected.chainEntryCount || chainRows.length === 0) {
    throw new ContractError(
      "CHAIN_BROKEN",
      `Opened DuckDB gate audit_lineage_log entry count mismatch (expected ${expected.chainEntryCount}, got ${chainRows.length})`,
    );
  }
  let expectedPrev = GATE_CHAIN_GENESIS;
  for (let i = 0; i < chainRows.length; i += 1) {
    const entry = chainRows[i];
    const seq = Number(entry.seq);
    const affectedRows = Number(entry.affected_rows);
    const prevHash = String(entry.prev_hash ?? "");
    const entryHash = String(entry.entry_hash ?? "");
    if (seq !== i + 1 || prevHash !== expectedPrev) {
      throw new ContractError(
        "CHAIN_BROKEN",
        `Opened DuckDB gate audit_lineage_log continuity broken at seq ${i + 1}`,
      );
    }
    const recomputed = computeGateEntryHash({
      seq,
      occurredAtIso: String(entry.occurred_at_iso ?? ""),
      stage: String(entry.stage ?? ""),
      actor: String(entry.actor ?? ""),
      sourceSha256: String(entry.source_sha256 ?? ""),
      actionOp: String(entry.action_op ?? ""),
      affectedRows,
      detailJson: String(entry.detail_json ?? ""),
      prevHash,
      rulesSha256: String(entry.rules_sha256 ?? ""),
    });
    if (recomputed !== entryHash) {
      throw new ContractError(
        "CHAIN_BROKEN",
        `Opened DuckDB gate audit_lineage_log hash tamper detected at seq ${seq}`,
      );
    }
    expectedPrev = entryHash;
  }
  if (expectedPrev !== expected.chainHeadHash) {
    throw new ContractError(
      "CHAIN_BROKEN",
      `Opened DuckDB gate recomputed chain head mismatch (expected ${expected.chainHeadHash}, got ${expectedPrev})`,
    );
  }

  // Extract anchored view SQL & excluded columns directly from the verified tail COMPILE_VIEW audit entry
  const tailEntry = chainRows[chainRows.length - 1];
  if (String(tailEntry?.stage ?? "") !== "COMPILE_VIEW") {
    throw new ContractError(
      "CHAIN_BROKEN",
      "Opened DuckDB gate audit_lineage_log tail entry is not COMPILE_VIEW",
    );
  }
  let compileDetail: Record<string, unknown>;
  try {
    const parsedDetail = JSON.parse(String(tailEntry.detail_json ?? ""));
    if (!parsedDetail || typeof parsedDetail !== "object" || Array.isArray(parsedDetail)) {
      throw new Error("not object");
    }
    compileDetail = parsedDetail as Record<string, unknown>;
  } catch {
    throw new ContractError(
      "CHAIN_BROKEN",
      "Opened DuckDB gate COMPILE_VIEW detail_json is malformed",
    );
  }
  const expectedCleanViewSql =
    typeof compileDetail.cleanViewSql === "string" ? compileDetail.cleanViewSql : "";
  const expectedQuarantineViewSql =
    typeof compileDetail.quarantineSummaryViewSql === "string"
      ? compileDetail.quarantineSummaryViewSql
      : "";
  const anchoredExcludedSensitive = Array.isArray(compileDetail.excludedSensitiveColumns)
    ? compileDetail.excludedSensitiveColumns.map(String)
    : [];
  const anchoredDroppedRedundant = Array.isArray(compileDetail.droppedRedundantColumns)
    ? compileDetail.droppedRedundantColumns.map(String)
    : [];

  // Inspect live views directly on the ALREADY OPENED read-only connection:
  // both view SQL definitions and DESCRIBE column lists must match the verified chain and expose zero PII / raw_record_json.
  const viewsReader = await conn.runAndReadAll(
    "SELECT view_name, sql FROM duckdb_views() WHERE schema_name = 'main' AND view_name IN ('quarantine_summary_view', 'clean_verified_view');",
  );
  const viewSqlByName = new Map<string, string>();
  for (const vRow of viewsReader.getRowObjectsJson() as Array<{ view_name?: unknown; sql?: unknown }>) {
    viewSqlByName.set(String(vRow.view_name ?? ""), normalizeViewSql(String(vRow.sql ?? "")));
  }
  const liveCleanViewSql = viewSqlByName.get("clean_verified_view");
  const liveQuarantineViewSql = viewSqlByName.get("quarantine_summary_view");
  if (!liveCleanViewSql || !liveQuarantineViewSql) {
    throw new ContractError(
      "CHAIN_BROKEN",
      "Opened DuckDB gate is missing clean_verified_view or quarantine_summary_view",
    );
  }
  if (!expectedCleanViewSql || liveCleanViewSql !== expectedCleanViewSql) {
    throw new ContractError(
      "CHAIN_BROKEN",
      "Opened DuckDB gate clean_verified_view SQL does not match audited definition",
    );
  }
  if (!expectedQuarantineViewSql || liveQuarantineViewSql !== expectedQuarantineViewSql) {
    throw new ContractError(
      "CHAIN_BROKEN",
      "Opened DuckDB gate quarantine_summary_view SQL does not match audited definition",
    );
  }

  const qViewCols = await describeOpenedRelationColumns(conn, "quarantine_summary_view");
  if (
    qViewCols.length !== EXPECTED_QUARANTINE_SUMMARY_COLUMNS.length ||
    EXPECTED_QUARANTINE_SUMMARY_COLUMNS.some((col, idx) => qViewCols[idx] !== col)
  ) {
    throw new ContractError(
      "CHAIN_BROKEN",
      `Opened DuckDB gate quarantine_summary_view schema mismatch (got [${qViewCols.join(", ")}])`,
    );
  }

  const cleanViewCols = await describeOpenedRelationColumns(conn, "clean_verified_view");
  const cleanViewColsLower = new Set(cleanViewCols.map((c) => c.toLowerCase()));
  const forbiddenCleanCols = new Set<string>([
    "_source_sha256",
    ...anchoredExcludedSensitive.map((c) => c.toLowerCase()),
    ...anchoredDroppedRedundant.map((c) => c.toLowerCase()),
    ...(Array.isArray(parsedMeta.excluded_sensitive_columns)
      ? parsedMeta.excluded_sensitive_columns.map((c) => String(c).toLowerCase())
      : []),
    ...(Array.isArray(parsedMeta.dropped_redundant_columns)
      ? parsedMeta.dropped_redundant_columns.map((c) => String(c).toLowerCase())
      : []),
  ]);
  for (const forbidden of forbiddenCleanCols) {
    if (cleanViewColsLower.has(forbidden)) {
      throw new ContractError(
        "CHAIN_BROKEN",
        `Opened DuckDB gate clean_verified_view exposes excluded column '${forbidden}'`,
      );
    }
  }

  // Exact column parity against DESCRIBE raw_immutable_snapshot minus excluded/dropped/_source_sha256
  // closes silent column drops or renames even when clean_verified_view has 0 rows.
  const rawViewCols = await describeOpenedRelationColumns(conn, "raw_immutable_snapshot");
  const expectedCleanCols = rawViewCols.filter(
    (col) => !forbiddenCleanCols.has(col.toLowerCase()),
  );
  if (
    cleanViewCols.length !== expectedCleanCols.length ||
    expectedCleanCols.some((col, idx) => cleanViewCols[idx] !== col)
  ) {
    throw new ContractError(
      "CHAIN_BROKEN",
      `Opened DuckDB gate clean_verified_view column parity mismatch (expected [${expectedCleanCols.join(", ")}], got [${cleanViewCols.join(", ")}])`,
    );
  }

  // Recompute streaming content hashes of all 3 core relations sequentially on the opened connection
  // (a single DuckDB connection permits one active stream result at a time).
  const rawContent = await computeLiveTableContentHash(conn, "raw_immutable_snapshot");
  const cleanContent = await computeLiveTableContentHash(conn, "clean_verified_view");
  const quarantineContent = await computeLiveTableContentHash(conn, "quarantine_conflicts");
  if (
    rawContent.hash !== expected.contentHashes.raw_immutable_snapshot ||
    rawContent.rowCount !== expected.conservation.raw
  ) {
    throw new ContractError(
      "CHAIN_BROKEN",
      "Opened DuckDB gate raw_immutable_snapshot content hash or row count mismatch",
    );
  }
  if (
    cleanContent.hash !== expected.contentHashes.clean_verified_view ||
    cleanContent.rowCount !== expected.conservation.clean
  ) {
    throw new ContractError(
      "CHAIN_BROKEN",
      "Opened DuckDB gate clean_verified_view content hash or row count mismatch",
    );
  }
  if (
    quarantineContent.hash !== expected.contentHashes.quarantine_conflicts ||
    quarantineContent.rowCount !== expected.conservation.quarantined
  ) {
    throw new ContractError(
      "CHAIN_BROKEN",
      "Opened DuckDB gate quarantine_conflicts content hash or row count mismatch",
    );
  }

  return {
    meta: parsedMeta,
    cleanViewDdl: String(row.clean_view_ddl ?? ""),
    estimatedRawCsvTokens: Number(row.estimated_raw_csv_tokens ?? 1000),
  };
}

/**
 * Core Read-Only DuckDB + Metering Data Gate engine.
 * Can be called directly in tests/UI or mounted over stdio via `createGateMcpServer`.
 */
export class GateReadOnlyEngine {
  readonly duckdbPath: string;
  readonly maxRows: number;
  readonly meta: DataGateMeta;
  readonly cleanViewDdl: string;
  readonly estimatedRawCsvTokens: number;
  readonly metering: GateMeteringLedger;
  private semantic?: SemanticConfig;
  private queryTimeoutMs=5000;
  private queue:Promise<unknown>=Promise.resolve();
  private inFlight = 0;
  private closed = false;
  private resourcesClosed = false;
  private closePromise?: Promise<void>;
  private readonly instance: DuckDBInstance;
  private readonly conn: DuckDBConnection;

  private constructor(params: {
    duckdbPath: string;
    maxRows: number;
    meta: DataGateMeta;
    cleanViewDdl: string;
    estimatedRawCsvTokens: number;
    metering: GateMeteringLedger;
    instance: DuckDBInstance;
    conn: DuckDBConnection;
  }) {
    this.duckdbPath = params.duckdbPath;
    this.maxRows = params.maxRows;
    this.meta = params.meta;
    this.cleanViewDdl = params.cleanViewDdl;
    this.estimatedRawCsvTokens = params.estimatedRawCsvTokens;
    this.metering = params.metering;
    this.instance = params.instance;
    this.conn = params.conn;
  }

  static async open(options: OpenGateEngineOptions): Promise<GateReadOnlyEngine> {
    const absDb = path.resolve(options.duckdbPath);
    if (!fs.existsSync(absDb)) {
      throw new Error(`Verified DuckDB container not found: ${absDb}`);
    }
    let expectedIdentity: ExpectedOpenedGateIdentity | undefined;
    if (options.skipVerify !== true) {
      const statBefore = statRegularFileNoFollow(absDb);
      const canonicalDbPath = fs.realpathSync(absDb);
      const siblingReceipt = path.join(path.dirname(absDb), "gate_receipt.json");
      const receiptPath =
        options.receiptPath ??
        (path.basename(absDb) === "verified_gate.duckdb" && fs.existsSync(siblingReceipt)
          ? siblingReceipt
          : undefined);
      const verified = await verifyGateSafe({ duckdbPath: absDb, receiptPath });
      if (!verified.ok) {
        throw new ContractError(
          verified.code,
          `Gate verification failed before opening read-only MCP engine: ${verified.message}`,
        );
      }
      expectedIdentity = {
        statBefore: {
          dev: statBefore.dev,
          ino: statBefore.ino,
          size: statBefore.size,
          mtimeMs: statBefore.mtimeMs,
        },
        canonicalDbPath,
        chainHeadHash: verified.report.chain.headHash,
        chainEntryCount: verified.report.chain.entryCount,
        conservation: {
          raw: verified.report.conservation.raw,
          clean: verified.report.conservation.clean,
          quarantined: verified.report.conservation.quarantined,
        },
        contentHashes: verified.report.contentHashes,
      };
    }
    const maxRows = rowCap(options.maxRows ?? DEFAULT_MAX_MCP_ROWS);
    const meteringPath =
      options.meteringPath ??
      path.join(path.dirname(absDb), "gate_metering.sqlite");

    const instance = await DuckDBInstance.create(absDb, {
      access_mode: "READ_ONLY",
    });
    const conn = await instance.connect();

    try {
      await lockQueryConnection(conn);
      let parsedMeta: DataGateMeta;
      let cleanViewDdl: string;
      let estimatedRawCsvTokens: number;

      if (expectedIdentity) {
        const verifiedLive = await verifyOpenedGateIdentity(conn, absDb, expectedIdentity);
        parsedMeta = verifiedLive.meta;
        cleanViewDdl = verifiedLive.cleanViewDdl;
        estimatedRawCsvTokens = verifiedLive.estimatedRawCsvTokens;
      } else {
        const metaReader = await conn.runAndReadAll(
          "SELECT meta_json, clean_view_ddl, estimated_raw_csv_tokens FROM _gate_metadata LIMIT 1;",
        );
        const row = metaReader.getRowObjectsJson()[0] as
          | {
              meta_json?: string;
              clean_view_ddl?: string;
              estimated_raw_csv_tokens?: string | number;
            }
          | undefined;
        if (!row?.meta_json) {
          throw new Error(`Invalid Verified DuckDB container: missing _gate_metadata row.`);
        }
        parsedMeta = JSON.parse(String(row.meta_json)) as DataGateMeta;
        cleanViewDdl = String(row.clean_view_ddl ?? "");
        estimatedRawCsvTokens = Number(row.estimated_raw_csv_tokens ?? 1000);
      }
      parsedMeta.read_only_enforced = true;
      parsedMeta.max_rows_cap = maxRows;

      const semanticPath=options.semanticPath??path.join(path.dirname(absDb), "clinic.semantic.yaml");
      const semantic=options.semanticPath || fs.existsSync(semanticPath)?loadSemanticConfig(semanticPath):undefined;
      const metering = new GateMeteringLedger(meteringPath);

      const engine = new GateReadOnlyEngine({
        duckdbPath: absDb,
        maxRows,
        meta: parsedMeta,
        cleanViewDdl,
        estimatedRawCsvTokens,
        metering,
        instance,
        conn,
      });
      engine.semantic=semantic;
      engine.queryTimeoutMs=options.queryTimeoutMs??5000;
      return engine;
    } catch (err) {
      conn.closeSync();
      const maybeClose = (instance as unknown as { closeSync?: () => void }).closeSync;
      maybeClose?.call(instance);
      throw err;
    }
  }

  private enqueue<T>(action:()=>Promise<T>):Promise<T> {
    if (this.closed) {
      return Promise.reject(new ContractError("QUERY_REJECTED", "Gate engine is closed"));
    }
    this.inFlight += 1;
    const next = this.queue.then(async () => {
      try {
        return await action();
      } finally {
        this.inFlight = Math.max(0, this.inFlight - 1);
      }
    });
    this.queue=next.catch(()=>undefined);
    return next;
  }

  inspectSchema() {return this.enqueue(()=>this.executeInspectSchema());}

  private async executeInspectSchema(): Promise<{
    allowed_views: string[];
    clean_view_columns: { name: string; type: string }[];
    clean_view_ddl: string;
    data_gate_meta: DataGateMeta;
    metering_receipt: MeteringReceipt;
  }> {
    const started = performance.now();
    const descReader = await this.conn.runAndReadAll("DESCRIBE clean_verified_view;");
    const cols = descReader.getRowObjectsJson().map((r) => {
      const rec = r as Record<string, unknown>;
      return {
        name: String(rec.column_name ?? ""),
        type: String(rec.column_type ?? "VARCHAR"),
      };
    });

    const body = {
      allowed_views: [
        "clean_verified_view",
        "quarantine_summary_view",
        "audit_lineage_log",
      ],
      clean_view_columns: cols,
      clean_view_ddl: this.cleanViewDdl,
      data_gate_meta: this.meta,
    };
    const serialized = JSON.stringify(body);
    const receipt = this.metering.recordCall({
      toolName: "inspect_gate_schema",
      provenance: "verified",
      datasetVersion: this.meta.source_sha256.slice(0, 12),
      status: "ok",
      rowsScanned: 0,
      rowsReturned: cols.length,
      responseChars: serialized.length,
      estimatedRawCsvTokens: 0,
      latencyMs: performance.now() - started,
    });

    return {
      ...body,
      metering_receipt: receipt,
    };
  }

  queryVerifiedSql(request:QueryRequest, requestedLimit?:number):Promise<GateQueryEnvelope> {
    // Interrupt is connection-wide; serialize requests so one timeout cannot cancel another.
    return this.enqueue(()=>this.executeQuery(request,requestedLimit));
  }

  private async executeQuery(request:QueryRequest,requestedLimit?:number):Promise<GateQueryEnvelope> {
    const started=performance.now();
    const provenance:Provenance=typeof request==='string'?'free_sql':'template' in request?'verified':'metric';
    const sql=typeof request==='string'?request:JSON.stringify(request);
    try {
      const result=await runQueryGate(this.conn,request,{semantic:this.semantic,maxRows:Math.min(this.maxRows,rowCap(requestedLimit??this.maxRows)),timeoutMs:this.queryTimeoutMs});
      const body={columns:result.columns,rows:result.rows,truncated:result.truncated,returned_rows:result.rows.length,data_gate_meta:this.meta};
      const receipt=this.metering.recordCall({
        toolName:'query_verified_sql',datasetVersion:this.meta.source_sha256.slice(0,12),sqlQuery:sql.slice(0,500),
        provenance:result.provenance,status:'ok',
        rowsScanned:result.relations.includes('clean_verified_view')?this.meta.clean_row_count:result.relations.includes('quarantine_summary_view')?this.meta.quarantined_conflict_rows:result.rows.length,
        rowsReturned:result.rows.length,
        responseChars:JSON.stringify(body).length,estimatedRawCsvTokens:this.estimatedRawCsvTokens,latencyMs:performance.now()-started,
      });
      return {...body,metering_receipt:receipt};
    } catch(error) {
      const errMsg = String(error).slice(0, 500);
      this.metering.recordCall({
        toolName:'query_verified_sql',datasetVersion:this.meta.source_sha256.slice(0,12),sqlQuery:sql.slice(0,500),
        provenance,status:'rejected',errorMessage:errMsg,rowsScanned:0,rowsReturned:0,responseChars:errMsg.length,
        estimatedRawCsvTokens:this.estimatedRawCsvTokens,latencyMs:performance.now()-started,
      });
      throw error;
    }
  }

  listQuarantineSummary(limit=20) {return this.enqueue(()=>this.executeQuarantineSummary(limit));}

  private async executeQuarantineSummary(limit:number): Promise<{
    total_quarantined_rows: number;
    by_finding: Record<string, unknown>[];
    sample_quarantined_records: Record<string, unknown>[];
    data_gate_meta: DataGateMeta;
    metering_receipt: MeteringReceipt;
  }> {
    const started = performance.now();
    const safeLimit = Number.isFinite(limit)
      ? Math.max(1, Math.min(this.maxRows, Math.floor(limit)))
      : Math.min(20, this.maxRows);

    const grpReader = await this.conn.runAndReadAll(`
      SELECT
        finding_id,
        conflict_kind,
        COUNT(*) AS quarantined_rows,
        MIN(quarantine_reason) AS reason_summary
      FROM quarantine_summary_view
      GROUP BY finding_id, conflict_kind
      ORDER BY quarantined_rows DESC, finding_id ASC;
    `);
    const sampleReader = await this.conn.runAndReadAll(`
      SELECT *
      FROM quarantine_summary_view
      ORDER BY _row_id ASC
      LIMIT ${safeLimit};
    `);

    const byFinding = grpReader.getRowObjectsJson() as Record<string, unknown>[];
    const samples = sampleReader.getRowObjectsJson() as Record<string, unknown>[];

    const body = {
      total_quarantined_rows: this.meta.quarantined_conflict_rows,
      by_finding: byFinding,
      sample_quarantined_records: samples,
      data_gate_meta: this.meta,
    };
    const serialized = JSON.stringify(body);
    const receipt = this.metering.recordCall({
      toolName: "list_quarantine_summary",
      provenance: "verified",
      datasetVersion: this.meta.source_sha256.slice(0, 12),
      status: "ok",
      rowsScanned: this.meta.quarantined_conflict_rows,
      rowsReturned: samples.length,
      responseChars: serialized.length,
      estimatedRawCsvTokens: 0,
      latencyMs: performance.now() - started,
    });

    return {
      ...body,
      metering_receipt: receipt,
    };
  }

  private finalizeClose(): void {
    if (this.resourcesClosed) return;
    this.resourcesClosed = true;
    this.conn.closeSync();
    const maybeClose = (this.instance as unknown as { closeSync?: () => void }).closeSync;
    maybeClose?.call(this.instance);
    this.metering.close();
  }

  close(): Promise<void> {
    this.closed = true;
    if (this.closePromise) return this.closePromise;
    if (this.inFlight === 0) {
      this.finalizeClose();
      this.closePromise = Promise.resolve();
      return this.closePromise;
    }
    const draining: Promise<void> = this.queue
      .catch(() => undefined)
      .then(() => undefined)
      .finally(() => {
        this.finalizeClose();
      });
    this.closePromise = draining;
    return draining;
  }
}

export const MCP_COMMANDS = {
 inspect_gate_schema:'inspect_gate_schema',
 query_verified_sql:'query',
 get_case_evidence:'get_case_evidence',
 list_quarantine_summary:'list_quarantine_summary',
 get_metering_summary:'get_metering_summary',
} as const satisfies Record<string,CommandName>;
function mcpToolDescriptions(maxRows:number):Record<keyof typeof MCP_COMMANDS,string> {
 return {
  inspect_gate_schema:'Inspect the verified columns of clean_verified_view, excluded PII columns, quarantined conflict count, and Data Gate health metadata before writing SQL. Takes no arguments.',
  query_verified_sql:`Execute a single read-only DuckDB SELECT/WITH query against clean_verified_view, quarantine_summary_view, or audit_lineage_log. Prefer aggregate SQL such as COUNT/SUM/AVG/GROUP BY. MAX_ROWS=${maxRows}; every result includes data_gate_meta and metering_receipt.`,
  get_case_evidence:'Read evidence and the optimistic version for a specific caseId. Not installed in S0; returns ILLEGAL_TRANSITION until the case store is connected.',
  list_quarantine_summary:`List conflict breakdown and sample quarantined primary keys excluded from clean_verified_view. Use quarantine_summary_view rather than raw conflict records. MAX_ROWS=${maxRows}; disclose isolated records when reporting aggregates.`,
  get_metering_summary:'Retrieve cumulative MCP metering statistics: calls, scanned/returned rows, estimated tokens and raw CSV tokens saved. Optional limit selects recent receipts (default 10).',
 };
}
export function createGateFacade(gate:GateReadOnlyEngine, options:{auditPath?:string}={}):DataClinicEngine {
 const defaultAuditPath = gate.metering.sqlitePath === ':memory:' ? undefined : path.join(path.dirname(gate.metering.sqlitePath),'engine_audit.jsonl');
 return new DataClinicEngine({auditPath:options.auditPath??defaultAuditPath,handlers:{
  query:command=>command.type==='query'?gate.queryVerifiedSql(command.sql,command.limit):undefined,
  inspect_gate_schema:()=>gate.inspectSchema(),
  get_case_evidence:()=>{throw new ContractError('ILLEGAL_TRANSITION','Case evidence handler is not installed in S0');},
  list_quarantine_summary:command=>command.type==='list_quarantine_summary'?gate.listQuarantineSummary(command.limit):undefined,
  get_metering_summary:command=>({metering_summary:gate.metering.getSummary(command.type==='get_metering_summary'?command.limit??10:10),data_gate_meta:gate.meta}),
 }});
}
export function executeMcpCommand(engine:DataClinicEngine,name:string,args:Record<string,unknown>) {
 const type=Object.hasOwn(MCP_COMMANDS,name)?MCP_COMMANDS[name as keyof typeof MCP_COMMANDS]:undefined;
 // A supplied discriminant is an extra input property, never a principal override.
 if ('type' in args) return engine.execute({type:'invalid'},'downstream-agent');
 return engine.execute({...args,type:type??name},'downstream-agent');
}

/**
 * Build an official MCP Server bound to a `GateReadOnlyEngine` instance.
 */
export function createGateMcpServer(engine: GateReadOnlyEngine, options:{auditPath?:string}={}): Server {
  const server = new Server(
    {
      name: "dataclinic-trusted-data-gate",
      version: engine.meta.gate_version,
    },
    {
      capabilities: {
        tools: {},
      },
      instructions:
        `Trusted Read-Only Data Gate for '${engine.meta.source_file}' (SHA-256: ${engine.meta.source_sha256.slice(0, 12)}). ` +
        `Query 'clean_verified_view' for verified, PII-redacted records (${engine.meta.clean_row_count} clean rows; ` +
        `${engine.meta.quarantined_conflict_rows} conflicting rows isolated in 'quarantine_summary_view'). ` +
        `Always disclose quarantined_conflict_rows from data_gate_meta when reporting aggregate statistics.`,
    },
  );

  const facade = createGateFacade(engine,options);
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: Object.entries(MCP_COMMANDS).map(([name, command]) => ({
      name, description: mcpToolDescriptions(engine.maxRows)[name as keyof typeof MCP_COMMANDS],
      inputSchema: CommandInputs[command],
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    const result = await executeMcpCommand(facade, request.params.name, request.params.arguments ?? {});
    return {isError: !result.ok, content:[{type:'text',text:JSON.stringify(result,null,2)}]};
  });

  return server;
}

/**
 * Start the Read-Only Metering MCP Server over stdio for Claude Desktop / Cursor / Cherry Studio / Dify.
 */
export async function runStdioGateMcpServer(
  options: OpenGateEngineOptions,
): Promise<void> {
  const engine = await GateReadOnlyEngine.open(options);
  const server = createGateMcpServer(engine);
  const transport = new StdioServerTransport();

  const cleanup = (): void => {
    try {
      engine.close();
    } catch {
      // Ignore close error on exit
    }
  };
  process.once("SIGINT", () => {
    cleanup();
    process.exit(0);
  });
  process.once("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });

  await server.connect(transport);
}
