import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { DuckDBInstance } from "@duckdb/node-api";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { resolveCacheRoot } from "../src/cache.js";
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

      // 3. sentinel_override wiring in buildGateCaseFiles preserves excluded '无' while normalizing '未知' to NULL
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
      assert.equal(sentCase.status, "approved_auto");
      assert.equal(sentCase.approvedOps[0]?.op, "NormalizeColumnFormat");
      if (sentCase.approvedOps[0]?.op === "NormalizeColumnFormat") {
        assert.deepEqual(sentCase.approvedOps[0].excludeSentinels, ["无"]);
      }

      // Inject a MapDictionaryValue & QuarantineRows carrying raw PII in reason/whereSql/selector/mapping to verify full audit redaction
      const piiLeakCases = [
        ...cases,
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

        // reconcileStudioCases drops suppressed QUARANTINED/APPROVED/COMPILED cases and re-opens ARCHIVED when affectedCount changes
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
        const reconciled = reconcileStudioCases([suppressedCompiled, archivedChangedCount], [zeroCase]);
        assert.equal(reconciled.cases.length, 1);
        assert.equal(reconciled.cases[0].findingId, zeroCase.findingId);
        assert.equal(reconciled.cases[0].status, "pending_review", "ARCHIVED case with changed affectedCount must reopen");

        // appendHumanGoldenRegression populates semantic fields so backtestRule catches contradictions
        const regPath = path.join(testRoot, "semantic_golden_reg.jsonl");
        const skippedZero = applyHumanDecisions(wsBig.profile, [zeroCase], [
          { findingId: zeroCase.findingId, choiceKey: "SKIP", note: "0元表示免费，允许为0，保留原值" },
        ]);
        appendHumanGoldenRegression(regPath, skippedZero);
        const regStore = new RuleStore(path.dirname(regPath), { regressionPath: regPath });
        const entries = regStore.readRegressions();
        assert.equal(entries.length, 1);
        assert.equal(entries[0].numericVerdict?.allowZero, true);
        assert.ok(entries[0].preservedTokens?.includes("0"));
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
          regressionEntries: entries,
        });
        assert.equal(bt.summary.contradictions, 1, "backtestRule must catch contradiction from populated numericVerdict");
      } finally {
        await wsBig.close();
      }
    } finally {
      await ws.close();
    }
  });
});
