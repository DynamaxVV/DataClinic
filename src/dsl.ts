import { DatabaseSync } from "node:sqlite";
import { quoteIdent } from "./csv-loader.js";
import type {
  IssueKind,
  NormalizeRule,
  RepairOp,
  Selector,
  TableProfile,
} from "./types.js";

export const UNAMBIGUOUS_SENTINEL_TOKENS = [
  "暂无",
  "暂无信息",
  "暂无收费标准",
  "暂无配建类型",
  "暂无数据",
  "无记录",
  "无数据",
  "无信息",
  "未填写",
  "未提供",
  "空值",
  "未知",
  "不详",
  "佚名",
  "null",
  "none",
  "nil",
  "n/a",
  "na",
] as const;

export const AMBIGUOUS_SENTINEL_TOKENS = ["无", "-", "--", "/"] as const;

export const DEFAULT_SENTINEL_TOKENS = [
  ...UNAMBIGUOUS_SENTINEL_TOKENS,
  ...AMBIGUOUS_SENTINEL_TOKENS,
];

export const CDC_TECHNICAL_COL_RE =
  /(?:^cdc_|^cd_(?:time|operation|batch|id)$|^sync_|^etl_|^binlog_|^_?op_type$|^is_deleted$|^del_flag$|^row_scn$|^数据入库时间$|^入库时间$|数据同步时间|源表数据同步|更新前数据|更新后数据|插入.*更新.*删除|自增序列号)/i;

let dryRunSpCounter = 0;

export interface CellDiffSample {
  rowId: number;
  primaryKeyValue: string;
  column: string;
  before: string | null;
  after: string | null;
}

export interface QuarantineEntry {
  rowId: number;
  primaryKeyValue: string;
  findingId: string;
  conflictKind: IssueKind;
  reason: string;
  rawRecordJson: string;
}

export interface OpExecutionPreview {
  opIndex: number;
  op: RepairOp;
  affectedRows: number;
  droppedColumns?: string[];
  cellDiffSamples: CellDiffSample[];
}

export interface RepairDryRunResult {
  ok: boolean;
  error?: string;
  rawRowCount: number;
  cleanRowCount: number;
  quarantinedRowCount: number;
  deduplicatedRowIds: number[];
  droppedColumns: string[];
  opPreviews: OpExecutionPreview[];
  quarantineEntries: QuarantineEntry[];
}

export function sqlStringLiteral(val: string): string {
  return `'${val.replaceAll("'", "''")}'`;
}

/**
 * Trim ONLY leading and trailing ASCII space (`0x20`) characters, matching the exact semantics
 * of 1-argument SQL `TRIM(CAST(col AS VARCHAR))` in both SQLite and DuckDB (preserving tabs,
 * newlines, and Unicode spaces like `\u00a0`).
 */
export function trimSqlSpaces(value: string): string {
  return value.replace(/^ +| +$/g, "");
}

/**
 * Normalize `MapDictionaryValue.mapping` keys by trimming ASCII spaces consistently across
 * SQLite savepoint previews, DuckDB compilation, and proof-sandbox trial/residual checks.
 * Fails closed when two distinct keys normalize to the same trimmed key with conflicting targets.
 */
export function normalizeDictionaryMapping(
  mapping: Record<string, string | null>,
): { ok: true; normalized: Map<string, string | null> } | { ok: false; reason: string } {
  const entries = Object.entries(mapping ?? {});
  if (entries.length === 0) {
    return { ok: false, reason: "MapDictionaryValue mapping dictionary cannot be empty." };
  }
  const normalized = new Map<string, string | null>();
  for (const [rawKey, targetVal] of entries) {
    const trimmedKey = trimSqlSpaces(rawKey);
    if (normalized.has(trimmedKey) && normalized.get(trimmedKey) !== targetVal) {
      return {
        ok: false,
        reason: `MapDictionaryValue mapping has conflicting keys normalizing to '${trimmedKey}'.`,
      };
    }
    normalized.set(trimmedKey, targetVal);
  }
  return { ok: true, normalized };
}

const SAFE_WHERE_KEYWORDS = new Set([
  "and",
  "or",
  "not",
  "in",
  "is",
  "null",
  "true",
  "false",
  "between",
  "case",
  "when",
  "then",
  "else",
  "end",
  "as",
  "escape",
  "collate",
  "nocase",
]);

const SAFE_WHERE_FUNCTIONS = new Set([
  "trim",
  "ltrim",
  "rtrim",
  "lower",
  "upper",
  "length",
  "substr",
  "substring",
  "coalesce",
  "nullif",
  "abs",
  "round",
  "typeof",
  "instr",
  "replace",
  "cast",
]);

const SAFE_CAST_TYPES = new Set([
  "varchar",
  "text",
  "int",
  "integer",
  "bigint",
  "real",
  "double",
  "float",
  "numeric",
  "boolean",
]);

