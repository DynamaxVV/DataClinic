import { randomBytes } from "node:crypto";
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
import {
  PLACEHOLDER_EXACT_RE,
  PrivacyChain,
  columnKind,
  columnRules,
  detectAutoFreeTextColumnsFromRows,
  detectValueDrivenShortPiiColumns,
  freeTextColumn,
  isMaskedValue,
  isMintedPlaceholderNerHit,
  isNonPiiColumn,
  isPrivacySentinel,
  isValidTransformedValue,
  pseudonymWithDigest,
  redactWithBoundedConvergence,
  valueRules,
  type LocalNerBackend,
  type RuntimeDetection,
} from "../privacy/index.js";
import type {
  DataGateMeta,
  MeteringReceipt,
  TransformedSensitiveColumnMeta,
} from "../types.js";
import { verifyGateSafe } from "../verify/verifier.js";
import { GateMeteringLedger } from "./metering.js";
import type { CallerQuotaPolicy, MeteringExporter } from "./billing.js";
import type { GateAccessGuard } from "./guard.js";

import {runQueryGate, lockQueryConnection, loadSemanticConfig, rowCap, type SemanticConfig, type QueryRequest, type Provenance} from '../query-gate/index.js';
export {validateGateMcpSql} from '../query-gate/index.js';

export type McpToolProfile = "local" | "commerce";

export interface GateCallContext {
  datasetId?: string;
  callerId?: string;
  quotaOverride?: CallerQuotaPolicy;
  paymentRef?: string;
  guard?: GateAccessGuard;
  exporter?: MeteringExporter;
  maxOffset?: number;
  profile?: McpToolProfile;
  billingMode?: string;
}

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
  /** Optional local NER backend for read-only MCP return-layer free-text scanning. */
  nerBackend?: LocalNerBackend;
  /** Enable return-layer PII/free-text scanning on non-audit query results (default true). */
  redactFreeText?: boolean;
  /** Explicit opt-out for minimal synthetic unit fixtures; all real gates must remain verified (default false). */
  skipVerify?: boolean;
}

interface McpRedactionState {
  pseudonymKey: Buffer;
  chain: PrivacyChain;
  fingerprints: Map<string, string>;
  cleanViewCols: Set<string>;
  autoFreeTextCols: Set<string>;
  shortPiiCols: Map<string, "NAME" | "ACCOUNT">;
  allowedExposedLower: Set<string>;
  transformedCols: Map<string, TransformedSensitiveColumnMeta>;
}

