import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { crc32, inflateRawSync } from "node:zlib";
import { DuckDBInstance } from "@duckdb/node-api";
import type { TableFormat, TableSourceInspection } from "../types.js";

export const SUPPORTED_TABLE_EXTENSIONS = [".csv", ".tsv", ".jsonl", ".ndjson", ".xlsx", ".parquet"] as const;

export function isSupportedTableExtension(filePath: string): boolean {
  return (SUPPORTED_TABLE_EXTENSIONS as readonly string[]).includes(path.extname(filePath).toLowerCase());
}

export function detectDeclaredTableFormat(sourcePath: string): TableFormat {
  const ext = path.extname(sourcePath).toLowerCase();
  if (ext === ".tsv") return "tsv";
  if (ext === ".jsonl" || ext === ".ndjson") return "jsonl";
  if (ext === ".xlsx") return "xlsx";
  if (ext === ".parquet") return "parquet";
  return "csv";
}

export function assertTextTableBuffer(raw: Buffer, sourcePath: string): void {
  const fileName = path.basename(sourcePath);
  if (raw.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))) {
    throw new Error(`Disguised binary format: '${fileName}' is an OLE2 (.xls) binary file masquerading as a text table; convert to UTF-8 CSV or load its JSON export instead.`);
  }
  if (raw.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
    throw new Error(`Disguised binary format: '${fileName}' is a ZIP/XLSX binary archive masquerading as a text table; export as UTF-8 CSV first.`);
  }
  if (raw.subarray(0, 5).toString("ascii") === "%PDF-") {
    throw new Error(`Disguised binary format: '${fileName}' is a PDF file, not a CSV/JSONL table.`);
  }
  const head = raw.subarray(0, 512).toString("utf8").replace(/^\uFEFF/, "").trimStart().toLowerCase();
  if (head.startsWith("<!doctype html") || head.startsWith("<html")) {
    throw new Error(`Disguised HTML response: '${fileName}' contains an HTML page instead of CSV/JSONL data.`);
  }
}

export function sanitizeHeaders(rawHeaders: string[]): string[] {
  const used = new Set<string>();
  return rawHeaders.map((raw, idx) => {
    let base = raw.replaceAll("\0", "").trim() || `Unnamed_${idx + 1}`;
    if (base.toLowerCase() === "_row_id") base = "_row_id_orig";
    let candidate = base;
    let suffix = 2;
    // SQLite identifiers are case-insensitive, including generated duplicate names.
    while (used.has(candidate.toLowerCase())) candidate = `${base}_dup_${suffix++}`;
    used.add(candidate.toLowerCase());
    return candidate;
  });
}

export interface ParsedTable {
  headers: string[];
  rows: (string | null)[][];
  malformed: { lineNo: number; rawLine: string; error: string }[];
  sheetName?: string;
  availableSheets?: string[];
}

const ZIP_ENTRY_LIMIT = 64 * 1024 * 1024;
const ZIP_TOTAL_LIMIT = 128 * 1024 * 1024;
const ZIP_COUNT_LIMIT = 10_000;
interface ZipEntry { flags: number; method: number; compressed: number; size: number; offset: number; crc: number }

class XlsxArchive {
  private readonly entries = new Map<string, ZipEntry>();
  private expanded = 0;
  private centralOffset = 0;
  private readonly cache = new Map<string, string>();