const FORBIDDEN_WHERE_KEYWORDS = new Set([
  "like",
  "ilike",
  "regexp",
  "match",
  "glob",
  "similar",
  "similar_to",
  "rlike",
  "window",
  "select",
  "union",
  "intersect",
  "except",
  "from",
  "join",
  "where",
  "group",
  "having",
  "order",
  "limit",
  "offset",
  "into",
  "values",
  "insert",
  "update",
  "delete",
  "drop",
  "create",
  "alter",
  "attach",
  "detach",
  "pragma",
  "copy",
  "export",
  "import",
  "call",
  "execute",
  "prepare",
  "load",
  "install",
  "set",
  "reset",
  "begin",
  "commit",
  "rollback",
  "savepoint",
  "release",
  "with",
  "recursive",
  "returning",
  "exists",
  "trigger",
  "view",
  "index",
  "table",
  "database",
  "explain",
  "analyze",
  "vacuum",
  "reindex",
  "pragma_table_info",
  "sqlite_master",
  "sqlite_schema",
  "sqlite_temp_master",
]);

/**
 * Strictly validate a single-table boolean comparison predicate for `MapDictionaryValue.whereSql`.
 * Rejects comments, statement separators, subqueries, UNIONs, cross-table references, external
 * function calls, and unbalanced parentheses.
 */
export function validateSafeWhereSql(
  whereSql: string,
  validColumns?: ReadonlySet<string>,
): { ok: true } | { ok: false; reason: string } {
  if (typeof whereSql !== "string") {
    return { ok: false, reason: "MapDictionaryValue.whereSql must be a string." };
  }
  const trimmed = whereSql.trim();
  if (!trimmed) return { ok: true };
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, reason: "MapDictionaryValue.whereSql contains forbidden control characters." };
  }

  type Token = { kind: "word" | "quoted_ident" | "string" | "number" | "op" | "lparen" | "rparen" | "comma"; text: string };
  const tokens: Token[] = [];
  let i = 0;
  let parenDepth = 0;

  while (i < trimmed.length) {
    const ch = trimmed[i];
    const next = trimmed[i + 1];

    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "-" && next === "-") {
      return { ok: false, reason: "SQL line comments (--) are forbidden in MapDictionaryValue.whereSql." };
    }
    if ((ch === "/" && next === "*") || (ch === "*" && next === "/")) {
      return { ok: false, reason: "SQL block comments (/* */) are forbidden in MapDictionaryValue.whereSql." };
    }
    if (ch === ";") {
      return { ok: false, reason: "Statement separator (;) is forbidden in MapDictionaryValue.whereSql." };
    }
    if (ch === "'") {
      let j = i + 1;
      let closed = false;
      while (j < trimmed.length) {
        if (trimmed[j] === "'") {
          if (trimmed[j + 1] === "'") {
            j += 2;
            continue;
          }
          closed = true;
          j += 1;
          break;
        }
        j += 1;
      }
      if (!closed) {
        return { ok: false, reason: "Unclosed string literal in MapDictionaryValue.whereSql." };
      }
      tokens.push({ kind: "string", text: trimmed.slice(i, j) });
      i = j;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let closed = false;
      let inner = "";
      while (j < trimmed.length) {
        if (trimmed[j] === '"') {
          if (trimmed[j + 1] === '"') {
            inner += '"';
            j += 2;
            continue;
          }
          closed = true;
          j += 1;
          break;
        }
        inner += trimmed[j];
        j += 1;
      }
      if (!closed) {
        return { ok: false, reason: "Unclosed quoted identifier in MapDictionaryValue.whereSql." };
      }
      tokens.push({ kind: "quoted_ident", text: inner });
      i = j;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      tokens.push({ kind: "lparen", text: "(" });
      i += 1;
      continue;
    }
    if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth < 0) {
        return { ok: false, reason: "Unbalanced parentheses in MapDictionaryValue.whereSql." };
      }
      tokens.push({ kind: "rparen", text: ")" });
      i += 1;
      continue;
    }
    if (ch === ",") {
      tokens.push({ kind: "comma", text: "," });
      i += 1;
      continue;
    }
    if (
      (ch === "<" && (next === "=" || next === ">")) ||
      (ch === ">" && next === "=") ||
      (ch === "!" && next === "=") ||
      (ch === "|" && next === "|")
    ) {
      tokens.push({ kind: "op", text: ch + next });
      i += 2;
      continue;
    }
    if ("=<>+-*/".includes(ch)) {
      tokens.push({ kind: "op", text: ch });
      i += 1;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const m = /^[0-9]+(?:\.[0-9]+)?/.exec(trimmed.slice(i));
      if (!m) {
        return { ok: false, reason: "Malformed numeric literal in MapDictionaryValue.whereSql." };
      }
      tokens.push({ kind: "number", text: m[0] });
      i += m[0].length;
      continue;
    }
    if (/[\p{L}_]/u.test(ch)) {
      const m = /^[\p{L}\p{N}_]+/u.exec(trimmed.slice(i));
      if (!m) {
        return { ok: false, reason: "Malformed identifier in MapDictionaryValue.whereSql." };
      }
      tokens.push({ kind: "word", text: m[0] });
      i += m[0].length;
      continue;
    }
    return {
      ok: false,
      reason: `Unsupported token '${ch}' in MapDictionaryValue.whereSql.`,
    };
  }

  if (parenDepth !== 0) {
    return { ok: false, reason: "Unbalanced parentheses in MapDictionaryValue.whereSql." };
  }
  if (tokens.length === 0) return { ok: true };

  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx];
    const nextTok = tokens[idx + 1];
    const prevTok = idx > 0 ? tokens[idx - 1] : undefined;

    if (tok.kind === "word") {
      const lower = tok.text.toLowerCase();
      if (FORBIDDEN_WHERE_KEYWORDS.has(lower)) {
        return {
          ok: false,
          reason: `Forbidden SQL keyword '${tok.text}' in MapDictionaryValue.whereSql.`,
        };
      }
      if (nextTok?.kind === "lparen") {
        if (SAFE_WHERE_FUNCTIONS.has(lower)) continue;
        if (SAFE_WHERE_KEYWORDS.has(lower)) continue;
        return {
          ok: false,
          reason: `Function '${tok.text}' is not allowed in MapDictionaryValue.whereSql.`,
        };
      }
      if (SAFE_WHERE_KEYWORDS.has(lower)) continue;
      if (prevTok?.kind === "word" && prevTok.text.toLowerCase() === "as" && SAFE_CAST_TYPES.has(lower)) {
        continue;
      }
      if (validColumns && !validColumns.has(tok.text) && tok.text !== "_row_id") {
        return {
          ok: false,
          reason: `Unknown column or identifier '${tok.text}' in MapDictionaryValue.whereSql.`,
        };
      }
    } else if (tok.kind === "quoted_ident") {
      if (nextTok?.kind === "lparen") {
        return {
          ok: false,
          reason: `Quoted function call '${tok.text}' is not allowed in MapDictionaryValue.whereSql.`,
        };
      }
      if (validColumns && !validColumns.has(tok.text) && tok.text !== "_row_id") {
        return {
          ok: false,
          reason: `Unknown column '${tok.text}' in MapDictionaryValue.whereSql.`,
        };
      }
    }
  }

  return { ok: true };
}

