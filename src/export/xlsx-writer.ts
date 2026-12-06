import { crc32, deflateRawSync } from "node:zlib";

export type XlsxCellValue = string | number | boolean | null | undefined;

export interface XlsxSheetInput {
  name: string;
  headers: readonly string[];
  rows: readonly (readonly XlsxCellValue[])[];
  /** Escape leading formula triggers (=, +, -, @, \t, \r) with a leading apostrophe (default inherits workbook option, true). */
  escapeFormulas?: boolean;
}

export const EXCEL_MAX_ROWS = 1_048_576;
export const EXCEL_MAX_COLS = 16_384;

export interface WriteXlsxOptions {
  /** Escape leading formula triggers (=, +, -, @, \t, \r) in string cells (default true). */
  escapeFormulas?: boolean;
  /** Maximum data rows per worksheet before auto-splitting across continuation sheets (clamped to [1, EXCEL_MAX_ROWS - 1]). */
  maxDataRowsPerSheet?: number;
}
export type XlsxWriteOptions = WriteXlsxOptions;

const FORMULA_TRIGGER_RE = /^[\s\u00A0]*[=+\-@\t\r]/;
const XML_INVALID_CTRL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

/**
 * Neutralize spreadsheet formula injection in string cells by prefixing a leading apostrophe
 * when the value starts with `=`, `+`, `-`, `@`, tab, or CR.
 */
export function escapeFormulaCell(value: string): string {
  if (!value) return value;
  return FORMULA_TRIGGER_RE.test(value) ? `'${value}` : value;
}

function escapeXmlText(raw: string): string {
  // Preserve literal `_xHHHH_` sequences across OOXML readers by escaping `_x` as `_x005F_x`.
  const safe = raw
    .replace(XML_INVALID_CTRL_RE, "")
    .replace(/_x([\da-f]{4})_/gi, "_x005F_x$1_");
  return safe
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function escapeXmlAttr(raw: string): string {
  return raw
    .replace(XML_INVALID_CTRL_RE, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function columnLetters(colIdx: number): string {
  let n = colIdx + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function sanitizeSheetNames(sheets: readonly XlsxSheetInput[]): string[] {
  const used = new Set<string>();
  return sheets.map((s, idx) => {
    let base = s.name
      .replace(XML_INVALID_CTRL_RE, "")
      .replace(/[:\\/?*\[\]]/g, "_")
      .trim()
      .replace(/^'+|'+$/g, "");
    if (!base) base = `Sheet${idx + 1}`;
    base = base.slice(0, 31);
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate.toLowerCase())) {
      const tag = `_${suffix++}`;
      candidate = base.slice(0, Math.max(1, 31 - tag.length)) + tag;
    }
    used.add(candidate.toLowerCase());
    return candidate;
  });
}

function estimateDisplayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    width += ch.charCodeAt(0) > 0x7f ? 2 : 1;
  }
  return Math.min(48, Math.max(10, width + 3));
}

interface ZipFileEntry {
  name: string;
  data: Buffer;
}

function buildZipArchive(entries: readonly ZipFileEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf = entry.data;
    const compressed = deflateRawSync(rawBuf);
    const checksum = crc32(rawBuf) >>> 0;
    const flags = 0x0800; // UTF-8 filename flag
    const method = 8; // Deflate

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    locals.push(local, nameBuf, compressed);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralBuf, eocd]);
}

/**
 * Build a zero-dependency WPS/Excel-compatible multi-sheet OOXML `.xlsx` workbook buffer.
 */
