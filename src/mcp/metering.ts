import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ContractError } from "../contracts/envelope.js";
import type { MeteringReceipt } from "../types.js";

export interface RecordMeteringInput {
  provenance?: MeteringReceipt["provenance"];
  toolName: string;
  datasetVersion: string;
  datasetId?: string;
  callerId?: string;
  billable?: boolean;
  chargeUnits?: number;
  paymentRef?: string;
  exportStatus?: string;
  sqlQuery?: string;
  status: "ok" | "rejected";
  errorMessage?: string;
  rowsScanned: number;
  rowsReturned: number;
  responseChars: number;
  estimatedRawCsvTokens: number;
  latencyMs: number;
}

export interface CallerDailyUsage {
  totalAttempts: number;
  okCalls: number;
  billableCalls: number;
  rowsReturned: number;
}

export interface MeteringLedgerSummary {
  byTool: Record<string, { calls: number; rowsReturned: number }>;
  byProvenance: Record<string, { calls: number; rowsReturned: number }>;
  byCaller: Record<string, { calls: number; billableCalls: number; rowsReturned: number }>;
  byDataset: Record<string, { calls: number; billableCalls: number; rowsReturned: number }>;
  totalCalls: number;
  okCalls: number;
  rejectedCalls: number;
  totalRowsScanned: number;
  totalRowsReturned: number;
  totalEstimatedTokens: number;
  totalEstimatedRawTokensSaved: number;
  recentCalls: {
    provenance: MeteringReceipt["provenance"];
    callId: string;
    occurredAt: string;
    toolName: string;
    datasetId?: string;
    callerId?: string;
    billable: boolean;
    chargeUnits: number;
    status: string;
    rowsReturned: number;
    estimatedTokens: number;
    latencyMs: number;
  }[];
}

const MIGRATED_COLUMNS: ReadonlyArray<[string, string]> = [
  ["provenance", "TEXT NOT NULL DEFAULT 'free_sql'"],
  ["dataset_id", "TEXT"],
  ["caller_id", "TEXT"],
  ["billable", "INTEGER NOT NULL DEFAULT 0"],
  ["charge_units", "REAL NOT NULL DEFAULT 0"],
  ["payment_ref", "TEXT"],
  ["export_status", "TEXT NOT NULL DEFAULT 'none'"],
];

export class GateMeteringLedger {
  readonly sqlitePath: string;
  private readonly db: DatabaseSync;

