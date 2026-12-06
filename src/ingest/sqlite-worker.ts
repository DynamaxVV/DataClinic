import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

interface WorkerInitData {
  snapshotPath: string;
  rowCount: number;
  attachedDbs: { alias: string; dbPath: string }[];
}

interface WorkerRequest {
  reqId: number;
  op: "query" | "query_ids" | "attach";
  sql?: string;
  maxRows?: number;
  maxCellChars?: number;
  pkColumn?: string;
  alias?: string;
  dbPath?: string;
}

const init = workerData as WorkerInitData;

function openReadOnlyConnection(
  snapshotPath: string,
  attachedDbs: { alias: string; dbPath: string }[],
): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  const esc = (p: string): string => {
    const uriPath = p
      .replaceAll("%", "%25")
      .replaceAll("?", "%3F")
      .replaceAll("#", "%23")
      .replaceAll("'", "''");
    return `file:${uriPath}?mode=ro`;
  };
  db.exec(`ATTACH DATABASE '${esc(snapshotPath)}' AS snap;`);
  for (const item of attachedDbs) {
    const safeAlias = item.alias.replaceAll('"', '""');
    db.exec(`ATTACH DATABASE '${esc(item.dbPath)}' AS "${safeAlias}";`);
  }
  db.exec("PRAGMA query_only = ON;");
  db.exec("PRAGMA temp_store = MEMORY;");
  return db;
}

let db = openReadOnlyConnection(init.snapshotPath, init.attachedDbs);
const attachedList = [...init.attachedDbs];