/**
 * Strip SQL comments and string/quoted literals before verifying a single SELECT/WITH query.
 */
function isSingleReadOnlySelectSql(sql: string): boolean {
  if (/[\x00]/.test(sql)) return false;
  let code = "";
  let quote = "";
  let inBlock = false;
  let inLine = false;
  for (let i = 0; i < sql.length; i += 1) {
    const c = sql[i];
    const n = sql[i + 1];
    if (inLine) {
      if (c === "\n") {
        inLine = false;
        code += "\n";
      }
      continue;
    }
    if (inBlock) {
      if (c === "*" && n === "/") {
        inBlock = false;
        code += " ";
        i += 1;
      }
      continue;
    }
    if (quote) {
      if (c === quote) {
        if (n === quote && quote !== "]") {
          i += 1;
        } else {
          quote = "";
        }
      }
      continue;
    }
    if (c === "-" && n === "-") {
      inLine = true;
      i += 1;
      continue;
    }
    if (c === "/" && n === "*") {
      inBlock = true;
      i += 1;
      continue;
    }
    if (c === "'" || c === '"' || c === "`" || c === "[") {
      quote = c === "[" ? "]" : c;
      code += " literal ";
      continue;
    }
    code += c;
  }
  if (quote || inBlock) return false;
  const trimmed = code.trim();
  if (!/^(?:SELECT|WITH)\b/i.test(trimmed)) return false;
  if (trimmed.replace(/;+\s*$/, "").includes(";")) return false;
  if (/\b(?:INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|ATTACH|DETACH|PRAGMA|VACUUM|REINDEX|REPLACE)\b/i.test(trimmed)) {
    return false;
  }
  return true;
}

/**
 * Validate a single RepairOp against the table schema before any execution.
 * Enforces closed operator boundaries and blocks mutating the primary key.
 */
