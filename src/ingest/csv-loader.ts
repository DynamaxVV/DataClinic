import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ColumnStats, PatternBucket, TableProfile, TableFormat } from "../types.js";
import { normalizeFullwidthPii } from "../privacy/detectors/column-rules.js";
import { sanitizeHeaders, validateTableSource, readRegularFile, readXlsx, readParquet, type ParsedTable } from "./formats.js";
export { assertTextTableBuffer, sanitizeHeaders } from "./formats.js";

export interface LoadOptions {
  sourcePath: string;
  sqlitePath: string;
  profilePath: string;
  preferredPk?: string;
  sheet?: string | number;
  /** Optional target table name inside SQLite (defaults to `"dataset"`). */
  tableName?: string;
  /** Optional pre-read source bytes to avoid double-reading the file from disk. */
  rawBuffer?: Buffer;
}

/**
 * Compute a sheet-aware dataset key for isolating multi-sheet `.xlsx` rules/backtests
 * while preserving `profile.sourceHash` as the exact raw file SHA-256.
 */
export function computeDatasetKey(
  profile: Pick<TableProfile, "sourceHash" | "sheetName">,
): string {
  return profile.sheetName ? `${profile.sourceHash}:sheet:${profile.sheetName}` : profile.sourceHash;
}

const MAX_MULTILINE_RECORD_LINES = 20;
const MAX_MULTILINE_RECORD_BYTES = 65_536;

export function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export function stripNullBytes(text: string): string {
  return text.includes("\0") ? text.replaceAll("\0", "") : text;
}

/**
 * Decode raw file bytes as UTF-8 (strict) and fall back to GB18030 for legacy Chinese tables.
 */
export function decodeTextBuffer(rawBuffer: Buffer): { text: string; encoding: string } {
  if (rawBuffer.length >= 3 && rawBuffer[0] === 0xef && rawBuffer[1] === 0xbb && rawBuffer[2] === 0xbf) {
    return {
      text: new TextDecoder("utf-8").decode(rawBuffer.subarray(3)),
      encoding: "utf-8-sig",
    };
  }
  if (rawBuffer.length >= 2 && rawBuffer[0] === 0xff && rawBuffer[1] === 0xfe) {
    return {
      text: new TextDecoder("utf-16le").decode(rawBuffer.subarray(2)),
      encoding: "utf-16le",
    };
  }
  if (rawBuffer.length >= 2 && rawBuffer[0] === 0xfe && rawBuffer[1] === 0xff) {
    return {
      text: new TextDecoder("utf-16be").decode(rawBuffer.subarray(2)),
      encoding: "utf-16be",
    };
  }
  try {
    return {
      text: new TextDecoder("utf-8", { fatal: true }).decode(rawBuffer),
      encoding: "utf-8",
    };
  } catch {
    return {
      text: new TextDecoder("gb18030").decode(rawBuffer),
      encoding: "gb18030",
    };
  }
}

