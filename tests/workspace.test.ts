import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { validateToolArguments } from "@mariozechner/pi-ai";
import { resolveCacheRoot } from "../src/cache.js";
import { mergeFindings } from "../src/merger.js";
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
});
