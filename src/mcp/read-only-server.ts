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
import { GateMeteringLedger } from "./metering.js";

const FORBIDDEN_SQL_KEYWORDS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "DROP",
  "ALTER",
  "CREATE",
  "REPLACE",
  "TRUNCATE",
  "COPY",
  "EXPORT",
  "IMPORT",
  "ATTACH",
  "DETACH",
  "LOAD",
  "INSTALL",
  "PRAGMA",
  "SET",
  "RESET",
  "CALL",
  "VACUUM",
  "CHECKPOINT",
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "TRANSACTION",
]);

/**
 * Internal tables & DuckDB external file readers strictly off-limits to downstream AI Agents
 * so prompt-injected queries can never bypass `clean_verified_view` to read raw PII columns!
 */
const FORBIDDEN_RELATIONS_OR_FUNCS = new Set([
  "RAW_IMMUTABLE_SNAPSHOT",
  "_REPAIRED_STAGE_TABLE",
  "_GATE_METADATA",
  "QUARANTINE_CONFLICTS",
  "READ_CSV",
  "READ_CSV_AUTO",
  "READ_PARQUET",
  "READ_JSON",
  "READ_JSON_AUTO",
  "READ_JSON_OBJECTS",
  "READ_TEXT",
  "READ_BLOB",
  "SQLITE_SCAN",
  "SQLITE_ATTACH",
  "GLOB",
  "DUCKDB_SECRETS",
  "DUCKDB_SETTINGS",
]);

interface ScannedSql {
  tokens: string[];
  identifiers: string[];
  hasInnerSemicolon: boolean;
}

function scanDuckSql(sql: string): ScannedSql {
  const tokens: string[] = [];
  const identifiers: string[] = [];
  let hasInnerSemicolon = false;
  let seenSemicolon = false;

  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < n && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    if (ch === "'") {
      if (seenSemicolon) hasInnerSemicolon = true;
      i += 1;
      while (i < n) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '"') {
      if (seenSemicolon) hasInnerSemicolon = true;
      i += 1;
      let ident = "";
      while (i < n) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          ident += '"';
          i += 2;
          continue;
        }
        if (sql[i] === '"') {
          i += 1;
          break;
        }
        ident += sql[i];
        i += 1;
      }
      if (ident) identifiers.push(ident.toUpperCase());
      continue;
    }
    if (ch === ";") {
      if (seenSemicolon) hasInnerSemicolon = true;
      seenSemicolon = true;
      i += 1;
      continue;
    }
    if (seenSemicolon) {
      hasInnerSemicolon = true;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < n && /[A-Za-z0-9_$]/.test(sql[i])) i += 1;
      const word = sql.slice(start, i).toUpperCase();
      tokens.push(word);
      identifiers.push(word);
      continue;
    }
    i += 1;
  }

  return { tokens, identifiers, hasInnerSemicolon };
}

/**
 * Validate MCP query SQL:
 * 1. Single read-only `SELECT` or `WITH` statement only;
 * 2. Blocks DDL/DML/administrative keywords;
 * 3. Blocks direct access to `raw_immutable_snapshot`, `_repaired_stage_table`, raw `quarantine_conflicts`
 *    (agents must use PII-safe `clean_verified_view`, `quarantine_summary_view`, or `audit_lineage_log`),
 *    and blocks DuckDB file-reading functions (`read_csv`, `read_parquet`, etc.).
 */
