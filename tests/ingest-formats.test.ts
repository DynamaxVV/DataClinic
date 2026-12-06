import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { deflateRawSync } from "node:zlib";
import { DuckDBInstance } from "@duckdb/node-api";
import { resolveCacheRoot } from "../src/cache.js";
import { buildSqliteSnapshot, buildSqliteSnapshotAsync } from "../src/ingest/csv-loader.js";
import { inspectTableSource } from "../src/ingest/formats.js";
import { createWorkspace } from "../src/ingest/workspace.js";

const root = path.join(resolveCacheRoot(), `ingest-formats-${process.pid}-${Date.now()}`);
fs.mkdirSync(root, { recursive: true });
after(() => fs.rmSync(root, { recursive: true, force: true }));

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const b of data) {
    crc ^= b;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface FixtureEntry { name: string; data: string | Buffer; stored?: boolean; descriptor?: boolean; reportedSize?: number }
function zip(entries: FixtureEntry[]): Buffer {
  const locals: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name), data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const compressed = entry.stored ? data : deflateRawSync(data), flags = 0x800 | (entry.descriptor ? 8 : 0);
    const size = entry.reportedSize ?? data.length, crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(entry.stored ? 0 : 8, 8); local.writeUInt16LE(name.length, 26);
    if (!entry.descriptor) { local.writeUInt32LE(crc, 14); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(size, 22); }
    const descriptor = entry.descriptor ? Buffer.alloc(16) : Buffer.alloc(0);
    if (entry.descriptor) { descriptor.writeUInt32LE(0x08074b50, 0); descriptor.writeUInt32LE(crc, 4); descriptor.writeUInt32LE(compressed.length, 8); descriptor.writeUInt32LE(size, 12); }
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8); cd.writeUInt16LE(entry.stored ? 0 : 8, 10); cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compressed.length, 20); cd.writeUInt32LE(size, 24); cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(offset, 42);
    locals.push(local, name, compressed, descriptor); central.push(cd, name);
    offset += local.length + name.length + compressed.length + descriptor.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const workbook = `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><workbookPr/><sheets><sheet name="停车&amp;数据" sheetId="1" r:id="rId1"/><sheet name="第二表" sheetId="2" r:id="rId2"/><sheet name="0" sheetId="3" r:id="rId3"/></sheets></workbook>`;