const AUDIT_META_COLS = new Set([
  "_row_id",
  "_source_sha256",
  "finding_id",
  "conflict_kind",
  "quarantined_rows",
  "quarantined_at",
  "seq",
  "seq_id",
  "occurred_at",
  "occurred_at_iso",
  "stage",
  "actor",
  "action_op",
  "prev_hash",
  "entry_hash",
  "rules_sha256",
  "source_sha256",
]);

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
  readonly chainHeadHash: string;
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
  private readonly nerBackend?: LocalNerBackend;
  private readonly redactFreeText: boolean;
  private redactionStatePromise?: Promise<McpRedactionState>;

  private constructor(params: {
    duckdbPath: string;
    maxRows: number;
    meta: DataGateMeta;
    cleanViewDdl: string;
    estimatedRawCsvTokens: number;
    chainHeadHash: string;
    metering: GateMeteringLedger;
    instance: DuckDBInstance;
    conn: DuckDBConnection;
    nerBackend?: LocalNerBackend;
    redactFreeText: boolean;
  }) {
    this.duckdbPath = params.duckdbPath;
    this.maxRows = params.maxRows;
    this.meta = params.meta;
    this.cleanViewDdl = params.cleanViewDdl;
    this.estimatedRawCsvTokens = params.estimatedRawCsvTokens;
    this.chainHeadHash = params.chainHeadHash;
    this.metering = params.metering;
    this.instance = params.instance;
    this.conn = params.conn;
    this.nerBackend = params.nerBackend;
    this.redactFreeText = params.redactFreeText;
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
      let chainHeadHash = "";

      if (expectedIdentity) {
        const verifiedLive = await verifyOpenedGateIdentity(conn, absDb, expectedIdentity);
        parsedMeta = verifiedLive.meta;
        cleanViewDdl = verifiedLive.cleanViewDdl;
        estimatedRawCsvTokens = verifiedLive.estimatedRawCsvTokens;
        chainHeadHash = expectedIdentity.chainHeadHash;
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
        try {
          const headReader = await conn.runAndReadAll(
            "SELECT chain_head_hash FROM _gate_metadata LIMIT 1;",
          );
          const headVal = (headReader.getRowObjectsJson()[0] as { chain_head_hash?: unknown } | undefined)?.chain_head_hash;
          if (typeof headVal === "string" && headVal) chainHeadHash = headVal;
        } catch {
          // Synthetic test fixtures may omit chain_head_hash
        }
        if (!chainHeadHash) {
          try {
            const tailReader = await conn.runAndReadAll(
              "SELECT entry_hash FROM audit_lineage_log ORDER BY seq DESC LIMIT 1;",
            );
            const tailVal = (tailReader.getRowObjectsJson()[0] as { entry_hash?: unknown } | undefined)?.entry_hash;
            if (typeof tailVal === "string" && tailVal) chainHeadHash = tailVal;
          } catch {
            // Synthetic test fixtures may omit audit_lineage_log
          }
        }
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
        chainHeadHash,
        metering,
        instance,
        conn,
        nerBackend: options.nerBackend,
        redactFreeText: options.redactFreeText !== false,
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

  hasStructuredSemantic(): boolean {
    return Boolean(
      this.semantic &&
        (Object.keys(this.semantic.metrics).length > 0 ||
          Object.keys(this.semantic.templates).length > 0),
    );
  }

  getSemanticCatalog(): {
    has_semantic_config: boolean;
    metrics: Array<Record<string, unknown>>;
    templates: Array<Record<string, unknown>>;
  } {
    if (!this.semantic) {
      return { has_semantic_config: false, metrics: [], templates: [] };
    }
    const metrics = Object.entries(this.semantic.metrics).map(([name, m]) => ({
      name,
      column: m.column,
      dimensions: m.dimensions,
      filters: m.filters ?? {},
      has_non_additive_guard: Boolean(m.nonAdditive && m.nonAdditive.length > 0),
    }));
    const templates = Object.entries(this.semantic.templates).map(([name, t]) => ({
      name,
      parameters: t.parameters,
    }));
    return {
      has_semantic_config: metrics.length > 0 || templates.length > 0,
      metrics,
      templates,
    };
  }

  private notifyExporter(
    callCtx: GateCallContext | undefined,
    receipt: MeteringReceipt,
    status: "ok" | "rejected",
  ): void {
    const exporter = callCtx?.exporter;
    if (!exporter) return;
    try {
      const maybePromise = exporter.onMetered({
        callId: receipt.call_id,
        occurredAt: new Date().toISOString(),
        ...(callCtx?.datasetId !== undefined ? { datasetId: callCtx.datasetId } : {}),
        ...(callCtx?.callerId !== undefined ? { callerId: callCtx.callerId } : {}),
        toolName: receipt.tool_name,
        provenance: receipt.provenance,
        status,
        billable: Boolean(receipt.billable),
        chargeUnits: Number(receipt.charge_units ?? 0),
        ...(receipt.payment_ref !== undefined ? { paymentRef: receipt.payment_ref } : {}),
        rowsScanned: receipt.rows_scanned,
        rowsReturned: receipt.rows_returned,
        estimatedTokens: receipt.estimated_tokens,
        estimatedRawTokensSaved: receipt.estimated_raw_tokens_saved,
        latencyMs: receipt.latency_ms,
      });
      if (maybePromise && typeof (maybePromise as Promise<void>).catch === "function") {
        void (maybePromise as Promise<void>).catch(() => {});
      }
    } catch {
      // Exporter failures must never disrupt read-only query delivery
    }
  }

  inspectSchema(callCtx?: GateCallContext) {
    return this.enqueue(() => this.executeInspectSchema(callCtx));
  }

  private async executeInspectSchema(callCtx?: GateCallContext): Promise<{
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
      datasetId: callCtx?.datasetId,
      callerId: callCtx?.callerId,
      billable: false,
      chargeUnits: 0,
      status: "ok",
      rowsScanned: 0,
      rowsReturned: cols.length,
      responseChars: serialized.length,
      estimatedRawCsvTokens: 0,
      latencyMs: performance.now() - started,
    });
    this.notifyExporter(callCtx, receipt, "ok");

    return {
      ...body,
      metering_receipt: receipt,
    };
  }

  async inspectDataContract(callCtx?: GateCallContext) {
    const release = callCtx?.guard?.acquireSlot({
      callerId: callCtx.callerId ?? "local",
      quotaOverride: callCtx.quotaOverride,
    });
    try {
      return await this.enqueue(() => this.executeInspectDataContract(callCtx));
    } finally {
      release?.();
    }
  }

  private async executeInspectDataContract(callCtx?: GateCallContext) {
    const started = performance.now();
    const descReader = await this.conn.runAndReadAll("DESCRIBE clean_verified_view;");
    const cols = descReader.getRowObjectsJson().map((r) => {
      const rec = r as Record<string, unknown>;
      return {
        name: String(rec.column_name ?? ""),
        type: String(rec.column_type ?? "VARCHAR"),
      };
    });

    let quarantineBreakdown: Record<string, unknown>[] = [];
    try {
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
      const rawBreakdown = grpReader.getRowObjectsJson() as Record<string, unknown>[];
      quarantineBreakdown = await this.redactResultRows(rawBreakdown, ["quarantine_summary_view"]);
    } catch {
      quarantineBreakdown = [];
    }

    const rawRows = Number(this.meta.raw_row_count ?? this.meta.clean_row_count ?? 0);
    const cleanRows = Number(this.meta.clean_row_count ?? 0);
    const quarantinedRows = Number(this.meta.quarantined_conflict_rows ?? 0);
    const extraDedup = (this.meta as DataGateMeta & { deduplicated_rows?: number }).deduplicated_rows;
    const deduplicatedRows = Math.max(
      0,
      Number(extraDedup ?? rawRows - cleanRows - quarantinedRows),
    );

    const profile: McpToolProfile = callCtx?.profile ?? "local";
    const semanticCatalog = this.getSemanticCatalog();
    const billableTools = [
      ...(semanticCatalog.has_semantic_config ? ["query_verified_metric"] : []),
      "query_verified_sql",
    ];
    const freeTools =
      profile === "commerce"
        ? ["inspect_data_contract"]
        : [
            "inspect_data_contract",
            "inspect_gate_schema",
            "list_quarantine_summary",
            "get_metering_summary",
          ];
    const callerQuota =
      callCtx?.guard && callCtx?.callerId
        ? {
            ...callCtx.guard.getQuotaSnapshot(
              callCtx.callerId,
              this.metering,
              callCtx.quotaOverride,
            ),
          }
        : undefined;

    const body = {
      contract_version: "dataclinic.contract/v1",
      ...(callCtx?.datasetId !== undefined ? { dataset_id: callCtx.datasetId } : {}),
      source_file: String(this.meta.source_file ?? "verified_gate.duckdb"),
      source_sha256: this.meta.source_sha256,
      chain_head_hash: this.chainHeadHash,
      data_health_index: Number(this.meta.data_health_index ?? 100),
      health_grade: String(this.meta.health_grade ?? "A"),
      conservation: {
        raw: rawRows,
        clean: cleanRows,
        quarantined: quarantinedRows,
        deduplicated: deduplicatedRows,
      },
      excluded_sensitive_columns: Array.isArray(this.meta.excluded_sensitive_columns)
        ? this.meta.excluded_sensitive_columns
        : [],
      clean_view_columns: cols,
      quarantine_breakdown: quarantineBreakdown,
      semantic_catalog: semanticCatalog,
      access_policy: {
        profile,
        max_rows_per_query: this.maxRows,
        ...(callCtx?.maxOffset !== undefined ? { max_offset: callCtx.maxOffset } : {}),
        billing_mode: callCtx?.billingMode ?? "local-key",
        free_tools: freeTools,
        billable_tools: billableTools,
        ...(callerQuota !== undefined ? { caller_quota: callerQuota } : {}),
      },
      data_gate_meta: this.meta,
    };
    const serialized = JSON.stringify(body);
    const receipt = this.metering.recordCall({
      toolName: "inspect_data_contract",
      provenance: "verified",
      datasetVersion: this.meta.source_sha256.slice(0, 12),
      datasetId: callCtx?.datasetId,
      callerId: callCtx?.callerId,
      billable: false,
      chargeUnits: 0,
      status: "ok",
      rowsScanned: 0,
      rowsReturned: cols.length,
      responseChars: serialized.length,
      estimatedRawCsvTokens: 0,
      latencyMs: performance.now() - started,
    });
    this.notifyExporter(callCtx, receipt, "ok");

    return {
      ...body,
      metering_receipt: receipt,
    };
  }

  async queryVerifiedSql(
    request: QueryRequest,
    requestedLimit?: number,
    callCtx?: GateCallContext,
  ): Promise<GateQueryEnvelope> {
    const release = callCtx?.guard?.acquireSlot({
      callerId: callCtx.callerId ?? "local",
      quotaOverride: callCtx.quotaOverride,
    });
    try {
      // Interrupt is connection-wide; serialize requests so one timeout cannot cancel another.
      return await this.enqueue(() => this.executeQuery(request, requestedLimit, callCtx));
    } finally {
      release?.();
    }
  }

  private getRedactionState(): Promise<McpRedactionState> {
    if (!this.redactionStatePromise) {
      this.redactionStatePromise = this.initRedactionState();
    }
    return this.redactionStatePromise;
  }

  private async initRedactionState(): Promise<McpRedactionState> {
    const excludedLower = new Set(
      (this.meta.excluded_sensitive_columns ?? []).map((c) => c.toLowerCase()),
    );
    const allowedExposedLower = new Set(
      (this.meta.allowed_exposed_columns ?? [])
        .map((c) => c.toLowerCase())
        .filter((c) => !excludedLower.has(c)),
    );
    const transformedCols = new Map<string, TransformedSensitiveColumnMeta>();
    for (const item of this.meta.transformed_sensitive_columns ?? []) {
      const lower = item.column.toLowerCase();
      if (!excludedLower.has(lower)) {
        transformedCols.set(lower, item);
      }
    }
    const skipAutoDetectLower = new Set<string>([
      ...allowedExposedLower,
      ...transformedCols.keys(),
    ]);
    const cleanViewCols = new Set<string>();
    let sampleCleanRows: Record<string, unknown>[] = [];
    try {
      const descReader = await this.conn.runAndReadAll("DESCRIBE clean_verified_view;");
      for (const r of descReader.getRowObjectsJson()) {
        const colName = String((r as Record<string, unknown>).column_name ?? "");
        if (colName) cleanViewCols.add(colName);
      }
      const sampleReader = await this.conn.runAndReadAll("SELECT * FROM clean_verified_view LIMIT 60;");
      sampleCleanRows = sampleReader.getRowObjectsJson() as Record<string, unknown>[];
    } catch {
      // Synthetic query-gate test fixtures may not expose standard clean_verified_view rows
    }

    const autoFreeTextCols = detectAutoFreeTextColumnsFromRows(
      [...cleanViewCols],
      sampleCleanRows,
      { allowedExposedColumns: skipAutoDetectLower },
    );
    for (const col of this.meta.auto_free_text_columns ?? []) {
      const lower = col.toLowerCase();
      if (excludedLower.has(lower) || skipAutoDetectLower.has(lower)) continue;
      if (cleanViewCols.size === 0 || cleanViewCols.has(col)) {
        autoFreeTextCols.add(col);
      }
    }
    const shortPiiCols = await detectValueDrivenShortPiiColumns(
      [...cleanViewCols],
      sampleCleanRows,
      {
        nerBackend: this.nerBackend,
        allowedExposedColumns: skipAutoDetectLower,
      },
    );

    const chain = new PrivacyChain(this.nerBackend);
    for (const [col, kind] of shortPiiCols) {
      for (const row of sampleCleanRows) {
        const val = row[col];
        if (val !== null && val !== undefined) {
          chain.known.addExplicit(String(val), kind);
        }
      }
      if (cleanViewCols.has(col)) {
        try {
          const qCol = quoteIdent(col);
          const shortReader = await this.conn.runAndReadAll(
            `SELECT DISTINCT CAST(${qCol} AS VARCHAR) AS v FROM clean_verified_view WHERE ${qCol} IS NOT NULL AND TRIM(CAST(${qCol} AS VARCHAR)) <> '' LIMIT 2000;`,
          );
          for (const row of shortReader.getRowObjectsJson()) {
            const raw = (row as { v?: unknown }).v;
            if (raw !== null && raw !== undefined) {
              chain.known.addExplicit(String(raw), kind);
            }
          }
        } catch {
          // Minimal test views fall back cleanly to sampled values
        }
      }
    }
    try {
      const tblReader = await this.conn.runAndReadAll(
        "SELECT COUNT(*) AS cnt FROM information_schema.tables WHERE table_schema = 'main' AND table_name = 'raw_immutable_snapshot';",
      );
      const tblCnt = Number(
        (tblReader.getRowObjectsJson()[0] as { cnt?: string | number } | undefined)?.cnt ?? 0,
      );
      if (tblCnt > 0) {
        const snapDesc = await this.conn.runAndReadAll("DESCRIBE raw_immutable_snapshot;");
        const snapCols = snapDesc
          .getRowObjectsJson()
          .map((r) => String((r as Record<string, unknown>).column_name ?? ""))
          .filter(Boolean);
        for (const col of snapCols) {
          if (col === "_row_id" || col === "_source_sha256") continue;
          const lower = col.toLowerCase();
          if (allowedExposedLower.has(lower)) continue;
          const transformedMeta = transformedCols.get(lower);
          if (!excludedLower.has(lower) && !transformedMeta && !columnKind(col)) continue;

          const qCol = quoteIdent(col);
          const valReader = await this.conn.runAndReadAll(
            `SELECT DISTINCT CAST(${qCol} AS VARCHAR) AS v FROM raw_immutable_snapshot WHERE ${qCol} IS NOT NULL AND TRIM(CAST(${qCol} AS VARCHAR)) <> '' LIMIT 2000;`,
          );
          for (const row of valReader.getRowObjectsJson()) {
            const raw = (row as { v?: unknown }).v;
            if (raw === null || raw === undefined) continue;
            const text = String(raw);
            for (const s of columnRules(text, col)) {
              chain.known.add(text.slice(s.start, s.end), s.kind);
            }
            for (const s of valueRules(text, col)) {
              chain.known.add(text.slice(s.start, s.end), s.kind);
            }
            if (excludedLower.has(lower) || transformedMeta) {
              const trimmed = text.trim();
              if (
                trimmed.length >= 2 &&
                !PLACEHOLDER_EXACT_RE.test(trimmed) &&
                !isPrivacySentinel(trimmed) &&
                !isMaskedValue(trimmed)
              ) {
                chain.known.addExplicit(
                  trimmed,
                  transformedMeta?.kind ?? columnKind(col) ?? "NAME",
                );
              }
            }
          }
        }
      }
    } catch {
      // Minimal fixtures without raw_immutable_snapshot skip cross-column seeding
    }

    return {
      pseudonymKey: randomBytes(32),
      chain,
      fingerprints: new Map<string, string>(),
      cleanViewCols,
      autoFreeTextCols,
      shortPiiCols,
      allowedExposedLower,
      transformedCols,
    };
  }

  private async redactMcpString(
    text: string,
    column: string,
    freeText: boolean,
    state: McpRedactionState,
  ): Promise<string> {
    const shortKind = column ? state.shortPiiCols.get(column) : undefined;
    const detectWithShort = async (candidate: string): Promise<RuntimeDetection[]> => {
      const detected = await state.chain.detect(candidate, column, freeText, false);
      if (shortKind) {
        const trimmed = candidate.trim();
        if (
          trimmed &&
          !isPrivacySentinel(trimmed) &&
          !PLACEHOLDER_EXACT_RE.test(trimmed) &&
          columnRules(candidate, column).length === 0
        ) {
          const start = candidate.indexOf(trimmed);
          if (start >= 0) {
            return [
              { kind: shortKind, by: "column-rules", column, start, end: start + trimmed.length, confidence: 1 },
              ...detected,
            ];
          }
        }
      }
      return detected;
    };

    const trackPseudonym = (kind: RuntimeDetection["kind"], raw: string): string => {
      const { placeholder, digest } = pseudonymWithDigest(kind, raw, state.pseudonymKey);
      const existing = state.fingerprints.get(placeholder);
      if (existing !== undefined && existing !== digest) {
        throw new ContractError("OUTBOUND_BLOCKED", "Pseudonym collision");
      }
      state.fingerprints.set(placeholder, digest);
      return placeholder;
    };

    const { text: out, minted } = await redactWithBoundedConvergence({
      text,
      detect: detectWithShort,
      pseudonymize: trackPseudonym,
    });
    if (out === text) return text;

    const residual = (await detectWithShort(out)).filter(
      (hit) => !isMintedPlaceholderNerHit(out, hit, minted),
    );
    if (residual.length > 0) {
      throw new ContractError(
        "OUTBOUND_BLOCKED",
        "MCP outbound privacy checks failed: residual PII detected",
      );
    }
    return out;
  }

  private async redactMcpValue(
    val: unknown,
    effectiveCol: string,
    isFreeText: boolean,
    state: McpRedactionState,
    depth = 0,
  ): Promise<unknown> {
    if (depth > 16 || val === null || val === undefined || typeof val === "boolean") {
      return val;
    }
    if (typeof val === "number") {
      const checkNumericLeak =
        freeTextColumn.test(effectiveCol) ||
        state.autoFreeTextCols.has(effectiveCol) ||
        state.shortPiiCols.has(effectiveCol) ||
        (depth > 0 && isFreeText);
      if (!Number.isFinite(val) || !checkNumericLeak) {
        return val;
      }
      const asStr = String(val);
      const redacted = await this.redactMcpString(asStr, effectiveCol, true, state);
      return redacted === asStr ? val : redacted;
    }
    if (typeof val === "string") {
      return val === "" ? val : this.redactMcpString(val, effectiveCol, isFreeText, state);
    }
    if (Array.isArray(val)) {
      return Promise.all(
        val.map((item) => this.redactMcpValue(item, effectiveCol, isFreeText, state, depth + 1)),
      );
    }
    if (typeof val === "object") {
      const outObj: Record<string, unknown> = {};
      for (const [k, childVal] of Object.entries(val as Record<string, unknown>)) {
        const childFree = isFreeText || freeTextColumn.test(k);
        outObj[k] = await this.redactMcpValue(childVal, effectiveCol || k, childFree, state, depth + 1);
      }
      return outObj;
    }
    return val;
  }

  private async redactResultRows(
    rows: Record<string, unknown>[],
    relations: readonly string[],
    taintedFreeTextOutputs?: readonly string[],
  ): Promise<Record<string, unknown>[]> {
    if (!this.redactFreeText || rows.length === 0) return rows;
    if (relations.length === 1 && relations[0] === "audit_lineage_log") return rows;

    const state = await this.getRedactionState();
    const autoFreeLower = new Set([...state.autoFreeTextCols].map((c) => c.toLowerCase()));
    const cleanViewLower = new Set([...state.cleanViewCols].map((c) => c.toLowerCase()));
    const taintedLower = new Set((taintedFreeTextOutputs ?? []).map((c) => c.toLowerCase()));
    const auditOnlyQuery =
      relations.length > 0 &&
      relations.every(
        (rel) => rel === "audit_lineage_log" || rel === "quarantine_summary_view",
      );
    const outRows: Record<string, unknown>[] = [];

    for (const row of rows) {
      const cleanRow: Record<string, unknown> = {};
      for (const [col, val] of Object.entries(row)) {
        if (val === null || val === undefined || val === "") {
          cleanRow[col] = val;
          continue;
        }
        const effectiveCol =
          col === "primary_key_value" && this.meta.primary_key ? this.meta.primary_key : col;
        const colLower = col.toLowerCase();
        const effLower = effectiveCol.toLowerCase();
        const isSafeRowIdCol =
          col === "_row_id" &&
          !taintedLower.has(colLower) &&
          (typeof val === "number" || (typeof val === "string" && /^\d+$/.test(val.trim())));
        if (
          isSafeRowIdCol ||
          (auditOnlyQuery && AUDIT_META_COLS.has(col) && !taintedLower.has(colLower))
        ) {
          cleanRow[col] = val;
          continue;
        }
        const isBaseFreeText =
          col === "reason_summary" ||
          col === "quarantine_reason" ||
          freeTextColumn.test(effectiveCol) ||
          autoFreeLower.has(effLower);
        const isTaintedAlias = taintedLower.has(colLower) && !isBaseFreeText;
        if (
          !isTaintedAlias &&
          (state.allowedExposedLower.has(colLower) || state.allowedExposedLower.has(effLower))
        ) {
          cleanRow[col] = val;
          continue;
        }
        const transformedMeta = !isTaintedAlias
          ? (state.transformedCols.get(effLower) ?? state.transformedCols.get(colLower))
          : undefined;
        if (
          transformedMeta &&
          typeof val === "string" &&
          isValidTransformedValue(val, transformedMeta.decision, transformedMeta.kind)
        ) {
          cleanRow[col] = val;
          continue;
        }
        const isAliasedOrComputed =
          state.cleanViewCols.size > 0 &&
          col !== "primary_key_value" &&
          !cleanViewLower.has(colLower) &&
          !isNonPiiColumn(col);
        const isFreeText = isBaseFreeText || isTaintedAlias || isAliasedOrComputed;
        const redactionCol = isTaintedAlias ? "" : effectiveCol;
        cleanRow[col] = await this.redactMcpValue(val, redactionCol, isFreeText, state);
      }
      outRows.push(cleanRow);
    }
    return outRows;
  }

  private async executeQuery(
    request: QueryRequest,
    requestedLimit?: number,
    callCtx?: GateCallContext,
  ): Promise<GateQueryEnvelope> {
    const started = performance.now();
    const provenance: Provenance =
      typeof request === "string" ? "free_sql" : "template" in request ? "verified" : "metric";
    const toolName = typeof request === "string" ? "query_verified_sql" : "query_verified_metric";
    const sql = typeof request === "string" ? request : JSON.stringify(request);
    const baseMaxRows = Math.min(this.maxRows, rowCap(requestedLimit ?? this.maxRows));
    let budgetReservation: { effectiveMaxRows: number; settle: () => void } | undefined;
    try {
      budgetReservation = callCtx?.guard?.reserveDailyBudget({
        callerId: callCtx.callerId ?? "local",
        ledger: this.metering,
        isBillable: true,
        requestedMaxRows: baseMaxRows,
        quotaOverride: callCtx.quotaOverride,
      });
      let mcpFreeTextCols: ReadonlySet<string> | undefined;
      if (this.redactFreeText) {
        const redactionState = await this.getRedactionState();
        const combined = new Set<string>([
          ...redactionState.autoFreeTextCols,
          ...redactionState.shortPiiCols.keys(),
        ]);
        for (const col of redactionState.cleanViewCols) {
          const lower = col.toLowerCase();
          if (
            !redactionState.allowedExposedLower.has(lower) &&
            !redactionState.transformedCols.has(lower) &&
            freeTextColumn.test(col)
          ) {
            combined.add(col);
          }
        }
        for (const qCol of ["quarantine_reason", "reason_summary"]) {
          if (!redactionState.allowedExposedLower.has(qCol)) {
            combined.add(qCol);
          }
        }
        if (combined.size > 0) {
          mcpFreeTextCols = combined;
        }
      }
      const result = await runQueryGate(this.conn, request, {
        semantic: this.semantic,
        maxRows: budgetReservation ? budgetReservation.effectiveMaxRows : baseMaxRows,
        maxOffset: callCtx?.maxOffset,
        timeoutMs: this.queryTimeoutMs,
        freeTextColumns: mcpFreeTextCols,
      });
      const safeRows = await this.redactResultRows(result.rows, result.relations, result.taintedFreeTextOutputs);
      const body = {
        columns: result.columns,
        rows: safeRows,
        truncated: result.truncated,
        returned_rows: safeRows.length,
        data_gate_meta: this.meta,
      };
      const receipt = this.metering.recordCall({
        toolName,
        datasetVersion: this.meta.source_sha256.slice(0, 12),
        datasetId: callCtx?.datasetId,
        callerId: callCtx?.callerId,
        billable: true,
        chargeUnits: 1,
        paymentRef: callCtx?.paymentRef,
        sqlQuery: sql.slice(0, 500),
        provenance: result.provenance,
        status: "ok",
        rowsScanned: result.relations.includes("clean_verified_view")
          ? this.meta.clean_row_count
          : result.relations.includes("quarantine_summary_view")
            ? this.meta.quarantined_conflict_rows
            : safeRows.length,
        rowsReturned: safeRows.length,
        responseChars: JSON.stringify(body).length,
        estimatedRawCsvTokens: this.estimatedRawCsvTokens,
        latencyMs: performance.now() - started,
      });
      this.notifyExporter(callCtx, receipt, "ok");
      return { ...body, metering_receipt: receipt };
    } catch (error) {
      const errMsg = String(error).slice(0, 500);
      const rejReceipt = this.metering.recordCall({
        toolName,
        datasetVersion: this.meta.source_sha256.slice(0, 12),
        datasetId: callCtx?.datasetId,
        callerId: callCtx?.callerId,
        billable: false,
        chargeUnits: 0,
        paymentRef: callCtx?.paymentRef,
        sqlQuery: sql.slice(0, 500),
        provenance,
        status: "rejected",
        errorMessage: errMsg,
        rowsScanned: 0,
        rowsReturned: 0,
        responseChars: errMsg.length,
        estimatedRawCsvTokens: this.estimatedRawCsvTokens,
        latencyMs: performance.now() - started,
      });
      this.notifyExporter(callCtx, rejReceipt, "rejected");
      throw error;
    } finally {
      budgetReservation?.settle();
    }
  }

  listQuarantineSummary(limit = 20, callCtx?: GateCallContext) {
    return this.enqueue(() => this.executeQuarantineSummary(limit, callCtx));
  }

  private async executeQuarantineSummary(limit: number, callCtx?: GateCallContext): Promise<{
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

    const rawByFinding = grpReader.getRowObjectsJson() as Record<string, unknown>[];
    const rawSamples = sampleReader.getRowObjectsJson() as Record<string, unknown>[];
    const byFinding = await this.redactResultRows(rawByFinding, ["quarantine_summary_view"]);
    const samples = await this.redactResultRows(rawSamples, ["quarantine_summary_view"]);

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
      datasetId: callCtx?.datasetId,
      callerId: callCtx?.callerId,
      billable: false,
      chargeUnits: 0,
      status: "ok",
      rowsScanned: this.meta.quarantined_conflict_rows,
      rowsReturned: samples.length,
      responseChars: serialized.length,
      estimatedRawCsvTokens: 0,
      latencyMs: performance.now() - started,
    });
    this.notifyExporter(callCtx, receipt, "ok");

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
  inspect_data_contract: "inspect_data_contract",
  inspect_gate_schema: "inspect_gate_schema",
  query_verified_metric: "query_verified_metric",
  query_verified_sql: "query",
  list_quarantine_summary: "list_quarantine_summary",
  get_metering_summary: "get_metering_summary",
} as const satisfies Record<string, CommandName>;

