import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { resolveCacheRoot } from "../src/cache.js";
import { assertCompliantLlmConfig, createMagpieModel } from "../src/llm.js";
import { formatProfileForPrompt } from "../src/strategies/shared.js";
import { createNonAiStrategy } from "../src/strategies/non-ai.js";
import { createWorkspace } from "../src/workspace.js";

const testRoot = path.join(
  resolveCacheRoot(),
  `hardening-test-${process.pid}-${Date.now()}`,
);
fs.mkdirSync(testRoot, { recursive: true });

after(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

describe("Encoding, disguised binary guards, small-table checks, PII redaction, and endpoint locks", () => {
  it("rejects OLE2 .xls, ZIP/XLSX, and HTML error pages disguised as .csv", async () => {
    const ole2Path = path.join(testRoot, "fake-xls.csv");
    fs.writeFileSync(ole2Path, Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00]));
    await assert.rejects(
      () => createWorkspace({ sourcePath: ole2Path, cacheDir: path.join(testRoot, "c-ole2") }),
      /OLE2 \(\.xls\)/,
    );

    const zipPath = path.join(testRoot, "fake-xlsx.csv");
    fs.writeFileSync(zipPath, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]));
    await assert.rejects(
      () => createWorkspace({ sourcePath: zipPath, cacheDir: path.join(testRoot, "c-zip") }),
      /ZIP\/XLSX/,
    );

    const htmlPath = path.join(testRoot, "error-page.csv");
    fs.writeFileSync(htmlPath, "<!DOCTYPE html><html><body>502 Bad Gateway</body></html>", "utf8");
    await assert.rejects(
      () => createWorkspace({ sourcePath: htmlPath, cacheDir: path.join(testRoot, "c-html") }),
      /HTML page/,
    );
  });

  it("decodes GB18030 Chinese CSV cleanly when UTF-8 strict decoding fails", async () => {
    // Real GB18030 bytes for: "序号,公厕名称\n1,江山体育馆公厕\n"
    const gbBytes = Buffer.from([
      0xd0, 0xf2, 0xba, 0xc5, 0x2c, 0xb9, 0xab, 0xb2, 0xde, 0xc3, 0xfb, 0xb3, 0xc6, 0x0a,
      0x31, 0x2c, 0xbd, 0xad, 0xc9, 0xbd, 0xcc, 0xe5, 0xd3, 0xfd, 0xb9, 0xdd, 0xb9, 0xab, 0xb2, 0xde, 0x0a,
    ]);
    const gbPath = path.join(testRoot, "gb18030-toilet.csv");
    fs.writeFileSync(gbPath, gbBytes);

    const ws = await createWorkspace({
      sourcePath: gbPath,
      cacheDir: path.join(testRoot, "c-gb"),
    });
    try {
      assert.equal(ws.profile.detectedEncoding, "gb18030");
      assert.equal(ws.profile.rowCount, 1);
      const res = await ws.query("SELECT * FROM dataset");
      assert.equal(res.rows[0]["公厕名称"], "江山体育馆公厕");
    } finally {
      await ws.close();
    }
  });

  it("detects unit mixing, share sum != 100%, time inversion, and CDC columns on a 5-row table", async () => {
    const smallCsv = path.join(testRoot, "small-dirty.csv");
    fs.writeFileSync(
      smallCsv,
      [
        "id,年份,占比,投资额,开始时间,结束时间,cdc_op_type",
        "1,2024,30%,12.5万元,2024-05-01,2024-05-10,I",
        "2,2024,40%,20万元,2024-06-15,2024-06-01,U",
        "3,2024,15%,150000,2024-07-01,2024-07-05,I",
        "4,2025,50%,300000,2025-01-01,2025-01-03,I",
        "5,2025,50%,400000,2025-02-01,2025-02-04,I",
      ].join("\n"),
      "utf8",
    );

    const ws = await createWorkspace({
      sourcePath: smallCsv,
      cacheDir: path.join(testRoot, "c-small"),
    });
    try {
      const strategy = createNonAiStrategy();
      const result = await strategy.run({
        ws,
        tools: [],
        pluginTools: [],
        budget: { maxTurnsPerAgent: 1 },
      });
      const ids = new Set(result.findings.map((f) => f.id));
      assert.ok(ids.has("nonai-unit-mix-投资额"), "should detect float/int unit mixing in 5-row table");
      assert.ok(ids.has("nonai-exposed-cdc-cols"), "should detect exposed cdc_op_type column");
      assert.ok(ids.has("nonai-time-inversion-开始时间"), "should detect start > end time inversion");
      assert.ok(ids.has("nonai-share-sum-占比"), "should detect 2024 group share sum = 85 != 100");
      const shareFinding = result.findings.find((f) => f.id === "nonai-share-sum-占比");
      assert.equal(shareFinding?.affectedCount, 3);
    } finally {
      await ws.close();
    }
  });

  it("redacts PII columns and inline phone/ID numbers from prompts and agent tools", async () => {
    const piiCsv = path.join(testRoot, "pii.csv");
    fs.writeFileSync(
      piiCsv,
      [
        "id,企业名称,联系人姓名,联系电话,备注",
        "1,杭州示例科技,张三,13812345678,拨打13987654321联系",
        "2,浙江测试公司,李四,,正常记录",
      ].join("\n"),
      "utf8",
    );

    const ws = await createWorkspace({
      sourcePath: piiCsv,
      cacheDir: path.join(testRoot, "c-pii"),
    });
    try {
      const prompt = formatProfileForPrompt(ws.profile, []);
      assert.ok(!prompt.includes("13812345678"), "prompt must not leak raw phone");
      assert.ok(!prompt.includes("13987654321"), "prompt must scrub inline phone in remarks");
      assert.ok(!prompt.includes("张三"), "prompt must redact contact person name");
      assert.ok(prompt.includes("[REDACTED]"));

      const tools = ws.createBaseTools(() => {});
      const queryTool = tools.find((t) => t.name === "query_sql")!;
      const sampleTool = tools.find((t) => t.name === "sample_rows")!;

      const sampleOut = await sampleTool.execute("s1", { limit: 2 });
      const sampleText = (sampleOut.content[0] as { text: string }).text;
      assert.ok(!sampleText.includes("13812345678"));
      assert.ok(!sampleText.includes("13987654321"));
      assert.ok(!sampleText.includes("张三"));

      // Direct projection of PII column must be rejected
      await assert.rejects(
        () => queryTool.execute("q1", { sql: "SELECT 联系电话 FROM dataset" }),
        /Redaction guard/,
      );

      // Structural null count check must still work
      const cntOut = await queryTool.execute("q2", {
        sql: "SELECT COUNT(*) AS missing_cnt FROM dataset WHERE 联系电话 IS NULL OR TRIM(联系电话) = ''",
      });
      const cntText = (cntOut.content[0] as { text: string }).text;
      assert.ok(cntText.includes('"missing_cnt": 1'));
    } finally {
      await ws.close();
    }
  });

  it("enforces local/domestic LLM endpoints and blocks overseas models", () => {
    assert.doesNotThrow(() =>
      assertCompliantLlmConfig("http://127.0.0.1:3425/v1", "opencode-go/deepseek-v4.1-flash"),
    );
    assert.doesNotThrow(() =>
      assertCompliantLlmConfig("https://api.deepseek.com/v1", "deepseek-chat"),
    );
    assert.throws(
      () => assertCompliantLlmConfig("https://openrouter.ai/api/v1", "deepseek-chat"),
      /Disallowed LLM endpoint/,
    );
    assert.throws(
      () => createMagpieModel("antigravity/gemini-3.8-flash"),
      /Disallowed overseas\/proxy model/,
    );
  });

  it("limits nonai-unit-mix to genuine numeric measurement units and skips dates, addresses, and room/group codes", async () => {
    const csv = path.join(testRoot, "unit-mix-precision.csv");
    fs.writeFileSync(
      csv,
      [
        "id,拒报时间,回收网点地址2,幢号,房号,工作区,投资额,占地面积",
        "1,2020年3月,舟山市定海区三益路58号,11,302,0001,150000,500",
        "2,0,0,249幢,502阁,68组,20万元,120.5㎡",
        "3,2020年4月,舟山市定海区东港路99号,22,201,0002,300000,800",
        "4,0,0,3商,7号,64组,15万元,300平方米",
        "5,0,0,12,301,0003,400000,600",
      ].join("\n"),
      "utf8",
    );

    const ws = await createWorkspace({
      sourcePath: csv,
      cacheDir: path.join(testRoot, "c-unit-mix"),
    });
    try {
      const result = await createNonAiStrategy().run({
        ws,
        tools: [],
        pluginTools: [],
        budget: { maxTurnsPerAgent: 1 },
      });
      const unitIds = result.findings.map((f) => f.id).filter((id) => id.startsWith("nonai-unit-mix-"));
      assert.deepEqual(unitIds.sort(), ["nonai-unit-mix-占地面积", "nonai-unit-mix-投资额"]);
    } finally {
      await ws.close();
    }
  });

  it("does not trigger nonai-dup-pk on all-empty columns or plural foreign-key ids lists", async () => {
    const csv = path.join(testRoot, "empty-fk-ids.csv");
    fs.writeFileSync(
      csv,
      [
        "主键id,实施主体主键ids,关联主键ids,合同编号,金额",
        "1,,101;102,HT-001,100",
        "2,,101;102,HT-001,200",
        "3,,103,HT-002,300",
        "4,,104,HT-003,400",
      ].join("\n"),
      "utf8",
    );
    const ws = await createWorkspace({
      sourcePath: csv,
      cacheDir: path.join(testRoot, "c-empty-fk"),
    });
    try {
      const result = await createNonAiStrategy().run({
        ws,
        tools: [],
        pluginTools: [],
        budget: { maxTurnsPerAgent: 1 },
      });
      const dupPkIds = result.findings.map((f) => f.id).filter((id) => id.startsWith("nonai-dup-pk-"));
      assert.deepEqual(dupPkIds, ["nonai-dup-pk-合同编号"]);
    } finally {
      await ws.close();
    }
  });
});