const rels = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="xl/worksheets/sheet3.xml"/><Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
const shared = `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>编号</t></si><si><r><t>公厕</t></r><r><t>名称</t></r></si><si><t>东湖 &amp; 西湖</t></si><si><r><t>富</t></r><r><t>文本&#x1F31F;</t></r></si><si><t>_x4E2D__x005F__x0041_</t></si></sst>`;
const styles = `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="165" formatCode="yyyy-mm-dd hh:mm:ss"/></numFmts><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="165"/></cellXfs></styleSheet>`;
const sheet1 = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
<row r="1"/><row r="2"><c r="A2" t="s"><v>0</v></c><c r="B2" t="s"><v>1</v></c><c r="C2" t="inlineStr"><is><t>经度</t></is></c><c r="D2" t="inlineStr"><is><t>纬度</t></is></c><c r="E2" t="inlineStr"><is><t>日期</t></is></c><c r="F2" t="inlineStr"><is><t>时间</t></is></c><c r="G2" t="inlineStr"><is><t>状态</t></is></c><c r="H2" t="inlineStr"><is><t>公式</t></is></c><c r="I2" t="inlineStr"><is><t>备注</t></is></c><c r="AA2" t="inlineStr"><is><t>远列</t></is></c></row>
<row r="3"><c r="A3"><v>1</v></c><c r="B3" t="s"><v>2</v></c><c r="C3"><v>120.196860</v></c><c r="D3"><v>0.0</v></c><c r="E3" s="1"><v>45292</v></c><c r="F3" s="2"><v>45292.5</v></c><c r="G3" t="b"><v>1</v></c><c r="H3" t="str"><f>CONCAT(...)</f><v>结果 &lt;好&gt;</v></c><c r="I3" t="inlineStr"><is><r><t>多</t></r><r><t>行</t></r></is></c><c r="AA3" t="s"><v>3</v></c></row>
<row r="4"/><row r="5"><c r="A5"><v>2</v></c><c r="B5" t="s"><v>4</v></c><c r="G5" t="b"><v>0</v></c><c r="H5" t="e"><v>#N/A</v></c></row><row r="6"/>
</sheetData></worksheet>`;
const sheet2 = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>名称</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>第二工作表</t></is></c></row></sheetData></worksheet>`;
const sheet3 = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row><c r="A1" t="inlineStr"><is><t>数字名称</t></is></c></row><row><c r="A2"><v>3</v></c></row></sheetData></worksheet>`;
function workbookEntries(): FixtureEntry[] {
  return [
    { name: "[Content_Types].xml", data: `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet3.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>` },
    { name: "_rels/.rels", data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: "xl/workbook.xml", data: workbook, descriptor: true },
    { name: "xl/_rels/workbook.xml.rels", data: rels, stored: true },
    { name: "xl/sharedStrings.xml", data: shared }, { name: "xl/styles.xml", data: styles },
    { name: "xl/worksheets/sheet1.xml", data: sheet1, descriptor: true },
    { name: "xl/worksheets/sheet2.xml", data: sheet2 }, { name: "xl/worksheets/sheet3.xml", data: sheet3 },
  ];
}
const xlsxPath = path.join(root, "工作簿.xlsx");
fs.writeFileSync(xlsxPath, zip(workbookEntries()));
const cacheDir = path.join(root, "cache");

describe("multi-format ingestion", () => {
  it("inspects sheets and loads sparse OOXML with dates, shared/rich strings and exact numeric text", async () => {
    const info = await inspectTableSource(xlsxPath);
    assert.deepEqual(info, { sourcePath: xlsxPath, format: "xlsx", sheets: ["停车&数据", "第二表", "0"], defaultSheet: "停车&数据" });
    const ws = await createWorkspace({ sourcePath: xlsxPath, cacheDir });
    try {
      assert.equal(ws.profile.sourceFormat, "xlsx");
      assert.equal(ws.profile.sheetName, "停车&数据");
      assert.deepEqual(ws.profile.availableSheets, info.sheets);
      assert.equal(ws.profile.sourceHash, createHash("sha256").update(fs.readFileSync(xlsxPath)).digest("hex"));
      assert.equal(ws.profile.rowCount, 3);
      assert.equal(ws.profile.columns.length, 27);
      const result = await ws.query('SELECT "编号", "公厕名称", "经度", "纬度", "日期", "时间", "状态", "公式", "备注", "Unnamed_10", "远列" FROM dataset ORDER BY _row_id');
      assert.deepEqual(result.rows[0], { 编号: "1", 公厕名称: "东湖 & 西湖", 经度: "120.196860", 纬度: "0.0", 日期: "2024-01-01", 时间: "2024-01-01 12:00:00", 状态: "true", 公式: "结果 <好>", 备注: "多行", Unnamed_10: null, 远列: "富文本🌟" });
      assert.equal(result.rows[1]["编号"], null);
      assert.equal(result.rows[2]["公厕名称"], "中_x0041_");
      assert.equal(result.rows[2]["状态"], "false");
      assert.equal(result.rows[2]["公式"], "#N/A");
    } finally { await ws.close(); }
  });

  it("isolates worksheet cache keys for names, numeric indices and numeric-looking names", async () => {
    const second = await createWorkspace({ sourcePath: xlsxPath, cacheDir, sheet: "第二表" });
    const index = await createWorkspace({ sourcePath: xlsxPath, cacheDir, sheet: 1 });
    const zeroName = await createWorkspace({ sourcePath: xlsxPath, cacheDir, sheet: "0" });
    const zeroIndex = await createWorkspace({ sourcePath: xlsxPath, cacheDir, sheet: 0 });
    try {
      assert.equal(second.profile.sheetName, "第二表");
      assert.equal(index.profile.sheetName, "第二表");
      assert.equal(zeroName.profile.sheetName, "0");
      assert.equal(zeroIndex.profile.sheetName, "停车&数据");
      assert.notEqual(second.sqlitePath, zeroIndex.sqlitePath);
      assert.notEqual(zeroName.sqlitePath, zeroIndex.sqlitePath);
      assert.equal((await second.query('SELECT "名称" FROM dataset')).rows[0]["名称"], "第二工作表");
      await assert.rejects(() => createWorkspace({ sourcePath: xlsxPath, cacheDir, sheet: 3 }), /available sheets: 停车&数据, 第二表, 0/);
      await assert.rejects(() => createWorkspace({ sourcePath: xlsxPath, cacheDir, sheet: NaN }), /available sheets/);
      await assert.rejects(() => createWorkspace({ sourcePath: xlsxPath, cacheDir, sheet: "不存在" }), /available sheets/);
    } finally { await Promise.all([second.close(), index.close(), zeroName.close(), zeroIndex.close()]); }
  });

  it("does not reuse a cached snapshot when bytes change but size and timestamp do not", async () => {
    const sourcePath = path.join(root, "same-mtime.csv");
    const fixed = new Date("2024-01-01T00:00:00Z");
    fs.writeFileSync(sourcePath, "id,name\n1,old\n"); fs.utimesSync(sourcePath, fixed, fixed);
    const before = await createWorkspace({ sourcePath, cacheDir });
    try {
      fs.writeFileSync(sourcePath, "id,name\n1,new\n"); fs.utimesSync(sourcePath, fixed, fixed);
      const after = await createWorkspace({ sourcePath, cacheDir });
      try {
        assert.notEqual(before.sqlitePath, after.sqlitePath);
        assert.notEqual(before.profile.sourceHash, after.profile.sourceHash);
        assert.equal(after.profile.sourceHash, createHash("sha256").update(fs.readFileSync(sourcePath)).digest("hex"));
        assert.equal((await before.query("SELECT name FROM dataset")).rows[0].name, "old");
        assert.equal((await after.query("SELECT name FROM dataset")).rows[0].name, "new");
      } finally { await after.close(); }
    } finally { await before.close(); }
  });

  it("honors the 1904 date system and exposes the synchronous loader", () => {
    const entries = workbookEntries().map((e) => e.name === "xl/workbook.xml" ? { ...e, data: workbook.replace("<workbookPr/>", '<workbookPr date1904="1"/>') } : e.name === "xl/worksheets/sheet1.xml" ? { ...e, data: sheet1.replace("45292</v>", "1</v>") } : e);
    const sourcePath = path.join(root, "date1904.xlsx");
    fs.writeFileSync(sourcePath, zip(entries));
    const profile = buildSqliteSnapshot({ sourcePath, sqlitePath: path.join(root, "sync.sqlite"), profilePath: path.join(root, "sync.json") });
    assert.equal(profile.sampleRows[0]["日期"], "1904-01-02");
  });

  it("loads UTF-8 TSV with quoted tabs, multiline records and quarantines malformed rows", async () => {
    const sourcePath = path.join(root, "quoted.tsv");
    fs.writeFileSync(sourcePath, 'id\t名称\t说明\n1\t"江\t山"\t"第一行\n第二行"\n2\t缺列\n3\t正常\t"含""引号"');
    const ws = await createWorkspace({ sourcePath, cacheDir });
    try {
      assert.equal(ws.profile.sourceFormat, "tsv");
      assert.equal(ws.profile.detectedEncoding, "utf-8");
      assert.equal(ws.profile.rowCount, 2); assert.equal(ws.profile.malformedRowCount, 1);
      const records = await ws.query("SELECT * FROM dataset ORDER BY _row_id");
      assert.equal(records.rows[0]["名称"], "江\t山"); assert.equal(records.rows[0]["说明"], "第一行\n第二行");
      assert.equal(records.rows[1]["说明"], '含"引号');
      const bad = await ws.query("SELECT line_no, parse_error FROM _malformed_rows");
      assert.equal(bad.rows[0].line_no, 4); assert.match(String(bad.rows[0].parse_error), /Column count mismatch/);
    } finally { await ws.close(); }
  });

  it("decodes GB18030 TSV using the existing fallback", async () => {
    const sourcePath = path.join(root, "gb.tsv");
    fs.writeFileSync(sourcePath, Buffer.from([0xd0,0xf2,0xba,0xc5,0x09,0xb9,0xab,0xb2,0xde,0xc3,0xfb,0xb3,0xc6,0x0a,0x31,0x09,0xbd,0xad,0xc9,0xbd,0xcc,0xe5,0xd3,0xfd,0xb9,0xdd,0xb9,0xab,0xb2,0xde,0x0a]));
    const ws = await createWorkspace({ sourcePath, cacheDir });
    try { assert.equal(ws.profile.detectedEncoding, "gb18030"); assert.equal(ws.profile.sampleRows[0]["公厕名称"], "江山体育馆公厕"); }
    finally { await ws.close(); }
  });

  it("ingests a real Parquet file with decimals, bigint, timestamps and nulls", async () => {
    const sourcePath = path.join(root, "par'quet[1].parquet");
    const instance = await DuckDBInstance.create(":memory:");
    const conn = await instance.connect();
    try {
      await conn.run(`COPY (SELECT 9223372036854775807::BIGINT AS id, '杭州' AS 名称, 120.196860::DECIMAL(12,6) AS 经度, DATE '2024-01-02' AS 日期, TIMESTAMP '2024-01-02 03:04:05' AS 时间, NULL::VARCHAR AS 空值 UNION ALL SELECT 2, '宁波', 0.000000, DATE '2024-02-03', TIMESTAMP '2024-02-03 04:05:06', 'ok') TO '${sourcePath.replaceAll("'", "''")}' (FORMAT PARQUET)`);
    } finally { conn.closeSync(); instance.closeSync(); }
    // A DuckDB glob of the literal source name would select this decoy instead.
    const decoy = path.join(root, "par'quet1.parquet");
    const decoyInstance = await DuckDBInstance.create(":memory:");
    const decoyConn = await decoyInstance.connect();
    try { await decoyConn.run(`COPY (SELECT 999 AS id) TO '${decoy.replaceAll("'", "''")}' (FORMAT PARQUET)`); }
    finally { decoyConn.closeSync(); decoyInstance.closeSync(); }
    assert.equal((await inspectTableSource(sourcePath)).format, "parquet");
    const ws = await createWorkspace({ sourcePath, cacheDir });
    try {
      assert.equal(ws.profile.sourceFormat, "parquet"); assert.equal(ws.profile.rowCount, 2);
      assert.equal(ws.profile.sourceHash, createHash("sha256").update(fs.readFileSync(sourcePath)).digest("hex"));
      assert.equal(ws.profile.columns.find((c) => c.name === "空值")?.nullCount, 1);
      const data = (await ws.query('SELECT * FROM dataset ORDER BY _row_id')).rows;
      assert.equal(data[0].id, "9223372036854775807"); assert.equal(data[0]["经度"], "120.196860");
      assert.equal(data[0]["日期"], "2024-01-02"); assert.equal(data[0]["时间"], "2024-01-02 03:04:05"); assert.equal(data[0]["空值"], null);
    } finally { await ws.close(); }
    const concurrent = await Promise.all(Array.from({ length: 3 }, () =>
      createWorkspace({ sourcePath, cacheDir: path.join(root, "concurrent-cache") })));
    try { assert.deepEqual(concurrent.map((item) => item.profile.rowCount), [2, 2, 2]); }
    finally { await Promise.all(concurrent.map((item) => item.close())); }
    assert.throws(() => buildSqliteSnapshot({ sourcePath, sqlitePath: path.join(root, "p.sqlite"), profilePath: path.join(root, "p.json") }), /buildSqliteSnapshotAsync/);
  });

  it("rejects disguised inputs, invalid workbooks, unsafe ZIP paths and decompression bombs", async () => {
    const bad = async (name: string, data: string | Buffer, expected: RegExp) => {
      const sourcePath = path.join(root, name); fs.writeFileSync(sourcePath, data);
      await assert.rejects(() => inspectTableSource(sourcePath), expected);
      await assert.rejects(() => buildSqliteSnapshotAsync({ sourcePath, sqlitePath: path.join(root, `${name}.sqlite`), profilePath: path.join(root, `${name}.json`) }), expected);
    };
    await bad("zip.csv", fs.readFileSync(xlsxPath), /ZIP\/XLSX/);
    await bad("ole.csv", Buffer.from([0xd0,0xcf,0x11,0xe0]), /OLE2/);
    await bad("legacy.xls", Buffer.from([0xd0,0xcf,0x11,0xe0]), /Excel 97-2003.*\.xlsx.*\.csv/);
    await bad("html.xlsx", "<!doctype html><html></html>", /Invalid XLSX/);
    await bad("pdf.xlsx", "%PDF-1.7", /Invalid XLSX/);
    await bad("other.xlsx", zip([{ name: "other.xml", data: "<root/>" }]), /workbook.xml/);
    await bad("bad.parquet", "PAR1xxxxNOPE", /PAR1/);
    await bad("traversal.xlsx", zip([...workbookEntries(), { name: "../escape.xml", data: "<x/>" }]), /path traversal/);
    const huge = Buffer.alloc(64 * 1024 * 1024 + 1, 65);
    await bad("bomb.xlsx", zip([{ name: "xl/workbook.xml", data: huge, descriptor: true, reportedSize: 1 }]), /oversized|limit/);
  });
});
