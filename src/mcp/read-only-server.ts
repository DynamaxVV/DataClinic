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
  chainHeadHash: string;
  chainEntryCount: number;
  conservation: { raw: number; clean: number; quarantined: number };
}

/**
 * Re-verify file identity (dev/ino/size/mtimeMs) and live database cryptographic anchors
 * (`_gate_metadata.chain_head_hash`, conservation counts, and `audit_lineage_log` entry count +
 * head `entry_hash`) on the already-opened read-only DuckDB connection to close the TOCTOU window
 * between `verifyGateSafe` and `DuckDBInstance.create`.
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
  let statAfter: fs.Stats;
  try {
    statAfter = fs.statSync(absDb);
  } catch {
    throw new ContractError(
      "CHAIN_BROKEN",
      "DuckDB gate file disappeared between verification and open",
    );
  }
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
  const headReader = await conn.runAndReadAll(
    "SELECT COUNT(*)::BIGINT AS cnt, (SELECT entry_hash FROM audit_lineage_log ORDER BY seq DESC LIMIT 1) AS head_hash FROM audit_lineage_log;",
  );
  const headRow = headReader.getRowObjectsJson()[0] as
    | { cnt?: string | number; head_hash?: string }
    | undefined;
  const liveCount = Number(headRow?.cnt ?? -1);
  const liveHead = String(headRow?.head_hash ?? "");
  if (liveCount !== expected.chainEntryCount || liveHead !== expected.chainHeadHash) {
    throw new ContractError(
      "CHAIN_BROKEN",
      `Opened DuckDB gate audit_lineage_log mismatch (expected ${expected.chainEntryCount}/${expected.chainHeadHash}, got ${liveCount}/${liveHead})`,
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
      const statBefore = fs.statSync(absDb);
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
        chainHeadHash: verified.report.chain.headHash,
        chainEntryCount: verified.report.chain.entryCount,
        conservation: {
          raw: verified.report.conservation.raw,
          clean: verified.report.conservation.clean,
          quarantined: verified.report.conservation.quarantined,
        },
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
