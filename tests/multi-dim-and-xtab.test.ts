import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { discoverCrossTableRelations } from "../src/inspect/cross-table.js";
import { runAgentScan } from "../src/inspect/agent-scan.js";
import { buildSciNotationWhere, runDeterministicProbes } from "../src/inspect/probes.js";
import { GateReadOnlyEngine } from "../src/mcp/read-only-server.js";
import { detectAutoFreeTextColumns } from "../src/privacy/index.js";
import { buildGateCaseFiles } from "../src/state-machine.js";
import { parseLegacyIngestArgs } from "../src/surfaces/cli.js";
import { startStudioServer } from "../src/surfaces/studio/index.js";
import type { DiagnosticReport } from "../src/types.js";
import { verifyGateSafe } from "../src/verify/index.js";
import { createWorkspace } from "../src/workspace.js";

function runCli(...args: string[]): string {
  const res = spawnSync(
    process.execPath,
    ["--no-warnings", "--import", "tsx/esm", "src/cli.ts", ...args],
    { cwd: process.cwd(), encoding: "utf8" },
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return res.stdout;
}

test("multi-dim probe pairs codes, prunes functionally determined dimensions, keeps conflicting dims, and skips Example-2 offline", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-multidim-"));
  const prunedCsv = path.join(dir, "fd-pruned.csv");
  const keptCsv = path.join(dir, "fd-kept.csv");

  const header =
    "id,地区,指标名称,指标代码,计量单位名称,计量单位代码,属性,属性代码,分组项名称,分组项代码,报表名称,报表代码,数值\n";
  const specs = [
    ["地区生产总值", "IND01", "亿元", "U01", "绝对值", "A01", "合计", "G01", "经济总表", "R01", "1200"],
    ["住宅销售价格指数", "IND02", "元/平方米", "U02", "上期=100", "A02", "全部", "G02", "价格报表", "R02", "100.5"],
    ["工业增加值增速", "IND03", "%", "U03", "同比增长率", "A03", "规上", "G03", "工业月报", "R03", "6.4"],
    ["居民人均可支配收入", "IND04", "元", "U04", "人均", "A04", "城镇", "G04", "民生报表", "R04", "45200"],
  ];
  const regions = ["杭州", "宁波", "温州", "嘉兴", "湖州", "绍兴", "金华", "衢州"];

  const prunedRows: string[] = [];
  let rowNum = 1;
  for (let rIdx = 0; rIdx < regions.length; rIdx += 1) {
    const reg = regions[rIdx];
    for (let sIdx = 0; sIdx < specs.length; sIdx += 1) {
      const s = [...specs[sIdx]];
      // Vary 分组项名称 across regions for the same 指标名称 so 分组项名称 is orthogonal, while keeping (指标,单位,属性,分组项)->报表名称 functional
      if (sIdx === 0 && rIdx % 2 === 1) {
        s[6] = "分产业";
        s[7] = "G05";
      }
      prunedRows.push([String(rowNum++), reg, ...s].join(","));
    }
  }
  fs.writeFileSync(prunedCsv, header + prunedRows.join("\n") + "\n");

  // Break (指标名称, 计量单位名称, 属性, 分组项名称) -> 报表名称 on row 2 while keeping all 1:1 code->name maps intact
  const keptRows = [...prunedRows];
  const row2Parts = keptRows[1].split(",");
  row2Parts[10] = "房地产专项表";
  row2Parts[11] = "R02B";
  keptRows[1] = row2Parts.join(",");
  fs.writeFileSync(keptCsv, header + keptRows.join("\n") + "\n");

  const wsPruned = await createWorkspace({ sourcePath: prunedCsv, preferredPk: "id" });
  const wsKept = await createWorkspace({ sourcePath: keptCsv, preferredPk: "id" });
  try {
    const probesPruned = await runDeterministicProbes(wsPruned);
    const mixPruned = probesPruned.findings.find((f) => f.id === "nonai-metric-mix-数值");
    assert.ok(mixPruned, "expected nonai-metric-mix-数值 finding");
    assert.equal(mixPruned.columns[1], "数值");
    assert.notEqual(mixPruned.columns[0], "数值");
    assert.ok(mixPruned.metricMixSpec, "expected structured metricMixSpec");
    assert.equal(mixPruned.metricMixSpec.valueColumn, "数值");

    const groupSets = mixPruned.metricMixSpec.dimensions.map((d) =>
      new Set(Array.isArray(d) ? d : [d]),
    );
    assert.ok(groupSets.some((s) => s.has("指标名称") && s.has("指标代码")));
    assert.ok(groupSets.some((s) => s.has("计量单位名称") && s.has("计量单位代码")));
    assert.ok(groupSets.some((s) => s.has("属性") && s.has("属性代码")));
    assert.ok(groupSets.some((s) => s.has("分组项名称") && s.has("分组项代码")));

    const flatDims = mixPruned.metricMixSpec.dimensions.flatMap((d) => (Array.isArray(d) ? d : [d]));
    assert.ok(!flatDims.includes("报表名称"), `expected 报表名称 to be pruned, got ${flatDims.join(",")}`);
    assert.ok(!flatDims.includes("报表代码"), `expected 报表代码 to be pruned, got ${flatDims.join(",")}`);

    const nonAdd = mixPruned.metricMixSpec.nonAdditive ?? [];
    const unitRule = nonAdd.find((r) => r.dimension === "计量单位名称");
    assert.ok(unitRule, "expected nonAdditive rule on 计量单位名称");
    assert.ok(unitRule.values.includes("%"));
    assert.ok(unitRule.values.includes("元/平方米"));
    assert.ok(unitRule.equivalentValues?.["计量单位代码"]?.includes("U03"));
    assert.ok(unitRule.equivalentValues?.["计量单位代码"]?.includes("U02"));

    // Example 2 (元/平方米 + 上期=100) must NOT be caught by an offline deterministic contradiction probe
    assert.ok(
      !probesPruned.findings.some(
        (f) => f.id !== "nonai-metric-mix-数值" && /上期=100|元\/平方米/.test(f.title + f.rootCause),
      ),
    );

    const probesKept = await runDeterministicProbes(wsKept);
    const mixKept = probesKept.findings.find((f) => f.id === "nonai-metric-mix-数值");
    assert.ok(mixKept?.metricMixSpec);
    const keptDims = mixKept.metricMixSpec.dimensions.flatMap((d) => (Array.isArray(d) ? d : [d]));
    assert.ok(keptDims.includes("报表名称"), "expected 报表名称 to be kept when FD is violated");
  } finally {
    await wsPruned.close();
    await wsKept.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("enhanced runAgentScan guides Example-2 and JOIN semantic audit while guarding ref PII and selectors", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-agent-xtab-"));
  const primaryCsv = path.join(dir, "houses.csv");
  const refCsv = path.join(dir, "audit-ref.csv");

  fs.writeFileSync(
    primaryCsv,
    [
      "记录编号,指标名称,计量单位名称,属性,数值",
      "R1,住宅销售价格指数,元/平方米,上期=100,101.2",
      "R2,住宅销售价格指数,元/平方米,上期=100,99.4",
      "R3,商品房平均销售价格,元/平方米,平均价格,24800",
      "R4,固定资产投资,亿元,绝对值,320.5",
    ].join("\n") + "\n",
  );
  fs.writeFileSync(
    refCsv,
    [
      "记录编号,联系电话,复核状态",
      "R1,13900139001,APPROVED",
      "R2,13900139002,APPROVED",
      "R3,13900139003,REJECTED",
      "R4,13900139004,APPROVED",
    ].join("\n") + "\n",
  );

  const ws = await createWorkspace({ sourcePath: primaryCsv });
  try {
    await ws.mountReferenceTable("ref_1", refCsv);
    await discoverCrossTableRelations(ws);

    const result = await runAgentScan(
      { ws, tools: [], pluginTools: [], budget: { maxTurnsPerAgent: 4 } },
      {
        modelId: "deepseek-chat",
        endpoint: "https://api.deepseek.com/v1",
        agentRunner: async (opts) => {
          assert.match(opts.systemPrompt, /上期=100|元\/平方米/);
          assert.match(opts.systemPrompt, /ref_\*/);
          assert.match(opts.userPrompt, /Attached Reference Tables/);
          assert.ok(!opts.userPrompt.includes("13900139001"), "ref PII leaked into userPrompt");
          assert.match(opts.userPrompt, /\[REDACTED PII COLUMN\]/);

          const queryTool = opts.tools.find((t) => t.name === "query_sql")!;
          const submitTool = opts.tools.find((t) => t.name === "submit_finding")!;

          // Reference PII column projection must fail closed
          await assert.rejects(
            () => queryTool.execute("t1", { sql: 'SELECT "联系电话" FROM ref_1 LIMIT 5' }),
            /Redaction guard/,
          );

          // Selecting PK from ref_1 or without dataset must be rejected by submit_finding
          await assert.rejects(
            () =>
              submitTool.execute("t2", {
                id: "bad-ref-from",
                kind: "cross_column_contradiction",
                tier: "hypothesis",
                severity: "medium",
                columns: ["复核状态"],
                title: "bad selector from ref_1",
                sql: "SELECT _row_id FROM ref_1 WHERE 复核状态 = 'REJECTED'",
                rootCause: "test",
                suggestion: "test",
              }),
            /Selector guard/,
          );

          await assert.rejects(
            () =>
              submitTool.execute("t3", {
                id: "bad-ref-qual",
                kind: "cross_column_contradiction",
                tier: "hypothesis",
                severity: "medium",
                columns: ["复核状态"],
                title: "bad qualified PK from ref_1",
                sql: "SELECT r._row_id FROM dataset d JOIN ref_1 r ON d.记录编号 = r.记录编号 WHERE r.复核状态 = 'REJECTED'",
                rootCause: "test",
                suggestion: "test",
              }),
            /Selector guard/,
          );

          // Valid Example-2 contradiction selector on dataset
          const ex2Res = await submitTool.execute("t4", {
            id: "ai-unit-index-mismatch",
            kind: "cross_column_contradiction",
            tier: "hypothesis",
            severity: "high",
            columns: ["指标名称", "计量单位名称", "属性", "数值"],
            title: "价格指数行错误标注物理单位元/平方米",
            sql: "SELECT d._row_id FROM dataset d WHERE d.\"计量单位名称\" = '元/平方米' AND d.\"属性\" = '上期=100'",
            rootCause: "指标名称与属性为上期=100指数口径，数值在100上下浮动，却标注元/平方米",
            suggestion: "人工复核后修正计量单位名称或隔离相关行",
          });
          const ex2Parsed = JSON.parse((ex2Res.content[0] as { text: string }).text) as {
            accepted?: boolean;
            affectedCount?: number;
          };
          assert.equal(ex2Parsed.accepted, true);
          assert.equal(ex2Parsed.affectedCount, 2);
          assert.equal((ex2Res.details as { affectedCount?: number }).affectedCount, 2);

          // Valid cross-table JOIN selector projecting dataset PK
          const joinRes = await submitTool.execute("t5", {
            id: "ai-xtab-rejected",
            kind: "cross_column_contradiction",
            tier: "hypothesis",
            severity: "medium",
            columns: ["记录编号"],
            title: "关联复核表存在驳回记录",
            sql: "SELECT d._row_id FROM dataset d JOIN ref_1 r ON d.\"记录编号\" = r.\"记录编号\" WHERE r.\"复核状态\" = 'REJECTED'",
            rootCause: "ref_1 标记 REJECTED",
            suggestion: "核查 R3 记录",
          });
          const joinParsed = JSON.parse((joinRes.content[0] as { text: string }).text) as {
            accepted?: boolean;
            affectedCount?: number;
          };
          assert.equal(joinParsed.accepted, true);
          assert.equal(joinParsed.affectedCount, 1);

          return {
            finalText: "done",
            turnsUsed: 1,
            metrics: {
              model: opts.modelId,
              llmCalls: 0,
              inputTokens: 0,
              outputTokens: 0,
              costUsd: 0,
              toolCalls: 0,
              wallTimeMs: 0,
            },
          };
        },
      },
    );

    assert.ok(result.findings.some((f) => f.id === "ai-unit-index-mismatch" && f.affectedCount === 2));
    assert.ok(result.findings.some((f) => f.id === "ai-xtab-rejected" && f.affectedCount === 1));
  } finally {
    await ws.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("multi-format mountReferenceTable + X1/X2/X3 probes + standalone compile & CLI --ref E2E", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-xtab-probes-"));
  const primaryCsv = path.join(dir, "blacklist.csv");
  const statusRefCsv = path.join(dir, "repair-records.csv");
  const shardJsonl = path.join(dir, "blacklist-shard.jsonl");
  const scanOut = path.join(dir, "scan-out");
  const gateOut = path.join(dir, "gate-out");

  fs.writeFileSync(
    primaryCsv,
    [
      "统一信用代码,企业名称,是否已修复",
      "913301001,甲公司,0",
      "913301002,乙公司,1",
      "913301003,丙公司,0",
      "913301004,丁公司,1",
    ].join("\n") + "\n",
  );
  // Status ref: 913301001 conflicts (0 vs Y), 913301002 conflicts (1 vs N), 913301004 orphan by code (1 + missing) despite 企业名称 having 100% coverage
  fs.writeFileSync(
    statusRefCsv,
    [
      "统一社会信用代码,企业名称,修复状态",
      "913301001,甲公司,Y",
      "913301002,乙公司,N",
      "913301003,丙公司,N",
      "913301004_OLD,丁公司,N",
      "913301005,戊公司,Y",
    ].join("\n") + "\n",
  );
  // Homogeneous shard JSONL duplicating 913301002 & 913301003
  fs.writeFileSync(
    shardJsonl,
    [
      JSON.stringify({ 统一信用代码: "913301002", 企业名称: "乙公司", 是否已修复: "1" }),
      JSON.stringify({ 统一信用代码: "913301003", 企业名称: "丙公司", 是否已修复: "0" }),
      JSON.stringify({ 统一信用代码: "913301009", 企业名称: "戊公司", 是否已修复: "0" }),
    ].join("\n") + "\n",
  );

  // 1. CLI argument forwarding check
  const parsed = parseLegacyIngestArgs("diagnose", [primaryCsv, statusRefCsv, shardJsonl, "--mode", "offline"]);
  assert.equal(parsed.sourcePath, primaryCsv);
  assert.deepEqual(parsed.args, ["--ref", statusRefCsv, "--ref", shardJsonl, "--mode", "offline"]);

  // 2. Direct workspace X1/X2/X3 + standalone case materialization check
  const ws = await createWorkspace({ sourcePath: primaryCsv });
  try {
    await ws.mountReferenceTable("ref_1", statusRefCsv);
    await ws.mountReferenceTable("ref_2", shardJsonl);
    const relations = await discoverCrossTableRelations(ws);
    assert.equal(relations.length, 2);
    assert.equal(relations.find((r) => r.refAlias === "ref_1")?.joinKeys[0]?.primaryColumn, "统一信用代码");
    assert.equal(relations.find((r) => r.refAlias === "ref_1")?.joinKeys[0]?.refColumn, "统一社会信用代码");
    assert.equal(relations.find((r) => r.refAlias === "ref_2")?.relationKind, "homogeneous_shard");

    const probes = await runDeterministicProbes(ws);
    const x1 = probes.findings.find((f) => f.id === "nonai-xtab-shard-dup-ref_2");
    const x2 = probes.findings.find((f) => f.id.startsWith("nonai-xtab-orphan-fk-ref_1-"));
    const x3 = probes.findings.find((f) => f.id === "nonai-xtab-status-conflict-ref_1");
    assert.ok(x1 && x1.affectedCount === 2, `expected 2 shard duplicates, got ${x1?.affectedCount}`);
    assert.ok(x2 && x2.affectedCount === 1, `expected 1 orphan FK, got ${x2?.affectedCount}`);
    assert.ok(x3 && x3.affectedCount === 3, `expected 3 status conflicts, got ${x3?.affectedCount}`);

    // All cross-table findings must route to hold_for_human and materialize rowIds for standalone compilation
    const cases = buildGateCaseFiles(ws.profile, probes.findings);
    for (const c of cases) {
      if (c.findingId.startsWith("nonai-xtab-")) {
        assert.equal(c.routingGate, "hold_for_human");
        assert.equal(c.status, "pending_review");
        const quarantineOp = c.options.flatMap((o) => o.ops).find((op) => op.op === "QuarantineRows");
        assert.equal(quarantineOp?.selector.type, "ids");
      }
    }
  } finally {
    await ws.close();
  }

  // 3. CLI multi-positional diagnose + --ref gate + verifyGateSafe
  runCli("diagnose", primaryCsv, statusRefCsv, "--mode", "offline", "--out", scanOut);
  const scanReport = JSON.parse(fs.readFileSync(path.join(scanOut, "report.json"), "utf8")) as DiagnosticReport;
  assert.equal(scanReport.profile.referenceTables?.length, 1);
  assert.equal(scanReport.profile.crossTableRelations?.length, 1);
  const reportMd = fs.readFileSync(path.join(scanOut, "report.md"), "utf8");
  assert.ok(reportMd.includes("## 关联参照表与跨表拓扑"));

  runCli("gate", primaryCsv, "--ref", statusRefCsv, "--mode", "offline", "--out", gateOut);
  const verify = await verifyGateSafe({
    duckdbPath: path.join(gateOut, "verified_gate.duckdb"),
    receiptPath: path.join(gateOut, "gate_receipt.json"),
  });
  assert.equal(verify.ok, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("Studio HTTP API and HTML support multi-table upload, path refs, and safe state serialization", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-studio-xtab-"));
  const runsDir = path.join(dir, "runs");
  const primaryCsv = path.join(dir, "primary.csv");
  const refJsonl = path.join(dir, "ref.jsonl");

  fs.writeFileSync(
    primaryCsv,
    "统一信用代码,企业名称,是否已修复\nC01,甲,0\nC02,乙,1\nC03,丙,0\n",
  );
  fs.writeFileSync(
    refJsonl,
    [
      JSON.stringify({ 统一社会信用代码: "C01", 修复状态: "Y" }),
      JSON.stringify({ 统一社会信用代码: "C02", 修复状态: "Y" }),
      JSON.stringify({ 统一社会信用代码: "C03", 修复状态: "N" }),
    ].join("\n") + "\n",
  );

  const studio = await startStudioServer({ runsDir, host: "127.0.0.1", port: 0 });
  try {
    const homeRes = await fetch(studio.url + "/");
    assert.equal(homeRes.status, 200);
    const homeHtml = await homeRes.text();
    assert.ok(homeHtml.includes("multiple: true"));
    assert.ok(!homeHtml.includes("innerHTML"));

    const authHeaders = {
      "X-Studio-Token": studio.sessionToken,
      "Content-Type": "application/json",
    };

    // 1. Upload primary + role:"reference"
    const upPrimary = await fetch(studio.url + "/api/sources/upload", {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Studio-Token": studio.sessionToken,
        "X-Filename": encodeURIComponent("primary.csv"),
      },
      body: fs.readFileSync(primaryCsv),
    });
    assert.equal(upPrimary.status, 200);
    const upPrimaryJson = (await upPrimary.json()) as { ok: boolean; data: { runId: string } };
    assert.equal(upPrimaryJson.ok, true);

    const upRef = await fetch(studio.url + "/api/sources/upload", {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Studio-Token": studio.sessionToken,
        "X-Upload-Role": "reference",
        "X-Run-Id": upPrimaryJson.data.runId,
        "X-Filename": encodeURIComponent("ref.jsonl"),
      },
      body: fs.readFileSync(refJsonl),
    });
    assert.equal(upRef.status, 200);
    const upRefJson = (await upRef.json()) as {
      ok: boolean;
      data: { role: string; refFilename: string };
    };
    assert.equal(upRefJson.data.role, "reference");

    // 2. Open upload session with referenceFiles and check /api/state
    const openUpload = await fetch(studio.url + "/api/session/open", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        mode: "upload",
        runId: upPrimaryJson.data.runId,
        referenceFiles: [upRefJson.data.refFilename],
        privacyMode: "offline",
        strategy: "non-ai",
      }),
    });
    assert.equal(openUpload.status, 200);

    const stateUploadRes = await fetch(studio.url + "/api/state", { headers: authHeaders });
    const stateUpload = (await stateUploadRes.json()) as {
      referenceTables: Array<{ alias: string; sourceFile: string; rowCount: number }>;
      crossTableRelations: Array<{ refAlias: string; refFile: string; relationKind: string }>;
      cases: Array<{ findingId: string }>;
    };
    assert.equal(stateUpload.referenceTables.length, 1);
    assert.equal(stateUpload.referenceTables[0].sourceFile, "ref.jsonl");
    assert.equal(stateUpload.crossTableRelations.length, 1);
    assert.ok(stateUpload.cases.some((c) => c.findingId === "nonai-xtab-status-conflict-ref_1"));

    const serializedRefs = JSON.stringify({
      referenceTables: stateUpload.referenceTables,
      crossTableRelations: stateUpload.crossTableRelations,
    });
    assert.ok(!/\/(tmp|var|Users)\//.test(serializedRefs), `host path leaked: ${serializedRefs}`);

    // 3. Re-open existing run via mode:"run" and verify referenceTables persist
    const reopenRun = await fetch(studio.url + "/api/session/open", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ mode: "run", runId: upPrimaryJson.data.runId }),
    });
    assert.equal(reopenRun.status, 200);
    const stateReopen = (await (await fetch(studio.url + "/api/state", { headers: authHeaders })).json()) as {
      referenceTables: Array<{ alias: string }>;
    };
    assert.equal(stateReopen.referenceTables.length, 1);

    // 4. Open via mode:"path" with referencePaths
    const openPath = await fetch(studio.url + "/api/session/open", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        mode: "path",
        path: primaryCsv,
        referencePaths: [refJsonl],
        privacyMode: "offline",
        strategy: "non-ai",
      }),
    });
    assert.equal(openPath.status, 200);
    const statePath = (await (await fetch(studio.url + "/api/state", { headers: authHeaders })).json()) as {
      referenceTables: Array<{ alias: string; sourceFile: string }>;
      cases: Array<{ findingId: string }>;
    };
    assert.equal(statePath.referenceTables.length, 1);
    assert.ok(statePath.cases.some((c) => c.findingId === "nonai-xtab-status-conflict-ref_1"));
  } finally {
    await studio.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("controlled enum labels with parens avoid free-text false positives while low-cardinality PII/narrative cues still lock", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-enum-freetext-"));
  const csvPath = path.join(dir, "enum-stats.csv");
  const gateOut = path.join(dir, "gate-out");

  const header = "id,地区名称,指标名称,分组项名称,计量单位名称,属性,指标值,办公地点,跟进人信息,简评\n";
  const regions = [
    "杭州市",
    "宁波市",
    "温州市",
    "嘉兴市",
    "湖州市",
    "绍兴市",
    "金义新区（金东区）",
    "衢州市",
    "舟山市",
    "台州市",
  ];
  const rows: string[] = [];
  for (let i = 0; i < 80; i += 1) {
    const reg = regions[i % regions.length];
    const isFirstMetric = Math.floor(i / regions.length) % 2 === 0;
    const ind = isFirstMetric ? "可支配收入" : "猪牛羊禽肉产量（年报）";
    const grp = isFirstMetric ? "按居民所属区域分_城镇常住居民" : "按房屋销售价格类型分(2005)_商品房";
    const unit = isFirstMetric ? "元" : "元/平方米";
    const attr = isFirstMetric ? "本期值" : "平均价格";
    const val = isFirstMetric ? String(50000 + i * 10) : String(18000 + i * 5);
    const addr =
      i % 2 === 0
        ? "浙江省杭州市西湖区文三路991号星辰大厦3单元501室"
        : "浙江省杭州市上城区解放路882号钱塘公馆1幢202室";
    const cue = i % 2 === 0 ? "联系人韩墨轩（正常）" : "对接人陈景行（正常）";
    const sentence =
      i % 2 === 0
        ? "已完成常规核查，暂无异常发现。"
        : "请复核当期统计口径，防止重复累加。";
    rows.push([String(i + 1), reg, ind, grp, unit, attr, val, addr, cue, sentence].join(","));
  }
  fs.writeFileSync(csvPath, header + rows.join("\n") + "\n", "utf8");

  const ws = await createWorkspace({ sourcePath: csvPath, preferredPk: "id" });
  try {
    const autoFree = detectAutoFreeTextColumns(ws.profile);
    for (const safeEnum of ["地区名称", "指标名称", "分组项名称"]) {
      assert.equal(autoFree.has(safeEnum), false, `controlled enum '${safeEnum}' should not be free-text`);
    }
    for (const sensitiveText of ["办公地点", "跟进人信息", "简评"]) {
      assert.equal(autoFree.has(sensitiveText), true, `low-card sensitive '${sensitiveText}' must stay free-text`);
    }
  } finally {
    await ws.close();
  }

  runCli("gate", csvPath, "--mode", "offline", "--out", gateOut);
  const gate = await GateReadOnlyEngine.open({
    duckdbPath: path.join(gateOut, "verified_gate.duckdb"),
    meteringPath: path.join(dir, "meter.sqlite"),
  });
  try {
    assert.ok(!gate.meta.auto_free_text_columns?.includes("地区名称"));
    assert.ok(!gate.meta.auto_free_text_columns?.includes("指标名称"));
    assert.ok(gate.meta.auto_free_text_columns?.includes("办公地点"));

    const cnFilterRes = await gate.queryVerifiedSql(
      'SELECT "指标名称", "分组项名称", "计量单位名称", "属性", AVG(CAST("指标值" AS DOUBLE)) AS avg_v ' +
        'FROM clean_verified_view WHERE "地区名称" = \'杭州市\' ' +
        'GROUP BY "指标名称", "分组项名称", "计量单位名称", "属性" ORDER BY "指标名称"',
    );
    assert.equal(cnFilterRes.rows.length, 2);

    await assert.rejects(
      () => gate.queryVerifiedSql('SELECT COUNT(*) FROM clean_verified_view WHERE "办公地点" LIKE \'%文三路%\''),
      /free-text column/i,
    );
  } finally {
    gate.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildSciNotationWhere excludes 18-char USCC codes with E at pos 9 or pos 15-17 while preserving genuine sci notation", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE t(v TEXT)");
    const ins = db.prepare("INSERT INTO t VALUES (?)");
    for (const val of [
      "12330381E947760970",
      "12330381947760E097",
      "91330100MA27E12345",
      "1.23E+17",
      "1.5e-4",
      "1e10",
      "3.45E+08",
    ]) {
      ins.run(val);
    }
    const matched = db
      .prepare(`SELECT v FROM t WHERE ${buildSciNotationWhere("v")} ORDER BY rowid ASC`)
      .all() as Array<{ v: string }>;
    assert.deepEqual(
      matched.map((r) => r.v),
      ["1.23E+17", "1.5e-4", "1e10", "3.45E+08"],
    );
  } finally {
    db.close();
  }
});
