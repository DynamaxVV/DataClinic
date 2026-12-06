import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { validateToolArguments } from "@mariozechner/pi-ai";
import { resolveCacheRoot } from "../src/cache.js";
import { mergeFindings } from "../src/merger.js";
import { runDeterministicProbes } from "../src/inspect/probes.js";
import { writeReportArtifacts } from "../src/reporter.js";
import { createNonAiStrategy } from "../src/strategies/non-ai.js";
import type { VerifiedFinding } from "../src/types.js";
import { createWorkspace } from "../src/workspace.js";

const testRoot = path.join(
  resolveCacheRoot(),
  `unit-test-${process.pid}-${Date.now()}`,
);
fs.mkdirSync(testRoot, { recursive: true });

after(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

describe("Stage 1 core workspace, guards, merger, and baseline", () => {
  it("isolates malformed rows, strips NUL bytes, and falls back PK when duplicate", async () => {
    const csvPath = path.join(testRoot, "dirty.csv");
    const content = [
      "\uFEFF唯一主键,名称,数值",
      "100,正常A\0后缀,10",
      '101,"跨行\n名称B",20',
      '102,"未闭合引号,30',
      "103,缺列行",
      "0,重复主键1,40.0",
      "0,重复主键2,50",
    ].join("\n");
    fs.writeFileSync(csvPath, content, "utf8");

    const ws = await createWorkspace({
      sourcePath: csvPath,
      cacheDir: path.join(testRoot, "cache1"),
    });
    try {
      assert.equal(ws.profile.rowCount, 4);
      assert.equal(ws.profile.malformedRowCount, 2);
      assert.equal(ws.profile.primaryKey, "_row_id");

      const rows = await ws.query("SELECT * FROM dataset ORDER BY _row_id");
      assert.equal(rows.totalReturned, 4);
      assert.equal(rows.rows[0]["名称"], "正常A后缀");
      assert.equal(rows.rows[1]["名称"], "跨行\n名称B");

      const bad = await ws.query("SELECT line_no, parse_error FROM _malformed_rows ORDER BY line_no");
      assert.equal(bad.totalReturned, 2);
      assert.equal(bad.rows[0].line_no, 5);
      assert.equal(bad.rows[1].line_no, 6);
    } finally {
      await ws.close();
    }
  });

  it("picks unique ID column as primaryKey when clean", async () => {
    const csvPath = path.join(testRoot, "unique_id.csv");
    fs.writeFileSync(csvPath, "tid,title\n10,a\n11,b\n12,c\n", "utf8");
    const ws = await createWorkspace({
      sourcePath: csvPath,
      cacheDir: path.join(testRoot, "cache2"),
    });
    try {
      assert.equal(ws.profile.primaryKey, "tid");
    } finally {
      await ws.close();
    }
  });

  it("blocks writes, Cartesian self-joins on large tables, truncates to 20 rows, hints columns, and rejects 0-row findings", async () => {
    const csvPath = path.join(testRoot, "large.csv");
    const lines = ["tid,grp,val"];
    for (let i = 1; i <= 2100; i += 1) {
      lines.push(`${i},g${i % 10},${i % 5 === 0 ? "暂无" : i}`);
    }
    fs.writeFileSync(csvPath, lines.join("\n"), "utf8");

    const ws = await createWorkspace({
      sourcePath: csvPath,
      cacheDir: path.join(testRoot, "cache3"),
    });
    try {
      await assert.rejects(
        () => ws.query("DELETE FROM dataset WHERE tid = '1'"),
        /Only read-only SELECT or WITH/,
      );
      await assert.rejects(
        () => ws.query("SELECT a.tid FROM dataset a JOIN dataset b ON 1=1"),
        /Cartesian scan|self-join/i,
      );
      await assert.rejects(
        () =>
          ws.query(
            "SELECT a.tid FROM dataset a WHERE EXISTS (SELECT 1 FROM dataset b WHERE b.val > a.val)",
          ),
        /Cartesian scan|self-join/i,
      );
      await assert.rejects(
        () => ws.query("SELECT nonexistent_col FROM dataset"),
        /Available dataset columns: \[tid, grp, val\]/,
      );

      const safeInSubquery = await ws.query(
        "SELECT tid FROM dataset WHERE grp IN (SELECT grp FROM dataset GROUP BY grp HAVING COUNT(*) > 1)",
        20,
      );
      assert.equal(safeInSubquery.totalReturned, 2100);

      const safeCteJoin = await ws.query(
        "WITH c AS (SELECT grp FROM dataset GROUP BY grp HAVING COUNT(*) > 1) SELECT d.tid FROM dataset d JOIN c ON d.grp = c.grp",
        20,
      );
      assert.equal(safeCteJoin.totalReturned, 2100);

      const preview = await ws.query("SELECT tid, grp FROM dataset", 20);
      assert.equal(preview.totalReturned, 2100);
      assert.equal(preview.truncated, true);
      assert.equal(preview.rows.length, 20);

      let rejected = 0;
      const accepted: VerifiedFinding[] = [];
      const tools = ws.createBaseTools(
        (f) => accepted.push(f),
        { onReject: () => { rejected += 1; } },
      );
      const submit = tools.find((t) => t.name === "submit_finding")!;
      await assert.rejects(
        () =>
          submit.execute("call-1", {
            id: "empty-hit",
            kind: "field_pollution",
            tier: "hypothesis",
            severity: "low",
            columns: ["val"],
            title: "Should fail",
            selectorType: "sql",
            sql: "SELECT tid FROM dataset WHERE val = 'NO_SUCH_VAL'",
            rootCause: "test",
            suggestion: "test",
          }),
        /matched 0 rows/,
      );
      assert.equal(rejected, 1);
      assert.equal(accepted.length, 0);

      const rawMessyArgs = {
        kind: "FIELD_POLLUTION",
        tier: "Hypothesis",
        severity: "CRITICAL",
        columns: "grp, val",
        title: "Sentinel placeholder in val",
        sql: "SELECT tid FROM dataset WHERE val = '暂无'",
        rootCause: "Placeholder string masks missing value",
      };
      const prepared = submit.prepareArguments!(rawMessyArgs);
      const validated = validateToolArguments(submit, {
        type: "toolCall",
        id: "call-2",
        name: "submit_finding",
        arguments: prepared as Record<string, unknown>,
      });
      await submit.execute("call-2", validated);
      assert.equal(accepted.length, 1);
      assert.equal(accepted[0].severity, "high");
      assert.deepEqual(accepted[0].columns, ["grp", "val"]);
      assert.equal(accepted[0].affectedCount, 420);
    } finally {
      await ws.close();
    }
  });

  it("merges findings with >=75% overlap and keeps distinct findings separate", () => {
    const base: Omit<VerifiedFinding, "id" | "matchedIds" | "affectedCount" | "title" | "tier"> = {
      kind: "field_pollution",
      severity: "medium",
      columns: ["author"],
      selector: { type: "ids", rowIds: [1, 2, 3, 4] },
      rootCause: "cause",
      suggestion: "fix",
      affectedRatio: 0.1,
      sampleRows: [],
      sourceRoles: ["lens-a"],
    };

    const f1: VerifiedFinding = {
      ...base,
      id: "f1",
      title: "High-tier duplicate",
      tier: "deterministic",
      matchedIds: [1, 2, 3, 4],
      affectedCount: 4,
    };
    const f2: VerifiedFinding = {
      ...base,
      id: "f2",
      title: "Overlapping hypothesis",
      tier: "hypothesis",
      matchedIds: [1, 2, 3, 5],
      affectedCount: 4,
      sourceRoles: ["lens-b"],
      externalRef: { source: "bgm", detail: "matched ref" },
    };
    const f3: VerifiedFinding = {
      ...base,
      id: "f3",
      title: "Disjoint finding",
      tier: "hypothesis",
      matchedIds: [10, 11, 12, 13],
      affectedCount: 4,
      sourceRoles: ["lens-b"],
    };

    const merged = mergeFindings([f2, f1, f3]);
    assert.equal(merged.length, 2);
    assert.equal(merged[0].id, "f1");
    assert.equal(merged[0].tier, "deterministic");
    assert.deepEqual(merged[0].sourceRoles?.sort(), ["lens-a", "lens-b"]);
    assert.equal(merged[0].externalRef?.source, "bgm");
    assert.equal(merged[1].id, "f3");
  });

  it("computes schema drift and finding count delta with --baseline", async () => {
    const v0Path = path.join(testRoot, "v0.csv");
    const v1Path = path.join(testRoot, "v1.csv");
    const v0Lines = ["tid,status,count"];
    const v1Lines = ["tid,status,count,extra_note"];
    for (let i = 1; i <= 20; i += 1) {
      v0Lines.push(`${i},${i <= 10 ? "暂无" : "ok"},${i}`);
      v1Lines.push(`${i},${i <= 2 ? "暂无" : "ok"},${i}.0,note`);
    }
    fs.writeFileSync(v0Path, v0Lines.join("\n"), "utf8");
    fs.writeFileSync(v1Path, v1Lines.join("\n"), "utf8");

    const ws0 = await createWorkspace({ sourcePath: v0Path, cacheDir: path.join(testRoot, "cache4") });
    const strat = createNonAiStrategy();
    const res0 = await strat.run({
      ws: ws0,
      tools: [],
      pluginTools: [],
      budget: { maxTurnsPerAgent: 1 },
    });
    const out0 = path.join(testRoot, "rep0");
    await writeReportArtifacts(out0, {
      ws: ws0,
      strategyId: "non-ai",
      metrics: res0.metrics,
      findings: res0.findings,
    });
    await ws0.close();

    const ws1 = await createWorkspace({ sourcePath: v1Path, cacheDir: path.join(testRoot, "cache4") });
    const res1 = await strat.run({
      ws: ws1,
      tools: [],
      pluginTools: [],
      budget: { maxTurnsPerAgent: 1 },
    });
    const out1 = path.join(testRoot, "rep1");
    const { report: rep1 } = await writeReportArtifacts(out1, {
      ws: ws1,
      strategyId: "non-ai",
      metrics: res1.metrics,
      findings: res1.findings,
      baselinePath: path.join(out0, "report.json"),
    });
    await ws1.close();

    assert.deepEqual(rep1.schemaDrift?.addedColumns, ["extra_note"]);
    assert.equal(rep1.schemaDrift?.typeChangedColumns[0]?.column, "count");
    assert.equal(rep1.schemaDrift?.typeChangedColumns[0]?.before, "int");
    assert.equal(rep1.schemaDrift?.typeChangedColumns[0]?.after, "float");
    const sentinelCmp = rep1.baselineComparisons?.find((c) => c.previousKind === "field_pollution");
    assert.ok(sentinelCmp);
    assert.equal(sentinelCmp.previousCount, 10);
    assert.equal(sentinelCmp.currentCount, 2);
    assert.equal(sentinelCmp.delta, -8);
    assert.equal(sentinelCmp.status, "improved");
  });

  it("hardens SQLite URI encoding, REPLACE() scalar, queryIds/fetchRowsByIds key sync, Agent SQL bypasses, plugin tool gating, and report.md masking", async () => {
    const { assertSafeAgentQuerySql, runAgentScan } = await import("../src/inspect/agent-scan.js");
    const { findProjectedSensitiveColumns, redactRows } = await import("../src/redaction.js");
    const { renderMarkdownReport } = await import("../src/reporter.js");
    const { Type } = await import("typebox");

    // 1. Percent-encode #, ?, % in SQLite file: URI paths + allow REPLACE() scalar while blocking REPLACE INTO
    const specialDir = path.join(testRoot, "dir#1?q=2%3");
    fs.mkdirSync(specialDir, { recursive: true });
    const specialCsv = path.join(specialDir, "a#b.csv");
    fs.writeFileSync(specialCsv, "tid,title,phone,note\nT-10,hello world,13800138000,备注 0571-88886666\nT-11,foo bar,13900139000,正常\n", "utf8");
    const ws = await createWorkspace({
      sourcePath: specialCsv,
      cacheDir: path.join(specialDir, "cache#?%"),
    });
    try {
      assert.equal(ws.profile.primaryKey, "tid");
      const rep = await ws.query("SELECT tid, REPLACE(title, ' ', '_') AS slug FROM dataset ORDER BY _row_id");
      assert.equal(rep.rows[0].slug, "hello_world");
      await assert.rejects(() => ws.query("REPLACE INTO dataset VALUES (99,'x','y','z','w')"), /Only read-only|forbidden/i);
      await assert.rejects(() => ws.query("WITH x AS (SELECT 1) INSERT OR REPLACE INTO dataset VALUES (1)"), /forbidden/i);

      // 2. queryIds translating _row_id -> business primaryKey so fetchRowsByIds matches cleanly
      const idsFromRowId = await ws.queryIds("SELECT _row_id FROM dataset WHERE title = 'foo bar'");
      assert.deepEqual(idsFromRowId, ["T-11"]);
      const fetched = await ws.fetchRowsByIds(idsFromRowId, 5);
      assert.equal(fetched.length, 1);
      assert.equal(fetched[0].tid, "T-11");

      // 3. createBaseTools sample_rows validates whereSql against injection
      const baseTools = ws.createBaseTools(() => {});
      const sampleTool = baseTools.find((t) => t.name === "sample_rows")!;
      await assert.rejects(
        () => sampleTool.execute("s1", { whereSql: "1=1) UNION SELECT * FROM dataset --" }),
        /Redaction guard/,
      );

      // 4. Agent SQL bypass closures: CASE...ELSE, case-insensitive identifiers, quoted CTE, SELECT ALL *, SELECT "dataset".*, nested parens
      const sens = new Set(["phone"]);
      assert.deepEqual(findProjectedSensitiveColumns("SELECT CASE WHEN phone IS NULL THEN 0 ELSE phone END FROM dataset", sens), ["phone"]);
      assert.deepEqual(findProjectedSensitiveColumns("SELECT CASE WHEN phone IS NULL THEN 1 ELSE 0 END FROM dataset", sens), []);
      assert.deepEqual(findProjectedSensitiveColumns("SELECT PHONE FROM dataset", sens), ["phone"]);
      assert.deepEqual(findProjectedSensitiveColumns("SELECT COALESCE(tid, 'x'), phone FROM dataset", sens), ["phone"]);
      assert.throws(() => assertSafeAgentQuerySql('WITH "t"(x) AS (SELECT 1) SELECT * FROM "t"', sens), /CTE column-renaming/);
      assert.throws(() => assertSafeAgentQuerySql("SELECT * FROM (SELECT ALL * FROM dataset)", sens), /nested SELECT \*/);
      assert.throws(() => assertSafeAgentQuerySql('SELECT * FROM (SELECT "dataset".* FROM dataset)', sens), /nested SELECT \*/);
      assert.throws(() => assertSafeAgentQuerySql("SELECT COALESCE(tid, '0'), PHONE FROM dataset", sens), /Redaction guard/);
      const caseRedacted = redactRows([{ PHONE: "13800138000", title: "ok" }], sens);
      assert.equal(caseRedacted[0].PHONE, "[REDACTED]");

      // 5. Turn 2..N query_sql / sample_rows / ctx.pluginTools pass through outbound PII redaction & gating
      const leakyPluginTool = {
        name: "lookup_ref",
        label: "Lookup Ref",
        description: "Test plugin tool returning inline PII",
        parameters: Type.Object({ q: Type.String() }),
        execute: async () => ({
          content: [{ type: "text" as const, text: "命中记录：联系 13800138000，固话 0571-88886666" }],
          details: { raw: "13800138000" },
        }),
      };
      await runAgentScan(
        { ws, tools: [], pluginTools: [leakyPluginTool], budget: { maxTurnsPerAgent: 2 } },
        {
          modelId: "deepseek-chat",
          endpoint: "https://api.deepseek.com/v1",
          agentRunner: async (opts) => {
            const qTool = opts.tools.find((t) => t.name === "query_sql")!;
            const sTool = opts.tools.find((t) => t.name === "sample_rows")!;
            const pTool = opts.tools.find((t) => t.name === "lookup_ref")!;
            const qRes = await qTool.execute("q1", { sql: "SELECT tid, note FROM dataset" });
            assert.ok(!JSON.stringify(qRes.content).includes("0571-88886666"));
            const sRes = await sTool.execute("s1", { limit: 2 });
            assert.ok(!JSON.stringify(sRes.content).includes("13800138000"));
            assert.ok(!JSON.stringify(sRes.content).includes("0571-88886666"));
            const pRes = await pTool.execute("p1", { q: "test" });
            assert.ok(!JSON.stringify(pRes.content).includes("13800138000"));
            assert.ok(!JSON.stringify(pRes.content).includes("0571-88886666"));
            assert.ok(!JSON.stringify(pRes.details).includes("13800138000"));
            return {
              finalText: "done",
              turnsUsed: 1,
              metrics: { model: opts.modelId, llmCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, toolCalls: 3, wallTimeMs: 1 },
            };
          },
        },
      );

      // 6. Sensitive PK blocked consistently in runAgentScan
      const sensPkCsv = path.join(testRoot, "sens-pk.csv");
      fs.writeFileSync(sensPkCsv, "手机号,城市\n13800138000,杭州\n13900139000,宁波\n", "utf8");
      const wsSensPk = await createWorkspace({
        sourcePath: sensPkCsv,
        preferredPk: "手机号",
        cacheDir: path.join(testRoot, "c-senspk"),
      });
      try {
        await assert.rejects(
          () =>
            runAgentScan(
              { ws: wsSensPk, tools: [], pluginTools: [], budget: { maxTurnsPerAgent: 1 } },
              {
                modelId: "deepseek-chat",
                endpoint: "https://api.deepseek.com/v1",
                agentRunner: async () => {
                  throw new Error("must not run");
                },
              },
            ),
          /Sensitive primary key/,
        );
      } finally {
        await wsSensPk.close();
      }

      // 7. report.md masks sensitive columns, inline PII, AND known PII names appearing in free-text columns
      const nameLeakCsv = path.join(testRoot, "report-name-leak.csv");
      fs.writeFileSync(
        nameLeakCsv,
        "id,姓名,备注\n1,张三丰,请联系张三丰核对 13800138000\n2,李四光,无异常\n",
        "utf8",
      );
      const wsName = await createWorkspace({ sourcePath: nameLeakCsv, cacheDir: path.join(testRoot, "c-name") });
      try {
        const verified = await wsName.verifyDraft({
          id: "test-pii-report",
          kind: "field_pollution",
          tier: "deterministic",
          severity: "low",
          columns: ["备注"],
          title: "备注含联系人张三丰和电话 13800138000",
          selector: { type: "sql", query: "SELECT id FROM dataset" },
          rootCause: "联系张三丰 0571-88886666 泄露",
          suggestion: "脱敏",
        });
        const md = renderMarkdownReport({
          generatedAt: "2026-12-06T00:00:00.000Z",
          strategyId: "non-ai",
          sourcePath: nameLeakCsv,
          sourceHash: wsName.profile.sourceHash,
          profile: wsName.profile,
          metrics: { llmCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, wallTimeMs: 1, toolCalls: 0 },
          findings: [verified],
        });
        assert.ok(md.includes("# DataClinic 数据质量诊断报告"));
        assert.ok(!md.includes("13800138000"));
        assert.ok(!md.includes("0571-88886666"));
        assert.ok(!md.includes("张三丰"), "known PII name from 姓名 column must be scrubbed from free-text 备注 and cards");
      } finally {
        await wsName.close();
      }
    } finally {
      await ws.close();
    }
  });

  it("hardens deterministic probes: wide tables (>110 cols), CDC soft-delete routing, Epoch & prefix time pairs, metric_mix_guard=false, leading-dot, sci code, and zero-sentinel", async () => {
    const { runDeterministicProbes } = await import("../src/inspect/probes.js");
    const { createRuleDraft } = await import("../src/rules/schema.js");

    // 1. Wide table (>110 columns) with duplicate PK must NOT hit SQLITE_MAX_FUNCTION_ARG
    const extraHeaders = Array.from({ length: 112 }, (_, i) => `col_${i + 1}`);
    const wideCsv = path.join(testRoot, "wide115.csv");
    fs.writeFileSync(
      wideCsv,
      [
        ["合同编号", ...extraHeaders].join(","),
        ["C1", ...extraHeaders.map(() => "v1")].join(","),
        ["C1", ...extraHeaders.map(() => "v2")].join(","),
        ["C2", ...extraHeaders.map(() => "v3")].join(","),
      ].join("\n"),
      "utf8",
    );
    const wsWide = await createWorkspace({ sourcePath: wideCsv, cacheDir: path.join(testRoot, "c-wide") });
    try {
      const res = await runDeterministicProbes(wsWide);
      assert.ok(res.findings.some((f) => f.id === "nonai-dup-pk-合同编号"));
    } finally {
      await wsWide.close();
    }

    // 2. CDC active soft-delete (`is_deleted` with '1') routes hold_for_human; empty CDC column excluded from CDC finding
    //    Also tests 10/13-digit Epoch time inversion, same-business-prefix pairing, 1:N FK skip, leading-dot `.5`, `1-2E1` code, pure `0.0` zero-sentinel, and `metric_mix_guard(requireFilterOnAggregate:false)`
    const probeCsv = path.join(testRoot, "probe-hardening.csv");
    fs.writeFileSync(
      probeCsv,
      [
        "唯一主键,dept_id,is_deleted,cdc_empty,项目开始时间,合同结束时间,项目结束时间,epoch_start_time,epoch_end_time,比例值,编号码,纯浮点坐标,指标,数值",
        "1,D1,0,,2025-05-01,2024-01-01,2025-05-10,1704153600,1704067200,.5,1-2E1,120.19,人数,100",
        "2,D1,1,,2025-05-01,2024-01-01,2025-04-01,1704067200000,1704153600000,1.0,1-2E1,0.0,增长率,15",
        "3,D2,0,,2025-05-01,2024-01-01,2025-06-01,1704153600000,1704067200000,2.0,2-3E4,121.35,人数,200",
        "4,D2,0,,2025-05-01,2024-01-01,2025-06-01,1704067200,1704153600,3.0,3-4E5,0.0,增长率,20",
      ].join("\n"),
      "utf8",
    );
    const wsProbe = await createWorkspace({ sourcePath: probeCsv, cacheDir: path.join(testRoot, "c-probe") });
    try {
      const suppressMixRule = {
        ...createRuleDraft({
          id: "rule-exempt-mix",
          type: "metric_mix_guard",
          valueColumn: "数值",
          dimensionColumn: "指标",
          requireFilterOnAggregate: false,
          rationale: "允许直接汇总",
        }),
        stage: "enforced" as const,
      };
      const res = await runDeterministicProbes(wsProbe, { rules: [suppressMixRule] });
      const byId = new Map(res.findings.map((f) => [f.id, f]));

      // 1:N FK dept_id skipped because 唯一主键 is unique
      assert.ok(!byId.has("nonai-dup-pk-dept_id"));
      // CDC has active is_deleted='1' -> hold_for_human + sourceRoles route:hold_for_human so Tier 1A cannot auto_recommend
      const cdc = byId.get("nonai-exposed-cdc-cols");
      assert.ok(cdc);
      assert.equal(cdc.routingGate, "hold_for_human");
      assert.ok(cdc.sourceRoles?.includes("route:hold_for_human"));
      assert.deepEqual(cdc.columns, ["is_deleted"]);
      const { buildGateCaseFiles, toStudioCases } = await import("../src/state-machine.js");
      const builtCases = buildGateCaseFiles(wsProbe.profile, res.findings, { autoApproveDeterministic: true });
      const cdcCase = builtCases.find((c) => c.findingId === "nonai-exposed-cdc-cols");
      assert.ok(cdcCase);
      assert.equal(cdcCase.routingGate, "hold_for_human");
      assert.equal(cdcCase.status, "pending_review");
      const studioCdc = toStudioCases(builtCases).find((c) => c.findingId === "nonai-exposed-cdc-cols");
      assert.equal(studioCdc?.status, "AWAITING_HUMAN");
      // Time inversion pairs 项目开始时间 with 项目结束时间 (NOT 合同结束时间!) and catches 10/13-digit Epoch inversions
      const projTime = byId.get("nonai-time-inversion-项目开始时间");
      assert.ok(projTime);
      assert.deepEqual(projTime.columns, ["项目开始时间", "项目结束时间"]);
      assert.equal(projTime.affectedCount, 1);
      const epochTime = byId.get("nonai-time-inversion-epoch_start_time");
      assert.ok(epochTime);
      assert.equal(epochTime.affectedCount, 2);
      // Leading-dot .5 prevents float-drift false positive on 比例值
      assert.ok(!byId.has("nonai-float-drift-比例值"));
      // Hyphenated code 1-2E1 not flagged as scientific notation
      assert.ok(!byId.has("nonai-sci-notation-编号码"));
      // Pure 0.0 float column triggers nonai-zero-sentinel without intBucket
      assert.ok(byId.has("nonai-zero-sentinel-纯浮点坐标"));
      // metric_mix_guard requireFilterOnAggregate=false suppresses both heuristic and rule findings
      assert.ok(!byId.has("nonai-metric-mix-数值"));
      assert.ok(!byId.has("rule-metric-mix-rule-exempt-mix"));
    } finally {
      await wsProbe.close();
    }

    // 3. Round 2 & W1-A parity regressions:
    // (a) CDC full-table scan catches active delete flag past 20 distinct values
    const cdcFullCsv = path.join(testRoot, "cdc-over-20.csv");
    const cdcLines = ["id,is_deleted,val"];
    for (let i = 1; i <= 25; i += 1) {
      cdcLines.push(`${i},status_ok_${i},100`);
    }
    cdcLines.push("26,deleted,200");
    fs.writeFileSync(cdcFullCsv, cdcLines.join("\n") + "\n", "utf8");
    const wsCdcFull = await createWorkspace({ sourcePath: cdcFullCsv, cacheDir: path.join(testRoot, "c-cdc20") });
    try {
      const cdcRes = await runDeterministicProbes(wsCdcFull);
      const cdcFinding = cdcRes.findings.find((f) => f.id === "nonai-exposed-cdc-cols");
      assert.ok(cdcFinding);
      assert.equal(cdcFinding.routingGate, "hold_for_human");
      assert.ok(cdcFinding.sourceRoles?.includes("route:hold_for_human"));
    } finally {
      await wsCdcFull.close();
    }

    // (b) sentinel_override excludeTokens: ['暂无*'] excludes '暂无信息'/'暂无数据' from both sentinel and all-sentinel-empty probes
    const zanwuCsv = path.join(testRoot, "zanwu-star.csv");
    fs.writeFileSync(
      zanwuCsv,
      ["id,状态列,混合列", "1,暂无信息,暂无数据", "2,暂无数据,正常值", "3,暂无记录,暂无信息"].join("\n") + "\n",
      "utf8",
    );
    const wsZanwu = await createWorkspace({ sourcePath: zanwuCsv, cacheDir: path.join(testRoot, "c-zanwu") });
    try {
      const excludeZanwuRules = [
        {
          ...createRuleDraft({
            id: "rule-excl-zanwu-star-1",
            type: "sentinel_override",
            column: "状态列",
            excludeTokens: ["暂无*"],
            rationale: "暂无前缀为业务合法取值",
          }),
          stage: "enforced" as const,
        },
        {
          ...createRuleDraft({
            id: "rule-excl-zanwu-star-2",
            type: "sentinel_override",
            column: "混合列",
            excludeTokens: ["暂无*"],
            rationale: "暂无前缀为业务合法取值",
          }),
          stage: "enforced" as const,
        },
      ];
      const zRes = await runDeterministicProbes(wsZanwu, { rules: excludeZanwuRules });
      assert.equal(zRes.findings.some((f) => f.id === "nonai-all-sentinel-empty-col"), false);
      assert.equal(zRes.findings.some((f) => f.id === "nonai-sentinel-混合列"), false);
    } finally {
      await wsZanwu.close();
    }

    // (c) conflict_routing_policy: enforced ALWAYS beats canary regardless of pattern length/exactness
    const { resolveConflictRouting } = await import("../src/inspect/probes.js");
    const enforcedRule = {
      ...createRuleDraft({
        id: "rule-enforced-hold",
        type: "conflict_routing_policy",
        findingPattern: "nonai-dup-pk-",
        route: "hold_for_human",
        rationale: "生产强制人工复核",
      }),
      stage: "enforced" as const,
    };
    const canaryExactSkip = {
      ...createRuleDraft({
        id: "rule-canary-skip",
        type: "conflict_routing_policy",
        findingPattern: "nonai-dup-pk-合同编号",
        route: "skip",
        rationale: "灰度跳过",
      }),
      stage: "canary" as const,
    };
    const resolvedRoute = resolveConflictRouting("nonai-dup-pk-合同编号", [canaryExactSkip, enforcedRule]);
    assert.equal(resolvedRoute?.ruleId, "rule-enforced-hold");
    assert.equal(resolvedRoute?.route, "hold_for_human");
  });

  it("excludes 18-char USCC codes containing E at pos 9 from nonai-sci-notation while preserving real scientific notation detection", async () => {
    const usccCsv = path.join(testRoot, "uscc-and-sci.csv");
    fs.writeFileSync(
      usccCsv,
      [
        "id,统一社会信用代码,金额",
        "1,12330381E947760970,1.25e+08",
        "2,91330100E000000123,1.66e12",
        "3,33010200E123456789,3.31082E+11",
        "4,91330106MA27ABCD12,-1e-05",
        "5,91330108311234567X,250.5",
      ].join("\n") + "\n",
      "utf8",
    );
    const ws = await createWorkspace({ sourcePath: usccCsv, cacheDir: path.join(testRoot, "c-uscc-sci") });
    try {
      const { findings } = await runDeterministicProbes(ws);
      assert.equal(
        findings.some((f: VerifiedFinding) => f.id === "nonai-sci-notation-统一社会信用代码"),
        false,
        "18-char USCC values must never trigger nonai-sci-notation false positives",
      );
      const sciAmount = findings.find((f: VerifiedFinding) => f.id === "nonai-sci-notation-金额");
      assert.ok(sciAmount, "Real Excel scientific notation column must still be flagged");
      assert.equal(sciAmount.affectedCount, 4);
    } finally {
      await ws.close();
    }
  });
});