function stripSqlLiteralsAndComments(sql: string, stripDoubleQuotes = true): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") i += 1;
      out += " ";
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i += 2;
      out += " ";
    } else if (ch === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
        } else if (sql[i] === "'") {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      out += "''";
    } else if (ch === '"' && stripDoubleQuotes) {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          i += 2;
        } else if (sql[i] === '"') {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      out += '"ident"';
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

function validateReadOnlySql(rawSql: string): string {
  const trimmed = rawSql.trim().replace(/;+\s*$/, "");
  if (!trimmed) {
    throw new Error("SQL query is empty.");
  }
  const stripped = stripSqlLiteralsAndComments(trimmed).trim();
  if (stripped.includes(";")) {
    throw new Error("Multiple SQL statements are not allowed.");
  }
  if (!/^(?:SELECT|WITH)\b/i.test(stripped)) {
    throw new Error("Only read-only SELECT or WITH queries are permitted.");
  }
  if (
    /\b(?:ATTACH|DETACH|PRAGMA|VACUUM|REINDEX|INSERT|UPDATE|DELETE|DROP|ALTER|CREATE)\b/i.test(stripped) ||
    /\bREPLACE\s+INTO\b|\bOR\s+REPLACE\b|\bREPLACE\b(?!\s*\()/i.test(stripped)
  ) {
    throw new Error("Mutating or administrative SQL keywords are forbidden.");
  }
  return trimmed;
}

const SQL_RESERVED_ALIAS = new Set([
  "WHERE",
  "GROUP",
  "ON",
  "USING",
  "JOIN",
  "LEFT",
  "RIGHT",
  "INNER",
  "OUTER",
  "CROSS",
  "NATURAL",
  "ORDER",
  "LIMIT",
  "HAVING",
  "UNION",
  "EXCEPT",
  "INTERSECT",
  "SET",
  "WINDOW",
]);

function collectTableAliases(sqlNoLiterals: string, tableName: string): Set<string> {
  const escaped = tableName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const aliases = new Set<string>([tableName.toLowerCase()]);
  const aliasRe = new RegExp(
    `(?:\\bFROM|\\bJOIN|,)\\s+(?:(?:"?${escaped}"?\\.)?"?${escaped}"?)(?:\\s+(?:AS\\s+)?("?[A-Za-z_][A-Za-z0-9_]*"?))?`,
    "gi",
  );
  for (const m of sqlNoLiterals.matchAll(aliasRe)) {
    const raw = m[1]?.replaceAll('"', "");
    if (raw && !SQL_RESERVED_ALIAS.has(raw.toUpperCase())) {
      aliases.add(raw.toLowerCase());
    }
  }
  return aliases;
}

function hasCorrelatedAncestor(
  node: { id: number; parent: number; detail: string },
  byId: Map<number, { id: number; parent: number; detail: string }>,
): boolean {
  let curParent = node.parent;
  const seen = new Set<number>();
  while (curParent > 0 && !seen.has(curParent)) {
    seen.add(curParent);
    const parentNode = byId.get(curParent);
    if (!parentNode) break;
    if (/^CORRELATED\b/i.test(parentNode.detail)) {
      return true;
    }
    curParent = parentNode.parent;
  }
  return false;
}

function assertSafeQueryPlan(sql: string): void {
  if (init.rowCount <= 2000) return;
  const sqlNoQuotes = stripSqlLiteralsAndComments(sql, false);
  const datasetRefs = (sqlNoQuotes.match(/\bdataset\b/gi) ?? []).length;
  const hasAttachedCrossRef =
    datasetRefs >= 1 &&
    attachedList.some((item) => {
      const esc = item.alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`\\b${esc}\\b`, "i").test(sqlNoQuotes);
    });
  if (datasetRefs < 2 && !hasAttachedCrossRef) return;

  const aliases = collectTableAliases(sqlNoQuotes, "dataset");
  const refAliases = new Set<string>();
  for (const item of attachedList) {
    for (const a of collectTableAliases(sqlNoQuotes, item.alias)) {
      refAliases.add(a);
    }
  }

  const eqp = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as {
    id: number;
    parent: number;
    detail?: unknown;
  }[];
  const nodes = eqp.map((r) => ({
    id: Number(r.id),
    parent: Number(r.parent),
    detail: String(r.detail ?? ""),
  }));
  const byId = new Map(nodes.map((n) => [n.id, n]));

  const datasetScanNodes = nodes.filter((n) => {
    const m = n.detail.match(/^SCAN\s+(?:TABLE\s+)?("?[A-Za-z_][A-Za-z0-9_]*"?)(?:\s|$)/i);
    if (!m) return false;
    return aliases.has(m[1].replaceAll('"', "").toLowerCase());
  });

  const scansByParent = new Map<number, number>();
  for (const n of datasetScanNodes) {
    scansByParent.set(n.parent, (scansByParent.get(n.parent) ?? 0) + 1);
    if ((scansByParent.get(n.parent) ?? 0) >= 2 || hasCorrelatedAncestor(n, byId)) {
      throw new Error(
        "Query rejected: unindexed self-join / Cartesian scan over large `dataset` table detected. Use GROUP BY, equality keys, or indexed conditions instead.",
      );
    }
  }

  if (hasAttachedCrossRef) {
    const crossByParent = new Map<number, { hasDataset: boolean; hasRef: boolean }>();
    for (const n of nodes) {
      const m = n.detail.match(/^SCAN\s+(?:TABLE\s+)?("?[A-Za-z_][A-Za-z0-9_]*"?)(?:\s|$)/i);
      if (!m) continue;
      const ident = m[1].replaceAll('"', "").toLowerCase();
      if (ident === "subquery" || ident === "constant") continue;
      const entry = crossByParent.get(n.parent) ?? { hasDataset: false, hasRef: false };
      if (aliases.has(ident)) entry.hasDataset = true;
      else if (refAliases.has(ident)) entry.hasRef = true;
      crossByParent.set(n.parent, entry);
      if (entry.hasDataset && entry.hasRef) {
        throw new Error(
          "Query rejected: unindexed Cartesian cross-join between `dataset` and reference table detected. Use equality JOIN keys or CTE aggregation instead.",
        );
      }
    }
  }
}

function truncateRow(
  row: Record<string, unknown>,
  maxCellChars: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (typeof v === "string" && v.length > maxCellChars) {
      out[k] = `${v.slice(0, maxCellChars - 3)}...`;
    } else {
      out[k] = v;
    }
  }
  return out;
}