  constructor(sqlitePath: string) {
    this.sqlitePath = sqlitePath === ":memory:" ? ":memory:" : path.resolve(sqlitePath);
    let expectedFileIdentity: { dev: number; ino: number } | undefined;
    if (this.sqlitePath !== ":memory:") {
      fs.mkdirSync(path.dirname(this.sqlitePath), { recursive: true });
      try {
        const preStat = fs.lstatSync(this.sqlitePath);
        if (preStat.isSymbolicLink() || !preStat.isFile()) {
          throw new ContractError(
            "SCHEMA_INVALID",
            `Refusing to open symlink or non-regular metering ledger: ${this.sqlitePath}`,
          );
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }

      const openFlags =
        fs.constants.O_RDWR |
        fs.constants.O_CREAT |
        (fs.constants.O_NOFOLLOW ?? 0);
      let fd: number;
      try {
        fd = fs.openSync(this.sqlitePath, openFlags, 0o600);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ELOOP") {
          throw new ContractError(
            "SCHEMA_INVALID",
            `Refusing to follow symlink for metering ledger: ${this.sqlitePath}`,
          );
        }
        throw err;
      }
      try {
        const fdStat = fs.fstatSync(fd);
        if (!fdStat.isFile()) {
          throw new ContractError(
            "SCHEMA_INVALID",
            `Metering ledger path is not a regular file: ${this.sqlitePath}`,
          );
        }
        expectedFileIdentity = { dev: fdStat.dev, ino: fdStat.ino };
        try {
          fs.fchmodSync(fd, 0o600);
        } catch {
          // Ignore fchmod failures on non-POSIX filesystems
        }
      } finally {
        fs.closeSync(fd);
      }
    }
    this.db = new DatabaseSync(this.sqlitePath);
    if (expectedFileIdentity) {
      let postStat: fs.Stats;
      try {
        postStat = fs.lstatSync(this.sqlitePath);
      } catch (err) {
        this.db.close();
        throw err;
      }
      if (
        postStat.isSymbolicLink() ||
        !postStat.isFile() ||
        postStat.dev !== expectedFileIdentity.dev ||
        postStat.ino !== expectedFileIdentity.ino
      ) {
        this.db.close();
        throw new ContractError(
          "SCHEMA_INVALID",
          `Metering ledger identity changed during open (possible symlink race): ${this.sqlitePath}`,
        );
      }
    }
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS mcp_call_metering (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          call_id TEXT NOT NULL UNIQUE,
          occurred_at TEXT NOT NULL,
          tool_name TEXT NOT NULL,
          dataset_version TEXT NOT NULL,
          sql_query TEXT,
          status TEXT NOT NULL,
          error_message TEXT,
          rows_scanned INTEGER NOT NULL,
          rows_returned INTEGER NOT NULL,
          estimated_tokens INTEGER NOT NULL,
          estimated_raw_tokens_saved INTEGER NOT NULL,
          latency_ms INTEGER NOT NULL,
          provenance TEXT NOT NULL DEFAULT 'free_sql',
          dataset_id TEXT,
          caller_id TEXT,
          billable INTEGER NOT NULL DEFAULT 0,
          charge_units REAL NOT NULL DEFAULT 0,
          payment_ref TEXT,
          export_status TEXT NOT NULL DEFAULT 'none'
        );
      `);
      const columns = this.db.prepare("PRAGMA table_info(mcp_call_metering)").all();
      const existing = new Set(columns.map((c) => String(c.name ?? "")));
      for (const [colName, colDef] of MIGRATED_COLUMNS) {
        if (existing.has(colName)) continue;
        try {
          this.db.exec(`ALTER TABLE mcp_call_metering ADD COLUMN ${colName} ${colDef}`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/duplicate column name/i.test(msg)) throw err;
        }
      }
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_mcp_metering_caller_time ON mcp_call_metering (caller_id, occurred_at);",
      );
      this.db.exec("COMMIT;");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback errors if transaction already ended
      }
      throw err;
    }
  }

  recordCall(input: RecordMeteringInput): MeteringReceipt {
    const callId = `mc_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const occurredAt = new Date().toISOString();
    const estimatedTokens = Math.max(1, Math.ceil(input.responseChars / 3.5));
    const estimatedSaved =
      input.status === "ok"
        ? Math.max(0, input.estimatedRawCsvTokens - estimatedTokens)
        : 0;
    const latencyMs = Math.max(0, Math.round(input.latencyMs));
    const sqlQuery = input.sqlQuery !== undefined ? input.sqlQuery.slice(0, 500) : null;
    const errorMessage = input.errorMessage !== undefined ? input.errorMessage.slice(0, 500) : null;
    const datasetId = input.datasetId ?? null;
    const callerId = input.callerId ?? null;
    const billableBool = Boolean(input.billable);
    const chargeUnits =
      input.chargeUnits !== undefined && Number.isFinite(input.chargeUnits)
        ? Math.max(0, input.chargeUnits)
        : billableBool && input.status === "ok"
          ? 1
          : 0;
    const paymentRef = input.paymentRef ?? null;
    const exportStatus = input.exportStatus ?? "none";

    this.db
      .prepare(
        `INSERT INTO mcp_call_metering (
           call_id, occurred_at, tool_name, dataset_version, sql_query,
           status, error_message, rows_scanned, rows_returned,
           estimated_tokens, estimated_raw_tokens_saved, latency_ms, provenance,
           dataset_id, caller_id, billable, charge_units, payment_ref, export_status
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        callId,
        occurredAt,
        input.toolName,
        input.datasetVersion,
        sqlQuery,
        input.status,
        errorMessage,
        input.rowsScanned,
        input.rowsReturned,
        estimatedTokens,
        estimatedSaved,
        latencyMs,
        input.provenance ?? "free_sql",
        datasetId,
        callerId,
        billableBool ? 1 : 0,
        chargeUnits,
        paymentRef,
        exportStatus,
      );

    return {
      provenance: input.provenance ?? "free_sql",
      call_id: callId,
      tool_name: input.toolName,
      dataset_version: input.datasetVersion,
      ...(input.datasetId !== undefined ? { dataset_id: input.datasetId } : {}),
      ...(input.callerId !== undefined ? { caller_id: input.callerId } : {}),
      billable: billableBool,
      charge_units: chargeUnits,
      ...(input.paymentRef !== undefined ? { payment_ref: input.paymentRef } : {}),
      rows_scanned: input.rowsScanned,
      rows_returned: input.rowsReturned,
      estimated_tokens: estimatedTokens,
      estimated_raw_tokens_saved: estimatedSaved,
      latency_ms: latencyMs,
    };
  }

  getCallerDailyUsage(callerId: string, utcDatePrefix?: string): CallerDailyUsage {
    const dayPrefix = utcDatePrefix ?? new Date().toISOString().slice(0, 10);
    const dayStart = `${dayPrefix}T00:00:00.000Z`;
    const dayEnd = `${dayPrefix}T23:59:59.999Z`;
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total_attempts,
           COALESCE(SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END), 0) AS ok_calls,
           COALESCE(SUM(CASE WHEN billable = 1 AND status = 'ok' THEN 1 ELSE 0 END), 0) AS billable_calls,
           COALESCE(SUM(CASE WHEN billable = 1 AND status = 'ok' THEN rows_returned ELSE 0 END), 0) AS rows_returned
         FROM mcp_call_metering
         WHERE caller_id = ? AND occurred_at >= ? AND occurred_at <= ?`,
      )
      .get(callerId, dayStart, dayEnd) as Record<string, unknown>;
    return {
      totalAttempts: Number(row.total_attempts ?? 0),
      okCalls: Number(row.ok_calls ?? 0),
      billableCalls: Number(row.billable_calls ?? 0),
      rowsReturned: Number(row.rows_returned ?? 0),
    };
  }

