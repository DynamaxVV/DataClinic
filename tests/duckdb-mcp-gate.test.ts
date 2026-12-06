import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { DuckDBInstance } from "@duckdb/node-api";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { resolveCacheRoot } from "../src/cache.js";
import { ContractError } from "../src/contracts/index.js";
import {
  previewRepairOpsWithSavepoint,
  validateRepairOpSchema,
} from "../src/dsl.js";
import { compileVerifiedDuckDbGate } from "../src/gate/duckdb-compiler.js";
import { computeDataHealthIndex } from "../src/health-index.js";
import {
  createGateMcpServer,
  GateReadOnlyEngine,
} from "../src/mcp/read-only-server.js";
import { runDeterministicProbes } from "../src/inspect/probes.js";
import { verifyGateSafe } from "../src/verify/index.js";
import {
  appendHumanGoldenRegression,
  applyHumanDecisions,
  buildGateCaseFiles,
} from "../src/state-machine.js";
import { createNonAiStrategy } from "../src/strategies/non-ai.js";
import { createWorkspace } from "../src/workspace.js";

const testRoot = path.join(
  resolveCacheRoot(),
  `duckdb-mcp-gate-test-${process.pid}-${Date.now()}`,
);
fs.mkdirSync(testRoot, { recursive: true });