export function validateGateMcpSql(rawSql: string): string {
  const trimmed = rawSql.trim();
  if (!trimmed) {
    throw new Error("SQL query cannot be empty.");
  }

  const { tokens, identifiers, hasInnerSemicolon } = scanDuckSql(trimmed);
  if (hasInnerSemicolon) {
    throw new Error("Multiple SQL statements are forbidden in Data Gate MCP.");
  }
  if (tokens.length === 0) {
    throw new Error("SQL query contains no executable statement.");
  }
  const first = tokens[0];
  if (first !== "SELECT" && first !== "WITH") {
    throw new Error(`Only read-only SELECT or WITH queries are permitted (got '${first}').`);
  }

  for (const tok of tokens) {
    if (FORBIDDEN_SQL_KEYWORDS.has(tok)) {
      throw new Error(`Forbidden mutating/admin SQL keyword '${tok}' blocked by Data Gate.`);
    }
  }

  for (const ident of identifiers) {
    if (FORBIDDEN_RELATIONS_OR_FUNCS.has(ident)) {
      throw new Error(
        `Access denied to restricted relation or table function '${ident}'. Query 'clean_verified_view', 'quarantine_summary_view', or 'audit_lineage_log' instead.`,
      );
    }
  }

  return trimmed.replace(/;+\s*$/, "");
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
    const maxRows = Math.max(
      1,
      Math.min(DEFAULT_MAX_MCP_ROWS, options.maxRows ?? DEFAULT_MAX_MCP_ROWS),
    );
    const meteringPath =
      options.meteringPath ??
      path.join(path.dirname(absDb), "gate_metering.sqlite");

    const instance = await DuckDBInstance.create(absDb, {
      access_mode: "READ_ONLY",
    });
    const conn = await instance.connect();

    try {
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
      const parsedMeta = JSON.parse(String(row.meta_json)) as DataGateMeta;
      parsedMeta.read_only_enforced = true;
      parsedMeta.max_rows_cap = maxRows;

      const metering = new GateMeteringLedger(meteringPath);

      return new GateReadOnlyEngine({
        duckdbPath: absDb,
        maxRows,
        meta: parsedMeta,
        cleanViewDdl: String(row.clean_view_ddl ?? ""),
        estimatedRawCsvTokens: Number(row.estimated_raw_csv_tokens ?? 1000),
        metering,
        instance,
        conn,
      });
    } catch (err) {
      conn.closeSync();
      const maybeClose = (instance as unknown as { closeSync?: () => void }).closeSync;
      maybeClose?.call(instance);
      throw err;
    }
  }

  async inspectSchema(): Promise<{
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
      datasetVersion: this.meta.source_sha256.slice(0, 12),
      status: "ok",
      rowsScanned: 0,
      rowsReturned: cols.length,
      responseChars: serialized.length,
      estimatedRawCsvTokens: this.estimatedRawCsvTokens,
      latencyMs: performance.now() - started,
    });

    return {
      ...body,
      metering_receipt: receipt,
    };
  }

  async queryVerifiedSql(rawSql: string, requestedLimit?: number): Promise<GateQueryEnvelope> {
    const started = performance.now();
    const datasetVer = this.meta.source_sha256.slice(0, 12);

    let cleanSql: string;
    try {
      cleanSql = validateGateMcpSql(rawSql);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.metering.recordCall({
        toolName: "query_verified_sql",
        datasetVersion: datasetVer,
        sqlQuery: rawSql.slice(0, 500),
        status: "rejected",
        errorMessage: msg,
        rowsScanned: 0,
        rowsReturned: 0,
        responseChars: msg.length,
        estimatedRawCsvTokens: this.estimatedRawCsvTokens,
        latencyMs: performance.now() - started,
      });
      throw err;
    }

    const effectiveCap = Math.max(
      1,
      Math.min(this.maxRows, Math.floor(requestedLimit ?? this.maxRows)),
    );

    try {
      const wrappedSql = `SELECT * FROM (${cleanSql}) AS _gate_subq LIMIT ${effectiveCap + 1}`;
      const reader = await this.conn.runAndReadAll(wrappedSql);
      const allRows = reader.getRowObjectsJson() as Record<string, unknown>[];
      const truncated = allRows.length > effectiveCap;
      const rows = truncated ? allRows.slice(0, effectiveCap) : allRows;
      const columns = reader.columnNames();

      const upper = cleanSql.toUpperCase();
      const rowsScanned = upper.includes("CLEAN_VERIFIED_VIEW")
        ? this.meta.clean_row_count
        : upper.includes("QUARANTINE_SUMMARY_VIEW")
          ? this.meta.quarantined_conflict_rows
          : rows.length;

      const draftPayload = {
        columns,
        rows,
        returned_rows: rows.length,
        truncated,
        data_gate_meta: this.meta,
      };
      const serialized = JSON.stringify(draftPayload);
      const receipt = this.metering.recordCall({
        toolName: "query_verified_sql",
        datasetVersion: datasetVer,
        sqlQuery: cleanSql.slice(0, 500),
        status: "ok",
        rowsScanned,
        rowsReturned: rows.length,
        responseChars: serialized.length,
        estimatedRawCsvTokens: this.estimatedRawCsvTokens,
        latencyMs: performance.now() - started,
      });

      return {
        ...draftPayload,
        metering_receipt: receipt,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.metering.recordCall({
        toolName: "query_verified_sql",
        datasetVersion: datasetVer,
        sqlQuery: cleanSql.slice(0, 500),
        status: "rejected",
        errorMessage: msg,
        rowsScanned: 0,
        rowsReturned: 0,
        responseChars: msg.length,
        estimatedRawCsvTokens: this.estimatedRawCsvTokens,
        latencyMs: performance.now() - started,
      });
      throw err;
    }
  }

  async listQuarantineSummary(limit = 20): Promise<{
    total_quarantined_rows: number;
    by_finding: Record<string, unknown>[];
    sample_quarantined_records: Record<string, unknown>[];
    data_gate_meta: DataGateMeta;
    metering_receipt: MeteringReceipt;
  }> {
    const started = performance.now();
    const safeLimit = Math.max(1, Math.min(this.maxRows, Math.floor(limit)));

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
      datasetVersion: this.meta.source_sha256.slice(0, 12),
      status: "ok",
      rowsScanned: this.meta.quarantined_conflict_rows,
      rowsReturned: samples.length,
      responseChars: serialized.length,
      estimatedRawCsvTokens: this.estimatedRawCsvTokens,
      latencyMs: performance.now() - started,
    });

    return {
      ...body,
      metering_receipt: receipt,
    };
  }

  close(): void {
    this.conn.closeSync();
    const maybeClose = (this.instance as unknown as { closeSync?: () => void }).closeSync;
    maybeClose?.call(this.instance);
    this.metering.close();
  }
}

