import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ColumnStats, PatternBucket, TableProfile } from "../types.js";

export interface LoadOptions {
  sourcePath: string;
  sqlitePath: string;
  profilePath: string;
  preferredPk?: string;
}

const MAX_MULTILINE_RECORD_LINES = 20;
const MAX_MULTILINE_RECORD_BYTES = 65_536;

export function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export function stripNullBytes(text: string): string {
  return text.includes("\0") ? text.replaceAll("\0", "") : text;
}

const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];

function startsWithBytes(buf: Buffer, sig: number[]): boolean {
  if (buf.length < sig.length) return false;
  return sig.every((b, idx) => buf[idx] === b);
}

/**
 * Reject binary archives or HTML error pages masquerading as CSV/JSONL.
 */
export function assertTextTableBuffer(rawBuffer: Buffer, sourcePath: string): void {
  const fileName = path.basename(sourcePath);
  if (startsWithBytes(rawBuffer, OLE2_MAGIC)) {
    throw new Error(
      `Disguised binary format: '${fileName}' is an OLE2 (.xls) binary file masquerading as a text table; convert to UTF-8 CSV or load its JSON export instead.`,
    );
  }
  if (startsWithBytes(rawBuffer, ZIP_MAGIC)) {
    throw new Error(
      `Disguised binary format: '${fileName}' is a ZIP/XLSX binary archive masquerading as a text table; export as UTF-8 CSV first.`,
    );
  }
  if (rawBuffer.subarray(0, 5).toString("ascii") === "%PDF-") {
    throw new Error(
      `Disguised binary format: '${fileName}' is a PDF file, not a CSV/JSONL table.`,
    );
  }
  const headAscii = rawBuffer
    .subarray(0, 512)
    .toString("utf8")
    .replace(/^\uFEFF/, "")
    .trimStart()
    .toLowerCase();
  if (headAscii.startsWith("<!doctype html") || headAscii.startsWith("<html")) {
    throw new Error(
      `Disguised HTML response: '${fileName}' contains an HTML page instead of CSV/JSONL data.`,
    );
  }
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

export function parseCsvLineFields(record: string): { fields: string[]; unclosedQuote: boolean } {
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
    } else if (ch === ",") {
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

function sanitizeHeaders(rawHeaders: string[]): string[] {
  const seen = new Map<string, number>();
  return rawHeaders.map((raw, idx) => {
    const cleaned = stripNullBytes(raw).trim();
    let base = cleaned === "" ? `Unnamed_${idx + 1}` : cleaned;
    if (base === "_row_id") base = "_row_id_orig";
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}_dup_${count + 1}`;
  });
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
  const trimmed = value.trim();
  if (trimmed === "") return "<empty>";
  if (/^[+-]?\d+$/.test(trimmed)) return "<int>";
  if (/^[+-]?(?:\d+\.\d+|\.\d+|\d+\.)$/.test(trimmed)) return "<float>";

  const tokens: string[] = [];
  let i = 0;
  while (i < trimmed.length && tokens.length < 7) {
    const ch = trimmed[i];
    if (ch >= "0" && ch <= "9") {
      while (i < trimmed.length && trimmed[i] >= "0" && trimmed[i] <= "9") i += 1;
      tokens.push("\\d+");
    } else if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z")) {
      while (
        i < trimmed.length &&
        ((trimmed[i] >= "a" && trimmed[i] <= "z") || (trimmed[i] >= "A" && trimmed[i] <= "Z"))
      ) {
        i += 1;
      }
      tokens.push("[a-z]+");
    } else if (/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(ch)) {
      while (
        i < trimmed.length &&
        /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(trimmed[i])
      ) {
        i += 1;
      }
      tokens.push("<cjk>");
    } else if (/\s/.test(ch)) {
      while (i < trimmed.length && /\s/.test(trimmed[i])) i += 1;
      tokens.push(" ");
    } else {
      tokens.push(ch);
      i += 1;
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

  finalize(db: DatabaseSync, totalRows: number): ColumnStats {
    let distinctCount: number;
    if (this.valueCounts.size < 100_000) {
      distinctCount = this.valueCounts.size;
    } else {
      const colId = quoteIdent(this.name);
      const row = db
        .prepare(
          `SELECT COUNT(DISTINCT ${colId}) AS cnt FROM dataset WHERE ${colId} IS NOT NULL AND TRIM(${colId}) <> ''`,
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
      const parsed = JSON.parse(line);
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
  lines: string[],
): { headers: string[]; rows: string[][]; malformed: { lineNo: number; rawLine: string; error: string }[] } {
  if (lines.length === 0) {
    throw new Error("Input CSV is empty");
  }
  const headerParsed = parseCsvLineFields(lines[0]);
  if (headerParsed.unclosedQuote) {
    throw new Error("CSV header contains an unclosed quote");
  }
  const headers = sanitizeHeaders(headerParsed.fields);
  const expectedCols = headers.length;
  const rows: string[][] = [];
  const malformed: { lineNo: number; rawLine: string; error: string }[] = [];

  let i = 1;
  while (i < lines.length) {
    const startIdx = i;
    let combined = lines[i];
    if (combined === "") {
      i += 1;
      continue;
    }

    let parsed = parseCsvLineFields(combined);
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
      parsed = parseCsvLineFields(combined);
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

export function buildSqliteSnapshot(options: LoadOptions): TableProfile {
  const absSource = path.resolve(options.sourcePath);
  const rawBuffer = fs.readFileSync(absSource);
  assertTextTableBuffer(rawBuffer, absSource);
  const sourceHash = createHash("sha256").update(rawBuffer).digest("hex");
  const { text: decodedText, encoding: detectedEncoding } = decodeTextBuffer(rawBuffer);
  const lines = splitPhysicalLines(decodedText);

  const ext = path.extname(absSource).toLowerCase();
  const isJsonl = ext === ".jsonl" || ext === ".ndjson";
  const { headers, rows, malformed } = isJsonl
    ? parseJsonlRecords(lines)
    : parseCsvRecords(lines);

  const tmpSqlite = `${options.sqlitePath}.${process.pid}.${Date.now()}.tmp`;
  const tmpProfile = `${options.profilePath}.${process.pid}.${Date.now()}.tmp`;

  try {
    if (fs.existsSync(tmpSqlite)) fs.rmSync(tmpSqlite, { force: true });
    const db = new DatabaseSync(tmpSqlite);
    try {
      db.exec("PRAGMA journal_mode = OFF;");
      db.exec("PRAGMA synchronous = OFF;");
      const colDefs = headers.map((h) => `${quoteIdent(h)} TEXT`).join(", ");
      db.exec(`CREATE TABLE dataset (_row_id INTEGER PRIMARY KEY, ${colDefs});`);
      db.exec(
        "CREATE TABLE _malformed_rows (line_no INTEGER PRIMARY KEY, raw_line TEXT NOT NULL, parse_error TEXT NOT NULL);",
      );

      const accumulators = headers.map((h) => new ColumnAccumulator(h));
      const placeholders = ["?", ...headers.map(() => "?")].join(", ");
      const insertRow = db.prepare(
        `INSERT INTO dataset (_row_id, ${headers.map(quoteIdent).join(", ")}) VALUES (${placeholders})`,
      );
      const insertMalformed = db.prepare(
        "INSERT INTO _malformed_rows (line_no, raw_line, parse_error) VALUES (?, ?, ?)",
      );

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
      for (const bad of malformed) {
        insertMalformed.run(bad.lineNo, bad.rawLine, bad.error);
      }
      db.exec("COMMIT;");

      const columnStats = accumulators.map((acc) => acc.finalize(db, rows.length));
      const primaryKey = pickPrimaryKey(columnStats, rows.length, options.preferredPk);
      createHelpfulIndexes(db, columnStats, primaryKey, rows.length);

      const sampleRows = db
        .prepare("SELECT * FROM dataset LIMIT 5")
        .all() as Record<string, unknown>[];

      const profile: TableProfile = {
        tableName: "dataset",
        sourcePath: absSource,
        sourceHash,
        detectedEncoding,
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