parentPort?.on("message", (msg: WorkerRequest) => {
  try {
    if (msg.op === "attach") {
      if (!msg.alias || !msg.dbPath) {
        throw new Error("attach requires alias and dbPath");
      }
      if (!attachedList.some((x) => x.alias === msg.alias)) {
        attachedList.push({ alias: msg.alias, dbPath: msg.dbPath });
        db.close();
        db = openReadOnlyConnection(init.snapshotPath, attachedList);
      }
      parentPort?.postMessage({ reqId: msg.reqId, ok: true, result: { attached: msg.alias } });
      return;
    }

    const sql = validateReadOnlySql(msg.sql ?? "");
    assertSafeQueryPlan(sql);

    if (msg.op === "query") {
      const maxRows = msg.maxRows ?? 20;
      const maxCellChars = msg.maxCellChars ?? 240;
      const stmt = db.prepare(sql);
      const preview: Record<string, unknown>[] = [];
      let totalReturned = 0;
      for (const row of stmt.iterate()) {
        totalReturned += 1;
        if (preview.length < maxRows) {
          preview.push(truncateRow(row as Record<string, unknown>, maxCellChars));
        }
      }
      const columns =
        preview.length > 0
          ? Object.keys(preview[0])
          : stmt.columns().map((c) => c.name);
      parentPort?.postMessage({
        reqId: msg.reqId,
        ok: true,
        result: {
          columns,
          rows: preview,
          totalReturned,
          truncated: totalReturned > maxRows,
        },
      });
      return;
    }

    if (msg.op === "query_ids") {
      const pkCol = msg.pkColumn ?? "_row_id";
      const stmt = db.prepare(sql);
      const colNames = stmt.columns().map((c) => c.name);
      const idKey = colNames.includes(pkCol)
        ? pkCol
        : colNames.includes("id")
          ? "id"
          : colNames.includes("_row_id")
            ? "_row_id"
            : null;
      if (!idKey) {
        throw new Error(
          `Selector SQL must return primary key column '${pkCol}' (or 'id' / '_row_id'). Returned columns: [${colNames.join(", ")}]`,
        );
      }
      const seen = new Set<string | number>();
      for (const row of stmt.iterate()) {
        const val = (row as Record<string, unknown>)[idKey];
        if (val !== null && val !== undefined && val !== "") {
          if (typeof val === "number" || typeof val === "string") {
            seen.add(val);
          } else {
            seen.add(String(val));
          }
        }
      }
      // If selector projected `_row_id` while the table declares a business primaryKey,
      // translate `_row_id` -> `pkCol` so `queryIds` and `fetchRowsByIds` always share the same key space.
      if (idKey === "_row_id" && pkCol !== "_row_id" && seen.size > 0) {
        const rowIds = [...seen].filter((v) => Number.isInteger(Number(v))).map((v) => Number(v));
        const quotedPk = `"${pkCol.replaceAll('"', '""')}"`;
        const mapped = new Set<string | number>();
        for (let i = 0; i < rowIds.length; i += 400) {
          const chunk = rowIds.slice(i, i + 400);
          const mapStmt = db.prepare(
            `SELECT ${quotedPk} AS _pk FROM dataset WHERE _row_id IN (${chunk.join(", ")})`,
          );
          for (const r of mapStmt.iterate()) {
            const pkVal = (r as Record<string, unknown>)._pk;
            if (pkVal !== null && pkVal !== undefined && pkVal !== "") {
              mapped.add(typeof pkVal === "number" || typeof pkVal === "string" ? pkVal : String(pkVal));
            }
          }
        }
        parentPort?.postMessage({
          reqId: msg.reqId,
          ok: true,
          result: [...mapped],
        });
        return;
      }
      parentPort?.postMessage({
        reqId: msg.reqId,
        ok: true,
        result: [...seen],
      });
      return;
    }

    throw new Error(`Unknown worker op: ${String(msg.op)}`);
  } catch (err) {
    parentPort?.postMessage({
      reqId: msg.reqId,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});
