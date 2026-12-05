import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { resolveCacheRoot } from "../src/cache.js";
import { isQuotaExhaustedError } from "../src/llm.js";
import {
  buildBenchDetailPayload,
  buildRunDetailPayload,
  exportCompactReportSqlite,
  parseStructuredRootCause,
} from "../src/ui-data.js";

const testRoot = path.join(
  resolveCacheRoot(),
  `ui-data-test-${process.pid}-${Date.now()}`,
);
fs.mkdirSync(testRoot, { recursive: true });

after(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

describe("Quota pause detection and UI data builder", () => {
  it("distinguishes quota exhaustion from transient gateway timeouts", () => {
    assert.equal(isQuotaExhaustedError("502 Resource has been exhausted"), true);
    assert.equal(isQuotaExhaustedError("Error: insufficient_quota on tier"), true);
    assert.equal(isQuotaExhaustedError("请求失败：额度耗尽，请充值"), true);

    assert.equal(isQuotaExhaustedError("503 Service Unavailable timeout"), false);
    assert.equal(isQuotaExhaustedError("fetch failed: ECONNRESET"), false);
    assert.equal(isQuotaExhaustedError(undefined), false);
  });

  it("parses merged perspective lines with nested parentheses cleanly", () => {
    const raw = [
      "主结论第一行。",
      "补充关联视角（高德坐标列混入被截断的值（列错位污染））：详细说明 A（括号内注释）。",
      "补充关联视角（同一车场（989632）泊位总数矛盾）：临停+月租+访客=260 大于 240。",
    ].join("\n");

    const parsed = parseStructuredRootCause(raw);
    assert.equal(parsed.summary, "主结论第一行。");
    assert.equal(parsed.mergedAngles.length, 2);
    assert.equal(
      parsed.mergedAngles[0].title,
      "高德坐标列混入被截断的值（列错位污染）",
    );
    assert.equal(
      parsed.mergedAngles[0].detail,
      "详细说明 A（括号内注释）。",
    );
    assert.equal(
      parsed.mergedAngles[1].title,
      "同一车场（989632）泊位总数矛盾",
    );
  });

  it("builds enriched parking-lot and yamibo-full payloads with deduplicated counts and spotlights", () => {
    const parking = buildRunDetailPayload("parking-lot");
    assert.equal(parking.summary.rowCount, 2479);
    assert.equal(parking.summary.affectedRowUnionCount, 2479);
    const coordFinding = parking.findings.find(
      (f) => f.id === "entity-coord-crossrow-conflict",
    );
    assert.ok(coordFinding);
    assert.ok(
      coordFinding.spotlights.some((s) => s.type === "entity_conflict" && s.diffColumns.length > 0),
    );
    const openTimeFinding = parking.findings.find(
      (f) => f.id === "open-time-format-drift-units",
    );
    assert.ok(openTimeFinding);
    assert.ok(
      openTimeFinding.spotlights.some((s) => s.type === "value_distribution"),
    );

    const yamibo = buildRunDetailPayload("yamibo-full");
    assert.equal(yamibo.summary.rowCount, 53762);
    const rawSum = yamibo.findings.reduce((s, f) => s + f.affectedCount, 0);
    assert.ok(yamibo.summary.affectedRowUnionCount > 0);
    assert.ok(yamibo.summary.affectedRowUnionCount < rawSum);

    const allSpotlightTypes = new Set(
      yamibo.findings.flatMap((f) => f.spotlights.map((s) => s.type)),
    );
    assert.ok(allSpotlightTypes.has("split_group"));
    assert.ok(allSpotlightTypes.has("mixed_bucket"));
    assert.ok(allSpotlightTypes.has("value_distribution"));
  });

  it("exports compact read-only SQLite bundle where finding_hits joins dataset accurately", () => {
    const buf = exportCompactReportSqlite("parking-lot");
    const sqliteOut = path.join(testRoot, "parking-compact.sqlite");
    fs.writeFileSync(sqliteOut, buf);

    const db = new DatabaseSync(sqliteOut, { open: true, readOnly: true });
    try {
      const cols = db.prepare("PRAGMA table_info(dataset)").all() as { name: string }[];
      assert.ok(cols.some((c) => c.name === "_row_id"));
      assert.ok(cols.some((c) => c.name === "停车场编号"));

      const coordRows = db
        .prepare(
          `SELECT d._row_id, d."停车场编号" AS pid
           FROM finding_hits h
           JOIN dataset d ON d.rowid = h.dataset_rowid
           WHERE h.finding_id = 'entity-coord-crossrow-conflict'
           ORDER BY h.row_ord`,
        )
        .all() as { _row_id: number; pid: string }[];
      assert.equal(coordRows.length, 26);
      assert.ok(coordRows.some((r) => r.pid === "989644"));
    } finally {
      db.close();
    }
  });

  it("hydrates yamibo-bench gold items and strategy report links", () => {
    const bench = buildBenchDetailPayload("yamibo-bench");
    assert.equal(bench.summary.goldCount, 100);
    assert.equal(bench.goldRows.length, 100);
    assert.ok(bench.goldRows.every((r) => r.title.length > 0));
    assert.ok(bench.strategies.every((s) => s.reportSlug !== null));
  });
});