export function parseCsvLineFields(record: string, delimiter = ","): { fields: string[]; unclosedQuote: boolean } {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;
  let atFieldStart = true;

  for (let i = 0; i < record.length; i += 1) {
    const ch = record[i];
    if (inQuotes) {
      if (ch === '"') {
        if (record[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"' && atFieldStart) {
      inQuotes = true;
      atFieldStart = false;
    } else if (ch === delimiter) {
      fields.push(current);
      current = "";
      atFieldStart = true;
    } else {
      current += ch;
      atFieldStart = false;
    }
  }
  fields.push(current);
  return { fields, unclosedQuote: inQuotes };
}

function splitPhysicalLines(rawText: string): string[] {
  const withoutBom = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const clean = stripNullBytes(withoutBom);
  const lines = clean.split(/\r\n|\n|\r/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

export function toPatternMask(value: string): string {
  const trimmed = normalizeFullwidthPii(value.trim());
  if (trimmed === "") return "<empty>";
  if (/^[+-]?\d+$/.test(trimmed)) return "<int>";
  if (/^[+-]?(?:\d+\.\d+|\.\d+|\d+\.)$/.test(trimmed)) return "<float>";

  const cjkRe = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;
  const digitRe = /[0-9\p{Nd}]/u;
  const letterRe = /[A-Za-z\p{L}]/u;
  const cpLen = (pos: number): number => {
    const cp = trimmed.codePointAt(pos);
    return cp !== undefined && cp > 0xffff ? 2 : 1;
  };
  const cpAt = (pos: number): string => trimmed.slice(pos, pos + cpLen(pos));

  const tokens: string[] = [];
  let i = 0;
  while (i < trimmed.length && tokens.length < 7) {
    const ch = cpAt(i);
    if (digitRe.test(ch)) {
      while (i < trimmed.length && digitRe.test(cpAt(i))) i += cpLen(i);
      tokens.push("\\d+");
    } else if (cjkRe.test(ch)) {
      while (i < trimmed.length && cjkRe.test(cpAt(i))) i += cpLen(i);
      tokens.push("<cjk>");
    } else if (letterRe.test(ch)) {
      while (i < trimmed.length && !cjkRe.test(cpAt(i)) && letterRe.test(cpAt(i))) {
        i += cpLen(i);
      }
      tokens.push("[a-z]+");
    } else if (/\s/.test(ch)) {
      while (i < trimmed.length && /\s/.test(cpAt(i))) i += cpLen(i);
      tokens.push(" ");
    } else {
      tokens.push(ch);
      i += ch.length;
    }
  }
  if (i < trimmed.length) {
    tokens.push("...");
  }
  return tokens.join("");
}

class ColumnAccumulator {
  readonly name: string;
  nullCount = 0;
  emptyCount = 0;
  nonEmptyCount = 0;
  allInt = true;
  allFloat = true;
  readonly valueCounts = new Map<string, number>();
  readonly patternBuckets = new Map<string, { count: number; examples: string[] }>();

  constructor(name: string) {
    this.name = name;
  }

  add(val: string | null): void {
    if (val === null) {
      this.nullCount += 1;
      return;
    }
    const trimmed = val.trim();
    if (trimmed === "") {
      this.emptyCount += 1;
      return;
    }
    this.nonEmptyCount += 1;
    if (this.allInt && !/^[+-]?\d+$/.test(trimmed)) {
      this.allInt = false;
    }
    if (
      this.allFloat &&
      !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)
    ) {
      this.allFloat = false;
    }
    if (this.valueCounts.size < 100_000 || this.valueCounts.has(val)) {
      this.valueCounts.set(val, (this.valueCounts.get(val) ?? 0) + 1);
    }
    const mask = toPatternMask(val);
    let bucket = this.patternBuckets.get(mask);
    if (!bucket) {
      bucket = { count: 0, examples: [] };
      this.patternBuckets.set(mask, bucket);
    }
    bucket.count += 1;
    if (bucket.examples.length < 2 && !bucket.examples.includes(val)) {
      bucket.examples.push(val.length > 80 ? `${val.slice(0, 77)}...` : val);
    }
  }

  finalize(db: DatabaseSync, totalRows: number, tableName = "dataset"): ColumnStats {
    let distinctCount: number;
    if (this.valueCounts.size < 100_000) {
      distinctCount = this.valueCounts.size;
    } else {
      const colId = quoteIdent(this.name);
      const tableId = quoteIdent(tableName);
      const row = db
        .prepare(
          `SELECT COUNT(DISTINCT ${colId}) AS cnt FROM ${tableId} WHERE ${colId} IS NOT NULL AND TRIM(${colId}) <> ''`,
        )
        .get() as { cnt: number };
      distinctCount = Number(row.cnt);
    }

    const inferredType: ColumnStats["inferredType"] =
      this.nonEmptyCount === 0
        ? "empty"
        : this.allInt
          ? "int"
          : this.allFloat
            ? "float"
            : "text";

    const topValues = [...this.valueCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([value, count]) => ({
        value: value.length > 80 ? `${value.slice(0, 77)}...` : value,
        count,
      }));

    const patternSketch: PatternBucket[] = [...this.patternBuckets.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 6)
      .map(([pattern, b]) => ({
        pattern,
        count: b.count,
        ratio: this.nonEmptyCount > 0 ? Number((b.count / this.nonEmptyCount).toFixed(4)) : 0,
        examples: b.examples,
      }));

    return {
      name: this.name,
      inferredType,
      nullCount: this.nullCount,
      emptyCount: this.emptyCount,
      distinctCount,
      uniqueRatio: totalRows > 0 ? Number((distinctCount / totalRows).toFixed(4)) : 0,
      topValues,
      patternSketch,
    };
  }
}

function parseJsonlRecords(
  lines: string[],
): { headers: string[]; rows: (string | null)[][]; malformed: { lineNo: number; rawLine: string; error: string }[] } {
  const objects: Record<string, unknown>[] = [];
  const malformed: { lineNo: number; rawLine: string; error: string }[] = [];
  const headerSet = new Set<string>();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === "") continue;
    try {
      const parsed = JSON.parse(
        line,
        ((_key: string, value: unknown, context?: { source?: string }) => {
          if (
            typeof value === "number" &&
            context &&
            typeof context.source === "string" &&
            !Number.isSafeInteger(value)
          ) {
            const rawNum = context.source.trim();
            if (/^-?\d+$/.test(rawNum)) {
              return rawNum;
            }
          }
          return value;
        }) as Parameters<typeof JSON.parse>[1],
      );
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        malformed.push({ lineNo: i + 1, rawLine: line, error: "JSONL row is not an object" });
        continue;
      }
      const obj = parsed as Record<string, unknown>;
      for (const k of Object.keys(obj)) headerSet.add(k);
      objects.push(obj);
    } catch (err) {
      malformed.push({
        lineNo: i + 1,
        rawLine: line,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const rawHeaders = [...headerSet];
  const headers = sanitizeHeaders(rawHeaders);
  const rows = objects.map((obj) =>
    rawHeaders.map((k) => {
      const v = obj[k];
      if (v === undefined || v === null) return null;
      return stripNullBytes(typeof v === "string" ? v : JSON.stringify(v));
    }),
  );
  return { headers, rows, malformed };
}

function parseCsvRecords(
  lines: string[], delimiter = ",",
): { headers: string[]; rows: string[][]; malformed: { lineNo: number; rawLine: string; error: string }[] } {
  if (lines.length === 0) {
    throw new Error("Input CSV is empty");
  }
  let headerCombined = lines[0];
  let headerParsed = parseCsvLineFields(headerCombined, delimiter);
  let headerSpanned = 1;
  let i = 1;
  while (
    headerParsed.unclosedQuote &&
    i < lines.length &&
    headerSpanned < MAX_MULTILINE_RECORD_LINES &&
    headerCombined.length < MAX_MULTILINE_RECORD_BYTES
  ) {
    headerCombined += `\n${lines[i]}`;
    i += 1;
    headerSpanned += 1;
    headerParsed = parseCsvLineFields(headerCombined, delimiter);
  }
  if (headerParsed.unclosedQuote) {
    throw new Error("CSV header contains an unclosed quote");
  }
  const headers = sanitizeHeaders(headerParsed.fields);
  const expectedCols = headers.length;
  const rows: string[][] = [];
  const malformed: { lineNo: number; rawLine: string; error: string }[] = [];

  while (i < lines.length) {
    const startIdx = i;
    let combined = lines[i];
    if (combined === "") {
      i += 1;
      continue;
    }

    let parsed = parseCsvLineFields(combined, delimiter);
    let spannedLines = 1;
    while (
      parsed.unclosedQuote &&
      i + 1 < lines.length &&
      spannedLines < MAX_MULTILINE_RECORD_LINES &&
      combined.length < MAX_MULTILINE_RECORD_BYTES
    ) {
      i += 1;
      spannedLines += 1;
      combined += `\n${lines[i]}`;
      parsed = parseCsvLineFields(combined, delimiter);
    }

    if (parsed.unclosedQuote) {
      malformed.push({
        lineNo: startIdx + 1,
        rawLine: lines[startIdx].slice(0, 1000),
        error: "Unclosed quote in CSV record",
      });
      i = startIdx + 1;
      continue;
    }

    if (parsed.fields.length !== expectedCols) {
      malformed.push({
        lineNo: startIdx + 1,
        rawLine: combined.slice(0, 1000),
        error: `Column count mismatch: expected ${expectedCols}, got ${parsed.fields.length}`,
      });
      i += 1;
      continue;
    }

    rows.push(parsed.fields);
    i += 1;
  }

  return { headers, rows, malformed };
}

function pickPrimaryKey(columns: ColumnStats[], rowCount: number, preferredPk?: string): string {
  const isUniqueNonEmpty = (c: ColumnStats): boolean =>
    c.nullCount === 0 && c.emptyCount === 0 && c.distinctCount === rowCount;

  if (preferredPk) {
    const match = columns.find((c) => c.name === preferredPk);
    if (match && isUniqueNonEmpty(match)) {
      return match.name;
    }
    return "_row_id";
  }

  const idLikeRe = /^(?:tid|id|uid|pk|row_id|record_id|.*_id|.*主键.*|.*编号)$/i;
  const idCandidate = columns.find((c) => idLikeRe.test(c.name) && isUniqueNonEmpty(c));
  return idCandidate ? idCandidate.name : "_row_id";
}

function createHelpfulIndexes(
  db: DatabaseSync,
  columns: ColumnStats[],
  primaryKey: string,
  totalRows: number,
): void {
  if (primaryKey !== "_row_id") {
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_dataset_pk ON dataset (${quoteIdent(primaryKey)})`);
  }
  const maxDistinct = Math.max(2, Math.floor(totalRows * 0.95));
  const indexCandidates = columns
    .filter(
      (c) =>
        c.name !== primaryKey &&
        c.distinctCount >= 2 &&
        c.distinctCount <= maxDistinct &&
        /(?:id|key|name|title|名称|编号|主键|author|group|series|状态|type|code)/i.test(c.name),
    )
    .slice(0, 14);
  indexCandidates.forEach((col, idx) => {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_col_${idx} ON dataset (${quoteIdent(col.name)})`);
  });
}

function parseSynchronous(rawBuffer: Buffer, format: TableFormat, sheet?: string | number): ParsedTable & { detectedEncoding?: string } {
  if (format === "xlsx") return readXlsx(rawBuffer, sheet);
  if (format === "parquet") throw new Error("Parquet ingestion requires buildSqliteSnapshotAsync");
  const { text, encoding } = decodeTextBuffer(rawBuffer);
  const lines = splitPhysicalLines(text);
  const table = format === "jsonl" ? parseJsonlRecords(lines) : parseCsvRecords(lines, format === "tsv" ? "\t" : ",");
  return { ...table, detectedEncoding: encoding };
}

export function buildSqliteSnapshot(options: LoadOptions): TableProfile {
  const absSource = path.resolve(options.sourcePath);
  const raw = options.rawBuffer ?? readRegularFile(absSource);
  const format = validateTableSource(raw, absSource);
  const table = parseSynchronous(raw, format, options.sheet);
  return writeSnapshot(options, absSource, raw, format, table);
}

export async function buildSqliteSnapshotAsync(options: LoadOptions): Promise<TableProfile> {
  const absSource = path.resolve(options.sourcePath);
  const raw = options.rawBuffer ?? readRegularFile(absSource);
  const format = validateTableSource(raw, absSource);
  if (format !== "parquet") return writeSnapshot(options, absSource, raw, format, parseSynchronous(raw, format, options.sheet));
  const table = await readParquet(raw);
  return writeSnapshot(options, absSource, raw, format, table);
}

function createReferenceIndexes(
  db: DatabaseSync,
  tableName: string,
  columns: ColumnStats[],
): void {
  const tableId = quoteIdent(tableName);
  if (columns.length > 0) {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_ref_first ON ${tableId} (${quoteIdent(columns[0].name)});`);
  }
  const keyPriorityRe = /(?:代码|编码|编号|主键|名称|id|code|key|name)/i;
  const candidates = columns
    .filter(
      (c, idx) =>
        idx > 0 &&
        c.inferredType !== "empty" &&
        c.distinctCount >= 2 &&
        (c.uniqueRatio >= 0.25 || keyPriorityRe.test(c.name)),
    )
    .sort((a, b) => {
      const aScore = (keyPriorityRe.test(a.name) ? 2 : 0) + a.uniqueRatio;
      const bScore = (keyPriorityRe.test(b.name) ? 2 : 0) + b.uniqueRatio;
      return bScore - aScore;
    })
    .slice(0, 6);
  candidates.forEach((col, idx) => {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_ref_key_${idx} ON ${tableId} (${quoteIdent(col.name)});`);
  });
}

function writeSnapshot(options: LoadOptions, absSource: string, rawBuffer: Buffer, format: TableFormat, table: ParsedTable & { detectedEncoding?: string }): TableProfile {
  const sourceHash = createHash("sha256").update(rawBuffer).digest("hex");
  const { headers, rows, malformed, detectedEncoding, sheetName, availableSheets } = table;
  if (!headers.length) throw new Error("Input table has no columns");
  const targetTable = options.tableName?.trim() || "dataset";
  const isPrimary = targetTable === "dataset";
  const targetTableId = quoteIdent(targetTable);
  const nonce = randomUUID();
  const tmpSqlite = `${options.sqlitePath}.${nonce}.tmp`;
  const tmpProfile = `${options.profilePath}.${nonce}.tmp`;

  try {
    if (fs.existsSync(tmpSqlite)) fs.rmSync(tmpSqlite, { force: true });
    const db = new DatabaseSync(tmpSqlite);
    try {
      db.exec("PRAGMA journal_mode = OFF;");
      db.exec("PRAGMA synchronous = OFF;");
      const colDefs = headers.map((h) => `${quoteIdent(h)} TEXT`).join(", ");
      db.exec(`CREATE TABLE ${targetTableId} (_row_id INTEGER PRIMARY KEY, ${colDefs});`);
      if (isPrimary) {
        db.exec(
          "CREATE TABLE _malformed_rows (line_no INTEGER PRIMARY KEY, raw_line TEXT NOT NULL, parse_error TEXT NOT NULL);",
        );
      }

      const accumulators = headers.map((h) => new ColumnAccumulator(h));
      const placeholders = ["?", ...headers.map(() => "?")].join(", ");
      const insertRow = db.prepare(
        `INSERT INTO ${targetTableId} (_row_id, ${headers.map(quoteIdent).join(", ")}) VALUES (${placeholders})`,
      );
      const insertMalformed = isPrimary
        ? db.prepare("INSERT INTO _malformed_rows (line_no, raw_line, parse_error) VALUES (?, ?, ?)")
        : null;

      db.exec("BEGIN;");
      for (let idx = 0; idx < rows.length; idx += 1) {
        const row = rows[idx];
        const params: (string | number | null)[] = [idx + 1];
        for (let c = 0; c < headers.length; c += 1) {
          const val = row[c] ?? null;
          accumulators[c].add(val);
          params.push(val);
        }
        insertRow.run(...params);
      }
      if (insertMalformed) {
        const seenMalformedLines = new Set<number>();
        for (const bad of malformed) {
          let lineNo = Number.isInteger(bad.lineNo) && bad.lineNo > 0 ? bad.lineNo : 1;
          while (seenMalformedLines.has(lineNo)) lineNo += 1;
          seenMalformedLines.add(lineNo);
          insertMalformed.run(lineNo, bad.rawLine, bad.error);
        }
      }
      db.exec("COMMIT;");

      const columnStats = accumulators.map((acc) => acc.finalize(db, rows.length, targetTable));
      const primaryKey = isPrimary
        ? pickPrimaryKey(columnStats, rows.length, options.preferredPk)
        : "_row_id";
      if (isPrimary) {
        createHelpfulIndexes(db, columnStats, primaryKey, rows.length);
      } else {
        createReferenceIndexes(db, targetTable, columnStats);
      }

      const sampleRows = db
        .prepare(`SELECT * FROM ${targetTableId} LIMIT 5`)
        .all() as Record<string, unknown>[];

      const profile: TableProfile = {
        tableName: targetTable,
        sourcePath: absSource,
        sourceHash,
        sourceFormat: format,
        ...(detectedEncoding ? { detectedEncoding } : {}),
        ...(sheetName !== undefined ? { sheetName, availableSheets } : {}),
        rowCount: rows.length,
        malformedRowCount: malformed.length,
        primaryKey,
        columns: columnStats,
        sampleRows,
      };

      db.exec("PRAGMA journal_mode = DELETE;");
      db.close();

      fs.renameSync(tmpSqlite, options.sqlitePath);
      fs.writeFileSync(tmpProfile, JSON.stringify(profile, null, 2));
      fs.renameSync(tmpProfile, options.profilePath);
      return profile;
    } catch (err) {
      try {
        db.close();
      } catch {
        // Ignore close error
      }
      throw err;
    }
  } catch (err) {
    if (fs.existsSync(tmpSqlite)) fs.rmSync(tmpSqlite, { force: true });
    if (fs.existsSync(tmpProfile)) fs.rmSync(tmpProfile, { force: true });
    throw err;
  }
}