  constructor(private readonly raw: Buffer) {
    if (!raw.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
      throw new Error("Invalid XLSX: expected ZIP magic bytes and an OOXML workbook");
    }
    let end = -1;
    for (let i = raw.length - 22; i >= Math.max(0, raw.length - 65_557); i--) {
      if (raw.readUInt32LE(i) === 0x06054b50 && i + 22 + raw.readUInt16LE(i + 20) === raw.length) { end = i; break; }
    }
    if (end < 0) throw new Error("Invalid XLSX ZIP: missing end of central directory");
    const count = raw.readUInt16LE(end + 10);
    const centralSize = raw.readUInt32LE(end + 12);
    let pos = raw.readUInt32LE(end + 16);
    if (count === 0xffff || raw.readUInt16LE(end + 8) === 0xffff || centralSize === 0xffffffff || pos === 0xffffffff) {
      throw new Error("ZIP64 is not supported");
    }
    if (raw.readUInt16LE(end + 4) !== 0 || raw.readUInt16LE(end + 6) !== 0 ||
        raw.readUInt16LE(end + 8) !== count || count > ZIP_COUNT_LIMIT ||
        pos + centralSize > end) throw new Error("Invalid XLSX ZIP: unsupported or oversized central directory");
    this.centralOffset = pos;
    const centralEnd = pos + centralSize;
    let total = 0;
    for (let i = 0; i < count; i++) {
      if (pos + 46 > centralEnd || raw.readUInt32LE(pos) !== 0x02014b50) throw new Error("Invalid XLSX ZIP central directory");
      const flags = raw.readUInt16LE(pos + 8), method = raw.readUInt16LE(pos + 10);
      const compressed = raw.readUInt32LE(pos + 20), size = raw.readUInt32LE(pos + 24), offset = raw.readUInt32LE(pos + 42);
      if (size === 0xffffffff || compressed === 0xffffffff || offset === 0xffffffff) throw new Error("ZIP64 is not supported");
      const nameLen = raw.readUInt16LE(pos + 28), extraLen = raw.readUInt16LE(pos + 30), commentLen = raw.readUInt16LE(pos + 32);
      const next = pos + 46 + nameLen + extraLen + commentLen;
      if (next > centralEnd) throw new Error("Invalid XLSX ZIP entry length");
      const name = raw.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
      if (!name || name.includes("\\") || name.startsWith("/") || name.split("/").some((part) => part === ".." || part === ".") || name.includes("\0")) {
        throw new Error("Invalid XLSX ZIP: path traversal entry");
      }
      if (this.entries.has(name)) throw new Error(`Invalid XLSX ZIP: duplicate entry ${name}`);
      total += size;
      if (total > ZIP_TOTAL_LIMIT || (/\.xml(?:\.rels)?$/i.test(name) && size > ZIP_ENTRY_LIMIT)) {
        throw new Error("XLSX ZIP decompressed size exceeds limit");
      }
      if ((flags & 1) !== 0 || (method !== 0 && method !== 8)) throw new Error("Invalid XLSX ZIP: encrypted or unsupported compression");
      this.entries.set(name, { flags, method, compressed, size, offset, crc: raw.readUInt32LE(pos + 16) });
      pos = next;
    }
    if (pos !== centralEnd) throw new Error("Invalid XLSX ZIP central directory size");
  }

  has(name: string): boolean { return this.entries.has(name); }

  xml(name: string, required = false): string | undefined {
    const cached = this.cache.get(name);
    if (cached !== undefined) return cached;
    const entry = this.entries.get(name);
    if (!entry) {
      if (required) throw new Error(`Invalid XLSX: missing ${name}`);
      return undefined;
    }
    const p = entry.offset;
    if (p + 30 > this.raw.length || this.raw.readUInt32LE(p) !== 0x04034b50) throw new Error("Invalid XLSX ZIP local header");
    const nameLength = this.raw.readUInt16LE(p + 26), extraLength = this.raw.readUInt16LE(p + 28);
    const start = p + 30 + nameLength + extraLength, end = start + entry.compressed;
    if (end > this.centralOffset || this.raw.subarray(p + 30, p + 30 + nameLength).toString("utf8") !== name ||
        this.raw.readUInt16LE(p + 6) !== entry.flags || this.raw.readUInt16LE(p + 8) !== entry.method) throw new Error("Invalid XLSX ZIP entry bounds or header");
    const cap = Math.min(ZIP_ENTRY_LIMIT, ZIP_TOTAL_LIMIT - this.expanded);
    if (entry.size > cap) throw new Error("XLSX ZIP decompressed size exceeds limit");
    let data: Buffer;
    try {
      data = entry.method === 0 ? this.raw.subarray(start, end) : inflateRawSync(this.raw.subarray(start, end), { maxOutputLength: Math.max(1, cap) });
    } catch { throw new Error("Invalid or oversized XLSX ZIP compressed entry"); }
    if (data.length !== entry.size || data.length > cap) throw new Error("Invalid or oversized XLSX ZIP decompressed entry");
    if (crc32(data) !== entry.crc) throw new Error("Invalid XLSX ZIP entry checksum");
    this.expanded += data.length;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data).replace(/^\uFEFF/, "");
    this.cache.set(name, text);
    return text;
  }
}