export type McpToolName = keyof typeof MCP_COMMANDS;

export function getExposedMcpTools(
  engine: GateReadOnlyEngine,
  profile: McpToolProfile = "local",
): McpToolName[] {
  const hasMetric = engine.hasStructuredSemantic();
  if (profile === "commerce") {
    return [
      "inspect_data_contract",
      ...(hasMetric ? (["query_verified_metric"] as const) : []),
      "query_verified_sql",
    ];
  }
  return [
    "inspect_data_contract",
    "inspect_gate_schema",
    ...(hasMetric ? (["query_verified_metric"] as const) : []),
    "query_verified_sql",
    "list_quarantine_summary",
    "get_metering_summary",
  ];
}

function mcpToolDescriptions(maxRows: number): Record<McpToolName, string> {
  return {
    inspect_data_contract:
      "FREE inspection contract: returns clean_verified_view columns & types, data_health_index, row conservation counts, excluded PII columns, quarantine breakdown, SHA-256 verification anchors, available metrics/templates catalog, and caller quota policy.",
    inspect_gate_schema:
      "Inspect the verified columns of clean_verified_view, excluded PII columns, quarantined conflict count, and Data Gate health metadata before writing SQL. Takes no arguments.",
    query_verified_metric:
      `BILLABLE structured query (preferred when semantic metrics/templates exist): query a pre-audited metric ({ metric, filters }) or reviewed template ({ template, parameters }) with automatic numeric casting and mix-guard enforcement. MAX_ROWS=${maxRows}.`,
    query_verified_sql:
      `BILLABLE SQL query: execute a single read-only DuckDB SELECT/WITH query against clean_verified_view, quarantine_summary_view, or audit_lineage_log. All business columns in clean_verified_view are stored as VARCHAR; wrap numeric columns with CAST(NULLIF(TRIM(col), '') AS DOUBLE) inside SUM/AVG/MIN/MAX. MAX_ROWS=${maxRows}; every result includes data_gate_meta and metering_receipt.`,
    list_quarantine_summary:
      `List conflict breakdown and sample quarantined primary keys excluded from clean_verified_view. Use quarantine_summary_view rather than raw conflict records. MAX_ROWS=${maxRows}; disclose isolated records when reporting aggregates.`,
    get_metering_summary:
      "Retrieve cumulative MCP metering statistics: calls, scanned/returned rows, estimated tokens and raw CSV tokens saved. Optional limit selects recent receipts (default 10).",
  };
}