  getBreakdownByCaller(): Record<
    string,
    { calls: number; billableCalls: number; rowsReturned: number }
  > {
    const rows = this.db
      .prepare(
        `SELECT
           COALESCE(caller_id, 'local') AS k,
           COUNT(*) AS calls,
           COALESCE(SUM(CASE WHEN billable = 1 AND status = 'ok' THEN 1 ELSE 0 END), 0) AS billable_calls,
           COALESCE(SUM(rows_returned), 0) AS rows_returned
         FROM mcp_call_metering
         GROUP BY COALESCE(caller_id, 'local')`,
      )
      .all() as Record<string, unknown>[];
    return Object.fromEntries(
      rows.map((r) => [
        String(r.k),
        {
          calls: Number(r.calls ?? 0),
          billableCalls: Number(r.billable_calls ?? 0),
          rowsReturned: Number(r.rows_returned ?? 0),
        },
      ]),
    );
  }

  getBreakdownByDataset(): Record<
    string,
    { calls: number; billableCalls: number; rowsReturned: number }
  > {
    const rows = this.db
      .prepare(
        `SELECT
           COALESCE(dataset_id, 'default') AS k,
           COUNT(*) AS calls,
           COALESCE(SUM(CASE WHEN billable = 1 AND status = 'ok' THEN 1 ELSE 0 END), 0) AS billable_calls,
           COALESCE(SUM(rows_returned), 0) AS rows_returned
         FROM mcp_call_metering
         GROUP BY COALESCE(dataset_id, 'default')`,
      )
      .all() as Record<string, unknown>[];
    return Object.fromEntries(
      rows.map((r) => [
        String(r.k),
        {
          calls: Number(r.calls ?? 0),
          billableCalls: Number(r.billable_calls ?? 0),
          rowsReturned: Number(r.rows_returned ?? 0),
        },
      ]),
    );
  }

