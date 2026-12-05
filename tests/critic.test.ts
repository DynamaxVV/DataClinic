import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { resolveCacheRoot } from "../src/cache.js";
import { applyCriticVerdict, buildTimeoutOutcome } from "../src/strategies/with-critic.js";
import type { VerifiedFinding } from "../src/types.js";
import { createWorkspace } from "../src/workspace.js";

const testRoot = path.join(
  resolveCacheRoot(),
  `critic-test-${process.pid}-${Date.now()}`,
);
fs.mkdirSync(testRoot, { recursive: true });

after(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

describe("Critic 4-state verdict enforcement", () => {
  it("enforces evidence gates for PASS, NARROW, DOWNGRADE, and REJECT", async () => {
    const csvPath = path.join(testRoot, "sample.csv");
    fs.writeFileSync(
      csvPath,
      [
        "tid,title,authors",
        "1,Anthology A,Alice",
        "2,Anthology A,Bob",
        "3,Bad Bucket,Alice",
        "4,Bad Bucket,Charlie",
        "5,Bad Bucket,Dana",
      ].join("\n"),
      "utf8",
    );

    const ws = await createWorkspace({
      sourcePath: csvPath,
      cacheDir: path.join(testRoot, "cache"),
    });

    try {
      const finding = await ws.verifyDraft({
        id: "multi-author",
        kind: "entity_topology",
        tier: "reference_backed",
        severity: "high",
        columns: ["title", "authors"],
        title: "Multiple authors under same title",
        selector: {
          type: "sql",
          query:
            "SELECT tid FROM dataset WHERE title IN (SELECT title FROM dataset GROUP BY title HAVING COUNT(DISTINCT authors) >= 2)",
        },
        rootCause: "Mixed authors under one title",
        suggestion: "Split by author",
      });
      assert.equal(finding.affectedCount, 5);

      // PASS
      const passRes = await applyCriticVerdict(ws, finding, {
        action: "PASS",
        reason: "Verified all rows",
      });
      assert.equal(passRes.status, "kept");
      assert.equal(passRes.finding?.criticAction, "PASS");
      assert.equal(passRes.finding?.affectedCount, 5);

      // NARROW fails if row count does not strictly shrink or is 0
      await assert.rejects(
        () =>
          applyCriticVerdict(ws, finding, {
            action: "NARROW",
            reason: "Did not narrow",
            narrowedSql: "SELECT tid FROM dataset",
          }),
        /strictly reduce/,
      );
      await assert.rejects(
        () =>
          applyCriticVerdict(ws, finding, {
            action: "NARROW",
            reason: "Zero rows",
            narrowedSql: "SELECT tid FROM dataset WHERE tid = '999'",
          }),
        /matched 0 rows/,
      );

      // NARROW succeeds when legitimately excluding Anthology A
      const narrowRes = await applyCriticVerdict(ws, finding, {
        action: "NARROW",
        reason: "Excluded official Anthology A",
        narrowedSql:
          "SELECT tid FROM dataset WHERE title <> 'Anthology A' AND title IN (SELECT title FROM dataset GROUP BY title HAVING COUNT(DISTINCT authors) >= 2)",
      });
      assert.equal(narrowRes.status, "kept");
      assert.equal(narrowRes.finding?.criticAction, "NARROW");
      assert.equal(narrowRes.finding?.affectedCount, 3);

      // DOWNGRADE rejects fabricated counterExample IDs not in matchedIds
      await assert.rejects(
        () =>
          applyCriticVerdict(ws, finding, {
            action: "DOWNGRADE",
            reason: "Fake ID",
            counterExamples: ["999"],
          }),
        /valid counterExample/,
      );

      // DOWNGRADE succeeds with real ID in matchedIds
      const downRes = await applyCriticVerdict(ws, finding, {
        action: "DOWNGRADE",
        reason: "Anthology A is legitimate collection",
        counterExamples: ["1"],
      });
      assert.equal(downRes.status, "kept");
      assert.equal(downRes.finding?.tier, "hypothesis");
      assert.equal(downRes.finding?.criticAction, "DOWNGRADE");
      assert.equal(downRes.finding?.counterExampleRows?.length, 1);

      // REJECT requires >=2 real counterExamples inside matchedIds
      await assert.rejects(
        () =>
          applyCriticVerdict(ws, finding, {
            action: "REJECT",
            reason: "Only one example",
            counterExamples: ["1"],
          }),
        /at least 2 valid counterExample/,
      );

      const rejRes = await applyCriticVerdict(ws, finding, {
        action: "REJECT",
        reason: "Anthology rows prove false positive",
        counterExamples: ["1", "2"],
      });
      assert.equal(rejRes.status, "rejected");
    } finally {
      await ws.close();
    }
  });

  it("marks timeout verdicts as UNVERIFIED instead of silently passing", () => {
    const sampleFinding: VerifiedFinding = {
      id: "timeout-sample",
      kind: "entity_topology",
      tier: "hypothesis",
      severity: "medium",
      columns: ["title"],
      title: "Sample finding",
      selector: { type: "ids", rowIds: ["1"] },
      rootCause: "Test",
      suggestion: "Test",
      affectedCount: 1,
      affectedRatio: 0.2,
      matchedIds: ["1"],
      sampleRows: [{ tid: "1", title: "A" }],
    };

    const timedOut = buildTimeoutOutcome(sampleFinding);
    assert.equal(timedOut.status, "kept");
    assert.equal(timedOut.finding?.criticAction, "UNVERIFIED");
    assert.notEqual(timedOut.finding?.criticAction, "PASS");
  });
});