export interface CreateGateFacadeOptions {
  auditPath?: string;
  profile?: McpToolProfile;
  callContext?: GateCallContext;
  allowedTools?: ReadonlySet<string>;
}

export function createGateFacade(
  gate: GateReadOnlyEngine,
  options: CreateGateFacadeOptions = {},
): DataClinicEngine {
  const defaultAuditPath =
    gate.metering.sqlitePath === ":memory:"
      ? undefined
      : path.join(path.dirname(gate.metering.sqlitePath), "engine_audit.jsonl");
  const profile: McpToolProfile = options.profile ?? options.callContext?.profile ?? "local";
  const callCtx: GateCallContext | undefined = options.callContext
    ? { ...options.callContext, profile }
    : { profile };
  const allowedTools = options.allowedTools ?? new Set<string>(getExposedMcpTools(gate, profile));

  const assertExposed = (toolName: McpToolName): void => {
    if (!allowedTools.has(toolName)) {
      throw new ContractError(
        "CAPABILITY_REQUIRED",
        `Tool '${toolName}' is not exposed in '${profile}' MCP profile`,
      );
    }
  };

  return new DataClinicEngine({
    auditPath: options.auditPath ?? defaultAuditPath,
    handlers: {
      inspect_data_contract: () => {
        assertExposed("inspect_data_contract");
        return gate.inspectDataContract(callCtx);
      },
      inspect_gate_schema: () => {
        assertExposed("inspect_gate_schema");
        return gate.inspectSchema(callCtx);
      },
      query: (command) => {
        assertExposed("query_verified_sql");
        return command.type === "query"
          ? gate.queryVerifiedSql(command.sql, command.limit, callCtx)
          : undefined;
      },
      query_verified_metric: (command) => {
        assertExposed("query_verified_metric");
        if (command.type !== "query_verified_metric") return undefined;
        const hasMetric = typeof command.metric === "string" && command.metric.length > 0;
        const hasTemplate = typeof command.template === "string" && command.template.length > 0;
        if (hasMetric === hasTemplate) {
          throw new ContractError(
            "SCHEMA_INVALID",
            "Specify either 'metric' or 'template' (mutually exclusive).",
          );
        }
        if (hasMetric) {
          if (command.parameters !== undefined) {
            throw new ContractError(
              "SCHEMA_INVALID",
              "'parameters' is only valid with 'template'; use 'filters' with 'metric'.",
            );
          }
          return gate.queryVerifiedSql(
            { metric: command.metric!, filters: command.filters ?? {} },
            command.limit,
            callCtx,
          );
        }
        if (command.filters !== undefined) {
          throw new ContractError(
            "SCHEMA_INVALID",
            "'filters' is only valid with 'metric'; use 'parameters' with 'template'.",
          );
        }
        return gate.queryVerifiedSql(
          { template: command.template!, parameters: command.parameters ?? {} },
          command.limit,
          callCtx,
        );
      },
      list_quarantine_summary: (command) => {
        assertExposed("list_quarantine_summary");
        return command.type === "list_quarantine_summary"
          ? gate.listQuarantineSummary(command.limit, callCtx)
          : undefined;
      },
      get_metering_summary: (command) => {
        assertExposed("get_metering_summary");
        return {
          metering_summary: gate.metering.getSummary(
            command.type === "get_metering_summary" ? (command.limit ?? 10) : 10,
          ),
          data_gate_meta: gate.meta,
        };
      },
    },
  });
}