export function validateRepairOpSchema(
  profile: TableProfile,
  op: RepairOp,
): { ok: true } | { ok: false; reason: string } {
  const colNames = new Set(profile.columns.map((c) => c.name));

  switch (op.op) {
    case "DropRedundantColumns": {
      if (!Array.isArray(op.columns) || op.columns.length === 0) {
        return { ok: false, reason: "DropRedundantColumns requires at least one column." };
      }
      for (const col of op.columns) {
        if (col === "_row_id" || col === profile.primaryKey) {
          return {
            ok: false,
            reason: `Cannot drop primary key column '${col}' in DropRedundantColumns.`,
          };
        }
        if (!colNames.has(col)) {
          return {
            ok: false,
            reason: `Column '${col}' does not exist in dataset.`,
          };
        }
      }
      return { ok: true };
    }

    case "NormalizeColumnFormat": {
      if (op.column === "_row_id" || op.column === profile.primaryKey) {
        return {
          ok: false,
          reason: `Cannot mutate primary key column '${op.column}' in NormalizeColumnFormat.`,
        };
      }
      if (!colNames.has(op.column)) {
        return {
          ok: false,
          reason: `Column '${op.column}' does not exist in dataset.`,
        };
      }
      const allowedRules: NormalizeRule[] = [
        "strip_dot_zero",
        "trim_whitespace",
        "sentinel_to_null",
      ];
      if (!allowedRules.includes(op.rule)) {
        return {
          ok: false,
          reason: `Unsupported NormalizeColumnFormat rule '${String(op.rule)}'.`,
        };
      }
      return { ok: true };
    }

    case "MapDictionaryValue": {
      if (op.column === "_row_id" || op.column === profile.primaryKey) {
        return {
          ok: false,
          reason: `Cannot mutate primary key column '${op.column}' in MapDictionaryValue.`,
        };
      }
      if (!colNames.has(op.column)) {
        return {
          ok: false,
          reason: `Column '${op.column}' does not exist in dataset.`,
        };
      }
      const mappingCheck = normalizeDictionaryMapping(op.mapping ?? {});
      if (!mappingCheck.ok) {
        return mappingCheck;
      }
      if (op.whereSql !== undefined) {
        const whereCheck = validateSafeWhereSql(op.whereSql, colNames);
        if (!whereCheck.ok) return whereCheck;
      }
      return { ok: true };
    }

    case "DeduplicateExactRows": {
      const expected = profile.columns.map((c) => c.name).filter((c) => c !== "_row_id");
      if (!op.findingId?.trim() || !expected.length || op.columns.length !== expected.length ||
          new Set(op.columns).size !== expected.length || expected.some((c) => !op.columns.includes(c))) {
        return { ok: false, reason: "Exact deduplication requires every business column." };
      }
      return { ok: true };
    }
    case "QuarantineRows": {
      if (!op.findingId?.trim()) {
        return { ok: false, reason: "QuarantineRows requires findingId." };
      }
      if (op.selector.type === "sql") {
        if (!op.selector.query.trim()) {
          return { ok: false, reason: "QuarantineRows SQL selector cannot be empty." };
        }
        if (!isSingleReadOnlySelectSql(op.selector.query)) {
          return {
            ok: false,
            reason: "QuarantineRows SQL selector must be a single read-only SELECT or WITH query.",
          };
        }
      }
      if (op.selector.type === "ids" && op.selector.rowIds.length === 0) {
        return { ok: false, reason: "QuarantineRows rowIds selector cannot be empty." };
      }
      return { ok: true };
    }

    default:
      return {
        ok: false,
        reason: `Unknown RepairOp '${String((op as { op?: unknown }).op)}'.`,
      };
  }
}

/**
 * Resolve a Selector against the read-only `dataset` table into canonical integer `_row_id`s.
 */
export function resolveSelectorRowIds(
  db: DatabaseSync,
  profile: TableProfile,
  selector: Selector,
): number[] {
  const pk = profile.primaryKey;
  const pkId = quoteIdent(pk);

  if (selector.type === "ids") {
    const cleanIds = [...new Set(selector.rowIds)].filter(
      (x) => x !== null && x !== undefined && String(x).trim() !== "",
    );
    if (cleanIds.length === 0) return [];
    const matched = new Set<number>();
    for (let i = 0; i < cleanIds.length; i += 400) {
      const chunk = cleanIds.slice(i, i + 400);
      const lits = chunk
        .map((v) =>
          pk === "_row_id" && typeof v === "number"
            ? String(Math.trunc(v))
            : sqlStringLiteral(String(v)),
        )
        .join(", ");
      const rows = db
        .prepare(`SELECT _row_id FROM dataset WHERE ${pkId} IN (${lits}) ORDER BY _row_id ASC`)
        .all() as { _row_id: number }[];
      for (const r of rows) matched.add(Number(r._row_id));
    }
    return [...matched].sort((a, b) => a - b);
  }

  const rawQuery = selector.query.trim();
  if (!isSingleReadOnlySelectSql(rawQuery)) {
    throw new Error(`Selector SQL must be a single read-only SELECT or WITH query: ${rawQuery}`);
  }
  const prevQueryOnly = Number(
    (db.prepare("PRAGMA query_only").get() as { query_only?: unknown } | undefined)?.query_only ?? 0,
  );
  db.exec("PRAGMA query_only = ON;");
  try {
    const stmt = db.prepare(rawQuery);
    const cols = stmt.columns().map((c) => c.name);
    if (cols.includes("_row_id")) {
      const ids = new Set<number>();
      for (const r of stmt.iterate()) {
        const v = Number((r as Record<string, unknown>)._row_id);
        if (Number.isInteger(v) && v > 0) ids.add(v);
      }
      return [...ids].sort((a, b) => a - b);
    }

    const keyCol = cols.includes(pk) ? pk : cols.includes("id") ? "id" : null;
    if (!keyCol) {
      throw new Error(
        `Selector SQL must project '_row_id' or primary key '${pk}'. Got [${cols.join(", ")}]`,
      );
    }
    const keyVals: (string | number)[] = [];
    for (const r of stmt.iterate()) {
      const val = (r as Record<string, unknown>)[keyCol];
      if (val !== null && val !== undefined && val !== "") {
        keyVals.push(typeof val === "number" ? val : String(val));
      }
    }
    return resolveSelectorRowIds(db, profile, { type: "ids", rowIds: keyVals });
  } finally {
    if (prevQueryOnly === 0) {
      db.exec("PRAGMA query_only = OFF;");
    }
  }
}