export function buildXlsxBuffer(
  sheets: readonly XlsxSheetInput[],
  options: WriteXlsxOptions = {},
): Buffer {
  if (sheets.length === 0) {
    throw new Error("XLSX workbook requires at least one sheet");
  }
  const defaultEscape = options.escapeFormulas !== false;
  let maxDataRows = EXCEL_MAX_ROWS - 1;
  if (options.maxDataRowsPerSheet !== undefined) {
    const rawMax = options.maxDataRowsPerSheet;
    if (!Number.isInteger(rawMax) || rawMax < 1 || rawMax > EXCEL_MAX_ROWS - 1) {
      throw new Error(
        `Invalid maxDataRowsPerSheet (${String(rawMax)}): expected an integer in [1, ${EXCEL_MAX_ROWS - 1}].`,
      );
    }
    maxDataRows = rawMax;
  }

  // Enforce Excel column cap, validate every data row width, and auto-split sheets exceeding maxDataRows.
  const expandedSheets: XlsxSheetInput[] = [];
  for (const sheet of sheets) {
    if (sheet.headers.length > EXCEL_MAX_COLS) {
      throw new Error(
        `XLSX sheet '${sheet.name}' has ${sheet.headers.length} columns, exceeding Excel limit (${EXCEL_MAX_COLS})`,
      );
    }
    for (let rIdx = 0; rIdx < sheet.rows.length; rIdx += 1) {
      const r = sheet.rows[rIdx];
      if (r.length > EXCEL_MAX_COLS) {
        throw new Error(
          `XLSX sheet '${sheet.name}' row ${rIdx + 2} has ${r.length} columns, exceeding Excel limit (${EXCEL_MAX_COLS})`,
        );
      }
      if (sheet.headers.length > 0 && r.length > sheet.headers.length) {
        throw new Error(
          `XLSX sheet '${sheet.name}' row ${rIdx + 2} has ${r.length} cells, exceeding header count (${sheet.headers.length})`,
        );
      }
    }
    if (sheet.rows.length <= maxDataRows) {
      expandedSheets.push(sheet);
      continue;
    }
    let part = 1;
    for (let offset = 0; offset < sheet.rows.length; offset += maxDataRows) {
      const chunk = sheet.rows.slice(offset, offset + maxDataRows);
      const partName =
        part === 1
          ? sheet.name
          : `${sheet.name.slice(0, Math.max(1, 31 - (`_${part}`).length))}_${part}`;
      expandedSheets.push({
        name: partName,
        headers: sheet.headers,
        rows: chunk,
        escapeFormulas: sheet.escapeFormulas,
      });
      part += 1;
    }
  }

  const sheetNames = sanitizeSheetNames(expandedSheets);

  const sharedStrings: string[] = [];
  const sharedIndex = new Map<string, number>();
  let totalStringRefs = 0;

  const internString = (text: string): number => {
    totalStringRefs += 1;
    const existing = sharedIndex.get(text);
    if (existing !== undefined) return existing;
    const idx = sharedStrings.length;
    sharedStrings.push(text);
    sharedIndex.set(text, idx);
    return idx;
  };

  const sheetXmls: string[] = [];

  for (let sIdx = 0; sIdx < expandedSheets.length; sIdx += 1) {
    const sheet = expandedSheets[sIdx];
    const escapeFormulas = sheet.escapeFormulas ?? defaultEscape;
    let colCount = Math.max(sheet.headers.length, 1);
    for (const r of sheet.rows) {
      if (r.length > colCount) colCount = r.length;
    }
    const colWidths = new Array<number>(colCount).fill(12);
    const rowXmlParts: string[] = [];

    // Header row (r="1", bold style s="1")
    const headerCells: string[] = [];
    for (let c = 0; c < sheet.headers.length; c += 1) {
      const rawText = String(sheet.headers[c] ?? "");
      const text = escapeFormulas ? escapeFormulaCell(rawText) : rawText;
      colWidths[c] = Math.max(colWidths[c], estimateDisplayWidth(text));
      const ref = `${columnLetters(c)}1`;
      const sstIdx = internString(text);
      headerCells.push(`<c r="${ref}" t="s" s="1"><v>${sstIdx}</v></c>`);
    }
    rowXmlParts.push(`<row r="1">${headerCells.join("")}</row>`);

    // Data rows (r="2"..)
    for (let rIdx = 0; rIdx < sheet.rows.length; rIdx += 1) {
      const row = sheet.rows[rIdx];
      const rowNum = rIdx + 2;
      const cellXmls: string[] = [];
      for (let c = 0; c < sheet.headers.length; c += 1) {
        const val = row[c];
        if (val === null || val === undefined) continue;
        const ref = `${columnLetters(c)}${rowNum}`;
        if (typeof val === "number" && Number.isFinite(val)) {
          const strVal = String(val);
          colWidths[c] = Math.max(colWidths[c], estimateDisplayWidth(strVal));
          cellXmls.push(`<c r="${ref}" t="n"><v>${strVal}</v></c>`);
        } else if (typeof val === "boolean") {
          cellXmls.push(`<c r="${ref}" t="b"><v>${val ? "1" : "0"}</v></c>`);
        } else {
          const rawStr = String(val);
          const safeStr = escapeFormulas ? escapeFormulaCell(rawStr) : rawStr;
          colWidths[c] = Math.max(colWidths[c], estimateDisplayWidth(safeStr));
          const sstIdx = internString(safeStr);
          cellXmls.push(`<c r="${ref}" t="s"><v>${sstIdx}</v></c>`);
        }
      }
      rowXmlParts.push(`<row r="${rowNum}">${cellXmls.join("")}</row>`);
    }

    const colsXml = colWidths
      .map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`)
      .join("");
    const lastColLetter = columnLetters(Math.max(0, sheet.headers.length - 1));
    const lastRowNum = Math.max(1, sheet.rows.length + 1);
    const dimRef = `A1:${lastColLetter}${lastRowNum}`;

    const sheetXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
      `<dimension ref="${dimRef}"/>` +
      `<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>` +
      `<cols>${colsXml}</cols>` +
      `<sheetData>${rowXmlParts.join("")}</sheetData>` +
      `<autoFilter ref="A1:${lastColLetter}${lastRowNum}"/>` +
      `</worksheet>`;
    sheetXmls.push(sheetXml);
  }

  const sharedStringsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${totalStringRefs}" uniqueCount="${sharedStrings.length}">` +
    sharedStrings
      .map((s) => `<si><t xml:space="preserve">${escapeXmlText(s)}</t></si>`)
      .join("") +
    `</sst>`;

  const stylesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<fonts count="2">` +
    `<font><sz val="11"/><name val="Microsoft YaHei"/></font>` +
    `<font><b/><sz val="11"/><name val="Microsoft YaHei"/></font>` +
    `</fonts>` +
    `<fills count="3">` +
    `<fill><patternFill patternType="none"/></fill>` +
    `<fill><patternFill patternType="gray125"/></fill>` +
    `<fill><patternFill patternType="solid"><fgColor rgb="FFEFF4FA"/><bgColor indexed="64"/></patternFill></fill>` +
    `</fills>` +
    `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="2">` +
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
    `<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>` +
    `</cellXfs>` +
    `</styleSheet>`;

  const workbookXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<workbookPr/>` +
    `<sheets>` +
    sheetNames
      .map(
        (name, idx) =>
          `<sheet name="${escapeXmlAttr(name)}" sheetId="${idx + 1}" r:id="rId${idx + 1}"/>`,
      )
      .join("") +
    `</sheets>` +
    `</workbook>`;

  const workbookRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    sheetNames
      .map(
        (_name, idx) =>
          `<Relationship Id="rId${idx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${idx + 1}.xml"/>`,
      )
      .join("") +
    `<Relationship Id="rId${sheetNames.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>` +
    `<Relationship Id="rId${sheetNames.length + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    `</Relationships>`;

  const contentTypesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    sheetNames
      .map(
        (_name, idx) =>
          `<Override PartName="/xl/worksheets/sheet${idx + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
      )
      .join("") +
    `<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>` +
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
    `</Types>`;

  const rootRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`;

  const entries: ZipFileEntry[] = [
    { name: "[Content_Types].xml", data: Buffer.from(contentTypesXml, "utf8") },
    { name: "_rels/.rels", data: Buffer.from(rootRelsXml, "utf8") },
    { name: "xl/workbook.xml", data: Buffer.from(workbookXml, "utf8") },
    { name: "xl/_rels/workbook.xml.rels", data: Buffer.from(workbookRelsXml, "utf8") },
    { name: "xl/styles.xml", data: Buffer.from(stylesXml, "utf8") },
    { name: "xl/sharedStrings.xml", data: Buffer.from(sharedStringsXml, "utf8") },
    ...sheetXmls.map((xml, idx) => ({
      name: `xl/worksheets/sheet${idx + 1}.xml`,
      data: Buffer.from(xml, "utf8"),
    })),
  ];

  return buildZipArchive(entries);
}