  getSummary(limit = 10): MeteringLedgerSummary {
    const safeLimit = Number.isFinite(limit)
      ? Math.max(1, Math.min(50, Math.floor(limit)))
      : 10;
    const agg = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total_calls,
           COALESCE(SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END), 0) AS ok_calls,
           COALESCE(SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END), 0) AS rejected_calls,
           COALESCE(SUM(rows_scanned), 0) AS total_scanned,
           COALESCE(SUM(rows_returned), 0) AS total_returned,
           COALESCE(SUM(estimated_tokens), 0) AS total_tokens,
           COALESCE(SUM(estimated_raw_tokens_saved), 0) AS total_saved
         FROM mcp_call_metering`,
      )
      .get() as Record<string, unknown>;

    const recent = this.db
      .prepare(
        `SELECT provenance, call_id, occurred_at, tool_name, dataset_id, caller_id, billable, charge_units, status, rows_returned, estimated_tokens, latency_ms
         FROM mcp_call_metering
         ORDER BY seq DESC
         LIMIT ?`,
      )
      .all(safeLimit) as Record<string, unknown>[];

    return {
      byTool: Object.fromEntries(
        this.db
          .prepare(
            "SELECT tool_name, COUNT(*) AS calls, SUM(rows_returned) AS rows FROM mcp_call_metering GROUP BY tool_name",
          )
          .all()
          .map((r) => [
            String(r.tool_name),
            { calls: Number(r.calls), rowsReturned: Number(r.rows) },
          ]),
      ),
      byProvenance: Object.fromEntries(
        this.db
          .prepare(
            "SELECT provenance, COUNT(*) AS calls, SUM(rows_returned) AS rows FROM mcp_call_metering GROUP BY provenance",
          )
          .all()
          .map((r) => [
            String(r.provenance),
            { calls: Number(r.calls), rowsReturned: Number(r.rows) },
          ]),
      ),
      byCaller: this.getBreakdownByCaller(),
      byDataset: this.getBreakdownByDataset(),
      totalCalls: Number(agg.total_calls ?? 0),
      okCalls: Number(agg.ok_calls ?? 0),
      rejectedCalls: Number(agg.rejected_calls ?? 0),
      totalRowsScanned: Number(agg.total_scanned ?? 0),
      totalRowsReturned: Number(agg.total_returned ?? 0),
      totalEstimatedTokens: Number(agg.total_tokens ?? 0),
      totalEstimatedRawTokensSaved: Number(agg.total_saved ?? 0),
      recentCalls: recent.map((r) => ({
        provenance: r.provenance as MeteringReceipt["provenance"],
        callId: String(r.call_id),
        occurredAt: String(r.occurred_at),
        toolName: String(r.tool_name),
        ...(r.dataset_id !== null && r.dataset_id !== undefined
          ? { datasetId: String(r.dataset_id) }
          : {}),
        ...(r.caller_id !== null && r.caller_id !== undefined
          ? { callerId: String(r.caller_id) }
          : {}),
        billable: Number(r.billable ?? 0) === 1,
        chargeUnits: Number(r.charge_units ?? 0),
        status: String(r.status),
        rowsReturned: Number(r.rows_returned ?? 0),
        estimatedTokens: Number(r.estimated_tokens ?? 0),
        latencyMs: Number(r.latency_ms ?? 0),
      })),
    };
  }

  close(): void {
    this.db.close();
  }
}