/**
 * Build a portable SQL expression (compatible with both SQLite and DuckDB) for a NormalizeColumnFormat op.
 */
export function buildNormalizeSqlExpr(
  colExpr: string,
  rule: NormalizeRule,
  customSentinels?: string[],
  excludeSentinels?: string[],
): { nextExpr: string; changedPredicate: string } {
  if (rule === "trim_whitespace") {
    const trimmed = `CASE WHEN ${colExpr} IS NULL THEN NULL WHEN TRIM(${colExpr}) = '' THEN NULL ELSE TRIM(${colExpr}) END`;
    const pred = `${colExpr} IS NOT NULL AND (${colExpr} <> TRIM(${colExpr}) OR TRIM(${colExpr}) = '')`;
    return { nextExpr: trimmed, changedPredicate: pred };
  }

  if (rule === "strip_dot_zero") {
    const t = `TRIM(${colExpr})`;
    const isPureInt = (prefix: string): string =>
      `LENGTH(LTRIM(${prefix}, '+-')) >= 1 AND INSTR(SUBSTR(${prefix}, 2), '+') = 0 AND INSTR(SUBSTR(${prefix}, 2), '-') = 0 AND RTRIM(LTRIM(${prefix}, '+-'), '0123456789') = ''`;
    const intPrefix000 = `SUBSTR(${t}, 1, LENGTH(${t}) - 4)`;
    const intPrefix00 = `SUBSTR(${t}, 1, LENGTH(${t}) - 3)`;
    const intPrefix0 = `SUBSTR(${t}, 1, LENGTH(${t}) - 2)`;
    // Ensure prefix is a pure optional-sign integer so strings like 'v1.0' or '1.2.0' are never mangled
    const condDot000 =
      `${colExpr} IS NOT NULL AND LENGTH(${t}) >= 5 AND SUBSTR(${t}, LENGTH(${t}) - 3, 4) = '.000' AND ${isPureInt(intPrefix000)}`;
    const condDot00 =
      `${colExpr} IS NOT NULL AND LENGTH(${t}) >= 4 AND SUBSTR(${t}, LENGTH(${t}) - 2, 3) = '.00' AND ${isPureInt(intPrefix00)}`;
    const condDot0 =
      `${colExpr} IS NOT NULL AND LENGTH(${t}) >= 3 AND SUBSTR(${t}, LENGTH(${t}) - 1, 2) = '.0' AND ${isPureInt(intPrefix0)}`;
    const nextExpr =
      `CASE ` +
      `WHEN ${condDot000} THEN ${intPrefix000} ` +
      `WHEN ${condDot00} THEN ${intPrefix00} ` +
      `WHEN ${condDot0} THEN ${intPrefix0} ` +
      `ELSE ${colExpr} END`;
    const changedPredicate = `(${condDot000}) OR (${condDot00}) OR (${condDot0})`;
    return { nextExpr, changedPredicate };
  }

  const excludedSet = new Set(
    (excludeSentinels ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean),
  );
  const allowZanwuPrefix = !excludedSet.has("暂无") && !excludedSet.has("暂无*");
  const sentinels = [...new Set([...DEFAULT_SENTINEL_TOKENS, ...(customSentinels ?? [])])]
    .map((s) => s.trim().toLowerCase())
    .filter((s) => Boolean(s) && !excludedSet.has(s));

  const matchParts: string[] = [];
  if (allowZanwuPrefix) {
    matchParts.push(`SUBSTR(TRIM(${colExpr}), 1, 2) = '暂无'`);
  }
  if (sentinels.length > 0) {
    const inList = sentinels.map(sqlStringLiteral).join(", ");
    matchParts.push(`LOWER(TRIM(${colExpr})) IN (${inList})`);
  }
  if (matchParts.length === 0) {
    return { nextExpr: colExpr, changedPredicate: "1 = 0" };
  }

  const exclClause =
    allowZanwuPrefix && excludedSet.size > 0
      ? ` AND LOWER(TRIM(${colExpr})) NOT IN (${[...excludedSet].map(sqlStringLiteral).join(", ")})`
      : "";
  const isSentinel = `${colExpr} IS NOT NULL AND (${matchParts.join(" OR ")})${exclClause}`;
  const nextExpr = `CASE WHEN ${isSentinel} THEN NULL ELSE ${colExpr} END`;
  return { nextExpr, changedPredicate: isSentinel };
}

/**
 * Build a portable SQL CASE expression for MapDictionaryValue.
 */