const KNOWN_XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeXml(value: string): string {
  return value.replace(/&([^;]+);/g, (_all, entity: string) => {
    if (Object.hasOwn(KNOWN_XML_ENTITIES, entity)) return KNOWN_XML_ENTITIES[entity];
    if (/^#(?:\d+|x[\da-f]+)$/i.test(entity)) {
      const cp = entity[1].toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      if (cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) return String.fromCodePoint(cp);
    }
    throw new Error(`Invalid XML entity: &${entity};`);
  });
}

function excelText(text: string): string {
  return text.replace(/_x([\da-f]{4})_/gi, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

type XmlHandler = (event: "start" | "end" | "text", name: string, attrs: Record<string, string>, stack: string[]) => void;
function readXml(xml: string, handler: XmlHandler): void {
  const stack: string[] = [];
  const token = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<[^>"']*(?:"[^"]*"[^>"']*|'[^']*'[^>"']*)*>|[^<]+/g;
  let last = 0, roots = 0;
  for (const match of xml.matchAll(token)) {
    if (match.index !== last) throw new Error("Invalid XLSX XML syntax");
    const part = match[0]; last += part.length;
    if (part.startsWith("<!--") || part.startsWith("<?")) continue;
    if (part.startsWith("<![CDATA[")) { handler("text", part.slice(9, -3), {}, stack); continue; }
    if (part.startsWith("<!")) throw new Error("Invalid XLSX XML: declarations and entities are not supported");
    if (!part.startsWith("<")) {
      if (!stack.length && part.trim()) throw new Error("Invalid XLSX XML: text outside root");
      handler("text", decodeXml(part), {}, stack); continue;
    }
    if (part.startsWith("</")) {
      const name = part.slice(2, -1).trim();
      if (stack.pop() !== name) throw new Error("Invalid XLSX XML: mismatched closing tag");
      handler("end", name.split(":").pop()!, {}, stack);
      continue;
    }
    if (stack.length === 0 && ++roots > 1) throw new Error("Invalid XLSX XML: multiple roots");
    if (stack.length >= 128) throw new Error("Invalid XLSX XML: nesting limit exceeded");
    const selfClosing = /\/\s*>$/.test(part);
    const body = part.slice(1, selfClosing ? part.lastIndexOf("/") : -1).trim();
    const name = body.match(/^[^\s/>]+/)?.[0];
    if (!name) throw new Error("Invalid XLSX XML tag");
    const attrs: Record<string, string> = {};
    let rest = body.slice(name.length);
    while (rest.trim()) {
      const attr = rest.match(/^\s+([^\s=/>]+)\s*=\s*(["'])([\s\S]*?)\2/);
      if (!attr || Object.hasOwn(attrs, attr[1])) throw new Error("Invalid XLSX XML attribute");
      attrs[attr[1]] = decodeXml(attr[3]); rest = rest.slice(attr[0].length);
    }
    handler("start", name.split(":").pop()!, attrs, stack);
    if (selfClosing) handler("end", name.split(":").pop()!, {}, stack);
    else stack.push(name);
  }
  if (last !== xml.length || stack.length || roots !== 1) throw new Error("Invalid XLSX XML: incomplete document");
}

interface Sheet { name: string; id: string; target: string }
function workbook(archive: XlsxArchive): { sheets: Sheet[]; date1904: boolean; sharedStringsPath: string; stylesPath: string } {
  const xml = archive.xml("xl/workbook.xml", true)!;
  const sheets: { name: string; id: string }[] = [];
  let root = false, date1904 = false;
  readXml(xml, (event, name, attrs, stack) => {
    if (event !== "start") return;
    if (stack.length === 0 && name === "workbook") root = true;
    if (name === "workbookPr") date1904 = attrs.date1904 === "1" || attrs.date1904 === "true";
    if (name === "sheet") {
      const id = attrs["r:id"] ?? Object.entries(attrs).find(([k]) => k.endsWith(":id"))?.[1];
      if (!attrs.name || !id) throw new Error("Invalid XLSX workbook sheet metadata");
      sheets.push({ name: attrs.name, id });
    }
  });
  if (!root || !sheets.length) throw new Error("Invalid XLSX: workbook has no sheets");
  const rels = new Map<string, string>();
  let sharedStringsPath: string | undefined, stylesPath: string | undefined;
  readXml(archive.xml("xl/_rels/workbook.xml.rels", true)!, (event, name, attrs) => {
    if (event !== "start" || name !== "Relationship" || !attrs.Id || !attrs.Target) return;
    if (attrs.TargetMode?.toLowerCase() === "external") return;
    const target = attrs.Target;
    let resolved = target.startsWith("/")
      ? path.posix.normalize(target.slice(1))
      : path.posix.normalize(path.posix.join("xl", target));
    if (!resolved || resolved === "." || resolved === ".." || resolved.startsWith("../") || resolved.startsWith("/") || resolved.includes("\\")) {
      throw new Error("Invalid XLSX worksheet relationship target");
    }
    // Some producers use a package-root-relative xl/ target without the leading slash.
    if (!archive.has(resolved) && target.startsWith("xl/") && archive.has(target)) resolved = target;
    rels.set(attrs.Id, resolved);
    if (attrs.Type?.endsWith("/sharedStrings")) sharedStringsPath = resolved;
    if (attrs.Type?.endsWith("/styles")) stylesPath = resolved;
  });
  return {
    date1904,
    sharedStringsPath: sharedStringsPath ?? "xl/sharedStrings.xml",
    stylesPath: stylesPath ?? "xl/styles.xml",
    sheets: sheets.map((sheet) => {
      const target = rels.get(sheet.id);
      if (!target || !archive.has(target)) throw new Error(`Invalid XLSX: missing worksheet relationship or target for ${sheet.name}`);
      return { ...sheet, target };
    }),
  };
}

function strings(archive: XlsxArchive, partPath: string): string[] {
  const xml = archive.xml(partPath);
  if (!xml) return [];
  const result: string[] = [];
  let value: string | undefined;
  readXml(xml, (event, name, _attrs, stack) => {
    if (event === "start" && name === "si") value = "";
    if (event === "text" && value !== undefined && stack.at(-1)?.split(":").pop() === "t" && !stack.some((s) => s.split(":").pop() === "rPh")) value += name;
    if (event === "end" && name === "si" && value !== undefined) { result.push(excelText(value)); value = undefined; }
  });
  return result;
}

function dateStyleIds(archive: XlsxArchive, partPath: string): Set<number> {
  const xml = archive.xml(partPath);
  const result = new Set<number>();
  if (!xml) return result;
  const formats = new Map<number, string>();
  const xfs: number[] = [];
  readXml(xml, (event, name, attrs, stack) => {
    if (event !== "start") return;
    if (name === "numFmt") formats.set(Number(attrs.numFmtId), attrs.formatCode ?? "");
    if (name === "xf" && stack.at(-1)?.split(":").pop() === "cellXfs") xfs.push(Number(attrs.numFmtId ?? 0));
  });
  xfs.forEach((id, index) => {
    const builtin = (id >= 14 && id <= 22) || (id >= 27 && id <= 36) || (id >= 45 && id <= 47) || (id >= 50 && id <= 58);
    const fmt = (formats.get(id) ?? "").replace(/"[^"]*"|\\.|\[[^\]]*\]|_.|\*./g, "");
    const withoutFractionalSeconds = fmt.replace(/ss\.0+/gi, "ss.");
    const numeric = /[0#]/.test(withoutFractionalSeconds);
    const dateTokens = /(?<![a-z])(?:[ymdhs]*(?:yy|dd|hh|ss)[ymdhs]*|am\/pm)(?![a-z])/i.test(withoutFractionalSeconds)
      || /(?:(?<![a-z])[ymdhs]+\s*[-/:年月日时分秒]|[-/:年月日时分秒]\s*[ymdhs]+(?![a-z]))/i.test(withoutFractionalSeconds);
    const namedNumeric = /^(?:general|standard)$/i.test(fmt.trim());
    if (builtin || (!namedNumeric && !numeric && dateTokens)) result.add(index);
  });
  return result;
}

function excelDate(raw: string, date1904: boolean): string {
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw)) return raw;
  const serial = Number(raw);
  if (!Number.isFinite(serial) || serial < 0 || serial > 2_958_465) return raw;
  const days = Math.floor(serial);
  const base = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 31);
  const adjusted = date1904 ? days : days - (days >= 60 ? 1 : 0);
  const seconds = Math.round((serial - days) * 86_400);
  const date = new Date(base + adjusted * 86_400_000 + seconds * 1000);
  if (!Number.isFinite(date.valueOf())) return raw;
  const iso = date.toISOString();
  return seconds ? iso.slice(0, 19).replace("T", " ") : iso.slice(0, 10);
}

function columnIndex(ref: string): number {
  const letters = ref.match(/^([A-Za-z]+)[1-9]\d*$/)?.[1];
  if (!letters) throw new Error(`Invalid XLSX cell reference: ${ref}`);
  let column = 0;
  for (const ch of letters.toUpperCase()) column = column * 26 + ch.charCodeAt(0) - 64;
  if (column > 16_384) throw new Error("Invalid XLSX: column exceeds Excel limit");
  return column - 1;
}

export function readXlsx(raw: Buffer, selector?: string | number): ParsedTable {
  const archive = new XlsxArchive(raw);
  const book = workbook(archive);
  const names = book.sheets.map((s) => s.name);
  const selected = selector === undefined ? book.sheets[0] : typeof selector === "number"
    ? Number.isInteger(selector) && selector >= 0 ? book.sheets[selector] : undefined
    : book.sheets.find((s) => s.name === selector);
  if (!selected) throw new Error(`Invalid worksheet ${String(selector)}; available sheets: ${names.join(", ")}`);
  const shared = strings(archive, book.sharedStringsPath), dateStyles = dateStyleIds(archive, book.stylesPath);
  const rows: (string | null)[][] = [], malformed: ParsedTable["malformed"] = [];
  let headers: string[] | undefined, row: (string | null)[] | undefined, pending: (string | null)[][] = [];
  let rowNo = 0, nextColumn = 0;
  let cell: { col: number; type: string; style: number; value: string; inline: string; hasValue: boolean; hasInline: boolean } | undefined;
  readXml(archive.xml(selected.target, true)!, (event, name, attrs, stack) => {
    const parent = stack.at(-1)?.split(":").pop();
    if (event === "start" && name === "row" && parent === "sheetData") {
      row = []; nextColumn = 0; rowNo = Number(attrs.r) || rowNo + 1;
    } else if (event === "start" && name === "c" && row) {
      const col = attrs.r ? columnIndex(attrs.r) : nextColumn;
      if (col < nextColumn || col >= 16_384) throw new Error("Invalid XLSX: duplicate or out-of-order cell");
      nextColumn = col + 1; cell = { col, type: attrs.t ?? "n", style: Number(attrs.s ?? 0), value: "", inline: "", hasValue: false, hasInline: false };
    } else if (event === "start" && cell && name === "v" && parent === "c") {
      cell.hasValue = true;
    } else if (event === "start" && cell && name === "is" && parent === "c") {
      cell.hasInline = true;
    } else if (event === "text" && cell) {
      if (parent === "v") cell.value += name;
      if (parent === "t" && stack.some((s) => s.split(":").pop() === "is") && !stack.some((s) => s.split(":").pop() === "rPh")) cell.inline += name;
    } else if (event === "end" && name === "c" && cell && row) {
      if (!cell.hasValue && !cell.hasInline) { cell = undefined; return; }
      let value = cell.value;
      if (cell.type === "s") {
        const i = Number(value);
        if (!/^\d+$/.test(value) || i >= shared.length) throw new Error("Invalid XLSX shared string index");
        value = shared[i];
      } else if (cell.type === "inlineStr") value = excelText(cell.inline);
      else if (cell.type === "str") value = excelText(value);
      else if (cell.type === "b") value = value === "1" ? "true" : value === "0" ? "false" : value;
      else if ((cell.type === "n" || cell.type === "") && value && dateStyles.has(cell.style)) value = excelDate(value, book.date1904);
      row[cell.col] = value.replaceAll("\0", ""); cell = undefined;
    } else if (event === "end" && name === "row" && row) {
      const current = Array.from({ length: row.length }, (_, i) => row![i] ?? null);
      const nonempty = current.some((v) => v !== null && v !== "");
      if (!headers && nonempty) {
        while (current.length && (current.at(-1) === null || current.at(-1) === "")) current.pop();
        headers = sanitizeHeaders(current.map((v) => v ?? ""));
      } else if (headers) {
        if (!nonempty) pending.push(current);
        else {
          rows.push(...pending.map(() => headers!.map(() => null))); pending = [];
          if (current.slice(headers.length).some((v) => v !== null && v !== "")) {
            malformed.push({ lineNo: rowNo, rawLine: JSON.stringify(current).slice(0, 1000), error: `Column count mismatch: expected ${headers.length}, got ${current.length}` });
          } else rows.push(headers.map((_, i) => current[i] ?? null));
        }
      }
      row = undefined;
    }
  });
  if (!headers?.length) throw new Error(`XLSX sheet '${selected.name}' is empty`);
  return { headers, rows, malformed, sheetName: selected.name, availableSheets: names };
}

export function validateTableSource(raw: Buffer, sourcePath: string): TableFormat {
  if (path.extname(sourcePath).toLowerCase() === ".xls") {
    throw new Error("Legacy binary .xls (Excel 97-2003) is not supported; convert to .xlsx or UTF-8 .csv.");
  }
  const format = detectDeclaredTableFormat(sourcePath);
  if (format === "xlsx") workbook(new XlsxArchive(raw));
  else if (format === "parquet") {
    if (raw.length < 12 || raw.subarray(0, 4).toString("ascii") !== "PAR1" || raw.subarray(-4).toString("ascii") !== "PAR1" || raw.readUInt32LE(raw.length - 8) > raw.length - 12) {
      throw new Error("Invalid Parquet file: expected PAR1 magic bytes and a valid footer length");
    }
  } else assertTextTableBuffer(raw, sourcePath);
  return format;
}

export function readRegularFile(sourcePath: string): Buffer {
  if (!fs.statSync(sourcePath).isFile()) throw new Error(`Table source is not a regular file: ${sourcePath}`);
  const fd = fs.openSync(sourcePath, "r");
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Table source is not a regular file: ${sourcePath}`);
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

export async function inspectTableSource(sourcePath: string): Promise<TableSourceInspection> {
  const absSource = path.resolve(sourcePath);
  const raw = readRegularFile(absSource);
  const declared = detectDeclaredTableFormat(absSource);
  const format = declared === "xlsx" ? declared : validateTableSource(raw, absSource);
  const sheets = format === "xlsx" ? workbook(new XlsxArchive(raw)).sheets.map((sheet) => sheet.name) : [];
  return { sourcePath: absSource, format, sheets, ...(sheets.length ? { defaultSheet: sheets[0] } : {}) };
}

export async function readParquet(raw: Buffer): Promise<ParsedTable> {
  // DuckDB interprets glob characters in paths. A private immutable copy ensures that
  // it reads exactly the bytes we hash, even for filenames containing glob syntax.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "dataclinic-parquet-"));
  try {
    const snapshotPath = path.join(directory, "source.parquet");
    if (/[*?\[\]{}]/.test(snapshotPath)) throw new Error("Parquet temporary directory contains unsupported glob characters");
    fs.writeFileSync(snapshotPath, raw, { flag: "wx", mode: 0o600 });
    const instance = await DuckDBInstance.create(":memory:", { autoinstall_known_extensions: "false", autoload_known_extensions: "false" });
    try {
      const conn = await instance.connect();
      try {
        const escaped = snapshotPath.replaceAll("'", "''");
        const reader = await conn.runAndReadAll(`SELECT * FROM read_parquet('${escaped}', hive_partitioning = false)`);
        try {
          const headers = sanitizeHeaders(reader.columnNames());
          const rows = reader.getRows().map((row) => row.map((value) => value == null ? null : String(value).replaceAll("\0", "")));
          return { headers, rows, malformed: [] };
        } finally { reader.closeSync(); }
      } finally { conn.closeSync(); }
    } finally { instance.closeSync(); }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}