export function executeMcpCommand(
  engine: DataClinicEngine,
  name: string,
  args: Record<string, unknown>,
) {
  const type = Object.hasOwn(MCP_COMMANDS, name)
    ? MCP_COMMANDS[name as keyof typeof MCP_COMMANDS]
    : undefined;
  // A supplied discriminant is an extra input property, never a principal override.
  if ("type" in args) return engine.execute({ type: "invalid" }, "downstream-agent");
  return engine.execute({ ...args, type: type ?? name }, "downstream-agent");
}

export interface CreateGateMcpServerOptions {
  auditPath?: string;
  profile?: McpToolProfile;
  datasetId?: string;
  maxOffset?: number;
  callerContext?: GateCallContext;
  guard?: GateAccessGuard;
  exporter?: MeteringExporter;
}

/**
 * Build an official MCP Server bound to a `GateReadOnlyEngine` instance.
 */
export function createGateMcpServer(
  engine: GateReadOnlyEngine,
  options: CreateGateMcpServerOptions = {},
): Server {
  const profile: McpToolProfile = options.profile ?? options.callerContext?.profile ?? "local";
  const mergedCallContext: GateCallContext = {
    ...(options.callerContext ?? {}),
    ...(options.datasetId !== undefined ? { datasetId: options.datasetId } : {}),
    ...(options.maxOffset !== undefined ? { maxOffset: options.maxOffset } : {}),
    ...(options.guard !== undefined ? { guard: options.guard } : {}),
    ...(options.exporter !== undefined ? { exporter: options.exporter } : {}),
    profile,
  };
  const exposedTools = getExposedMcpTools(engine, profile);
  const exposedSet = new Set<string>(exposedTools);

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
        `Profile='${profile}'. Call 'inspect_data_contract' first (free) to inspect verified columns, health score, quarantine breakdown, and available semantic metrics. ` +
        `Query 'clean_verified_view' for verified, PII-redacted records (${engine.meta.clean_row_count} clean rows; ` +
        `${engine.meta.quarantined_conflict_rows} conflicting rows isolated in 'quarantine_summary_view'). ` +
        `Always disclose quarantined_conflict_rows from data_gate_meta when reporting aggregate statistics.`,
    },
  );

  const facade = createGateFacade(engine, {
    auditPath: options.auditPath,
    profile,
    callContext: mergedCallContext,
    allowedTools: exposedSet,
  });
  const descriptions = mcpToolDescriptions(engine.maxRows);

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: exposedTools.map((name) => ({
      name,
      description: descriptions[name],
      inputSchema: CommandInputs[MCP_COMMANDS[name]],
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const result = await executeMcpCommand(
      facade,
      request.params.name,
      request.params.arguments ?? {},
    );
    return { isError: !result.ok, content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  });

  return server;
}

/**
 * Start the Read-Only Metering MCP Server over stdio for Claude Desktop / Cursor / Cherry Studio / Dify.
 */
export async function runStdioGateMcpServer(
  options: OpenGateEngineOptions & {
    profile?: McpToolProfile;
    maxOffset?: number;
  },
): Promise<void> {
  const engine = await GateReadOnlyEngine.open(options);
  const server = createGateMcpServer(engine, {
    profile: options.profile ?? "local",
    maxOffset: options.maxOffset,
  });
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