export function buildMapDictionarySqlExpr(
  colExpr: string,
  mapping: Record<string, string | null>,
  whereSql?: string,
): { nextExpr: string; changedPredicate: string } {
  const normalizedResult = normalizeDictionaryMapping(mapping);
  if (!normalizedResult.ok) {
    throw new Error(normalizedResult.reason);
  }
  const whenClauses: string[] = [];
  const matchKeys: string[] = [];

  const trimmedCol = `TRIM(CAST(${colExpr} AS VARCHAR))`;
  for (const [trimmedFromVal, toVal] of normalizedResult.normalized.entries()) {
    const fromLit = sqlStringLiteral(trimmedFromVal);
    const toLit = toVal === null ? "NULL" : sqlStringLiteral(toVal);
    matchKeys.push(fromLit);
    whenClauses.push(`WHEN ${trimmedCol} = ${fromLit} THEN ${toLit}`);
  }

  const guard = whereSql?.trim() ? `(${whereSql.trim()}) AND ` : "";
  const matchCond =
    `${guard}${colExpr} IS NOT NULL AND ${trimmedCol} IN (${matchKeys.join(", ")})`;
  const nextExpr = `CASE WHEN ${matchCond} THEN (CASE ${whenClauses.join(" ")} ELSE ${colExpr} END) ELSE ${colExpr} END`;
  return { nextExpr, changedPredicate: matchCond };
}

/**
 * Yamibo-style SAVEPOINT dry-run validator & diff previewer.
 * Copies snapshot `dataset` into an isolated SQLite sandbox, executes RepairOps inside a SAVEPOINT,
 * verifies row-conservation invariants, collects before/after cell diffs, and rolls back cleanly.
 */
