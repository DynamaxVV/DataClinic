import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { resolveCacheRoot } from "../src/cache.js";
import { compileVerifiedDuckDbGate } from "../src/gate/duckdb-compiler.js";
import { computeDataHealthIndex } from "../src/health-index.js";
import { runDeterministicProbes } from "../src/inspect/probes.js";
import { runAgentScan } from "../src/inspect/agent-scan.js";
import {
  assertCompliantLlmConfig,
  buildLlmRequestHeaders,
  createOpenAiCompatModel,
} from "../src/llm.js";
import { distillRule } from "../src/rules/distill.js";
import { createRuleDraft } from "../src/rules/schema.js";
import { buildGateCaseFiles } from "../src/state-machine.js";
import { formatProfileForPrompt } from "../src/strategies/shared.js";
import { createNonAiStrategy } from "../src/strategies/non-ai.js";
import { verifyGateSafe } from "../src/verify/index.js";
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

      // Structural pure-nullity check must still work, while TRIM(col) = '' comparison must be rejected
      const cntOut = await queryTool.execute("q2", {
        sql: "SELECT COUNT(*) AS non_null_cnt FROM dataset WHERE 联系电话 IS NOT NULL",
      });
      const cntText = (cntOut.content[0] as { text: string }).text;
      assert.ok(cntText.includes('"non_null_cnt": 2'));
      await assert.rejects(
        () =>
          queryTool.execute("q3", {
            sql: "SELECT COUNT(*) AS missing_cnt FROM dataset WHERE TRIM(联系电话) = ''",
          }),
        /Redaction guard/,
      );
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
      () => createOpenAiCompatModel("antigravity/gemini-3.8-flash", { baseUrl: "https://api.deepseek.com/v1" }),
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

  it("recall hardening: sentinels (无记录/-//), .0/.000 float drift, unpadded time inversion, physical-unit metric-mix, duration unit-mix, and 入库时间 CDC", async () => {
    const csv = path.join(testRoot, "recall-hardening.csv");
    fs.writeFileSync(
      csv,
      [
        "id,全无记录列,床位数,科室地址,医院总数,AREACODE,电脑数量,控制价,签发时间,采伐期限终止时间,公告结束时间,开标时间,预定工期,数据入库时间",
        "1,无记录,-,/,101.000,331022.0,2,500000.00,2020/4/10 15:27:18,2020-03-30,2026-05-18,2026-05-19,180,2026-01-01",
        "2,无记录,120,A/B,81.000,331022.0,4,300000.00,2020.4.10,2020.3.30,2026-05-18,2026-05-19,8个月,2026-01-02",
        "3,无记录,80,/,171.000,331022.0,2.0,800000.00,2020年4月22日,2020年3月1日,2026-05-18,2026-05-19,10月,2026-01-03",
        "4,无记录,-5,正常地址,82.000,331022.0,3.0,600000.00,2020-01-05,2020-06-30,2026-05-18,2026-05-19,12个月,2026-01-04",
        "5,无记录,-,正常地址2,145.000,331022.0,5,900000.00,2020-02-01,2020-08-30,2026-05-18,2026-05-19,90,2026-01-05",
        "6,无记录,60,正常地址3,90.000,331022.0,6,200000.00,2020-02-10,2020-09-30,2026-05-18,2026-05-19,6个月,2026-01-06",
        "7,无记录,70,正常地址4,95.000,331022.0,v1.0,100000.00,2020-02-15,2020-10-30,2026-05-18,2026-05-19,30,2026-01-07",
      ].join("\n"),
      "utf8",
    );

    const ws = await createWorkspace({
      sourcePath: csv,
      cacheDir: path.join(testRoot, "c-recall"),
    });
    try {
      const result = await createNonAiStrategy().run({
        ws,
        tools: [],
        pluginTools: [],
        budget: { maxTurnsPerAgent: 1 },
      });
      const byId = new Map(result.findings.map((f) => [f.id, f]));

      assert.ok(byId.get("nonai-all-sentinel-empty-col")?.columns.includes("全无记录列"));
      assert.equal(byId.get("nonai-sentinel-床位数")?.affectedCount, 2, "must match '-' without matching '-5'");
      assert.equal(byId.get("nonai-sentinel-科室地址")?.affectedCount, 2, "must match '/' without matching 'A/B'");

      assert.ok(byId.has("nonai-float-drift-医院总数"), "should catch .000 on integer count column");
      assert.ok(byId.has("nonai-float-drift-AREACODE"), "should catch pure .0 code column");
      assert.equal(byId.get("nonai-float-drift-电脑数量")?.affectedCount, 2, "should catch .0 in text-mixed column without matching v1.0");
      assert.ok(!byId.has("nonai-float-drift-控制价"), "must NOT flag 2-decimal currency column 控制价");

      assert.equal(byId.get("nonai-time-inversion-签发时间")?.affectedCount, 3, "should catch unpadded '/', '.', and Chinese date inversions");
      assert.ok(!byId.has("nonai-time-inversion-开标时间"), "must NOT flag normal 开标时间 > 公告结束时间");

      assert.ok(byId.has("nonai-unit-mix-预定工期"), "should catch duration unit mixing");
      assert.ok(byId.get("nonai-exposed-cdc-cols")?.columns.includes("数据入库时间"));
    } finally {
      await ws.close();
    }

    // Physical measurement-unit metric-mix vs organization-unit negative control
    const metricCsv = path.join(testRoot, "recall-metric-mix.csv");
    fs.writeFileSync(
      metricCsv,
      [
        "id,发布单位,计量单位名称,指标值",
        "1,杭州市发改委,%,8.9",
        "2,宁波市统计局,元,54000",
        "3,温州市住建局,元/平方米,18200",
        "4,湖州市经信局,万吨,320.5",
      ].join("\n"),
      "utf8",
    );
    const wsMetric = await createWorkspace({
      sourcePath: metricCsv,
      cacheDir: path.join(testRoot, "c-recall-metric"),
    });
    try {
      const res = await createNonAiStrategy().run({
        ws: wsMetric,
        tools: [],
        pluginTools: [],
        budget: { maxTurnsPerAgent: 1 },
      });
      const mm = res.findings.find((f) => f.id === "nonai-metric-mix-指标值");
      assert.ok(mm, "should detect physical measurement-unit mixing on 指标值");
      assert.deepEqual(mm.columns, ["计量单位名称", "指标值"]);
      assert.ok(!res.findings.some((f) => f.columns.includes("发布单位")), "must NOT treat organization column 发布单位 as physical unit");
    } finally {
      await wsMetric.close();
    }
  });

  it("never auto-quarantines metric-mix columns with blank cells and honors explicit route:hold_for_human", async () => {
    // 1. Mixed-metric table with blank cells (affectedCount < rowCount) must keep all rows in clean_verified_view
    // while still emitting clinic.semantic.yaml and passing independent verification.
    const mixCsv = path.join(testRoot, "metric-mix-with-blanks.csv");
    fs.writeFileSync(
      mixCsv,
      [
        "id,统计类型,行业累计,金融业",
        "1,月度累计,1000,200",
        "2,同比增幅,8.5%,3.2%",
        "3,月度累计,1200,250",
        "4,同比增幅,6.1%,",
        "5,月度累计,1500,310",
      ].join("\n"),
      "utf8",
    );
    const wsMix = await createWorkspace({
      sourcePath: mixCsv,
      cacheDir: path.join(testRoot, "c-mix-blanks"),
    });
    try {
      const probes = await runDeterministicProbes(wsMix);
      const cases = buildGateCaseFiles(wsMix.profile, probes.findings, {
        autoApproveDeterministic: true,
        autoQuarantineConflicts: true,
      });
      const finCase = cases.find((c) => c.findingId === "nonai-metric-mix-金融业");
      assert.ok(finCase, "expected nonai-metric-mix-金融业 finding");
      assert.equal(finCase.affectedCount, 4);
      assert.equal(finCase.status, "pending_review", "metric-mix must NOT auto-quarantine rows when blanks exist");
      assert.deepEqual(finCase.approvedOps, []);
      assert.equal(
        finCase.options.some((o) => o.ops.some((op) => op.op === "QuarantineRows")),
        false,
        "metric-mix should not offer QuarantineRows unless explicitly routed",
      );

      const duckdbPath = path.join(testRoot, "mix-blanks.duckdb");
      const receiptPath = path.join(testRoot, "mix-blanks.receipt.json");
      const compiled = await compileVerifiedDuckDbGate({
        sqlitePath: wsMix.sqlitePath,
        profile: wsMix.profile,
        healthIndex: computeDataHealthIndex(wsMix.profile, probes.findings),
        cases,
        findings: probes.findings,
        policyOverlays: probes.policyOverlays,
        privacyMode: "offline",
        duckdbPath,
        receiptPath,
      });
      assert.equal(compiled.meta.clean_row_count, 5);
      assert.equal(compiled.meta.quarantined_conflict_rows, 0);
      assert.ok(fs.existsSync(path.join(testRoot, "clinic.semantic.yaml")));
      const verified = await verifyGateSafe({ duckdbPath, receiptPath });
      assert.equal(verified.ok, true);
    } finally {
      await wsMix.close();
    }

    // 2. Explicit conflict_routing_policy with route='hold_for_human' must prevent autoQuarantine on dup-pk.
    const fkCsv = path.join(testRoot, "fk-hold-human.csv");
    fs.writeFileSync(
      fkCsv,
      [
        "行号,事件编号,涉事对象",
        "1,E001,对象A",
        "2,E001,对象B",
        "3,E002,对象C",
        "4,E003,对象D",
      ].join("\n"),
      "utf8",
    );
    const wsFk = await createWorkspace({
      sourcePath: fkCsv,
      cacheDir: path.join(testRoot, "c-fk-hold"),
    });
    try {
      const holdRule = {
        ...createRuleDraft({
          id: "hold-event-fk",
          type: "conflict_routing_policy",
          findingPattern: "nonai-dup-pk-事件编号",
          route: "hold_for_human",
          rationale: "事件编号是一对多外键，不得自动隔离",
        }),
        stage: "enforced" as const,
      };
      const probes = await runDeterministicProbes(wsFk, { rules: [holdRule] });
      const cases = buildGateCaseFiles(wsFk.profile, probes.findings, {
        autoApproveDeterministic: true,
        autoQuarantineConflicts: true,
        rules: [holdRule],
      });
      const pkCase = cases.find((c) => c.findingId === "nonai-dup-pk-事件编号");
      assert.ok(pkCase);
      assert.equal(pkCase.status, "pending_review", "route:hold_for_human must block autoQuarantine");
      assert.deepEqual(pkCase.approvedOps, []);
    } finally {
      await wsFk.close();
    }
  });

  it("hardens assertCompliantLlmConfig, bounded agent loop termination/limits, and health-index calibration + post-governance estimate", async () => {
    const { runBoundedAgent } = await import("../src/llm.js");
    const { computePostGovernanceHealthIndex } = await import("../src/health-index.js");
    const { createAssistantMessageEventStream } = await import("@mariozechner/pi-ai");
    const { Type } = await import("typebox");

    // 1. assertCompliantLlmConfig tightens protocol, loopback/0.0.0.0, remote https, and o1/o3/o4/chatgpt-*
    assert.throws(() => assertCompliantLlmConfig("http://api.deepseek.com/v1", "deepseek-chat"), /https:/i);
    assert.throws(() => assertCompliantLlmConfig("file:///tmp/api", "deepseek-chat"), /protocol/i);
    assert.throws(() => assertCompliantLlmConfig("http://0.0.0.0:3425/v1", "deepseek-chat"), /Disallowed LLM endpoint/);
    for (const model of ["o1", "o1-mini", "o3", "o4-mini", "chatgpt-4o-latest", "proxy/o3"]) {
      assert.throws(() => assertCompliantLlmConfig("https://api.deepseek.com/v1", model), /Disallowed overseas/);
    }
    assert.doesNotThrow(() => assertCompliantLlmConfig("http://127.0.0.2:3425/v1", "deepseek-chat"));
    assert.doesNotThrow(() => assertCompliantLlmConfig("https://api.deepseek.com/v1", "deepseek-chat"));
    assert.throws(
      () => assertCompliantLlmConfig("https://opencode.ai/zen/go/v1", "deepseek-v4.1-flash", "redacted"),
      /Disallowed LLM endpoint/,
    );
    assert.doesNotThrow(() =>
      assertCompliantLlmConfig("https://opencode.ai/zen/go/v1", "deepseek-v4.1-flash", "redacted", {
        allowCustomEndpoint: true,
      }),
    );
    assert.throws(
      () =>
        assertCompliantLlmConfig("http://opencode.ai/zen/go/v1", "deepseek-v4.1-flash", "redacted", {
          allowCustomEndpoint: true,
        }),
      /Insecure LLM endpoint/,
    );
    assert.throws(
      () =>
        assertCompliantLlmConfig("https://0.0.0.0/v1", "deepseek-v4.1-flash", "redacted", {
          allowCustomEndpoint: true,
        }),
      /Disallowed LLM endpoint/,
    );
    assert.throws(
      () =>
        assertCompliantLlmConfig("https://opencode.ai/zen/go/v1", "deepseek-v4.1-flash", "local-llm", {
          allowCustomEndpoint: true,
        }),
      /Disallowed LLM endpoint/,
    );
    assert.throws(
      () =>
        assertCompliantLlmConfig("https://opencode.ai/zen/go/v1", "deepseek-v4.1-flash", "offline", {
          allowCustomEndpoint: true,
        }),
      /forbidden in 'offline' mode/i,
    );

    // 1b. OpenCode endpoints receive honest app User-Agent and stable x-opencode-session across turns
    const deepseekHdrs = buildLlmRequestHeaders("https://api.deepseek.com/v1");
    assert.match(deepseekHdrs["User-Agent"] ?? "", /^DataClinic\//);
    assert.equal(deepseekHdrs["x-opencode-session"], undefined);

    const openCodeModel = createOpenAiCompatModel("deepseek-v4.1-flash", {
      baseUrl: "https://opencode.ai/zen/go/v1",
      privacyMode: "redacted",
      allowCustomEndpoint: true,
    });
    assert.match(openCodeModel.headers?.["User-Agent"] ?? "", /^DataClinic\//);
    assert.match(openCodeModel.headers?.["x-opencode-session"] ?? "", /^ses_[0-9a-f]{32}$/);

    const seenSessions: string[] = [];
    const multiTurnHeaderStream = (model: any) => {
      seenSessions.push(String(model.headers?.["x-opencode-session"] ?? ""));
      const callIdx = seenSessions.length;
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const msg = {
          role: "assistant" as const,
          content:
            callIdx === 1
              ? [{ type: "toolCall" as const, id: "tc-hdr-1", name: "query_sql", arguments: { q: "SELECT 1" } }]
              : [{ type: "text" as const, text: "done" }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: callIdx === 1 ? ("toolUse" as const) : ("stop" as const),
          timestamp: Date.now(),
        };
        stream.push({ type: "start", partial: msg });
        stream.push({ type: "done", reason: msg.stopReason, message: msg });
        stream.end();
      });
      return stream;
    };
    await runBoundedAgent({
      roleName: "test-opencode-session",
      systemPrompt: "test",
      userPrompt: "check headers",
      modelId: "deepseek-v4.1-flash",
      endpoint: "https://opencode.ai/zen/go/v1",
      privacyMode: "redacted",
      allowCustomEndpoint: true,
      tools: [
        {
          name: "query_sql",
          label: "query_sql",
          description: "dummy",
          parameters: Type.Object({ q: Type.String() }),
          execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} }),
        },
      ],
      maxTurns: 3,
      wallClockTimeoutMs: 5_000,
      streamFn: multiTurnHeaderStream,
    });
    assert.equal(seenSessions.length, 2);
    assert.match(seenSessions[0], /^ses_[0-9a-f]{32}$/);
    assert.equal(seenSessions[0], seenSessions[1], "All turns in one runBoundedAgent call must share one x-opencode-session");

    // 2. runBoundedAgent terminates cleanly at hardMaxTurns even when model endlessly calls blocked exploratory tools
    let callCounter = 0;
    const dummyTool = {
      name: "query_sql",
      label: "query_sql",
      description: "dummy",
      parameters: Type.Object({ q: Type.String() }),
      execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} }),
    };
    const makeToolCallStream = (toolCallCount: number) => {
      return (model: any) => {
        callCounter += 1;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          const content = Array.from({ length: toolCallCount }, (_, i) => ({
            type: "toolCall" as const,
            id: `tc-${callCounter}-${i}`,
            name: "query_sql",
            arguments: { q: "SELECT 1" },
          }));
          const msg = {
            role: "assistant" as const,
            content,
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "toolUse" as const,
            timestamp: Date.now(),
          };
          stream.push({ type: "start", partial: msg });
          stream.push({ type: "done", reason: "toolUse", message: msg });
          stream.end();
        });
        return stream;
      };
    };

    const bounded = await runBoundedAgent({
      roleName: "test-bounded",
      systemPrompt: "test",
      userPrompt: "loop forever",
      modelId: "deepseek-chat",
      endpoint: "http://127.0.0.1:11434/v1",
      tools: [dummyTool],
      maxTurns: 1,
      maxToolCallsPerTurn: 2,
      wallClockTimeoutMs: 5_000,
      streamFn: makeToolCallStream(3),
    });
    assert.ok(bounded.turnsUsed <= 4, `bounded agent must terminate cleanly instead of infinite loop, got turnsUsed=${bounded.turnsUsed}`);

    // Wall-clock timeout aborts hanging stream cleanly
    await assert.rejects(
      () =>
        runBoundedAgent({
          roleName: "test-timeout",
          systemPrompt: "test",
          userPrompt: "hang",
          modelId: "deepseek-chat",
          endpoint: "http://127.0.0.1:11434/v1",
          tools: [],
          maxTurns: 2,
          wallClockTimeoutMs: 80,
          perCallTimeoutMs: 40,
          streamFn: (_model, _ctx, opts) => {
            assert.ok(opts?.signal, "runBoundedAgent must wire AbortSignal into streamFn");
            assert.equal(opts?.timeoutMs, 40, "perCallTimeoutMs must bound individual stream calls");
            assert.equal(opts?.maxRetries, 1);
            const stream = createAssistantMessageEventStream();
            opts?.signal?.addEventListener("abort", () => {
              const msg = {
                role: "assistant" as const,
                content: [],
                api: "openai-completions",
                provider: "openai-compat",
                model: "deepseek-chat",
                usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                stopReason: "aborted" as const,
                errorMessage: "aborted",
                timestamp: Date.now(),
              };
              stream.push({ type: "error", reason: "aborted", error: msg });
              stream.end();
            });
            return stream;
          },
        }),
      /wall-clock timeout.*turns=\d+,\s*llmCalls=0,\s*toolCalls=0/i,
    );

    // External cancellation aborts a streaming model call and preserves the cancellation reason.
    const externalAbort = new AbortController();
    const externalCancelStart = Date.now();
    setTimeout(() => externalAbort.abort(new Error("operator cancelled scan")), 40);
    await assert.rejects(
      () =>
        runBoundedAgent({
          roleName: "test-external-cancel",
          systemPrompt: "test",
          userPrompt: "wait until cancelled",
          modelId: "deepseek-chat",
          endpoint: "http://127.0.0.1:11434/v1",
          tools: [],
          maxTurns: 2,
          wallClockTimeoutMs: 5_000,
          signal: externalAbort.signal,
          streamFn: (_model, _ctx, opts) => {
            const stream = createAssistantMessageEventStream();
            opts?.signal?.addEventListener("abort", () => {
              const msg = {
                role: "assistant" as const,
                content: [],
                api: "openai-completions",
                provider: "openai-compat",
                model: "deepseek-chat",
                usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                stopReason: "aborted" as const,
                errorMessage: "aborted",
                timestamp: Date.now(),
              };
              stream.push({ type: "error", reason: "aborted", error: msg });
              stream.end();
            });
            return stream;
          },
        }),
      /operator cancelled scan/i,
    );
    assert.ok(Date.now() - externalCancelStart < 2_000, "external cancellation should unblock promptly");

    // R1 M15: Wall-clock hard deadline (Promise.race) terminates promptly even when a tool execution ignores abort and never resolves
    const hangingTool = {
      name: "query_sql",
      label: "query_sql",
      description: "never resolves",
      parameters: Type.Object({ q: Type.String() }),
      execute: () => new Promise<never>(() => {}),
    };
    const hangStart = Date.now();
    await assert.rejects(
      () =>
        runBoundedAgent({
          roleName: "test-hanging-tool",
          systemPrompt: "test",
          userPrompt: "call hanging tool",
          modelId: "deepseek-chat",
          endpoint: "http://127.0.0.1:11434/v1",
          tools: [hangingTool],
          maxTurns: 2,
          wallClockTimeoutMs: 120,
          streamFn: makeToolCallStream(1),
        }),
      /wall-clock timeout/i,
    );
    const hangElapsed = Date.now() - hangStart;
    assert.ok(hangElapsed < 2_000, `hard wall-clock deadline must unblock promptly (took ${hangElapsed}ms)`);

    // 3. Health-index calibration: 0-row / 100%-malformed = Grade D (<= 30), 82% zero-coords = C/D (not 92.5 A!), NaN-safe, catalog guard, and post-governance estimate
    const emptyProfile = {
      tableName: "dataset",
      sourcePath: "/tmp/a.csv",
      sourceHash: "0".repeat(64),
      rowCount: 0,
      malformedRowCount: 0,
      primaryKey: "_row_id",
      columns: [{ name: "a", inferredType: "empty" as const, nullCount: 0, emptyCount: 0, distinctCount: 0, uniqueRatio: 0, topValues: [], patternSketch: [] }],
      sampleRows: [],
    };
    const emptyScore = computeDataHealthIndex(emptyProfile, []);
    assert.equal(emptyScore.grade, "D");
    assert.ok(emptyScore.data_health_index <= 30, `0-row file must score <= 30, got ${emptyScore.data_health_index}`);

    const malformedScore = computeDataHealthIndex({ ...emptyProfile, malformedRowCount: 10 }, []);
    assert.equal(malformedScore.grade, "D");
    assert.ok(malformedScore.data_health_index <= 30, `100%-malformed file must score <= 30, got ${malformedScore.data_health_index}`);

    // Short filename 'a.csv' must not falsely match unrelated catalog entry 'DataCatalog'
    const catPath = path.join(testRoot, "catalog.json");
    fs.writeFileSync(catPath, JSON.stringify([{ title: "DataCatalog", fileName: "DataCatalog.csv", dataCount: 500, columns: ["x"] }]), "utf8");
    const catCheck = computeDataHealthIndex(emptyProfile, [], catPath);
    assert.equal(catCheck.metadata_check?.catalog_matched, false);

    // 82% zero-coordinate table must score C or D (never 92.5 A!)
    const coordProfile = {
      tableName: "dataset",
      sourcePath: "parking_coords.csv",
      sourceHash: "1".repeat(64),
      rowCount: 100,
      malformedRowCount: 0,
      primaryKey: "id",
      columns: [
        { name: "id", inferredType: "int" as const, nullCount: 0, emptyCount: 0, distinctCount: 100, uniqueRatio: 1, topValues: [], patternSketch: [] },
        { name: "经度", inferredType: "float" as const, nullCount: 0, emptyCount: 0, distinctCount: 19, uniqueRatio: 0.19, topValues: [{ value: "0", count: 82 }], patternSketch: [] },
        { name: "纬度", inferredType: "float" as const, nullCount: 0, emptyCount: 0, distinctCount: 19, uniqueRatio: 0.19, topValues: [{ value: "0", count: 82 }], patternSketch: [] },
        { name: "名称", inferredType: "text" as const, nullCount: 0, emptyCount: 0, distinctCount: 100, uniqueRatio: 1, topValues: [], patternSketch: [] },
      ],
      sampleRows: [],
    };
    const coordFindings = [
      {
        id: "nonai-zero-sentinel-经度",
        kind: "field_pollution" as const,
        tier: "deterministic" as const,
        severity: "medium" as const,
        columns: ["经度"],
        title: "经度大量填充0",
        selector: { type: "sql" as const, query: "SELECT id FROM dataset WHERE 经度='0'" },
        rootCause: "zero sentinel",
        suggestion: "null",
        affectedCount: 82,
        affectedRatio: 0.82,
        matchedIds: [],
        sampleRows: [],
      },
      {
        id: "nonai-zero-sentinel-纬度",
        kind: "field_pollution" as const,
        tier: "deterministic" as const,
        severity: "medium" as const,
        columns: ["纬度"],
        title: "纬度大量填充0",
        selector: { type: "sql" as const, query: "SELECT id FROM dataset WHERE 纬度='0'" },
        rootCause: "zero sentinel",
        suggestion: "null",
        affectedCount: 82,
        affectedRatio: 0.82,
        matchedIds: [],
        sampleRows: [],
      },
    ];
    const coordHealth = computeDataHealthIndex(coordProfile, coordFindings);
    assert.ok(coordHealth.grade === "C" || coordHealth.grade === "D", `82% zero-coord table must score C/D, got ${coordHealth.data_health_index} (${coordHealth.grade})`);
    assert.ok(coordHealth.data_health_index < 75);

    // NaN ratio guard never produces NaN score
    const nanHealth = computeDataHealthIndex(coordProfile, [
      { ...coordFindings[0], affectedRatio: Number.NaN },
    ]);
    assert.ok(Number.isFinite(nanHealth.data_health_index));

    // computePostGovernanceHealthIndex computes improved after_governance_estimate when cases resolve findings
    const resolvedCases = coordFindings.map((f, idx) => ({
      caseId: `c-${idx}`,
      findingId: f.id,
      sourceSha256: coordProfile.sourceHash,
      kind: f.kind,
      severity: f.severity,
      routingGate: "hold_for_human" as const,
      status: "approved_human" as const,
      title: f.title,
      columns: f.columns,
      affectedCount: f.affectedCount,
      options: [],
      selectedOptionKey: "A",
      approvedOps: [
        {
          op: "NormalizeColumnFormat" as const,
          findingId: f.id,
          column: f.columns[0],
          rule: "sentinel_to_null" as const,
          sentinelValues: ["0"],
          reason: "normalize zero",
        },
      ],
      actor: "human-operator" as const,
      updatedAt: new Date().toISOString(),
    }));
    const postGov = computePostGovernanceHealthIndex(coordProfile, coordFindings, resolvedCases);
    assert.ok(postGov.after_governance_estimate);
    assert.ok(
      postGov.after_governance_estimate.score > postGov.data_health_index,
      `post-governance estimate (${postGov.after_governance_estimate.score}) must exceed raw score (${postGov.data_health_index})`,
    );
    assert.equal(postGov.after_governance_estimate.grade, "A");
  });

  it("enforces local-llm loopback-only policy, blocks offline LLM calls, and forwards explicit endpoint and apiKey", async () => {
    assert.throws(
      () => assertCompliantLlmConfig("https://api.deepseek.com/v1", "deepseek-chat", "local-llm"),
      /local-llm/i,
    );
    assert.throws(
      () => assertCompliantLlmConfig("https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen-plus", "local-llm"),
      /local-llm/i,
    );
    assert.throws(
      () => assertCompliantLlmConfig("http://127.0.0.1:11434/v1", "qwen2.5:14b", "offline"),
      /offline/i,
    );
    assert.doesNotThrow(() =>
      assertCompliantLlmConfig("http://127.0.0.1:11434/v1", "qwen2.5:14b", "local-llm"),
    );
    assert.doesNotThrow(() =>
      assertCompliantLlmConfig("http://10.20.1.8:8000/v1", "Qwen/Qwen2.5-14B-Instruct", "local-llm"),
    );

    const model = createOpenAiCompatModel("qwen2.5:14b", {
      baseUrl: "http://127.0.0.1:11434/v1",
      privacyMode: "local-llm",
    });
    assert.equal(model.baseUrl, "http://127.0.0.1:11434/v1");
    assert.throws(
      () =>
        createOpenAiCompatModel("deepseek-chat", {
          baseUrl: "https://api.deepseek.com/v1",
          privacyMode: "local-llm",
        }),
      /local-llm/i,
    );

    const csvPath = path.join(testRoot, "local-llm-forward.csv");
    fs.writeFileSync(csvPath, "id,amount,note\n1,100,ok\n2,200,ok\n", "utf8");
    const ws = await createWorkspace({
      sourcePath: csvPath,
      cacheDir: path.join(testRoot, "c-local-llm"),
      preferredPk: "id",
    });
    try {
      let runnerInvoked = false;
      await assert.rejects(
        () =>
          runAgentScan(
            { ws, tools: [], pluginTools: [], budget: { maxTurnsPerAgent: 1 } },
            {
              modelId: "deepseek-chat",
              endpoint: "https://api.deepseek.com/v1",
              privacyMode: "local-llm",
              agentRunner: async () => {
                runnerInvoked = true;
                throw new Error("should not run");
              },
            },
          ),
        /local-llm/i,
      );
      assert.equal(runnerInvoked, false);

      let seenOpts: { endpoint?: string; apiKey?: string; privacyMode?: string } | undefined;
      await runAgentScan(
        { ws, tools: [], pluginTools: [], budget: { maxTurnsPerAgent: 1 } },
        {
          modelId: "qwen2.5:14b",
          endpoint: "http://127.0.0.1:11434/v1",
          apiKey: "local-runtime-key",
          privacyMode: "local-llm",
          agentRunner: async (opts) => {
            seenOpts = {
              endpoint: opts.endpoint,
              apiKey: opts.apiKey,
              privacyMode: opts.privacyMode,
            };
            return {
              finalText: "done",
              metrics: { model: opts.modelId, llmCalls: 1, inputTokens: 10, outputTokens: 5, costUsd: 0, wallTimeMs: 1, toolCalls: 0 },
              terminatedByLimit: false,
              turnsUsed: 1,
            };
          },
        },
      );
      assert.deepEqual(seenOpts, {
        endpoint: "http://127.0.0.1:11434/v1",
        apiKey: "local-runtime-key",
        privacyMode: "local-llm",
      });

      await assert.rejects(
        () =>
          distillRule({
            profile: ws.profile,
            rationale: "0 是合法缺失标记",
            columnHint: "amount",
            mode: "local-llm",
            modelId: "deepseek-chat",
            endpoint: "https://api.deepseek.com/v1",
          }),
        /local-llm/i,
      );
    } finally {
      await ws.close();
    }
  });

  it("preserves unsafe 64-bit JSONL integers without precision loss or false deduplication", async () => {
    const jsonlPath = path.join(testRoot, "bigint-ids.jsonl");
    fs.writeFileSync(
      jsonlPath,
      [
        '{"order_id":9007199254740993,"amount":100}',
        '{"order_id":9007199254740992,"amount":100}',
      ].join("\n"),
      "utf8",
    );
    const ws = await createWorkspace({
      sourcePath: jsonlPath,
      cacheDir: path.join(testRoot, "c-jsonl-bigint"),
    });
    try {
      const res = await ws.query('SELECT "order_id" FROM dataset ORDER BY _row_id ASC', 10);
      assert.deepEqual(
        res.rows.map((r) => r.order_id),
        ["9007199254740993", "9007199254740992"],
      );
      const probes = await runDeterministicProbes(ws);
      assert.equal(
        probes.findings.some((f) => f.id === "nonai-exact-dup-rows"),
        false,
        "distinct 64-bit JSONL integers must not collapse into exact duplicate rows",
      );
    } finally {
      await ws.close();
    }
  });

  it("refuses DropRedundantColumns on non-empty business columns during SAVEPOINT dry-run", async () => {
    const { previewRepairOpsWithSavepoint } = await import("../src/dsl.js");
    const csvPath = path.join(testRoot, "drop-guard.csv");
    fs.writeFileSync(
      csvPath,
      [
        "id,qty,empty_note,sentinel_note,cdc_op_time",
        "1,10,,暂无信息,2026-01-01",
        "2,20,,未知,2026-01-02",
      ].join("\n"),
      "utf8",
    );
    const ws = await createWorkspace({
      sourcePath: csvPath,
      cacheDir: path.join(testRoot, "c-drop-guard"),
    });
    try {
      const badDry = previewRepairOpsWithSavepoint(ws.sqlitePath, ws.profile, [
        {
          op: "DropRedundantColumns",
          findingId: "custom-drop-qty",
          columns: ["qty"],
          reason: "malicious custom drop of business metric",
        },
      ]);
      assert.equal(badDry.ok, false);
      assert.match(badDry.error ?? "", /DropRedundantColumns refused/i);

      const okDry = previewRepairOpsWithSavepoint(ws.sqlitePath, ws.profile, [
        {
          op: "DropRedundantColumns",
          findingId: "drop-legit",
          columns: ["empty_note", "sentinel_note", "cdc_op_time"],
          reason: "legitimate empty/sentinel/cdc drop",
        },
      ]);
      assert.equal(okDry.ok, true, okDry.error);
    } finally {
      await ws.close();
    }
  });

  it("blocks exportDeliveryPack on tampered DuckDB gates via independent verifyGate", async () => {
    const { DuckDBInstance } = await import("@duckdb/node-api");
    const { exportDeliveryPack } = await import("../src/export/delivery-pack.js");
    const csvPath = path.join(testRoot, "deliver-verify.csv");
    fs.writeFileSync(csvPath, "id,amount\nA1,100\nA2,200\n", "utf8");
    const runDir = path.join(testRoot, "deliver-verify-run");
    fs.mkdirSync(runDir, { recursive: true });

    const ws = await createWorkspace({
      sourcePath: csvPath,
      cacheDir: path.join(testRoot, "c-deliver-verify"),
    });
    try {
      const probes = await runDeterministicProbes(ws);
      const cases = buildGateCaseFiles(ws.profile, probes.findings);
      const duckdbPath = path.join(runDir, "verified_gate.duckdb");
      const receiptPath = path.join(runDir, "gate_receipt.json");
      await compileVerifiedDuckDbGate({
        sqlitePath: ws.sqlitePath,
        profile: ws.profile,
        healthIndex: computeDataHealthIndex(ws.profile, probes.findings),
        cases,
        findings: probes.findings,
        policyOverlays: probes.policyOverlays,
        privacyMode: "offline",
        duckdbPath,
        receiptPath,
      });

      // Baseline verified export succeeds
      const okOut = path.join(runDir, "ok-delivery");
      const okRes = await exportDeliveryPack({ runDir, out: okOut, format: "csv" });
      assert.ok(okRes.csvPath && fs.existsSync(okRes.csvPath));

      // Tamper a cell in raw_immutable_snapshot directly
      const rw = await DuckDBInstance.create(duckdbPath);
      const rwConn = await rw.connect();
      await rwConn.run("UPDATE raw_immutable_snapshot SET amount = '999999' WHERE id = 'A1';");
      rwConn.closeSync();
      rw.closeSync();

      const tamperedOut = path.join(runDir, "tampered-delivery");
      await assert.rejects(
        () => exportDeliveryPack({ runDir, out: tamperedOut, format: "both" }),
        /CHAIN_BROKEN|CONSERVATION_VIOLATED/,
      );
      assert.equal(fs.existsSync(tamperedOut), false);
    } finally {
      await ws.close();
    }
  });

  it("redacts MCP free-text values even when aliased to AUDIT_META_COLS names", async () => {
    const { GateReadOnlyEngine } = await import("../src/mcp/read-only-server.js");
    const csvPath = path.join(testRoot, "mcp-alias-pii.csv");
    fs.writeFileSync(
      csvPath,
      [
        "id,备注",
        "1,紧急事项请找张伟明现场核实",
        "2,常规记录无特殊事项",
      ].join("\n"),
      "utf8",
    );
    const runDir = path.join(testRoot, "mcp-alias-run");
    fs.mkdirSync(runDir, { recursive: true });

    const ws = await createWorkspace({
      sourcePath: csvPath,
      cacheDir: path.join(testRoot, "c-mcp-alias"),
    });
    try {
      const probes = await runDeterministicProbes(ws);
      const cases = buildGateCaseFiles(ws.profile, probes.findings);
      const duckdbPath = path.join(runDir, "verified_gate.duckdb");
      const receiptPath = path.join(runDir, "gate_receipt.json");
      await compileVerifiedDuckDbGate({
        sqlitePath: ws.sqlitePath,
        profile: ws.profile,
        healthIndex: computeDataHealthIndex(ws.profile, probes.findings),
        cases,
        findings: probes.findings,
        policyOverlays: probes.policyOverlays,
        privacyMode: "offline",
        duckdbPath,
        receiptPath,
      });

      const engine = await GateReadOnlyEngine.open({
        duckdbPath,
        receiptPath,
        meteringPath: path.join(runDir, "metering.sqlite"),
        nerBackend: {
          infer: async (text: string) => {
            const idx = text.indexOf("张伟明");
            return idx >= 0
              ? [{ kind: "NAME", start: idx, end: idx + 3, confidence: 0.99 }]
              : [];
          },
        },
      });
      try {
        const res = await engine.queryVerifiedSql(
          'SELECT "备注" AS stage, "备注" AS actor, "备注" AS _row_id FROM clean_verified_view ORDER BY id ASC',
          10,
        );
        assert.equal(res.rows.length, 2);
        const serialized = JSON.stringify(res.rows);
        assert.equal(
          serialized.includes("张伟明"),
          false,
          `Plaintext PII leaked via AUDIT_META_COLS alias: ${serialized}`,
        );
        assert.match(serialized, /\{\{NAME_[a-z2-7]{8}\}\}/);
      } finally {
        engine.close();
      }
    } finally {
      await ws.close();
    }
  });
});