after(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

function buildSyntheticGovCsv(filePath: string): void {
  const header =
    "id,停车场编号,城区编号,泊位总数,收费标准,开始时间,结束时间,联系人姓名,联系电话,cdc_op_type,";
  const rows: string[] = [header];

  // Row 1: time inversion conflict (start > end) -> must be quarantined!
  rows.push(
    "1,P001,2,120.0,暂无收费标准,2026-06-10,2026-06-01,张三,13812345678,I,",
  );
  // Row 2: `.0` float drift + `2` zero-pad variant + sentinel -> repaired in clean view!
  rows.push(
    "2,P002,2,85.00,暂无信息,2026-05-01,2026-05-10,李四,13987654321,U,",
  );

  // Rows 3..66 (64 clean rows -> total 66 rows: 1 quarantined + 65 clean > MAX_ROWS=50)
  for (let i = 3; i <= 66; i += 1) {
    const code = `P${String(i).padStart(3, "0")}`;
    const bays = i % 5 === 0 ? `${i * 10}.0` : `${i * 10}`;
    const fee = i % 3 === 0 ? "暂无收费标准" : "5元/小时";
    rows.push(
      `${i},${code},02,${bays},${fee},2026-07-01,2026-07-15,王五${i},1370000${String(i).padStart(4, "0")},I,`,
    );
  }

  fs.writeFileSync(filePath, rows.join("\n"), "utf8");
}

describe("HITL Repair DSL, Verified DuckDB 4-table contract, and Read-Only Metering MCP Gate", () => {
  it("validates RepairOps in a SAVEPOINT sandbox without mutating snapshot and enforces source_sha256 lock", async () => {
    const csvPath = path.join(testRoot, "dsl-sandbox.csv");
    buildSyntheticGovCsv(csvPath);

    const ws = await createWorkspace({
      sourcePath: csvPath,
      cacheDir: path.join(testRoot, "cache-dsl"),
    });

    try {
      // Primary key mutation must be rejected
      const badPkOp = validateRepairOpSchema(ws.profile, {
        op: "DropRedundantColumns",
        findingId: "bad",
        columns: [ws.profile.primaryKey],
        reason: "attempt drop pk",
      });
      assert.equal(badPkOp.ok, false);

      const nonAi = await createNonAiStrategy().run({
        ws,
        tools: [],
        pluginTools: [],
        budget: { maxTurnsPerAgent: 1 },
      });

      let cases = buildGateCaseFiles(ws.profile, nonAi.findings);
      assert.ok(cases.some((c) => c.status === "approved_auto"));
      assert.ok(
        cases.some(
          (c) =>
            c.findingId.startsWith("nonai-time-inversion-") &&
            c.status === "quarantined",
        ),
        "time inversion conflict must be routed to quarantine rather than value-guessing",
      );

      // Apply human MapDictionaryValue override on `城区编号` ('2' -> '02')
      const targetCase = cases[0];
      cases = applyHumanDecisions(
        ws.profile,
        cases,
        [
          {
            caseId: targetCase.caseId,
            choiceKey: "A",
            note: "确认剥离冗余空列",
          },
        ],
        ws.profile.sourceHash,
      );

      const regPath = path.join(testRoot, "golden_regression.jsonl");
      const savedReg = appendHumanGoldenRegression(regPath, cases);
      assert.equal(savedReg, 1);
      assert.ok(fs.existsSync(regPath));

      // Stale source_sha256 must throw SOURCE_HASH_DRIFT
      assert.throws(
        () =>
          applyHumanDecisions(
            ws.profile,
            cases,
            [{ caseId: targetCase.caseId, choiceKey: "SKIP" }],
            "0000000000000000000000000000000000000000000000000000000000000000",
          ),
        /SOURCE_HASH_DRIFT/,
      );

      // Verify SAVEPOINT preview leaves underlying SQLite dataset 100% untouched
      const preview = previewRepairOpsWithSavepoint(ws.sqlitePath, ws.profile, [
        {
          op: "NormalizeColumnFormat",
          findingId: "f-dot",
          column: "泊位总数",
          rule: "strip_dot_zero",
          reason: "strip .0",
        },
        {
          op: "MapDictionaryValue",
          findingId: "f-city",
          column: "城区编号",
          mapping: { "2": "02" },
          reason: "pad city code",
        },
        {
          op: "QuarantineRows",
          findingId: "f-time",
          conflictKind: "entity_topology",
          selector: { type: "ids", rowIds: ["1"] },
          reason: "start > end",
        },
      ]);

      assert.equal(preview.ok, true);
      assert.equal(preview.rawRowCount, 66);
      assert.equal(preview.quarantinedRowCount, 1);
      assert.equal(preview.cleanRowCount, 65);
      assert.ok(preview.opPreviews[0].affectedRows >= 2);

      // Underlying workspace snapshot must still have raw "85.00" and "2"
      const checkRaw = await ws.query("SELECT 城区编号, 泊位总数 FROM dataset WHERE id = '2'");
      assert.equal(checkRaw.rows[0]["城区编号"], "2");
      assert.equal(checkRaw.rows[0]["泊位总数"], "85.00");
    } finally {
      await ws.close();
    }
  });

  it("compiles Verified DuckDB 4-table contract with native EXCLUDE and enforces Read-Only + MAX_ROWS=50 + Metering over MCP", async () => {
    const csvPath = path.join(testRoot, "gate-e2e.csv");
    buildSyntheticGovCsv(csvPath);

    const ws = await createWorkspace({
      sourcePath: csvPath,
      cacheDir: path.join(testRoot, "cache-e2e"),
    });

    const duckdbPath = path.join(testRoot, "out", "verified_gate.duckdb");
    const meteringPath = path.join(testRoot, "out", "gate_metering.sqlite");

    try {
      const nonAi = await createNonAiStrategy().run({
        ws,
        tools: [],
        pluginTools: [],
        budget: { maxTurnsPerAgent: 1 },
      });

      const healthIndex = computeDataHealthIndex(ws.profile, nonAi.findings);
      assert.ok(healthIndex.data_health_index > 0 && healthIndex.data_health_index <= 100);
      assert.ok(healthIndex.compliance_notice.includes("data_health_index"));
      assert.ok(!JSON.stringify(healthIndex).includes("gb_48562_score"));

      const cases = buildGateCaseFiles(ws.profile, nonAi.findings);
      // Inject an explicit human-approved dictionary mapping for `城区编号` ('2' -> '02')
      cases.push({
        caseId: "case-999-citycode-pad",
        findingId: "manual-citycode-pad",
        sourceSha256: ws.profile.sourceHash,
        kind: "format_type",
        severity: "low",
        routingGate: "hold_for_human",
        status: "approved_human",
        title: "城区编号零填充归一",
        columns: ["城区编号"],
        affectedCount: 2,
        options: [],
        selectedOptionKey: "A",
        approvedOps: [
          {
            op: "MapDictionaryValue",
            findingId: "manual-citycode-pad",
            column: "城区编号",
            mapping: { "2": "02" },
            reason: "零填充对齐",
          },
        ],
        actor: "human-operator",
        updatedAt: new Date().toISOString(),
      });

      const compiled = await compileVerifiedDuckDbGate({
        sqlitePath: ws.sqlitePath,
        profile: ws.profile,
        healthIndex,
        cases,
        privacyMode: "offline",
        duckdbPath,
      });

      // 1. Verify native DuckDB `SELECT * EXCLUDE (...)` DDL & 4-table contract
      assert.ok(compiled.cleanViewDdl.includes("SELECT * EXCLUDE"));
      assert.ok(compiled.meta.excluded_sensitive_columns.includes("联系人姓名"));
      assert.ok(compiled.meta.excluded_sensitive_columns.includes("联系电话"));
      assert.ok(compiled.meta.dropped_redundant_columns.includes("Unnamed_11"));
      assert.ok(compiled.meta.dropped_redundant_columns.includes("cdc_op_type"));
      assert.equal(compiled.meta.raw_row_count, 66);
      assert.equal(compiled.meta.quarantined_conflict_rows, 1);
      assert.equal(compiled.meta.clean_row_count, 65);

      // Direct DuckDB verification of the 4 contract tables/views
      const verifyInst = await DuckDBInstance.create(duckdbPath, {
        access_mode: "READ_ONLY",
      });
      const verifyConn = await verifyInst.connect();
      try {
        const tablesReader = await verifyConn.runAndReadAll(
          "SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = 'main';",
        );
        const objNames = new Set(
          tablesReader
            .getRowObjectsJson()
            .map((r) => String((r as Record<string, unknown>).table_name)),
        );
        assert.ok(objNames.has("raw_immutable_snapshot"));
        assert.ok(objNames.has("quarantine_conflicts"));
        assert.ok(objNames.has("audit_lineage_log"));
        assert.ok(objNames.has("clean_verified_view"));

        // Verify repaired values in `clean_verified_view` for id='2'
        const row2Reader = await verifyConn.runAndReadAll(
          "SELECT id, \"城区编号\", \"泊位总数\", \"收费标准\" FROM clean_verified_view WHERE id = '2';",
        );
        const row2 = row2Reader.getRowObjectsJson()[0] as Record<string, unknown>;
        assert.equal(row2["城区编号"], "02", "dictionary mapping '2' -> '02' applied");
        assert.equal(row2["泊位总数"], "85", ".00 float drift stripped cleanly");
        assert.equal(row2["收费标准"], null, "sentinel text normalized to NULL");

        // Verify quarantined row id='1' is physically absent from `clean_verified_view`
        const row1Reader = await verifyConn.runAndReadAll(
          "SELECT COUNT(*) AS cnt FROM clean_verified_view WHERE id = '1';",
        );
        assert.equal(
          Number((row1Reader.getRowObjectsJson()[0] as { cnt: unknown }).cnt),
          0,
        );
      } finally {
        verifyConn.closeSync();
        (verifyInst as unknown as { closeSync?: () => void }).closeSync?.();
      }

      // 2. End-to-end MCP Client <-> Server protocol test over InMemoryTransport
      const engine = await GateReadOnlyEngine.open({
        duckdbPath,
        meteringPath,
      });
      const mcpServer = createGateMcpServer(engine);
      const client = new Client({ name: "test-agent-client", version: "1.0.0" });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

      await Promise.all([
        mcpServer.connect(serverTransport),
        client.connect(clientTransport),
      ]);

      try {
        const toolsList = await client.listTools();
        const toolNames = new Set(toolsList.tools.map((t) => t.name));
        assert.ok(toolNames.has("inspect_gate_schema"));
        assert.ok(toolNames.has("query_verified_sql"));
        assert.ok(toolNames.has("list_quarantine_summary"));
        assert.ok(toolNames.has("get_metering_summary"));

        // Schema inspection must omit excluded PII & CDC columns
        const schemaCall = await client.callTool({
          name: "inspect_gate_schema",
          arguments: {},
        });
        const schemaJson = JSON.parse(
          ((schemaCall.content as { text: string }[])[0]).text,
        ).data as {
          clean_view_columns: { name: string }[];
          data_gate_meta: { excluded_sensitive_columns: string[] };
        };
        const viewCols = new Set(schemaJson.clean_view_columns.map((c) => c.name));
        assert.ok(!viewCols.has("联系电话"));
        assert.ok(!viewCols.has("联系人姓名"));
        assert.ok(!viewCols.has("cdc_op_type"));
        assert.ok(!viewCols.has("Unnamed_11"));
        assert.ok(viewCols.has("泊位总数"));

        // Unbounded SELECT must be truncated at MAX_ROWS = 50 and carry `data_gate_meta` + `metering_receipt`
        const queryCall = await client.callTool({
          name: "query_verified_sql",
          arguments: { sql: "SELECT * FROM clean_verified_view ORDER BY _row_id ASC" },
        });
        const queryJson = JSON.parse(
          ((queryCall.content as { text: string }[])[0]).text,
        ).data as {
          returned_rows: number;
          truncated: boolean;
          data_gate_meta: { clean_row_count: number; quarantined_conflict_rows: number; max_rows_cap: number };
          metering_receipt: { call_id: string; rows_returned: number; estimated_tokens: number };
        };
        assert.equal(queryJson.returned_rows, 50);
        assert.equal(queryJson.truncated, true);
        assert.equal(queryJson.data_gate_meta.clean_row_count, 65);
        assert.equal(queryJson.data_gate_meta.quarantined_conflict_rows, 1);
        assert.equal(queryJson.data_gate_meta.max_rows_cap, 50);
        assert.ok(queryJson.metering_receipt.call_id.startsWith("mc_"));
        assert.equal(queryJson.metering_receipt.rows_returned, 50);

        // Mutating SQL must be rejected
        const dropAttempt = await client.callTool({
          name: "query_verified_sql",
          arguments: { sql: "DROP VIEW clean_verified_view" },
        });
        assert.equal(dropAttempt.isError, true);

        // Second-order PII bypass attempts (`raw_immutable_snapshot`, `quarantine_conflicts`, `read_csv`) must be rejected!
        for (const bypassSql of [
          "SELECT 联系电话 FROM raw_immutable_snapshot LIMIT 1",
          "SELECT raw_record_json FROM quarantine_conflicts LIMIT 1",
          `SELECT * FROM read_csv('${csvPath.replaceAll("'", "''")}') LIMIT 1`,
        ]) {
          const bypassRes = await client.callTool({
            name: "query_verified_sql",
            arguments: { sql: bypassSql },
          });
          assert.equal(bypassRes.isError, true, `Expected bypass blocked: ${bypassSql}`);
        }

        // Quarantine summary & Metering summary must accurately reflect all calls (including 4 rejected calls)
        const qSummaryCall = await client.callTool({
          name: "list_quarantine_summary",
          arguments: {},
        });
        const qSummary = JSON.parse(
          ((qSummaryCall.content as { text: string }[])[0]).text,
        ).data as { total_quarantined_rows: number };
        assert.equal(qSummary.total_quarantined_rows, 1);

        const mSummaryCall = await client.callTool({
          name: "get_metering_summary",
          arguments: { limit: 10 },
        });
        const mSummary = JSON.parse(
          ((mSummaryCall.content as { text: string }[])[0]).text,
        ).data as {
          metering_summary: {
            totalCalls: number;
            okCalls: number;
            rejectedCalls: number;
            totalRowsReturned: number;
          };
        };
        assert.equal(mSummary.metering_summary.okCalls, 3);
        assert.equal(mSummary.metering_summary.rejectedCalls, 4);
        assert.equal(mSummary.metering_summary.totalCalls, 7);
        assert.ok(mSummary.metering_summary.totalRowsReturned >= 51);
      } finally {
        await client.close();
        await mcpServer.close();
        engine.close();
      }
    } finally {
      await ws.close();
    }
  });

  it("redacts excluded sensitive column diffs in audit_lineage_log, holds ambiguous '无' for human review, and converts '无' to NULL after explicit approval", async () => {
    const csvLines = ["id,银行卡号,备注"];
    for (let i = 1; i <= 20; i++) {
      const card = i <= 15 ? `411111111111111${i % 10}` : `411111111111111${i % 10}.0`;
      const note = i % 3 === 0 ? "无" : `正常记录${i}`;
      csvLines.push(`${i},${card},${note}`);
    }
    const csvPath = path.join(testRoot, "audit_redact_and_wu.csv");
    fs.writeFileSync(csvPath, `${csvLines.join("\n")}\n`, "utf8");

    const ws = await createWorkspace({
      sourcePath: csvPath,
      cacheDir: path.join(testRoot, "cache-redact-wu"),
    });
    try {
      const scanRes = await runDeterministicProbes(ws);
      let cases = buildGateCaseFiles(ws.profile, scanRes.findings, {
        autoApproveDeterministic: true,
        autoQuarantineConflicts: true,
      });
      const noteCase = cases.find((c) => c.findingId === "nonai-sentinel-备注");
      assert.ok(noteCase, "expected nonai-sentinel-备注 case");
      assert.equal(noteCase.routingGate, "hold_for_human", "ambiguous sentinel '无' must not auto-approve");
      assert.equal(noteCase.status, "pending_review", "ambiguous sentinel '无' must route to pending_review by default");

      cases = applyHumanDecisions(ws.profile, cases, [
        { findingId: "nonai-sentinel-备注", choiceKey: "A", note: "确认该列'无'表示缺失，转为空" },
      ]);
      const approvedNote = cases.find((c) => c.findingId === "nonai-sentinel-备注");
      assert.equal(approvedNote?.status, "approved_human");

      const healthIndex = computeDataHealthIndex(ws.profile, scanRes.findings);
      const duckdbPath = path.join(testRoot, "redact_wu.duckdb");
      const receiptPath = path.join(testRoot, "redact_wu.receipt.json");

      const compiled = await compileVerifiedDuckDbGate({
        sqlitePath: ws.sqlitePath,
        profile: ws.profile,
        healthIndex,
        cases,
        findings: scanRes.findings,
        privacyMode: "offline",
        duckdbPath,
        receiptPath,
      });

      assert.ok(compiled.meta.excluded_sensitive_columns.includes("银行卡号"));
      assert.ok(compiled.meta.applied_repair_ops >= 2);

      const gate = await GateReadOnlyEngine.open({
        duckdbPath,
        meteringPath: path.join(testRoot, "redact_wu_meter.sqlite"),
      });
      try {
        const auditRes = await gate.queryVerifiedSql(
          "SELECT action_op, detail_json FROM audit_lineage_log WHERE stage = 'HITL_DECISION' ORDER BY seq_id ASC",
        );
        const cardAudit = auditRes.rows.find((r) => String(r.detail_json).includes("银行卡号"));
        assert.ok(cardAudit, "expected HITL audit row for 银行卡号");
        const detailText = String(cardAudit.detail_json);
        assert.equal(detailText.includes("411111111111111"), false, "audit detail_json must not leak excluded card numbers");
        assert.equal(detailText.includes("[REDACTED]"), true);

        const cleanRes = await gate.queryVerifiedSql(
          'SELECT id, "备注" FROM clean_verified_view WHERE CAST(id AS INT) = 3',
        );
        assert.equal(cleanRes.rows[0]?.["备注"], null, "sentinel '无' must be normalized to NULL after human approval");
      } finally {
        gate.close();
      }

      const verified = await verifyGateSafe({ duckdbPath, receiptPath });
      assert.equal(verified.ok, true);
    } finally {
      await ws.close();
    }
  });

  it("catches unsampled row structured PII in neutral columns via streaming scan while respecting non-PII columns and enforced allow_expose", async () => {
    const csvLines = ["id,订单号,备注,白名单备注"];
    for (let i = 1; i <= 150; i++) {
      const orderNo = `1380013${String(8000 + i).slice(-4)}`;
      const note = i === 137 ? "补充说明：请联系 13912345678 核验" : `常规记录_${i}`;
      const allowedNote = i === 140 ? "公开服务热线 13912345679" : `公开说明_${i}`;
      csvLines.push(`${i},${orderNo},${note},${allowedNote}`);
    }
    const csvPath = path.join(testRoot, "unsampled_row_pii.csv");
    fs.writeFileSync(csvPath, `${csvLines.join("\n")}\n`, "utf8");

    const ws = await createWorkspace({
      sourcePath: csvPath,
      cacheDir: path.join(testRoot, "cache-unsampled-pii"),
    });
    try {
      const scanRes = await runDeterministicProbes(ws);
      const cases = buildGateCaseFiles(ws.profile, scanRes.findings, {
        autoApproveDeterministic: true,
        autoQuarantineConflicts: true,
      });
      const healthIndex = computeDataHealthIndex(ws.profile, scanRes.findings);
      const duckdbPath = path.join(testRoot, "unsampled_pii.duckdb");
      const receiptPath = path.join(testRoot, "unsampled_pii.receipt.json");

      const compiled = await compileVerifiedDuckDbGate({
        sqlitePath: ws.sqlitePath,
        profile: ws.profile,
        healthIndex,
        cases,
        findings: scanRes.findings,
        policyOverlays: {
          ...scanRes.policyOverlays,
          columnPrivacy: {
            ...scanRes.policyOverlays.columnPrivacy,
            白名单备注: {
              decision: "allow_expose",
              stage: "enforced",
              ruleId: "rule-allow-public-note",
              rationale: "公开服务热线经审批允许对外展示",
            },
          },
        },
        privacyMode: "offline",
        duckdbPath,
        receiptPath,
      });

      assert.equal(compiled.meta.excluded_sensitive_columns.includes("备注"), true);
      assert.equal(compiled.meta.excluded_sensitive_columns.includes("订单号"), false);
      assert.equal(compiled.meta.excluded_sensitive_columns.includes("白名单备注"), false);

      const gate = await GateReadOnlyEngine.open({
        duckdbPath,
        meteringPath: path.join(testRoot, "unsampled_pii_meter.sqlite"),
      });
      try {
        const res = await gate.queryVerifiedSql("SELECT * FROM clean_verified_view LIMIT 1");
        assert.equal(res.columns.includes("备注"), false);
        assert.equal(res.columns.includes("订单号"), true);
        assert.equal(res.columns.includes("白名单备注"), true);
      } finally {
        gate.close();
      }

      const verified = await verifyGateSafe({ duckdbPath, receiptPath });
      assert.equal(verified.ok, true);
    } finally {
      await ws.close();
    }
  });

  it("hardens DSL whereSql/query_only/excludeSentinels, atomic compile, audit PII scrubbing, state-machine guardrails, and MCP open/close/metering", async () => {
    const {
      AMBIGUOUS_SENTINEL_TOKENS,
      DEFAULT_SENTINEL_TOKENS,
      UNAMBIGUOUS_SENTINEL_TOKENS,
      buildNormalizeSqlExpr,
      resolveSelectorRowIds,
      validateRepairOpSchema,
    } = await import("../src/dsl.js");
    const {
      appendHumanGoldenRegression,
      reconcileStudioCases,
      studioCasesToGate,
      toStudioCases,
    } = await import("../src/state-machine.js");
    const { createRuleDraft, RuleStore, backtestRule } = await import("../src/rules/index.js");
    const { ContractError } = await import("../src/contracts/envelope.js");
    const { GateMeteringLedger } = await import("../src/mcp/metering.js");
    const { createGateFacade, executeMcpCommand } = await import("../src/mcp/read-only-server.js");
    const { DatabaseSync } = await import("node:sqlite");
    const { DuckDBInstance } = await import("@duckdb/node-api");

    // 1. Sentinel token split and excludeSentinels SQL compilation
    assert.deepEqual(AMBIGUOUS_SENTINEL_TOKENS, ["无", "-", "--", "/"]);
    assert.equal(
      DEFAULT_SENTINEL_TOKENS.length,
      UNAMBIGUOUS_SENTINEL_TOKENS.length + AMBIGUOUS_SENTINEL_TOKENS.length,
    );
    const noZanwu = buildNormalizeSqlExpr('"col"', "sentinel_to_null", undefined, ["暂无", "无"]);
    assert.equal(noZanwu.changedPredicate.includes("SUBSTR(TRIM("), false);
    assert.equal(noZanwu.changedPredicate.includes("'无'"), false);
    const allExcluded = buildNormalizeSqlExpr(
      '"col"',
      "sentinel_to_null",
      undefined,
      [...DEFAULT_SENTINEL_TOKENS],
    );
    assert.equal(allExcluded.changedPredicate, "1 = 0");
    assert.equal(allExcluded.nextExpr, '"col"');

    // 2. MapDictionaryValue.whereSql SQLi rejection & safe predicate acceptance + resolveSelectorRowIds query_only
    const csvPath = path.join(testRoot, "dsl_hardening.csv");
    fs.writeFileSync(
      csvPath,
      [
        "id,状态,备注,联系电话",
        "1,正常,无,13800138000",
        "2,正常,未知,13900139000",
        "3,停用,--,13700137000",
        "4,正常,有效,13600136000",
        "5,正常,未知,13500135000",
      ].join("\n") + "\n",
      "utf8",
    );
    const ws = await createWorkspace({
      sourcePath: csvPath,
      cacheDir: path.join(testRoot, "cache-dsl-harden"),
    });
    try {
      for (const evil of [
        "1=1; DROP TABLE dataset",
        "1=1 -- bypass",
        "1=1 /* comment */",
        "1=1 UNION SELECT _row_id FROM dataset",
        "id IN (SELECT id FROM dataset)",
        "read_csv('/etc/passwd') IS NOT NULL",
        "read_blob('/etc/passwd') IS NOT NULL",
        "((id = '1')",
      ]) {
        const res = validateRepairOpSchema(ws.profile, {
          op: "MapDictionaryValue",
          findingId: "f-sqli",
          column: "状态",
          mapping: { 正常: "active" },
          whereSql: evil,
          reason: "test",
        });
        assert.equal(res.ok, false, `whereSql must reject: ${evil}`);
      }
      const safeWhere = validateRepairOpSchema(ws.profile, {
        op: "MapDictionaryValue",
        findingId: "f-safe",
        column: "状态",
        mapping: { 正常: "active" },
        whereSql: "\"备注\" <> '--' AND \"状态\" = '正常'",
        reason: "safe single-table predicate with quoted '--'",
      });
      assert.equal(safeWhere.ok, true, safeWhere.ok ? "" : safeWhere.reason);

      const db = new DatabaseSync(ws.sqlitePath);
      try {
        assert.throws(() =>
          resolveSelectorRowIds(db, ws.profile, {
            type: "sql",
            query: "SELECT id FROM dataset; DELETE FROM dataset",
          }),
        );
        assert.throws(() =>
          resolveSelectorRowIds(db, ws.profile, {
            type: "sql",
            query: "DELETE FROM dataset RETURNING id",
          }),
        );
        const ids = resolveSelectorRowIds(db, ws.profile, {
          type: "sql",
          query: "SELECT id FROM dataset WHERE \"状态\" = '停用'; -- safe comment",
        });
        assert.deepEqual(ids, [3]);
      } finally {
        db.close();
      }

      // 3. sentinel_override wiring in buildGateCaseFiles:
      // Row 3 also has unresolved ambiguous '--', so excluding only '无' still holds for human review
      // with Option A excluding both ['无', '--'] and Option B excluding only ['无'];
      // excluding both '无' and '--' allows auto-approval of unambiguous '未知'.
      const keepWuRule = {
        ...createRuleDraft({
          id: "keep-wu",
          type: "sentinel_override",
          column: "备注",
          excludeTokens: ["无"],
          rationale: "备注里的'无'代表无特殊说明，保留原值",
        }),
        stage: "enforced" as const,
      };
      const probes = await runDeterministicProbes(ws, { rules: [keepWuRule] });
      const cases = buildGateCaseFiles(ws.profile, probes.findings, {
        autoApproveDeterministic: true,
        autoQuarantineConflicts: true,
        rules: [keepWuRule],
      });
      const sentCase = cases.find((c) => c.findingId === "nonai-sentinel-备注");
      assert.ok(sentCase, "nonai-sentinel-备注 must remain active for non-excluded '未知'");
      assert.equal(sentCase.status, "pending_review", "unresolved ambiguous '--' alongside '未知' must hold for human review");
      assert.equal(sentCase.options[0]?.key, "A");
      if (sentCase.options[0]?.ops[0]?.op === "NormalizeColumnFormat") {
        assert.deepEqual(sentCase.options[0].ops[0].excludeSentinels?.sort(), ["-", "--", "/", "无"].sort());
      }
      assert.equal(sentCase.options[1]?.key, "B");
      if (sentCase.options[1]?.ops[0]?.op === "NormalizeColumnFormat") {
        assert.deepEqual(sentCase.options[1].ops[0].excludeSentinels, ["无"]);
      }

      const keepWuAndDashRule = {
        ...createRuleDraft({
          id: "keep-wu-dash",
          type: "sentinel_override",
          column: "备注",
          excludeTokens: ["无", "--"],
          rationale: "保留'无'和'--'",
        }),
        stage: "enforced" as const,
      };
      const probesResolved = await runDeterministicProbes(ws, { rules: [keepWuAndDashRule] });
      const casesResolved = buildGateCaseFiles(ws.profile, probesResolved.findings, {
        autoApproveDeterministic: true,
        autoQuarantineConflicts: true,
        rules: [keepWuAndDashRule],
      });
      const resolvedSentCase = casesResolved.find((c) => c.findingId === "nonai-sentinel-备注");
      assert.ok(resolvedSentCase);
      assert.equal(resolvedSentCase.status, "approved_auto");
      assert.equal(resolvedSentCase.approvedOps[0]?.op, "NormalizeColumnFormat");
      if (resolvedSentCase.approvedOps[0]?.op === "NormalizeColumnFormat") {
        assert.deepEqual(resolvedSentCase.approvedOps[0].excludeSentinels?.sort(), ["-", "--", "/", "无"].sort());
      }

      // Inject a MapDictionaryValue & QuarantineRows carrying raw PII in reason/whereSql/selector/mapping to verify full audit redaction
      const piiLeakCases = [
        ...casesResolved,
        {
          caseId: "case-pii-map",
          findingId: "manual-map",
          sourceSha256: ws.profile.sourceHash,
          kind: "format_type" as const,
          severity: "low" as const,
          routingGate: "hold_for_human" as const,
          status: "approved_human" as const,
          title: "映射状态",
          columns: ["状态"],
          affectedCount: 1,
          options: [],
          selectedOptionKey: "A",
          approvedOps: [
            {
              op: "MapDictionaryValue" as const,
              findingId: "manual-map",
              column: "状态",
              mapping: { 停用: "13800138000停用" },
              whereSql: "\"状态\" = '停用' AND \"备注\" <> '13900139000'",
              reason: "联系13800138000确认停用",
            },
          ],
          actor: "human-operator" as const,
          updatedAt: new Date().toISOString(),
        },
        {
          caseId: "case-pii-quarantine",
          findingId: "manual-q",
          sourceSha256: ws.profile.sourceHash,
          kind: "entity_topology" as const,
          severity: "high" as const,
          routingGate: "hold_for_human" as const,
          status: "quarantined" as const,
          title: "隔离冲突",
          columns: ["状态"],
          affectedCount: 1,
          options: [],
          selectedOptionKey: "Q",
          approvedOps: [
            {
              op: "QuarantineRows" as const,
              findingId: "manual-q",
              conflictKind: "entity_topology" as const,
              selector: { type: "sql" as const, query: "SELECT id FROM dataset WHERE id = '4' AND \"备注\" <> '13700137000'" },
              reason: "客户手机13700137000反馈记录异常",
            },
          ],
          actor: "human-operator" as const,
          updatedAt: new Date().toISOString(),
        },
      ];

      const gateDir = path.join(testRoot, "atomic-compile-gate");
      const duckdbPath = path.join(gateDir, "verified_gate.duckdb");
      const receiptPath = path.join(gateDir, "gate_receipt.json");
      const compiled = await compileVerifiedDuckDbGate({
        sqlitePath: ws.sqlitePath,
        profile: ws.profile,
        healthIndex: computeDataHealthIndex(ws.profile, probes.findings),
        cases: piiLeakCases,
        findings: probes.findings,
        privacyMode: "offline",
        duckdbPath,
        receiptPath,
      });

      // Verify excludeSentinels preserved '无' while normalizing '未知' to NULL
      const previewStr = JSON.stringify(compiled.dryRun.opPreviews);
      for (const secretPhone of ["13800138000", "13900139000", "13700137000"]) {
        assert.equal(previewStr.includes(secretPhone), false, `opPreviews leaked ${secretPhone}`);
      }

      // Atomic compile failure must preserve pre-existing verified_gate.duckdb intact
      const prevBytes = fs.readFileSync(duckdbPath);
      fs.writeFileSync(path.join(gateDir, "clinic.semantic.yaml"), "{broken-yaml-and-json", "utf8");
      await assert.rejects(() =>
        compileVerifiedDuckDbGate({
          sqlitePath: ws.sqlitePath,
          profile: ws.profile,
          healthIndex: computeDataHealthIndex(ws.profile, probes.findings),
          cases,
          findings: probes.findings,
          privacyMode: "offline",
          duckdbPath,
          receiptPath,
        }),
      );
      assert.deepEqual(fs.readFileSync(duckdbPath), prevBytes, "failed compile must never destroy existing verified_gate.duckdb");
      assert.equal(
        fs.readdirSync(gateDir).some((n) => n.includes(".tmp.")),
        false,
        "failed compile must clean temp staging files",
      );
      fs.unlinkSync(path.join(gateDir, "clinic.semantic.yaml"));

      // Verify audit_lineage_log and quarantine_summary_view contain zero leaked PII + open GateReadOnlyEngine
      const meterPath = path.join(gateDir, "gate_metering.sqlite");
      const gate = await GateReadOnlyEngine.open({ duckdbPath, meteringPath: meterPath });
      try {
        const cleanRows = await gate.queryVerifiedSql('SELECT id, "备注" FROM clean_verified_view ORDER BY CAST(id AS INT)');
        assert.equal(cleanRows.rows.find((r) => String(r.id) === "1")?.["备注"], "无", "excluded '无' must survive untouched");
        assert.equal(cleanRows.rows.find((r) => String(r.id) === "2")?.["备注"], null, "non-excluded '未知' must normalize to NULL");

        const auditDump = JSON.stringify((await gate.queryVerifiedSql("SELECT * FROM audit_lineage_log")).rows);
        const qDump = JSON.stringify((await gate.listQuarantineSummary(Number.NaN)).sample_quarantined_records);
        for (const secretPhone of ["13800138000", "13900139000", "13700137000"]) {
          assert.equal(auditDump.includes(secretPhone), false, `audit_lineage_log leaked ${secretPhone}`);
          assert.equal(qDump.includes(secretPhone), false, `quarantine_summary_view leaked ${secretPhone}`);
        }

        // Object.hasOwn guard in executeMcpCommand blocks Object.prototype keys like 'toString'
        const facade = createGateFacade(gate, { auditPath: path.join(gateDir, "facade_audit.jsonl") });
        const protoRes = await executeMcpCommand(facade, "toString", {});
        assert.equal(protoRes.ok, false);

        // Metering summary guards NaN limit & truncates long error messages
        gate.metering.recordCall({
          toolName: "query_verified_sql",
          datasetVersion: "v1",
          status: "rejected",
          errorMessage: "E".repeat(1200),
          rowsScanned: 0,
          rowsReturned: 0,
          responseChars: 1200,
          estimatedRawCsvTokens: 100,
          latencyMs: 5,
        });
        assert.ok(gate.metering.getSummary(Number.NaN).recentCalls.length >= 1);

        // close() drains in-flight queries cleanly before closing handles
        const inFlight = gate.inspectSchema();
        const closing = gate.close();
        const schemaAfterCloseReq = await inFlight;
        await closing;
        assert.ok(schemaAfterCloseReq.clean_view_columns.length > 0);
        await assert.rejects(() => gate.inspectSchema(), /closed/i);
      } finally {
        await gate.close();
      }

      // Metering sqlite permissions (0o600) and idempotent provenance migration
      if (process.platform !== "win32") {
        assert.equal(fs.statSync(meterPath).mode & 0o777, 0o600);
      }
      const legPath = path.join(gateDir, "legacy_meter.sqlite");
      const legDb = new DatabaseSync(legPath);
      legDb.exec("CREATE TABLE mcp_call_metering (seq INTEGER PRIMARY KEY AUTOINCREMENT, call_id TEXT NOT NULL UNIQUE, occurred_at TEXT NOT NULL, tool_name TEXT NOT NULL, dataset_version TEXT NOT NULL, sql_query TEXT, status TEXT NOT NULL, error_message TEXT, rows_scanned INTEGER NOT NULL, rows_returned INTEGER NOT NULL, estimated_tokens INTEGER NOT NULL, estimated_raw_tokens_saved INTEGER NOT NULL, latency_ms INTEGER NOT NULL)");
      legDb.close();
      const migrated = new GateMeteringLedger(legPath);
      migrated.close();
      const reopened = new GateMeteringLedger(legPath);
      reopened.close();

      // GateReadOnlyEngine.open verifies integrity by default and rejects tampered DuckDB
      const tamperedPath = path.join(gateDir, "tampered_gate.duckdb");
      fs.copyFileSync(duckdbPath, tamperedPath);
      const tInst = await DuckDBInstance.create(tamperedPath);
      const tConn = await tInst.connect();
      try {
        await tConn.run("CREATE TABLE injected_backdoor(x INT)");
      } finally {
        tConn.closeSync();
        tInst.closeSync();
      }
      await assert.rejects(
        () => GateReadOnlyEngine.open({ duckdbPath: tamperedPath }),
        (err: unknown) => err instanceof ContractError && err.code === "CHAIN_BROKEN",
      );

      // 4. State-machine: 20% circuit breaker, studioCasesToGate APPROVED rejection on quarantine-only case, reconcileStudioCases, and appendHumanGoldenRegression semantic fields
      const bigCsv = path.join(testRoot, "circuit_breaker_25.csv");
      const bigRows = ["id,开始时间,结束时间,金额"];
      for (let i = 1; i <= 25; i++) {
        // 6/25 = 24% > 20% time inversion!
        const start = i <= 6 ? "2026-08-10" : "2026-01-01";
        const end = i <= 6 ? "2026-08-01" : "2026-12-31";
        bigRows.push(`${i},${start},${end},${i <= 6 ? 0 : (i + 0.5).toFixed(1)}`);
      }
      fs.writeFileSync(bigCsv, `${bigRows.join("\n")}\n`, "utf8");
      const wsBig = await createWorkspace({ sourcePath: bigCsv, cacheDir: path.join(testRoot, "cache-breaker") });
      try {
        const bigProbes = await runDeterministicProbes(wsBig);
        const bigCases = buildGateCaseFiles(wsBig.profile, bigProbes.findings, {
          autoApproveDeterministic: true,
          autoQuarantineConflicts: true,
        });
        const timeCase = bigCases.find((c) => c.findingId.startsWith("nonai-time-inversion-"));
        assert.ok(timeCase);
        assert.equal(timeCase.status, "pending_review", "24% time inversion on 25-row table must trip 20% circuit breaker");

        const zeroCase = bigCases.find((c) => c.findingId === "nonai-zero-sentinel-金额");
        assert.ok(zeroCase);
        assert.equal(zeroCase.status, "pending_review", "nonai-zero-sentinel must never auto-quarantine");

        // studioCasesToGate must reject APPROVED on quarantine-only case (nonai-zero-sentinel-金额)
        const fakeApprovedStudio = toStudioCases([zeroCase]).map((c) => ({ ...c, status: "APPROVED" as const }));
        assert.throws(
          () => studioCasesToGate(fakeApprovedStudio, bigCases),
          (err: unknown) => err instanceof ContractError && err.code === "ILLEGAL_TRANSITION",
        );

        // reconcileStudioCases rejects missing COMPILED/APPROVED/QUARANTINED cases unless activeRules or allowRuleSuppressed is provided
        const suppressedCompiled = {
          caseId: "case-old-compiled",
          findingId: "nonai-eliminated-by-rule",
          sourceSha256: wsBig.profile.sourceHash,
          status: "COMPILED" as const,
          updatedAt: new Date().toISOString(),
        };
        const archivedChangedCount = {
          caseId: zeroCase.caseId,
          findingId: zeroCase.findingId,
          sourceSha256: wsBig.profile.sourceHash,
          status: "ARCHIVED" as const,
          updatedAt: new Date().toISOString(),
          uiHints: { affectedCount: zeroCase.affectedCount + 5 },
        };
        assert.throws(
          () => reconcileStudioCases([suppressedCompiled, archivedChangedCount], [zeroCase]),
          (err: unknown) => err instanceof ContractError && err.code === "ILLEGAL_TRANSITION",
          "missing COMPILED case without activeRules/allowRuleSuppressed must fail closed",
        );
        const reconciled = reconcileStudioCases([suppressedCompiled, archivedChangedCount], [zeroCase], {
          allowRuleSuppressed: true,
        });
        assert.equal(reconciled.cases.length, 1);
        assert.equal(reconciled.cases[0].findingId, zeroCase.findingId);
        assert.equal(reconciled.cases[0].status, "pending_review", "ARCHIVED case with changed affectedCount must reopen");
        assert.equal(reconciled.newCases.length, 1, "reopened ARCHIVED case must appear in newCases for caller persistence");
        assert.equal(reconciled.newCases[0].findingId, zeroCase.findingId);
        assert.notEqual(reconciled.newCases[0].caseId, archivedChangedCount.caseId, "reopened ARCHIVED case must receive collision-free caseId");

        // appendHumanGoldenRegression populates semantic fields, respects negations, and persists datasetKey
        const regPath = path.join(testRoot, "semantic_golden_reg.jsonl");
        const skippedZero = applyHumanDecisions(wsBig.profile, [zeroCase], [
          { findingId: zeroCase.findingId, choiceKey: "SKIP", note: "0元表示免费，允许为0，保留原值" },
        ]);
        appendHumanGoldenRegression(regPath, skippedZero, { datasetKey: "big.xlsx:sheet:Sheet1" });
        const negatedZero = applyHumanDecisions(wsBig.profile, [zeroCase], [
          { findingId: zeroCase.findingId, choiceKey: "SKIP", note: "不允许为0，禁止科学计数法，不得放开手机号" },
        ]);
        appendHumanGoldenRegression(regPath, negatedZero, { datasetKey: "big.xlsx:sheet:Sheet1" });
        const regStore = new RuleStore(path.dirname(regPath), { regressionPath: regPath });
        const entries = regStore.readRegressions();
        assert.equal(entries.length, 2);
        assert.equal(entries[0].datasetKey, "big.xlsx:sheet:Sheet1");
        assert.equal(entries[0].numericVerdict?.allowZero, true);
        assert.ok(entries[0].preservedTokens?.includes("0"));
        assert.equal(entries[1].numericVerdict?.allowZero, false, "negated '不允许为0' must set allowZero=false");
        assert.equal(entries[1].numericVerdict?.allowSciNotation, false, "negated '禁止科学计数法' must set allowSciNotation=false");
        assert.equal(entries[1].privacyDecision, "force_exclude", "negated '不得放开' must set force_exclude, not allow_expose");
        const contradictingNumeric = createRuleDraft({
          id: "disallow-zero-conflict",
          type: "numeric_guard",
          column: "金额",
          disallowZero: true,
          action: "quarantine",
          rationale: "金额不能为0",
          sourceCaseId: "different-case-id",
        });
        const bt = await backtestRule({
          ws: wsBig,
          draftRule: contradictingNumeric,
          regressionEntries: [entries[0]],
          datasetKey: "big.xlsx:sheet:Sheet1",
        });
        assert.equal(bt.summary.contradictions, 1, "backtestRule must catch contradiction from populated numericVerdict");
      } finally {
        await wsBig.close();
      }
    } finally {
      await ws.close();
    }
  });

  it("R1 hardening: mixed ambiguous sentinel/all-sentinel hold, short PII/whereSql scrubbing, transactional 3-file rollback, whereSql projection parity, ILIKE/TRY_CAST rejection, and MCP TOCTOU check", async () => {
    const { verifyOpenedGateIdentity } = await import("../src/mcp/read-only-server.js");
    const { ContractError } = await import("../src/contracts/envelope.js");

    // 1. Blocker #1: mixed '无' + '未知' in BOTH all-sentinel-empty-col and sentinel-* must hold for human review
    const mixedCsv = path.join(testRoot, "r1-mixed-sentinel.csv");
    fs.writeFileSync(
      mixedCsv,
      [
        "id,全哨兵列,混合列,数量,标签,姓名,状态",
        "1,无,无,120.0,A,张三,正常",
        "2,未知,未知,99.0,A,李四,正常",
        "3,无,有效,120.0,B,王五,停用",
        "4,未知,有效,88.0,B,赵六,正常",
      ].join("\n") + "\n",
      "utf8",
    );
    const ws = await createWorkspace({
      sourcePath: mixedCsv,
      cacheDir: path.join(testRoot, "cache-r1-mixed"),
    });
    try {
      const probes = await runDeterministicProbes(ws);
      const cases = buildGateCaseFiles(ws.profile, probes.findings, {
        autoApproveDeterministic: true,
        autoQuarantineConflicts: true,
      });

      const allSentCase = cases.find((c) => c.findingId === "nonai-all-sentinel-empty-col");
      assert.ok(allSentCase, "expected nonai-all-sentinel-empty-col finding");
      assert.equal(allSentCase.routingGate, "hold_for_human", "all-sentinel col containing ambiguous '无' must not auto-drop");
      assert.equal(allSentCase.status, "pending_review");

      const mixedColCase = cases.find((c) => c.findingId === "nonai-sentinel-混合列");
      assert.ok(mixedColCase, "expected nonai-sentinel-混合列 finding");
      assert.equal(mixedColCase.routingGate, "hold_for_human", "mixed '无'+'未知' column must hold for human review");
      assert.equal(mixedColCase.status, "pending_review");
      assert.equal(mixedColCase.options.map((o) => o.key).join(","), "A,B,C,SKIP");
      const optA = mixedColCase.options[0].ops[0];
      assert.equal(optA?.op, "NormalizeColumnFormat");
      if (optA?.op === "NormalizeColumnFormat") {
        assert.deepEqual(
          optA.excludeSentinels?.sort(),
          ["-", "--", "/", "无"].sort(),
          "Option A must exclude ALL un-included AMBIGUOUS_SENTINEL_TOKENS so rare unseen tokens stay protected",
        );
      }
      const optB = mixedColCase.options[1].ops[0];
      assert.equal(optB?.op, "NormalizeColumnFormat");
      if (optB?.op === "NormalizeColumnFormat") {
        assert.equal(optB.excludeSentinels, undefined, "Option B normalizes all sentinels including '无'");
      }
      assert.equal(mixedColCase.options[2].ops[0]?.op, "QuarantineRows");

      // 2. Minor #18 + R2 Major #8: whereSql rejects DuckDB-only ILIKE/TRY_CAST and dialect-divergent LIKE
      for (const badWhere of [
        "\"状态\" ILIKE '正常'",
        "\"状态\" LIKE '正常%'",
        "TRY_CAST(\"id\" AS INT) = 1",
      ]) {
        const check = validateRepairOpSchema(ws.profile, {
          op: "MapDictionaryValue",
          findingId: "f-dialect",
          column: "状态",
          mapping: { 正常: "ok" },
          whereSql: badWhere,
          reason: "dialect check",
        });
        assert.equal(check.ok, false, `whereSql must reject non-portable dialect token: ${badWhere}`);
      }

      // 3. M4/M5 + Blocker #2: sequential op projection parity (strip_dot_zero -> MapDictionaryValue whereSql on normalized col)
      //    AND short PII ('张三') + SQL string literals redacted from audit_lineage_log, quarantine_summary_view, and dryRun.opPreviews
      const chainedCases = [
        {
          caseId: "case-chain-1",
          findingId: "nonai-float-drift-数量",
          sourceSha256: ws.profile.sourceHash,
          kind: "format_type" as const,
          severity: "low" as const,
          routingGate: "auto_recommend" as const,
          status: "approved_human" as const,
          title: "剥离数量列.0",
          columns: ["数量"],
          affectedCount: 4,
          options: [],
          selectedOptionKey: "A",
          approvedOps: [
            {
              op: "NormalizeColumnFormat" as const,
              findingId: "nonai-float-drift-数量",
              column: "数量",
              rule: "strip_dot_zero" as const,
              reason: "strip .0",
            },
          ],
          actor: "human-operator" as const,
          updatedAt: new Date().toISOString(),
        },
        {
          caseId: "case-chain-2",
          findingId: "manual-map-label",
          sourceSha256: ws.profile.sourceHash,
          kind: "format_type" as const,
          severity: "low" as const,
          routingGate: "hold_for_human" as const,
          status: "approved_human" as const,
          title: "按归一化数量映射标签",
          columns: ["标签"],
          affectedCount: 1,
          options: [],
          selectedOptionKey: "A",
          approvedOps: [
            {
              op: "MapDictionaryValue" as const,
              findingId: "manual-map-label",
              column: "标签",
              mapping: { A: "Alpha" },
              whereSql: "\"数量\" = '120' AND \"姓名\" = '张三'",
              reason: "仅更新张三对应数量=120的标签",
            },
          ],
          actor: "human-operator" as const,
          updatedAt: new Date().toISOString(),
        },
        {
          caseId: "case-chain-3",
          findingId: "manual-quarantine-name",
          sourceSha256: ws.profile.sourceHash,
          kind: "entity_topology" as const,
          severity: "high" as const,
          routingGate: "hold_for_human" as const,
          status: "quarantined" as const,
          title: "隔离王五异常行",
          columns: ["状态"],
          affectedCount: 1,
          options: [],
          selectedOptionKey: "Q",
          approvedOps: [
            {
              op: "QuarantineRows" as const,
              findingId: "manual-quarantine-name",
              conflictKind: "entity_topology" as const,
              selector: { type: "sql" as const, query: "SELECT id FROM dataset WHERE \"姓名\" = '王五'" },
              reason: "核查王五记录",
            },
          ],
          actor: "human-operator" as const,
          updatedAt: new Date().toISOString(),
        },
      ];

      const txDir = path.join(testRoot, "r1-tx-compile");
      fs.mkdirSync(txDir, { recursive: true });
      const dbPath = path.join(txDir, "verified_gate.duckdb");
      const receiptPath = path.join(txDir, "gate_receipt.json");
      const semanticPath = path.join(txDir, "clinic.semantic.yaml");

      const compiled = await compileVerifiedDuckDbGate({
        sqlitePath: ws.sqlitePath,
        profile: ws.profile,
        healthIndex: computeDataHealthIndex(ws.profile, probes.findings),
        cases: chainedCases,
        findings: probes.findings,
        privacyMode: "offline",
        duckdbPath: dbPath,
        receiptPath,
      });

      // Verify M4/M5 parity: preview and DuckDB clean_verified_view both see '120' (post-strip_dot_zero) in whereSql
      assert.equal(compiled.dryRun.opPreviews[1]?.affectedRows, 1);
      const previewJson = JSON.stringify(compiled.dryRun.opPreviews);
      assert.equal(previewJson.includes("张三"), false, "short PII '张三' must be redacted from dryRun.opPreviews");
      assert.equal(previewJson.includes("王五"), false, "short PII '王五' must be redacted from dryRun.opPreviews");

      const engine = await GateReadOnlyEngine.open({ duckdbPath: dbPath, receiptPath });
      try {
        const cleanRows = await engine.queryVerifiedSql("SELECT id, \"数量\", \"标签\" FROM clean_verified_view ORDER BY id");
        assert.deepEqual(cleanRows.rows, [
          { id: "1", 数量: "120", 标签: "Alpha" },
          { id: "2", 数量: "99", 标签: "A" },
          { id: "4", 数量: "88", 标签: "B" },
        ]);
        const auditRows = await engine.queryVerifiedSql("SELECT * FROM audit_lineage_log");
        const auditText = JSON.stringify(auditRows.rows);
        assert.equal(auditText.includes("张三"), false, "short PII '张三' must never appear in audit_lineage_log");
        assert.equal(auditText.includes("王五"), false, "short PII '王五' must never appear in audit_lineage_log");
        const qSummary = await engine.queryVerifiedSql("SELECT * FROM quarantine_summary_view");
        assert.equal(JSON.stringify(qSummary.rows).includes("王五"), false, "short PII '王五' must never appear in quarantine_summary_view");
      } finally {
        await engine.close();
      }

      // 4. M1 + R2 M6: verifyOpenedGateIdentity rejects file stat swap, chain_head_hash mismatch, audit count mismatch,
      //    content tamper with matching chain_head_hash, and symlinked DuckDB paths
      const verifiedOk = await verifyGateSafe({ duckdbPath: dbPath, receiptPath });
      assert.equal(verifiedOk.ok, true);
      if (verifiedOk.ok) {
        const realStat = fs.statSync(dbPath);
        const canonicalDbPath = fs.realpathSync(dbPath);
        const baseExpected = {
          statBefore: { dev: realStat.dev, ino: realStat.ino, size: realStat.size, mtimeMs: realStat.mtimeMs },
          canonicalDbPath,
          chainHeadHash: verifiedOk.report.chain.headHash,
          chainEntryCount: verifiedOk.report.chain.entryCount,
          conservation: {
            raw: verifiedOk.report.conservation.raw,
            clean: verifiedOk.report.conservation.clean,
            quarantined: verifiedOk.report.conservation.quarantined,
          },
          contentHashes: verifiedOk.report.contentHashes,
        };
        const inst = await DuckDBInstance.create(dbPath, { access_mode: "READ_ONLY" });
        const conn = await inst.connect();
        try {
          // Exact match succeeds
          const okId = await verifyOpenedGateIdentity(conn, dbPath, baseExpected);
          assert.equal(okId.meta.clean_row_count, 3);

          // Inode/file identity mismatch fails closed with CHAIN_BROKEN
          await assert.rejects(
            () =>
              verifyOpenedGateIdentity(conn, dbPath, {
                ...baseExpected,
                statBefore: { ...baseExpected.statBefore, ino: realStat.ino + 1 },
              }),
            (err: unknown) => err instanceof ContractError && err.code === "CHAIN_BROKEN",
          );

          // Chain head hash mismatch fails closed with CHAIN_BROKEN
          await assert.rejects(
            () =>
              verifyOpenedGateIdentity(conn, dbPath, {
                ...baseExpected,
                chainHeadHash: "f".repeat(64),
              }),
            (err: unknown) => err instanceof ContractError && err.code === "CHAIN_BROKEN",
          );

          // Audit entry count mismatch fails closed with CHAIN_BROKEN
          await assert.rejects(
            () =>
              verifyOpenedGateIdentity(conn, dbPath, {
                ...baseExpected,
                chainEntryCount: verifiedOk.report.chain.entryCount + 1,
              }),
            (err: unknown) => err instanceof ContractError && err.code === "CHAIN_BROKEN",
          );

          // Forged content hash mismatch fails closed even when _gate_metadata and chain_head_hash match
          await assert.rejects(
            () =>
              verifyOpenedGateIdentity(conn, dbPath, {
                ...baseExpected,
                contentHashes: {
                  ...baseExpected.contentHashes,
                  clean_verified_view: "e".repeat(64),
                },
              }),
            (err: unknown) => err instanceof ContractError && err.code === "CHAIN_BROKEN",
          );
        } finally {
          conn.closeSync();
          inst.closeSync();
        }

        // Swapped DuckDB content with untouched _gate_metadata/chain_head_hash fails live content-hash check
        const forgedDbPath = path.join(txDir, "forged_content_gate.duckdb");
        fs.copyFileSync(dbPath, forgedDbPath);
        {
          const wInst = await DuckDBInstance.create(forgedDbPath);
          const wConn = await wInst.connect();
          try {
            await wConn.run("UPDATE _repaired_stage_table SET \"标签\" = 'FORGED' WHERE id = '1';");
            await wConn.run("CHECKPOINT;");
          } finally {
            wConn.closeSync();
            wInst.closeSync();
          }
        }
        const forgedStat = fs.statSync(forgedDbPath);
        const fInst = await DuckDBInstance.create(forgedDbPath, { access_mode: "READ_ONLY" });
        const fConn = await fInst.connect();
        try {
          await assert.rejects(
            () =>
              verifyOpenedGateIdentity(fConn, forgedDbPath, {
                ...baseExpected,
                statBefore: { dev: forgedStat.dev, ino: forgedStat.ino, size: forgedStat.size, mtimeMs: forgedStat.mtimeMs },
                canonicalDbPath: fs.realpathSync(forgedDbPath),
              }),
            (err: unknown) => err instanceof ContractError && err.code === "CHAIN_BROKEN",
            "live content hash check must reject tampered clean_verified_view even if metadata and chain_head_hash match",
          );
        } finally {
          fConn.closeSync();
          fInst.closeSync();
          fs.rmSync(forgedDbPath, { force: true });
        }

        // Symlinked DuckDB path rejected at GateReadOnlyEngine.open
        const dbSymlink = path.join(txDir, "symlink_gate.duckdb");
        fs.symlinkSync(dbPath, dbSymlink);
        try {
          await assert.rejects(
            () => GateReadOnlyEngine.open({ duckdbPath: dbSymlink, receiptPath }),
            (err: unknown) => err instanceof ContractError && err.code === "CHAIN_BROKEN",
          );
        } finally {
          fs.rmSync(dbSymlink, { force: true });
        }
      }

      // 5. M2: Transactional 3-artifact rollback restores BOTH duckdb and clinic.semantic.yaml if receipt publish fails
      fs.writeFileSync(
        semanticPath,
        JSON.stringify({ metrics: { keep_me: { column: "数量", dimensions: ["标签"] } }, templates: {} }, null, 2) + "\n",
        "utf8",
      );
      const v1DbBytes = fs.readFileSync(dbPath);
      const v1SemBytes = fs.readFileSync(semanticPath);
      const blockingReceiptDir = path.join(txDir, "receipt-is-dir");
      fs.mkdirSync(blockingReceiptDir, { recursive: true });
      await assert.rejects(() =>
        compileVerifiedDuckDbGate({
          sqlitePath: ws.sqlitePath,
          profile: ws.profile,
          healthIndex: computeDataHealthIndex(ws.profile, probes.findings),
          cases: [],
          findings: probes.findings,
          privacyMode: "offline",
          duckdbPath: dbPath,
          receiptPath: blockingReceiptDir,
        }),
      );
      assert.deepEqual(fs.readFileSync(dbPath), v1DbBytes, "failed receipt publish must roll back verified_gate.duckdb");
      assert.deepEqual(fs.readFileSync(semanticPath), v1SemBytes, "failed receipt publish must roll back clinic.semantic.yaml");
      assert.equal(
        fs.readdirSync(txDir).some((name) => name.includes(".bak.") || name.endsWith(".tmp")),
        false,
        "rollback must leave zero .bak/.tmp artifacts",
      );
    } finally {
      await ws.close();
    }
  });

  it("R2 hardening: rare unseen '无' protection (B1), 2-char ASCII PII 'Li' redaction (B2), symlink-safe metering ledger (M7), and trimmed MapDictionaryValue parity (M9)", async () => {
    const { GateMeteringLedger } = await import("../src/mcp/metering.js");
    const { ContractError } = await import("../src/contracts/envelope.js");

    // 1. B1: Rare unseen '无' outside bounded topValues & sampleRows MUST NOT be normalized by auto-approved sentinel_to_null
    const rareCsv = path.join(testRoot, "r2-rare-wu.csv");
    const rareRows = ["id,备注,联系人姓名,状态"];
    // First 8 rows have frequent unambiguous '未知' (fills finding.sampleRows & profile.sampleRows)
    for (let i = 1; i <= 8; i += 1) {
      rareRows.push(`${i},未知,Li,正常`);
    }
    // Next 20 rows fill topValues(10) and the 1-Han-char patternSketch bucket ('甲','乙','丙','丁') before row 29
    const singleHanFillers = ["甲", "乙", "丙", "丁", "戊", "己", "庚", "辛", "壬", "癸"];
    for (let i = 0; i < 10; i += 1) {
      const rA = 9 + i * 2;
      const rB = rA + 1;
      rareRows.push(`${rA},${singleHanFillers[i]},Yu, A `);
      rareRows.push(`${rB},${singleHanFillers[i]},Yu, A `);
    }
    // Row 29 has rare ambiguous '无' (count=1, outside topValues, profile.sampleRows, finding.sampleRows, AND patternSketch)
    rareRows.push(`29,无,Lu,A`);
    fs.writeFileSync(rareCsv, rareRows.join("\n") + "\n", "utf8");

    const wsRare = await createWorkspace({
      sourcePath: rareCsv,
      cacheDir: path.join(testRoot, "cache-r2-rare"),
    });
    try {
      const noteCol = wsRare.profile.columns.find((c) => c.name === "备注");
      assert.ok(noteCol);
      assert.equal(
        noteCol.topValues.some((tv) => tv.value === "无"),
        false,
        "test fixture requires rare '无' to fall outside topValues",
      );
      assert.equal(
        wsRare.profile.sampleRows.some((r) => r["备注"] === "无"),
        false,
        "test fixture requires rare '无' to fall outside sampleRows",
      );

      const probes = await runDeterministicProbes(wsRare);
      const cases = buildGateCaseFiles(wsRare.profile, probes.findings, {
        autoApproveDeterministic: true,
        autoQuarantineConflicts: true,
      });
      const sentCase = cases.find((c) => c.findingId === "nonai-sentinel-备注");
      assert.ok(sentCase);
      assert.equal(sentCase.status, "approved_auto");
      assert.equal(sentCase.approvedOps[0]?.op, "NormalizeColumnFormat");
      if (sentCase.approvedOps[0]?.op === "NormalizeColumnFormat") {
        assert.deepEqual(
          sentCase.approvedOps[0].excludeSentinels?.sort(),
          ["-", "--", "/", "无"].sort(),
          "auto-approved sentinel_to_null must always exclude all un-included AMBIGUOUS_SENTINEL_TOKENS",
        );
      }

      // B1 (all-sentinel with unobserved distinct values): must hold for human rather than auto-drop
      const unseenAllSentinelProfile = {
        ...wsRare.profile,
        columns: [
          ...wsRare.profile.columns,
          {
            name: "稀疏占位列",
            inferredType: "text" as const,
            nullCount: 0,
            emptyCount: 0,
            distinctCount: 5,
            uniqueRatio: 0.2,
            topValues: [{ value: "暂无信息", count: 15 }, { value: "N/A", count: 7 }],
            patternSketch: [],
          },
        ],
      };
      const fakeAllSentinelFinding = {
        id: "nonai-all-sentinel-empty-col",
        kind: "schema_slice" as const,
        tier: "deterministic" as const,
        severity: "low" as const,
        columns: ["稀疏占位列"],
        title: "全伪空占位列",
        selector: { type: "sql" as const, query: "SELECT id FROM dataset" },
        rootCause: "all sentinel",
        suggestion: "drop",
        affectedCount: 25,
        affectedRatio: 1,
        matchedIds: ["1"],
        sampleRows: [{ id: "1", 稀疏占位列: "暂无信息" }],
      };
      const allSentCases = buildGateCaseFiles(unseenAllSentinelProfile, [fakeAllSentinelFinding], {
        autoApproveDeterministic: true,
      });
      assert.equal(
        allSentCases[0]?.routingGate,
        "hold_for_human",
        "nonai-all-sentinel-empty-col with observed.size < distinctCount must hold for human",
      );
      assert.equal(allSentCases[0]?.status, "pending_review");

      // M9: MapDictionaryValue conflicting trimmed keys rejected; whitespace-bearing key {' A ': 'Alpha'} normalizes both ' A ' and 'A'
      const conflictCheck = validateRepairOpSchema(wsRare.profile, {
        op: "MapDictionaryValue",
        findingId: "f-conflict-map",
        column: "状态",
        mapping: { A: "Alpha", " A ": "Beta" },
        reason: "conflict check",
      });
      assert.equal(conflictCheck.ok, false, "conflicting trimmed MapDictionaryValue keys must be rejected");

      const mapCases = [
        ...cases,
        {
          caseId: "case-r2-map-li",
          findingId: "manual-map-r2",
          sourceSha256: wsRare.profile.sourceHash,
          kind: "format_type" as const,
          severity: "low" as const,
          routingGate: "hold_for_human" as const,
          status: "approved_human" as const,
          title: "规范化状态列并测试Li脱敏",
          columns: ["状态"],
          affectedCount: 21,
          options: [],
          selectedOptionKey: "A",
          approvedOps: [
            {
              op: "MapDictionaryValue" as const,
              findingId: "manual-map-r2",
              column: "状态",
              mapping: { " A ": "Alpha" },
              whereSql: "\"联系人姓名\" <> 'Li'",
              reason: "Contact Li and Link confirmed A -> Alpha",
            },
          ],
          actor: "human-operator" as const,
          updatedAt: new Date().toISOString(),
        },
        {
          caseId: "case-r2-q-yu",
          findingId: "manual-q-r2",
          sourceSha256: wsRare.profile.sourceHash,
          kind: "entity_topology" as const,
          severity: "high" as const,
          routingGate: "hold_for_human" as const,
          status: "quarantined" as const,
          title: "隔离Yu异常记录",
          columns: ["状态"],
          affectedCount: 1,
          options: [],
          selectedOptionKey: "Q",
          approvedOps: [
            {
              op: "QuarantineRows" as const,
              findingId: "manual-q-r2",
              conflictKind: "entity_topology" as const,
              selector: { type: "sql" as const, query: "SELECT id FROM dataset WHERE id = '9' AND \"联系人姓名\" = 'Yu'" },
              reason: "Review owner Yu record",
            },
          ],
          actor: "human-operator" as const,
          updatedAt: new Date().toISOString(),
        },
      ];

      const r2Dir = path.join(testRoot, "r2-rare-gate");
      const r2Db = path.join(r2Dir, "verified_gate.duckdb");
      const r2Receipt = path.join(r2Dir, "gate_receipt.json");
      const compiled = await compileVerifiedDuckDbGate({
        sqlitePath: wsRare.sqlitePath,
        profile: wsRare.profile,
        healthIndex: computeDataHealthIndex(wsRare.profile, probes.findings),
        cases: mapCases,
        findings: probes.findings,
        privacyMode: "offline",
        duckdbPath: r2Db,
        receiptPath: r2Receipt,
      });

      // B2: 2-char ASCII PII 'Li' and 'Yu' scrubbed everywhere while unrelated word 'Link' stays intact
      const opPreviewsText = JSON.stringify(compiled.dryRun.opPreviews);
      assert.equal(/\bLi\b/.test(opPreviewsText), false, "2-char ASCII PII 'Li' must be redacted in dryRun.opPreviews");
      assert.equal(/\bYu\b/.test(opPreviewsText), false, "2-char ASCII PII 'Yu' must be redacted in dryRun.opPreviews");
      assert.equal(opPreviewsText.includes("Link"), true, "word-boundary ASCII matching must not corrupt 'Link'");

      const engine = await GateReadOnlyEngine.open({ duckdbPath: r2Db, receiptPath: r2Receipt });
      try {
        // B1 verified in compiled DuckDB: frequent '未知' -> NULL, rare unseen '无' at row 29 preserved!
        const r1 = await engine.queryVerifiedSql("SELECT id, \"备注\", \"状态\" FROM clean_verified_view WHERE id IN ('1', '28', '29') ORDER BY CAST(id AS INT)");
        assert.equal(r1.rows.find((r) => String(r.id) === "1")?.["备注"], null, "unambiguous '未知' must normalize to NULL");
        assert.equal(r1.rows.find((r) => String(r.id) === "29")?.["备注"], "无", "rare unseen '无' outside topValues/sampleRows must survive untouched");
        // M9 verified in compiled DuckDB: whitespace-bearing mapping key {' A ': 'Alpha'} mapped BOTH ' A ' (row 28) and 'A' (row 29)!
        assert.equal(r1.rows.find((r) => String(r.id) === "28")?.["状态"], "Alpha");
        assert.equal(r1.rows.find((r) => String(r.id) === "29")?.["状态"], "Alpha");

        // B2 verified in audit_lineage_log & quarantine_summary_view
        const auditText = JSON.stringify((await engine.queryVerifiedSql("SELECT * FROM audit_lineage_log")).rows);
        assert.equal(/\bLi\b/.test(auditText), false, "2-char ASCII PII 'Li' must never leak into audit_lineage_log");
        assert.equal(/\bYu\b/.test(auditText), false, "2-char ASCII PII 'Yu' must never leak into audit_lineage_log");
        assert.equal(auditText.includes("Link"), true);
        const qText = JSON.stringify((await engine.queryVerifiedSql("SELECT * FROM quarantine_summary_view")).rows);
        assert.equal(/\bYu\b/.test(qText), false, "2-char ASCII PII 'Yu' must never leak into quarantine_summary_view");
      } finally {
        await engine.close();
      }

      // M7: Symlinked gate_metering.sqlite is rejected both directly and via GateReadOnlyEngine.open
      const decoyTarget = path.join(r2Dir, "decoy_target.txt");
      fs.writeFileSync(decoyTarget, "DO_NOT_TOUCH", "utf8");
      const meterSymlink = path.join(r2Dir, "symlink_metering.sqlite");
      fs.symlinkSync(decoyTarget, meterSymlink);
      try {
        assert.throws(
          () => new GateMeteringLedger(meterSymlink),
          (err: unknown) => err instanceof ContractError && err.code === "SCHEMA_INVALID",
          "GateMeteringLedger must refuse symlinked sqlite path",
        );
        await assert.rejects(
          () => GateReadOnlyEngine.open({ duckdbPath: r2Db, receiptPath: r2Receipt, meteringPath: meterSymlink }),
          (err: unknown) => err instanceof ContractError && err.code === "SCHEMA_INVALID",
          "GateReadOnlyEngine.open must refuse symlinked meteringPath",
        );
        assert.equal(fs.readFileSync(decoyTarget, "utf8"), "DO_NOT_TOUCH", "symlink target must remain untouched");
      } finally {
        fs.rmSync(meterSymlink, { force: true });
        fs.rmSync(decoyTarget, { force: true });
      }
    } finally {
      await wsRare.close();
    }
  });

  it("R3 hardening: opened-conn view check (B1), late-discovered sensitive backfill (M3), ambiguous-only label & unobserved all-sentinel (M4/#14), forbidden unquoted SQL ops (M10), and tab trim parity (M11)", async () => {
    const { verifyOpenedGateIdentity } = await import("../src/mcp/read-only-server.js");
    const { ContractError } = await import("../src/contracts/envelope.js");
    const { createRuleDraft } = await import("../src/rules/schema.js");

    // 1. M3 + M11: Late-discovered sensitive column ('联系备注' has 'Li' on row 1 and phone on row 200)
    //    AND tab-wrapped cell '\tA\t' parity across preview and DuckDB compilation
    const lateCsv = path.join(testRoot, "r3-late-pii.csv");
    const lateRows = ["id,联系备注,状态,like,label"];
    lateRows.push("1,Li,\tA\t,yes,alpha");
    lateRows.push("2,正常备注_2,  A  ,no,beta");
    for (let i = 3; i <= 199; i += 1) {
      lateRows.push(`${i},正常备注_${i},正常,no,gamma`);
    }
    // Row 200 reveals '联系备注' contains a phone number far outside topValues & sampleRows!
    lateRows.push("200,13800138000,正常,no,delta");
    fs.writeFileSync(lateCsv, lateRows.join("\n") + "\n", "utf8");

    const wsLate = await createWorkspace({
      sourcePath: lateCsv,
      cacheDir: path.join(testRoot, "cache-r3-late"),
    });
    try {
      // M10: Forbidden unquoted SQL operators take precedence even when a column is literally named 'like'
      for (const badWhere of [
        "\"label\" like 'a%'",
        "\"label\" ILIKE 'a%'",
        "\"label\" glob 'a*'",
        "\"label\" regexp 'a'",
        "\"label\" rlike 'a'",
        "\"label\" match 'a'",
      ]) {
        const res = validateRepairOpSchema(wsLate.profile, {
          op: "MapDictionaryValue",
          findingId: "f-m10",
          column: "label",
          mapping: { alpha: "ALPHA" },
          whereSql: badWhere,
          reason: "test forbidden unquoted op",
        });
        assert.equal(res.ok, false, `unquoted operator must be rejected even with column 'like': ${badWhere}`);
      }
      // Properly double-quoted column "like" IS still allowed
      const quotedLikeCol = validateRepairOpSchema(wsLate.profile, {
        op: "MapDictionaryValue",
        findingId: "f-m10-ok",
        column: "label",
        mapping: { alpha: "ALPHA" },
        whereSql: "\"like\" = 'yes'",
        reason: "quoted column named like",
      });
      assert.equal(quotedLikeCol.ok, true, quotedLikeCol.ok ? "" : quotedLikeCol.reason);

      // M4 + Minor #14: Ambiguous-only Option A explicitly names observed ambiguous tokens;
      // nonai-all-sentinel-empty-col ALWAYS holds when hasUnobservedDistinct even if all 4 ambiguous tokens are included
      const ambOnlyProfile = {
        ...wsLate.profile,
        columns: [
          ...wsLate.profile.columns,
          {
            name: "仅无列",
            inferredType: "text" as const,
            nullCount: 0,
            emptyCount: 0,
            distinctCount: 2,
            uniqueRatio: 0.01,
            topValues: [{ value: "无", count: 10 }, { value: "有效", count: 190 }],
            patternSketch: [],
          },
          {
            name: "未观测全占位列",
            inferredType: "text" as const,
            nullCount: 0,
            emptyCount: 0,
            distinctCount: 5,
            uniqueRatio: 0.025,
            topValues: [{ value: "暂无信息", count: 100 }, { value: "N/A", count: 90 }],
            patternSketch: [],
          },
        ],
      };
      const ambOnlyFindings = [
        {
          id: "nonai-sentinel-仅无列",
          kind: "field_pollution" as const,
          tier: "deterministic" as const,
          severity: "medium" as const,
          columns: ["仅无列"],
          title: "疑似语义占位词",
          selector: { type: "sql" as const, query: "SELECT id FROM dataset" },
          rootCause: "ambiguous",
          suggestion: "review",
          affectedCount: 10,
          affectedRatio: 0.05,
          matchedIds: ["1"],
          sampleRows: [{ id: "1", 仅无列: "无" }],
        },
        {
          id: "nonai-all-sentinel-empty-col",
          kind: "schema_slice" as const,
          tier: "deterministic" as const,
          severity: "low" as const,
          columns: ["未观测全占位列"],
          title: "全伪空占位列",
          selector: { type: "sql" as const, query: "SELECT id FROM dataset" },
          rootCause: "all sentinel",
          suggestion: "drop",
          affectedCount: 200,
          affectedRatio: 1,
          matchedIds: ["1"],
          sampleRows: [{ id: "1", 未观测全占位列: "暂无信息" }],
        },
      ];
      const includeAll4Ambiguous = {
        ...createRuleDraft({
          id: "incl-all-4",
          type: "sentinel_override",
          column: "未观测全占位列",
          includeTokens: ["-", "--", "/", "无"],
          rationale: "全部纳入",
        }),
        stage: "enforced" as const,
      };
      const r3BuiltCases = buildGateCaseFiles(ambOnlyProfile, ambOnlyFindings, {
        autoApproveDeterministic: true,
        rules: [includeAll4Ambiguous],
      });
      const ambOnlyCase = r3BuiltCases.find((c) => c.findingId === "nonai-sentinel-仅无列");
      assert.ok(ambOnlyCase);
      assert.equal(ambOnlyCase.routingGate, "hold_for_human");
      assert.match(ambOnlyCase.options[0]?.label ?? "", /疑似语义占位词.*'无'.*其余未观测歧义词保持原值/);
      if (ambOnlyCase.options[0]?.ops[0]?.op === "NormalizeColumnFormat") {
        assert.deepEqual(ambOnlyCase.options[0].ops[0].excludeSentinels?.sort(), ["-", "--", "/"].sort());
      }
      const allSentUnobsCase = r3BuiltCases.find((c) => c.findingId === "nonai-all-sentinel-empty-col");
      assert.ok(allSentUnobsCase);
      assert.equal(
        allSentUnobsCase.routingGate,
        "hold_for_human",
        "nonai-all-sentinel-empty-col with hasUnobservedDistinct must ALWAYS hold even if all 4 ambiguous tokens are included",
      );

      // Compile gate with M3 (late-discovered sensitive '联系备注' containing 'Li' on row 1) + M11 ('\tA\t' vs '  A  ')
      const lateCases = [
        {
          caseId: "case-r3-m11",
          findingId: "manual-map-r3",
          sourceSha256: wsLate.profile.sourceHash,
          kind: "format_type" as const,
          severity: "low" as const,
          routingGate: "hold_for_human" as const,
          status: "approved_human" as const,
          title: "映射状态并测试回填Li脱敏",
          columns: ["状态"],
          affectedCount: 1,
          options: [],
          selectedOptionKey: "A",
          approvedOps: [
            {
              op: "MapDictionaryValue" as const,
              findingId: "manual-map-r3",
              column: "状态",
              mapping: { A: "Alpha" },
              reason: "Contact Li and Link approved A -> Alpha",
            },
          ],
          actor: "human-operator" as const,
          updatedAt: new Date().toISOString(),
        },
        {
          caseId: "case-r3-q",
          findingId: "manual-q-r3",
          sourceSha256: wsLate.profile.sourceHash,
          kind: "entity_topology" as const,
          severity: "high" as const,
          routingGate: "hold_for_human" as const,
          status: "quarantined" as const,
          title: "隔离异常行",
          columns: ["label"],
          affectedCount: 1,
          options: [],
          selectedOptionKey: "Q",
          approvedOps: [
            {
              op: "QuarantineRows" as const,
              findingId: "manual-q-r3",
              conflictKind: "entity_topology" as const,
              selector: { type: "sql" as const, query: "SELECT id FROM dataset WHERE id = '3'" },
              reason: "Check owner Li record",
            },
          ],
          actor: "human-operator" as const,
          updatedAt: new Date().toISOString(),
        },
      ];
      const r3Dir = path.join(testRoot, "r3-late-gate");
      const r3Db = path.join(r3Dir, "verified_gate.duckdb");
      const r3Receipt = path.join(r3Dir, "gate_receipt.json");
      const compiled = await compileVerifiedDuckDbGate({
        sqlitePath: wsLate.sqlitePath,
        profile: wsLate.profile,
        healthIndex: computeDataHealthIndex(wsLate.profile, []),
        cases: lateCases,
        findings: [],
        privacyMode: "offline",
        duckdbPath: r3Db,
        receiptPath: r3Receipt,
      });

      // M3: 'Li' from row 1 of late-discovered sensitive col '联系备注' (detected at row 200) is masked in opPreviews, audit_lineage_log, and quarantine_summary_view!
      assert.equal(compiled.meta.excluded_sensitive_columns.includes("联系备注"), true);
      const opPrevText = JSON.stringify(compiled.dryRun.opPreviews);
      assert.equal(/\bLi\b/.test(opPrevText), false, "late-discovered sensitive col backfill must mask 'Li' in opPreviews");
      assert.equal(opPrevText.includes("Link"), true);
      // M11: preview only affected row 2 ('  A  '), NOT row 1 ('\tA\t')
      assert.equal(compiled.dryRun.opPreviews[0]?.affectedRows, 1);

      const engine = await GateReadOnlyEngine.open({ duckdbPath: r3Db, receiptPath: r3Receipt });
      try {
        // M11: in compiled DuckDB clean_verified_view, row 1 ('\tA\t') is untouched while row 2 ('  A  ') -> 'Alpha'
        const rows = await engine.queryVerifiedSql("SELECT id, \"状态\" FROM clean_verified_view WHERE id IN ('1', '2') ORDER BY CAST(id AS INT)");
        assert.equal(rows.rows.find((r) => String(r.id) === "1")?.["状态"], "\tA\t", "SQL TRIM must preserve tabs on row 1");
        assert.equal(rows.rows.find((r) => String(r.id) === "2")?.["状态"], "Alpha", "SQL TRIM must match ASCII spaces on row 2");

        // M3: 'Li' never leaks in audit_lineage_log or quarantine_summary_view
        const auditDump = JSON.stringify((await engine.queryVerifiedSql("SELECT * FROM audit_lineage_log")).rows);
        assert.equal(/\bLi\b/.test(auditDump), false, "late-discovered sensitive col backfill must mask 'Li' in audit_lineage_log");
        assert.equal(auditDump.includes("Link"), true);
        const qDump = JSON.stringify((await engine.queryVerifiedSql("SELECT * FROM quarantine_summary_view")).rows);
        assert.equal(/\bLi\b/.test(qDump), false, "late-discovered sensitive col backfill must mask 'Li' in quarantine_summary_view");
      } finally {
        await engine.close();
      }

      // B1: Tampering quarantine_summary_view to expose raw_record_json (while leaving all 3 content hashes,
      //     _gate_metadata, and audit_lineage_log untouched!) MUST fail closed in BOTH verifyOpenedGateIdentity and GateReadOnlyEngine.open!
      const verifiedR3 = await verifyGateSafe({ duckdbPath: r3Db, receiptPath: r3Receipt });
      assert.equal(verifiedR3.ok, true);
      if (verifiedR3.ok) {
        const badViewDb = path.join(r3Dir, "tampered_qview.duckdb");
        fs.copyFileSync(r3Db, badViewDb);
        {
          const wInst = await DuckDBInstance.create(badViewDb);
          const wConn = await wInst.connect();
          try {
            await wConn.run(
              "CREATE OR REPLACE VIEW quarantine_summary_view AS SELECT _row_id, primary_key_value, finding_id, conflict_kind, quarantine_reason, quarantined_at, raw_record_json FROM quarantine_conflicts;",
            );
            await wConn.run("CHECKPOINT;");
          } finally {
            wConn.closeSync();
            wInst.closeSync();
          }
        }
        const badStat = fs.statSync(badViewDb);
        const bInst = await DuckDBInstance.create(badViewDb, { access_mode: "READ_ONLY" });
        const bConn = await bInst.connect();
        try {
          await assert.rejects(
            () =>
              verifyOpenedGateIdentity(bConn, badViewDb, {
                statBefore: { dev: badStat.dev, ino: badStat.ino, size: badStat.size, mtimeMs: badStat.mtimeMs },
                canonicalDbPath: fs.realpathSync(badViewDb),
                chainHeadHash: verifiedR3.report.chain.headHash,
                chainEntryCount: verifiedR3.report.chain.entryCount,
                conservation: {
                  raw: verifiedR3.report.conservation.raw,
                  clean: verifiedR3.report.conservation.clean,
                  quarantined: verifiedR3.report.conservation.quarantined,
                },
                contentHashes: verifiedR3.report.contentHashes,
              }),
            (err: unknown) => err instanceof ContractError && err.code === "CHAIN_BROKEN",
            "verifyOpenedGateIdentity must reject quarantine_summary_view exposing raw_record_json even when content hashes & chain match",
          );
        } finally {
          bConn.closeSync();
          bInst.closeSync();
        }
        await assert.rejects(
          () => GateReadOnlyEngine.open({ duckdbPath: badViewDb }),
          (err: unknown) => err instanceof ContractError && err.code === "CHAIN_BROKEN",
          "GateReadOnlyEngine.open must fail closed when quarantine_summary_view exposes raw_record_json",
        );
        fs.rmSync(badViewDb, { force: true });
      }
    } finally {
      await wsLate.close();
    }
  });

  it("R4 hardening: truncated >80-char topValues false-coverage hold (M1) and 0-row clean_verified_view column parity check (Minor #5)", async () => {
    const { verifyOpenedGateIdentity } = await import("../src/mcp/read-only-server.js");
    const { ContractError } = await import("../src/contracts/envelope.js");

    // 1. R4 M1: 8 distinct >80-char '暂无...' values (truncated in topValues with '…') + 1 rare unseen '无'
    //    Even when raw sampleRows + truncated topValues would inflate observed.size >= distinctCount (10 >= 9),
    //    nonai-all-sentinel-empty-col MUST hold for human review.
    const longCsv = path.join(testRoot, "r4-truncated-topvalues.csv");
    const longRows = ["id,长占位列"];
    for (let i = 1; i <= 8; i += 1) {
      const longSentinel = `暂无详细信息说明文本_${String(i).padStart(2, "0")}_${"甲".repeat(82)}`;
      longRows.push(`${i * 2 - 1},${longSentinel}`);
      longRows.push(`${i * 2},${longSentinel}`);
    }
    longRows.push("17,无");
    fs.writeFileSync(longCsv, longRows.join("\n") + "\n", "utf8");

    const wsLong = await createWorkspace({
      sourcePath: longCsv,
      cacheDir: path.join(testRoot, "cache-r4-long"),
    });
    try {
      const col = wsLong.profile.columns.find((c) => c.name === "长占位列");
      assert.ok(col);
      // Construct profile snapshot where topValues holds the 8 csv-loader-truncated 80-char '...' entries
      // (omitting rare '无') while sampleRows holds raw untruncated strings so naive observed.size >= distinctCount.
      const truncatedTopValues = col.topValues
        .filter((tv) => tv.value !== "无")
        .slice(0, 8);
      assert.equal(truncatedTopValues.length, 8);
      assert.ok(
        truncatedTopValues.every((tv) => tv.value.length === 80 && tv.value.endsWith("...")),
        "csv-loader must truncate >80-char topValues entries to 80 chars ending in ASCII '...'",
      );
      const craftedProfile = {
        ...wsLong.profile,
        columns: wsLong.profile.columns.map((c) =>
          c.name === "长占位列"
            ? { ...c, distinctCount: 9, topValues: truncatedTopValues, patternSketch: [] }
            : c,
        ),
        sampleRows: wsLong.profile.sampleRows.filter((r) => r["长占位列"] !== "无"),
      };
      const allSentinelFinding = {
        id: "nonai-all-sentinel-empty-col",
        kind: "schema_slice" as const,
        tier: "deterministic" as const,
        severity: "low" as const,
        columns: ["长占位列"],
        title: "全伪空占位列",
        selector: { type: "sql" as const, query: "SELECT id FROM dataset" },
        rootCause: "all sentinel",
        suggestion: "drop",
        affectedCount: 17,
        affectedRatio: 1,
        matchedIds: ["1"],
        sampleRows: craftedProfile.sampleRows.slice(0, 5),
      };
      const built = buildGateCaseFiles(craftedProfile, [allSentinelFinding], {
        autoApproveDeterministic: true,
      });
      assert.equal(built[0]?.routingGate, "hold_for_human", "truncated >80-char topValues must never bypass hold_for_human");
      assert.equal(built[0]?.status, "pending_review");

      // R6 Minor: Independently test BOTH truncation guard branches when distinctTop.size === colStats.distinctCount
      // (a) Isolated Unicode ellipsis branch: length < 80 (exact 78 <= 80), endsWith("…") === true
      const unicodeEllipsisTop = [
        { value: `暂无详细信息_1_${"甲".repeat(68)}…`, count: 10 },
        { value: `暂无详细信息_2_${"乙".repeat(68)}…`, count: 7 },
      ];
      for (const tv of unicodeEllipsisTop) {
        assert.equal(tv.value.length, 78);
        assert.ok(tv.value.length < 80 && tv.value.endsWith("…"));
      }
      const unicodeEllipsisSamples = [
        { id: "1", 长占位列: unicodeEllipsisTop[0].value },
        { id: "2", 长占位列: unicodeEllipsisTop[1].value },
      ];
      const unicodeEllipsisProfile = {
        ...wsLong.profile,
        columns: wsLong.profile.columns.map((c) =>
          c.name === "长占位列"
            ? {
                ...c,
                distinctCount: 2,
                topValues: unicodeEllipsisTop,
                patternSketch: [],
              }
            : c,
        ),
        sampleRows: unicodeEllipsisSamples,
      };
      const builtUnicodeEllipsis = buildGateCaseFiles(
        unicodeEllipsisProfile,
        [{ ...allSentinelFinding, sampleRows: unicodeEllipsisSamples }],
        { autoApproveDeterministic: true },
      );
      assert.equal(
        builtUnicodeEllipsis[0]?.routingGate,
        "hold_for_human",
        "isolated Unicode '…' truncation guard (length < 80) must hold when distinctTop.size === distinctCount",
      );
      assert.equal(builtUnicodeEllipsis[0]?.status, "pending_review");

      // (b) Isolated length guard branch: length === 83 (> 80), ending in ASCII '...' without Unicode '…'
      const asciiLongTop = [
        { value: `暂无详细信息_1_${"甲".repeat(71)}...`, count: 10 },
        { value: `暂无详细信息_2_${"乙".repeat(71)}...`, count: 7 },
      ];
      for (const tv of asciiLongTop) {
        assert.equal(tv.value.length, 83);
        assert.ok(tv.value.length > 80 && tv.value.endsWith("...") && !tv.value.endsWith("…"));
      }
      const asciiLongSamples = [
        { id: "1", 长占位列: asciiLongTop[0].value },
        { id: "2", 长占位列: asciiLongTop[1].value },
      ];
      const asciiLongProfile = {
        ...wsLong.profile,
        columns: wsLong.profile.columns.map((c) =>
          c.name === "长占位列"
            ? {
                ...c,
                distinctCount: 2,
                topValues: asciiLongTop,
                patternSketch: [],
              }
            : c,
        ),
        sampleRows: asciiLongSamples,
      };
      const builtAsciiLong = buildGateCaseFiles(
        asciiLongProfile,
        [{ ...allSentinelFinding, sampleRows: asciiLongSamples }],
        { autoApproveDeterministic: true },
      );
      assert.equal(
        builtAsciiLong[0]?.routingGate,
        "hold_for_human",
        "isolated >80-char ASCII '...' length guard must hold when distinctTop.size === distinctCount",
      );
      assert.equal(builtAsciiLong[0]?.status, "pending_review");

      // Positive control: 2 short untruncated unambiguous sentinels with distinctTop.size === distinctCount auto-recommend cleanly
      const shortControlProfile = {
        ...wsLong.profile,
        columns: wsLong.profile.columns.map((c) =>
          c.name === "长占位列"
            ? {
                ...c,
                distinctCount: 2,
                topValues: [
                  { value: "暂无信息", count: 10 },
                  { value: "N/A", count: 7 },
                ],
                patternSketch: [],
              }
            : c,
        ),
        sampleRows: [{ id: "1", 长占位列: "暂无信息" }, { id: "2", 长占位列: "N/A" }],
      };
      const shortControlFinding = {
        ...allSentinelFinding,
        sampleRows: [{ id: "1", 长占位列: "暂无信息" }, { id: "2", 长占位列: "N/A" }],
      };
      const builtControl = buildGateCaseFiles(shortControlProfile, [shortControlFinding], {
        autoApproveDeterministic: true,
      });
      assert.equal(builtControl[0]?.routingGate, "auto_recommend");
      assert.equal(builtControl[0]?.status, "approved_auto");
    } finally {
      await wsLong.close();
    }

    // 1b. R5 Major: reconcileStudioCases invalidates COMPILED auto-origin cases when baseline.routingGate === "hold_for_human"
    //     (with identical affectedCount & findingFingerprint), while preserving human-origin COMPILED cases.
    {
      const { reconcileStudioCases, studioCasesToGate } = await import("../src/state-machine.js");
      const sha = "a".repeat(64);
      const holdBaseline: import("../src/types.js").GateCaseFile = {
        caseId: "case-r5-compiled-sent",
        findingId: "nonai-sentinel-备注",
        sourceSha256: sha,
        kind: "field_pollution",
        severity: "medium",
        routingGate: "hold_for_human",
        status: "pending_review",
        title: "备注列伪空值",
        columns: ["备注"],
        affectedCount: 4,
        findingFingerprint: "fp-r5-same",
        options: [
          {
            key: "A",
            label: "归一为 NULL",
            ops: [
              {
                op: "NormalizeColumnFormat",
                findingId: "nonai-sentinel-备注",
                column: "备注",
                rule: "sentinel_to_null",
                reason: "sentinel",
              },
            ],
          },
        ],
        selectedOptionKey: null,
        approvedOps: [],
        actor: "unassigned",
        updatedAt: "2026-12-06T00:00:00Z",
      };

      // (a) COMPILED via evidence transition from AUTO_APPROVED -> invalidated & reopened as pending_review
      const compiledAutoEvidence: import("../src/contracts/case.js").Case = {
        caseId: "case-r5-auto-ev",
        findingId: "nonai-sentinel-备注",
        sourceSha256: sha,
        status: "COMPILED",
        updatedAt: "2026-12-06T00:00:00Z",
        evidence: [{ transition: "COMPILED", from: "AUTO_APPROVED" }],
        uiHints: {
          affectedCount: 4,
          findingFingerprint: "fp-r5-same",
          actor: "deterministic-auto",
          selectedOptionKey: "A",
        },
      };
      const resAutoEv = reconcileStudioCases([compiledAutoEvidence], [holdBaseline]);
      assert.equal(resAutoEv.cases.length, 1);
      assert.equal(
        resAutoEv.cases[0].status,
        "pending_review",
        "COMPILED auto-origin (evidence) must reopen to pending_review when baseline routingGate is hold_for_human",
      );
      assert.equal(resAutoEv.newCases.length, 1);
      assert.equal(resAutoEv.reconciledStudioCases.length, 1);
      assert.equal(resAutoEv.reconciledStudioCases[0].status, "AWAITING_HUMAN");

      // (b) COMPILED without evidence, actor === "deterministic-auto" fallback -> invalidated & reopened as pending_review
      const compiledAutoFallback: import("../src/contracts/case.js").Case = {
        caseId: "case-r5-auto-fb",
        findingId: "nonai-sentinel-备注",
        sourceSha256: sha,
        status: "COMPILED",
        updatedAt: "2026-12-06T00:00:00Z",
        uiHints: {
          affectedCount: 4,
          findingFingerprint: "fp-r5-same",
          actor: "deterministic-auto",
          selectedOptionKey: "A",
        },
      };
      const resAutoFb = reconcileStudioCases([compiledAutoFallback], [holdBaseline]);
      assert.equal(resAutoFb.cases.length, 1);
      assert.equal(
        resAutoFb.cases[0].status,
        "pending_review",
        "COMPILED auto-origin (uiHints actor fallback) must reopen to pending_review when baseline routingGate is hold_for_human",
      );
      assert.equal(resAutoFb.newCases.length, 1);
      assert.equal(resAutoFb.reconciledStudioCases.length, 1);
      assert.equal(resAutoFb.reconciledStudioCases[0].status, "AWAITING_HUMAN");

      // (c1) COMPILED with human origin via evidence (from: "APPROVED") -> retained, NOT reopened
      const compiledHumanEvidence: import("../src/contracts/case.js").Case = {
        caseId: "case-r5-human-ev",
        findingId: "nonai-sentinel-备注",
        sourceSha256: sha,
        status: "COMPILED",
        updatedAt: "2026-12-06T00:00:00Z",
        evidence: [{ transition: "COMPILED", from: "APPROVED" }],
        uiHints: {
          affectedCount: 4,
          findingFingerprint: "fp-r5-same",
          actor: "human-operator",
          selectedOptionKey: "A",
        },
      };
      const resHumanEv = reconcileStudioCases([compiledHumanEvidence], [holdBaseline]);
      assert.equal(resHumanEv.cases.length, 1);
      assert.equal(resHumanEv.cases[0].status, "approved_human");
      assert.equal(resHumanEv.cases[0].actor, "human-operator");
      assert.equal(resHumanEv.newCases.length, 0);

      // (c2) COMPILED with human origin via actor fallback (no evidence) -> retained, NOT reopened
      const compiledHumanFallback: import("../src/contracts/case.js").Case = {
        caseId: "case-r5-human-fb",
        findingId: "nonai-sentinel-备注",
        sourceSha256: sha,
        status: "COMPILED",
        updatedAt: "2026-12-06T00:00:00Z",
        uiHints: {
          affectedCount: 4,
          findingFingerprint: "fp-r5-same",
          actor: "human-operator",
          selectedOptionKey: "A",
        },
      };
      const resHumanFb = reconcileStudioCases([compiledHumanFallback], [holdBaseline]);
      assert.equal(resHumanFb.cases.length, 1);
      assert.equal(resHumanFb.cases[0].status, "approved_human");
      assert.equal(resHumanFb.cases[0].actor, "human-operator");
      assert.equal(resHumanFb.newCases.length, 0);

      // (d) R6 Major: Invalidated auto-origin COMPILED + matching non-drifted ARCHIVED (both orders)
      //     must retain ONLY the single ARCHIVED ('skipped') record with zero reopened duplicates;
      //     when the ARCHIVED record has drifted, reopen ONCE cleanly.
      const archivedNonDrifted: import("../src/contracts/case.js").Case = {
        caseId: "case-r6-archived-valid",
        findingId: "nonai-sentinel-备注",
        sourceSha256: sha,
        status: "ARCHIVED",
        updatedAt: "2026-12-06T00:01:00Z",
        uiHints: {
          affectedCount: 4,
          findingFingerprint: "fp-r5-same",
        },
      };
      const archivedDrifted: import("../src/contracts/case.js").Case = {
        caseId: "case-r6-archived-drifted",
        findingId: "nonai-sentinel-备注",
        sourceSha256: sha,
        status: "ARCHIVED",
        updatedAt: "2026-12-06T00:01:00Z",
        uiHints: {
          affectedCount: 99,
          findingFingerprint: "fp-r6-drifted",
        },
      };

      const resAutoThenArchived = reconcileStudioCases(
        [compiledAutoEvidence, archivedNonDrifted],
        [holdBaseline],
      );
      assert.equal(resAutoThenArchived.cases.length, 1);
      assert.equal(
        resAutoThenArchived.cases[0].status,
        "skipped",
        "[COMPILED(auto), ARCHIVED(non-drifted)] must retain single ARCHIVED ('skipped') without infinite reopen",
      );
      assert.equal(resAutoThenArchived.newCases.length, 0);
      assert.equal(resAutoThenArchived.reconciledStudioCases.length, 1);
      assert.equal(resAutoThenArchived.reconciledStudioCases[0].status, "ARCHIVED");

      const resArchivedThenAuto = reconcileStudioCases(
        [archivedNonDrifted, compiledAutoEvidence],
        [holdBaseline],
      );
      assert.equal(resArchivedThenAuto.cases.length, 1);
      assert.equal(
        resArchivedThenAuto.cases[0].status,
        "skipped",
        "[ARCHIVED(non-drifted), COMPILED(auto)] must retain single ARCHIVED ('skipped') with zero reopened duplicates",
      );
      assert.equal(resArchivedThenAuto.newCases.length, 0);
      assert.equal(resArchivedThenAuto.reconciledStudioCases.length, 1);
      assert.equal(resArchivedThenAuto.reconciledStudioCases[0].status, "ARCHIVED");

      const resAutoThenDriftedArchived = reconcileStudioCases(
        [compiledAutoEvidence, archivedDrifted],
        [holdBaseline],
      );
      assert.equal(resAutoThenDriftedArchived.cases.length, 1);
      assert.equal(
        resAutoThenDriftedArchived.cases[0].status,
        "pending_review",
        "[COMPILED(auto), ARCHIVED(drifted)] must reopen cleanly once",
      );
      assert.equal(resAutoThenDriftedArchived.newCases.length, 1);
      assert.equal(resAutoThenDriftedArchived.reconciledStudioCases.length, 1);
      assert.equal(resAutoThenDriftedArchived.reconciledStudioCases[0].status, "AWAITING_HUMAN");

      // (e) R6 Minor: Drifted COMPILED case with non-array uiHints.approvedOps ({}) and no COMPILED transition evidence
      //     must not throw TypeError in resolveCompiledPriorStatus and must reopen cleanly as pending_review.
      const compiledNonArrayApprovedOps: import("../src/contracts/case.js").Case = {
        caseId: "case-r6-malformed-ops",
        findingId: "nonai-sentinel-备注",
        sourceSha256: sha,
        status: "COMPILED",
        updatedAt: "2026-12-06T00:00:00Z",
        uiHints: {
          actor: "human-operator",
          selectedOptionKey: "A",
          approvedOps: {},
          affectedCount: 999,
        },
      };
      const resMalformedOps = reconcileStudioCases([compiledNonArrayApprovedOps], [holdBaseline]);
      assert.equal(resMalformedOps.cases.length, 1);
      assert.equal(resMalformedOps.cases[0].status, "pending_review");
      assert.equal(resMalformedOps.newCases.length, 1);
      assert.equal(resMalformedOps.reconciledStudioCases.length, 1);
      assert.equal(resMalformedOps.reconciledStudioCases[0].status, "AWAITING_HUMAN");

      // (f) R7 Major: Non-drifted COMPILED case with malformed uiHints.approvedOps ({} or invalid element)
      //     and selectedOptionKey: "B" (QuarantineRows) must fail closed in studioCasesToGate (never falling
      //     back to Option A approved_human) and cleanly reopen as pending_review in reconcileStudioCases.
      const multiOptionBaseline: import("../src/types.js").GateCaseFile = {
        ...holdBaseline,
        options: [
          ...holdBaseline.options,
          {
            key: "B",
            label: "隔离相关记录",
            ops: [
              {
                op: "QuarantineRows",
                findingId: "nonai-sentinel-备注",
                conflictKind: "field_pollution",
                selector: { type: "sql", query: "SELECT id FROM dataset" },
                reason: "quarantine",
              },
            ],
          },
        ],
      };
      const nonDriftedMalformedCompiled: import("../src/contracts/case.js").Case = {
        caseId: "case-r7-nondrifted-malformed-ops",
        findingId: "nonai-sentinel-备注",
        sourceSha256: sha,
        status: "COMPILED",
        updatedAt: "2026-12-06T00:00:00Z",
        uiHints: {
          affectedCount: 4,
          findingFingerprint: "fp-r5-same",
          actor: "human-operator",
          selectedOptionKey: "B",
          approvedOps: {},
        },
      };
      const nonDriftedMalformedCases: Array<{
        label: string;
        item: import("../src/contracts/case.js").Case;
      }> = [
        {
          label: "no evidence + approvedOps: {}",
          item: nonDriftedMalformedCompiled,
        },
        {
          label: "no evidence + approvedOps: [{}]",
          item: {
            ...nonDriftedMalformedCompiled,
            caseId: "case-r7-nondrifted-malformed-elem",
            uiHints: {
              ...nonDriftedMalformedCompiled.uiHints,
              approvedOps: [{}],
            },
          },
        },
        {
          label: "COMPILED evidence (from: APPROVED) + approvedOps: {}",
          item: {
            ...nonDriftedMalformedCompiled,
            caseId: "case-r8-ev-malformed-obj",
            evidence: [{ transition: "COMPILED", from: "APPROVED" }],
          },
        },
        {
          label: "COMPILED evidence (from: APPROVED) + approvedOps: [{}]",
          item: {
            ...nonDriftedMalformedCompiled,
            caseId: "case-r8-ev-malformed-elem",
            evidence: [{ transition: "COMPILED", from: "APPROVED" }],
            uiHints: {
              ...nonDriftedMalformedCompiled.uiHints,
              approvedOps: [{}],
            },
          },
        },
        {
          label: "deterministic-auto + approvedOps: {}",
          item: {
            ...nonDriftedMalformedCompiled,
            caseId: "case-r8-auto-malformed-obj",
            uiHints: {
              ...nonDriftedMalformedCompiled.uiHints,
              actor: "deterministic-auto",
              selectedOptionKey: "A",
              approvedOps: {},
            },
          },
        },
      ];
      for (const { label, item } of nonDriftedMalformedCases) {
        assert.throws(
          () => studioCasesToGate([item], [multiOptionBaseline]),
          /no recorded disposition/,
          `studioCasesToGate must fail closed (${label})`,
        );
        const resMalformed = reconcileStudioCases([item], [multiOptionBaseline]);
        assert.equal(resMalformed.cases.length, 1, `reconcileStudioCases count (${label})`);
        assert.equal(
          resMalformed.cases[0].status,
          "pending_review",
          `reconcileStudioCases must reopen as pending_review instead of Option A approved_human (${label})`,
        );
        assert.equal(resMalformed.cases[0].selectedOptionKey, null);
        assert.equal(resMalformed.cases[0].approvedOps.length, 0);
        assert.equal(resMalformed.newCases.length, 1);
        assert.equal(resMalformed.reconciledStudioCases.length, 1);
        assert.equal(resMalformed.reconciledStudioCases[0].status, "AWAITING_HUMAN");
      }

      // R9 Fix 1: Malformed COMPILED cases reopen in BOTH orders even when an older non-drifted ARCHIVED entry exists
      const archivedBaseline: import("../src/contracts/case.js").Case = {
        caseId: "case-r9-archived",
        findingId: multiOptionBaseline.findingId,
        sourceSha256: sha,
        status: "ARCHIVED",
        updatedAt: "2026-12-06T00:00:00Z",
        uiHints: {
          affectedCount: multiOptionBaseline.affectedCount,
          findingFingerprint: multiOptionBaseline.findingFingerprint,
          actor: "human-operator",
          selectedOptionKey: "SKIP",
          approvedOps: [],
        },
      };
      for (const malformedItem of nonDriftedMalformedCases.slice(0, 4).map((x) => x.item)) {
        for (const ordered of [
          [archivedBaseline, malformedItem],
          [malformedItem, archivedBaseline],
        ]) {
          const mixedRes = reconcileStudioCases(ordered, [multiOptionBaseline]);
          assert.equal(mixedRes.cases.length, 1, `malformed+archived order must yield single case (${malformedItem.caseId})`);
          assert.equal(mixedRes.cases[0].status, "pending_review");
          assert.equal(mixedRes.newCases.length, 1);
          assert.equal(mixedRes.reconciledStudioCases[0].status, "AWAITING_HUMAN");
        }
      }
    }

    // Glue (b): Direct compileVerifiedDuckDbGate (Studio/Engine path) fails closed before gate creation if active CDC rows escape
    {
      const cdcDirectCsv = path.join(testRoot, "r9-direct-cdc.csv");
      fs.writeFileSync(cdcDirectCsv, "id,is_deleted,val\n1,0,ok\n2,1,deleted\n", "utf8");
      const wsCdcDirect = await createWorkspace({
        sourcePath: cdcDirectCsv,
        cacheDir: path.join(testRoot, "cache-r9-direct-cdc"),
      });
      const directOutDir = path.join(testRoot, "out-r9-direct-cdc");
      fs.mkdirSync(directOutDir, { recursive: true });
      try {
        const directHealth = computeDataHealthIndex(wsCdcDirect.profile, []);
        await assert.rejects(
          () =>
            compileVerifiedDuckDbGate({
              sqlitePath: wsCdcDirect.sqlitePath,
              profile: wsCdcDirect.profile,
              healthIndex: directHealth,
              cases: [],
              privacyMode: "offline",
              duckdbPath: path.join(directOutDir, "verified_gate.duckdb"),
              findings: [],
            }),
          (err: unknown) => err instanceof ContractError && err.code === "ILLEGAL_TRANSITION",
        );
        assert.equal(fs.existsSync(path.join(directOutDir, "verified_gate.duckdb")), false);
        assert.equal(fs.existsSync(path.join(directOutDir, "gate_receipt.json")), false);
        assert.equal(fs.existsSync(path.join(directOutDir, "clinic.semantic.yaml")), false);
      } finally {
        await wsCdcDirect.close();
      }
    }

    // 2. R4 Minor #5: Exact DESCRIBE clean_verified_view column parity catches silent column drops even on 0-row clean_verified_view
    const zeroCleanCsv = path.join(testRoot, "r4-zero-clean.csv");
    fs.writeFileSync(zeroCleanCsv, "id,指标A,指标B\n1,10,20\n", "utf8");
    const wsZero = await createWorkspace({
      sourcePath: zeroCleanCsv,
      cacheDir: path.join(testRoot, "cache-r4-zero"),
    });
    try {
      const qAllCase = {
        caseId: "case-q-all",
        findingId: "manual-q-all",
        sourceSha256: wsZero.profile.sourceHash,
        kind: "entity_topology" as const,
        severity: "high" as const,
        routingGate: "hold_for_human" as const,
        status: "quarantined" as const,
        title: "隔离全部行",
        columns: ["指标A"],
        affectedCount: 1,
        options: [],
        selectedOptionKey: "Q",
        approvedOps: [
          {
            op: "QuarantineRows" as const,
            findingId: "manual-q-all",
            conflictKind: "entity_topology" as const,
            selector: { type: "sql" as const, query: "SELECT id FROM dataset" },
            reason: "quarantine all rows",
          },
        ],
        actor: "human-operator" as const,
        updatedAt: new Date().toISOString(),
      };
      const r4Dir = path.join(testRoot, "r4-zero-gate");
      const r4Db = path.join(r4Dir, "verified_gate.duckdb");
      const r4Receipt = path.join(r4Dir, "gate_receipt.json");
      await compileVerifiedDuckDbGate({
        sqlitePath: wsZero.sqlitePath,
        profile: wsZero.profile,
        healthIndex: computeDataHealthIndex(wsZero.profile, []),
        cases: [qAllCase],
        findings: [],
        privacyMode: "offline",
        duckdbPath: r4Db,
        receiptPath: r4Receipt,
      });
      const verifiedZero = await verifyGateSafe({ duckdbPath: r4Db, receiptPath: r4Receipt });
      assert.equal(verifiedZero.ok, true);
      if (verifiedZero.ok) {
        assert.equal(verifiedZero.report.conservation.clean, 0);
        // Copy gate and silently drop column 指标B from _repaired_stage_table while preserving
        // clean_verified_view SQL text (`SELECT * EXCLUDE (...) FROM _repaired_stage_table`),
        // 0-row content hash, and audit_lineage_log untouched!
        const droppedColDb = path.join(r4Dir, "dropped_col_zero_clean.duckdb");
        fs.copyFileSync(r4Db, droppedColDb);
        {
          const wInst = await DuckDBInstance.create(droppedColDb);
          const wConn = await wInst.connect();
          try {
            await wConn.run('ALTER TABLE _repaired_stage_table DROP COLUMN "指标B";');
            await wConn.run("CHECKPOINT;");
          } finally {
            wConn.closeSync();
            wInst.closeSync();
          }
        }
        const dStat = fs.statSync(droppedColDb);
        const dInst = await DuckDBInstance.create(droppedColDb, { access_mode: "READ_ONLY" });
        const dConn = await dInst.connect();
        try {
          await assert.rejects(
            () =>
              verifyOpenedGateIdentity(dConn, droppedColDb, {
                statBefore: { dev: dStat.dev, ino: dStat.ino, size: dStat.size, mtimeMs: dStat.mtimeMs },
                canonicalDbPath: fs.realpathSync(droppedColDb),
                chainHeadHash: verifiedZero.report.chain.headHash,
                chainEntryCount: verifiedZero.report.chain.entryCount,
                conservation: {
                  raw: verifiedZero.report.conservation.raw,
                  clean: verifiedZero.report.conservation.clean,
                  quarantined: verifiedZero.report.conservation.quarantined,
                },
                contentHashes: verifiedZero.report.contentHashes,
              }),
            (err: unknown) => err instanceof ContractError && err.code === "CHAIN_BROKEN",
            "exact DESCRIBE clean_verified_view column parity must catch dropped column even on 0-row view",
          );
        } finally {
          dConn.closeSync();
          dInst.closeSync();
          fs.rmSync(droppedColDb, { force: true });
        }
      }
    } finally {
      await wsZero.close();
    }
  });

  it("blocks CAST/TRY_CAST on free-text columns and redacts numeric PII leaked via raw free-text values", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dataclinic-mcp-s3-"));
    const csvPath = path.join(dir, "s3.csv");
    const outDir = path.join(dir, "out");
    fs.writeFileSync(
      csvPath,
      [
        "id,部门,amount,备注",
        "1,工程部,100,正常工单",
        "2,工程部,200,联系电话 13812345678",
        "3,运营部,300,无异常",
      ].join("\n") + "\n",
      "utf8",
    );
    const ws = await createWorkspace({
      sourcePath: csvPath,
      cacheDir: path.join(dir, "cache"),
      preferredPk: "id",
    });
    const dbPath = path.join(outDir, "verified_gate.duckdb");
    const receiptPath = path.join(outDir, "gate_receipt.json");
    let engine: GateReadOnlyEngine | undefined;
    try {
      await compileVerifiedDuckDbGate({
        sqlitePath: ws.sqlitePath,
        profile: ws.profile,
        healthIndex: computeDataHealthIndex(ws.profile, []),
        cases: [],
        findings: [],
        privacyMode: "offline",
        duckdbPath: dbPath,
        receiptPath,
      });
      engine = await GateReadOnlyEngine.open({
        duckdbPath: dbPath,
        receiptPath,
      });
      for (const unsafeSql of [
        'SELECT CAST("备注" AS BIGINT) FROM clean_verified_view LIMIT 5',
        'SELECT TRY_CAST("备注" AS DOUBLE) FROM clean_verified_view LIMIT 5',
        'SELECT "备注" + 0 FROM clean_verified_view LIMIT 5',
        'SELECT abs("备注") FROM clean_verified_view LIMIT 5',
      ]) {
        await assert.rejects(
          () => engine!.queryVerifiedSql(unsafeSql),
          (e: unknown) => e instanceof ContractError && e.code === "QUERY_REJECTED",
          unsafeSql,
        );
      }

      // Numeric aggregates must preserve real numbers, while numeric phone PII inside free-text contexts is redacted
      const countRes = await engine.queryVerifiedSql("SELECT COUNT(*) AS cnt FROM clean_verified_view");
      assert.equal(Number(countRes.rows[0]?.cnt), 3);

      const internal = engine as unknown as {
        getRedactionState: () => Promise<unknown>;
        redactMcpValue: (val: unknown, col: string, isFreeText: boolean, state: unknown, depth?: number) => Promise<unknown>;
      };
      const redState = await internal.getRedactionState();
      const maskedNumericPhone = await internal.redactMcpValue(13812345678, "备注", true, redState, 0);
      assert.equal(typeof maskedNumericPhone, "string");
      assert.match(String(maskedNumericPhone), /^\{\{PHONE_[a-z2-7]+\}\}$/);
      const preservedNumericOrderCount = await internal.redactMcpValue(42, "cnt", true, redState, 0);
      assert.equal(preservedNumericOrderCount, 42);
    } finally {
      await engine?.close();
      await ws.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