export function previewRepairOpsWithSavepoint(
  sqlitePath: string,
  profile: TableProfile,
  ops: RepairOp[],
): RepairDryRunResult {
  for (const op of ops) {
    const schemaCheck = validateRepairOpSchema(profile, op);
    if (!schemaCheck.ok) {
      return {
        ok: false,
        error: schemaCheck.reason,
        rawRowCount: profile.rowCount,
        cleanRowCount: profile.rowCount,
        quarantinedRowCount: 0,
        deduplicatedRowIds: [],
        droppedColumns: [],
        opPreviews: [],
        quarantineEntries: [],
      };
    }
  }

  const sandbox = new DatabaseSync(":memory:");
  try {
    const esc = `file:${sqlitePath.replaceAll("'", "''")}?mode=ro`;
    sandbox.exec(`ATTACH DATABASE '${esc}' AS snap;`);
    sandbox.exec("CREATE TABLE dataset AS SELECT * FROM snap.dataset;");
    sandbox.exec("CREATE TABLE projected_dataset AS SELECT * FROM snap.dataset;");
    sandbox.exec("CREATE UNIQUE INDEX idx_proj_rowid ON projected_dataset(_row_id);");

    const spName = `dsl_dryrun_sp_${++dryRunSpCounter}`;
    sandbox.exec(`SAVEPOINT ${spName};`);

    try {
      const droppedSet = new Set<string>();
      const quarantineByRow = new Map<number, QuarantineEntry>();
      const opPreviews: OpExecutionPreview[] = [];
      const dedupOps: {op: Extract<RepairOp, {op: "DeduplicateExactRows"}>; opIndex: number}[] = [];
      const pk = profile.primaryKey;
      const pkId = quoteIdent(pk);

      ops.forEach((op, opIndex) => {
        if (op.op === "DeduplicateExactRows") {
          dedupOps.push({op, opIndex});
          return;
        }
        if (op.op === "DropRedundantColumns") {
          for (const c of op.columns) {
            if (!CDC_TECHNICAL_COL_RE.test(c)) {
              const colId = quoteIdent(c);
              const { changedPredicate: sentinelPred } = buildNormalizeSqlExpr(
                colId,
                "sentinel_to_null",
              );
              const trimmedExpr = `TRIM(REPLACE(REPLACE(REPLACE(REPLACE(CAST(${colId} AS TEXT), CHAR(9), ' '), CHAR(10), ' '), CHAR(13), ' '), CHAR(160), ' '))`;
              const nonRedundant = sandbox
                .prepare(
                  `SELECT ${colId} AS sample_val FROM dataset WHERE ${colId} IS NOT NULL AND ${trimmedExpr} <> '' AND NOT (${sentinelPred}) LIMIT 1`,
                )
                .get() as { sample_val?: unknown } | undefined;
              if (nonRedundant !== undefined) {
                throw new Error(
                  `DropRedundantColumns refused: column '${c}' contains non-empty business data (e.g. ${JSON.stringify(String(nonRedundant.sample_val).slice(0, 60))}); only empty, all-sentinel, or technical CDC columns may be dropped.`,
                );
              }
            }
            droppedSet.add(c);
          }
          opPreviews.push({
            opIndex,
            op,
            affectedRows: profile.rowCount,
            droppedColumns: [...op.columns],
            cellDiffSamples: [],
          });
          return;
        }

        if (op.op === "NormalizeColumnFormat") {
          const colId = quoteIdent(op.column);
          const { nextExpr, changedPredicate } = buildNormalizeSqlExpr(
            colId,
            op.rule,
            op.sentinelValues,
            op.excludeSentinels,
          );
          const sampleBefore = sandbox
            .prepare(
              `SELECT _row_id, ${pkId} AS pk_val, ${colId} AS before_val, (${nextExpr}) AS after_val
               FROM projected_dataset
               WHERE ${changedPredicate}
               ORDER BY _row_id ASC
               LIMIT 5`,
            )
            .all() as {
            _row_id: number;
            pk_val: unknown;
            before_val: string | null;
            after_val: string | null;
          }[];

          const info = sandbox
            .prepare(`UPDATE projected_dataset SET ${colId} = ${nextExpr} WHERE ${changedPredicate}`)
            .run();

          opPreviews.push({
            opIndex,
            op,
            affectedRows: Number(info.changes ?? 0),
            cellDiffSamples: sampleBefore.map((r) => ({
              rowId: Number(r._row_id),
              primaryKeyValue: String(r.pk_val ?? r._row_id),
              column: op.column,
              before: r.before_val,
              after: r.after_val,
            })),
          });
          return;
        }

        if (op.op === "MapDictionaryValue") {
          const colId = quoteIdent(op.column);
          const { nextExpr, changedPredicate } = buildMapDictionarySqlExpr(
            colId,
            op.mapping,
            op.whereSql,
          );
          const sampleBefore = sandbox
            .prepare(
              `SELECT _row_id, ${pkId} AS pk_val, ${colId} AS before_val, (${nextExpr}) AS after_val
               FROM projected_dataset
               WHERE ${changedPredicate}
               ORDER BY _row_id ASC
               LIMIT 5`,
            )
            .all() as {
            _row_id: number;
            pk_val: unknown;
            before_val: string | null;
            after_val: string | null;
          }[];

          const info = sandbox
            .prepare(`UPDATE projected_dataset SET ${colId} = ${nextExpr} WHERE ${changedPredicate}`)
            .run();

          opPreviews.push({
            opIndex,
            op,
            affectedRows: Number(info.changes ?? 0),
            cellDiffSamples: sampleBefore.map((r) => ({
              rowId: Number(r._row_id),
              primaryKeyValue: String(r.pk_val ?? r._row_id),
              column: op.column,
              before: r.before_val,
              after: r.after_val,
            })),
          });
          return;
        }

        if (op.op === "QuarantineRows") {
          const matchedRowIds = resolveSelectorRowIds(sandbox, profile, op.selector);
          const fetchRow = sandbox.prepare("SELECT * FROM dataset WHERE _row_id = ?");
          for (const rid of matchedRowIds) {
            const rawRow = fetchRow.get(rid) as Record<string, unknown> | undefined;
            if (!rawRow) continue;
            const pkVal = String(rawRow[pk] ?? rid);
            const existing = quarantineByRow.get(rid);
            if (!existing) {
              quarantineByRow.set(rid, {
                rowId: rid,
                primaryKeyValue: pkVal,
                findingId: op.findingId,
                conflictKind: op.conflictKind,
                reason: op.reason,
                rawRecordJson: JSON.stringify(rawRow),
              });
            } else if (!existing.findingId.split(",").includes(op.findingId)) {
              existing.findingId = `${existing.findingId},${op.findingId}`;
              existing.reason = `${existing.reason}；${op.reason}`;
            }
          }
          opPreviews.push({
            opIndex,
            op,
            affectedRows: matchedRowIds.length,
            cellDiffSamples: [],
          });
        }
      });

      const projectedCountRow = sandbox
        .prepare("SELECT COUNT(*) AS cnt FROM projected_dataset")
        .get() as { cnt: number };
      const projectedTotal = Number(projectedCountRow.cnt);
      if (projectedTotal !== profile.rowCount) {
        throw new Error(
          `Row conservation invariant violated: expected ${profile.rowCount}, got ${projectedTotal}`,
        );
      }

      const quarantinedRowCount = quarantineByRow.size;
      const deduplicatedRowIds: number[] = [];
      if (dedupOps.length) {
        // Quarantine wins when a row matches both operations. Compare original values,
        // not normalized projections, so repairs cannot manufacture duplicates.
        sandbox.exec("CREATE TEMP TABLE quarantine_ids (_row_id INTEGER PRIMARY KEY)");
        const insert = sandbox.prepare("INSERT INTO quarantine_ids VALUES (?)");
        for (const id of quarantineByRow.keys()) insert.run(id);
        const columns = dedupOps[0].op.columns.map(quoteIdent).join(", ");
        const rows = sandbox.prepare(`SELECT _row_id FROM (SELECT _row_id, ROW_NUMBER() OVER (PARTITION BY ${columns} ORDER BY _row_id) AS n FROM dataset WHERE _row_id NOT IN (SELECT _row_id FROM quarantine_ids)) WHERE n > 1 ORDER BY _row_id`).all() as {_row_id: number}[];
        deduplicatedRowIds.push(...rows.map((r) => Number(r._row_id)));
        for (const [index, item] of dedupOps.entries()) opPreviews.push({opIndex: item.opIndex, op: item.op, affectedRows: index === 0 ? rows.length : 0, cellDiffSamples: []});
      }
      const cleanRowCount = profile.rowCount - quarantinedRowCount - deduplicatedRowIds.length;
      if (cleanRowCount < 0) {
        throw new Error("Clean row count invariant violated (< 0).");
      }

      return {
        ok: true,
        rawRowCount: profile.rowCount,
        cleanRowCount,
        quarantinedRowCount,
        deduplicatedRowIds,
        droppedColumns: [...droppedSet],
        opPreviews,
        quarantineEntries: [...quarantineByRow.values()].sort((a, b) => a.rowId - b.rowId),
      };
    } finally {
      sandbox.exec(`ROLLBACK TO SAVEPOINT ${spName};`);
      sandbox.exec(`RELEASE SAVEPOINT ${spName};`);
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      rawRowCount: profile.rowCount,
      cleanRowCount: profile.rowCount,
      quarantinedRowCount: 0,
      deduplicatedRowIds: [],
      droppedColumns: [],
      opPreviews: [],
      quarantineEntries: [],
    };
  } finally {
    sandbox.close();
  }
}