/**
 * Build an official MCP Server bound to a `GateReadOnlyEngine` instance.
 */
export function createGateMcpServer(engine: GateReadOnlyEngine): Server {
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

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "inspect_gate_schema",
        description:
          "Inspect the verified columns of `clean_verified_view`, excluded PII columns, quarantined conflict count, and Data Gate health metadata before writing SQL.",
        inputSchema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
      },
      {
        name: "query_verified_sql",
        description:
          `Execute a read-only DuckDB SELECT/WITH query against 'clean_verified_view', 'quarantine_summary_view', or 'audit_lineage_log'. ` +
          `Hard-capped at ${engine.maxRows} rows per call and attaches 'data_gate_meta' + 'metering_receipt'.`,
        inputSchema: {
          type: "object",
          properties: {
            sql: {
              type: "string",
              description:
                "Single DuckDB SELECT or WITH query against clean_verified_view (prefer aggregate SQL such as COUNT/SUM/AVG/GROUP BY).",
            },
            limit: {
              type: "number",
              description: `Optional row limit (1 to ${engine.maxRows}, default ${engine.maxRows}).`,
            },
          },
          required: ["sql"],
          additionalProperties: false,
        },
      },
      {
        name: "list_quarantine_summary",
        description:
          "List conflict breakdown and sample quarantined primary keys excluded from `clean_verified_view` so you can accurately report isolated records.",
        inputSchema: {
          type: "object",
          properties: {
            limit: {
              type: "number",
              description: `Max sample quarantined records to return (1 to ${engine.maxRows}, default 20).`,
            },
          },
          additionalProperties: false,
        },
      },
      {
        name: "get_metering_summary",
        description:
          "Retrieve cumulative MCP call metering ledger statistics (calls, scanned/returned rows, estimated tokens & raw CSV tokens saved).",
        inputSchema: {
          type: "object",
          properties: {
            limit: {
              type: "number",
              description: "Number of recent call receipts to include (default 10).",
            },
          },
          additionalProperties: false,
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params.name;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;

    try {
      if (toolName === "inspect_gate_schema") {
        const res = await engine.inspectSchema();
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      }

      if (toolName === "query_verified_sql") {
        const sql = typeof args.sql === "string" ? args.sql : "";
        const limit = typeof args.limit === "number" ? args.limit : undefined;
        const res = await engine.queryVerifiedSql(sql, limit);
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      }

      if (toolName === "list_quarantine_summary") {
        const limit = typeof args.limit === "number" ? args.limit : 20;
        const res = await engine.listQuarantineSummary(limit);
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      }

      if (toolName === "get_metering_summary") {
        const limit = typeof args.limit === "number" ? args.limit : 10;
        const summary = engine.metering.getSummary(limit);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  metering_summary: summary,
                  data_gate_meta: engine.meta,
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      return {
        isError: true,
        content: [{ type: "text", text: `Unknown tool '${toolName}'.` }],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                error: msg,
                data_gate_meta: engine.meta,
              },
              null,
              2,
            ),
          },
        ],
      };
    }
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