/**
 * Rewrite column references inside a validated `MapDictionaryValue.whereSql` predicate so
 * that DuckDB's single-SELECT projection sees the accumulated column expressions produced
 * by earlier column-level RepairOps (matching SQLite's sequential `projected_dataset` updates).
 * Single-quoted string literals, function names, SQL keywords, and CAST type names are never rewritten.
 */
function rewriteWhereSqlWithProjections(
  whereSql: string,
  exprByCol: ReadonlyMap<string, string>,
): string {
  const lowerLookup = new Map<string, { col: string; expr: string }>();
  for (const [col, expr] of exprByCol.entries()) {
    const key = col.toLowerCase();
    if (!lowerLookup.has(key)) lowerLookup.set(key, { col, expr });
  }
  const resolveExpr = (ident: string): string | undefined => {
    const exact = exprByCol.get(ident);
    if (exact !== undefined) {
      return exact !== quoteIdent(ident) ? `(${exact})` : undefined;
    }
    const ci = lowerLookup.get(ident.toLowerCase());
    if (ci && ci.expr !== quoteIdent(ci.col)) {
      return `(${ci.expr})`;
    }
    return undefined;
  };

  let out = "";
  let i = 0;
  let prevWordLower = "";

  const peekNextNonWs = (from: number): string | undefined => {
    let k = from;
    while (k < whereSql.length && /\s/.test(whereSql[k])) k += 1;
    return whereSql[k];
  };

  while (i < whereSql.length) {
    const ch = whereSql[i];
    if (/\s/.test(ch)) {
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "'") {
      let j = i + 1;
      while (j < whereSql.length) {
        if (whereSql[j] === "'") {
          if (whereSql[j + 1] === "'") {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      out += whereSql.slice(i, j);
      prevWordLower = "";
      i = j;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let inner = "";
      while (j < whereSql.length) {
        if (whereSql[j] === '"') {
          if (whereSql[j + 1] === '"') {
            inner += '"';
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        inner += whereSql[j];
        j += 1;
      }
      const nextCh = peekNextNonWs(j);
      const replaced = nextCh === "(" ? undefined : resolveExpr(inner);
      out += replaced ?? whereSql.slice(i, j);
      prevWordLower = "";
      i = j;
      continue;
    }
    if (/[\p{L}_]/u.test(ch)) {
      const m = /^[\p{L}\p{N}_]+/u.exec(whereSql.slice(i));
      const word = m ? m[0] : ch;
      const lower = word.toLowerCase();
      const j = i + word.length;
      const nextCh = peekNextNonWs(j);
      const isFuncCall = nextCh === "(";
      const isCastType = prevWordLower === "as" && SAFE_CAST_TYPES.has(lower);
      const isKeyword = SAFE_WHERE_KEYWORDS.has(lower);
      const replaced =
        isFuncCall || isCastType || isKeyword ? undefined : resolveExpr(word);
      out += replaced ?? word;
      prevWordLower = lower;
      i = j;
      continue;
    }
    out += ch;
    prevWordLower = "";
    i += 1;
  }

  return out;
}

/**
 * Compile approved column-level RepairOps into portable SQL SELECT projection expressions
 * for materializing `_repaired_stage_table` inside Verified DuckDB.
 */
export function compileRepairedColumnProjections(
  profile: TableProfile,
  ops: RepairOp[],
): { columnName: string; sqlExpr: string }[] {
  const exprByCol = new Map<string, string>();
  for (const col of profile.columns) {
    exprByCol.set(col.name, quoteIdent(col.name));
  }

  for (const op of ops) {
    if (op.op === "NormalizeColumnFormat") {
      const prevExpr = exprByCol.get(op.column) ?? quoteIdent(op.column);
      const { nextExpr } = buildNormalizeSqlExpr(
        prevExpr,
        op.rule,
        op.sentinelValues,
        op.excludeSentinels,
      );
      exprByCol.set(op.column, nextExpr);
    } else if (op.op === "MapDictionaryValue") {
      const prevExpr = exprByCol.get(op.column) ?? quoteIdent(op.column);
      const effectiveWhere = op.whereSql?.trim()
        ? rewriteWhereSqlWithProjections(op.whereSql, exprByCol)
        : undefined;
      const { nextExpr } = buildMapDictionarySqlExpr(prevExpr, op.mapping, effectiveWhere);
      exprByCol.set(op.column, nextExpr);
    }
  }

  return profile.columns.map((col) => ({
    columnName: col.name,
    sqlExpr: exprByCol.get(col.name) ?? quoteIdent(col.name),
  }));
}
