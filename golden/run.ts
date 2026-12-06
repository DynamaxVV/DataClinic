import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { CapabilityAuthority, ContractError } from "../src/contracts/envelope.js";
import type { RepairOp as ContractRepairOp } from "../src/contracts/repair.js";
import { compileVerifiedDuckDbGate } from "../src/gate/duckdb-compiler.js";
import { computeDataHealthIndex } from "../src/health-index.js";
import { runDeterministicProbes } from "../src/inspect/index.js";
import { runQueryGate, loadSemanticConfig, parseConfigText } from "../src/query-gate/index.js";
import {
  PrivacyChain,
  buildRedactedOutboundPayload,
  type LocalNerBackend,
} from "../src/privacy/index.js";
import { selectAndDecide, trialCandidate } from "../src/prove/index.js";
import { RuleStore, backtestRule, computeRulesetSha256, distillRule } from "../src/rules/index.js";
import { buildGateCaseFiles } from "../src/state-machine.js";
import { AuditChainBuilder } from "../src/audit/index.js";
import { verifyGate, verifyGateSafe } from "../src/verify/verifier.js";
import { verifyExportFile } from "../src/verify/verify-export.js";
import { createWorkspace } from "../src/workspace.js";
import type { Workspace } from "../src/types.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const CASES_ROOT = path.join(REPO_ROOT, "golden/cases");
const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "dataclinic-eval-"));

interface CaseResult {
  id: string;
  ok: boolean;
  detail: string;
  ms: number;
}

const results: CaseResult[] = [];

function readJson<T>(filePath: string): T {
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
}

function caseDir(name: string): string {
  return path.join(CASES_ROOT, name);
}

async function runCase(id: string, fn: () => Promise<string>): Promise<void> {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ id, ok: true, detail, ms: Date.now() - started });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    results.push({ id, ok: false, detail: message, ms: Date.now() - started });
  }
}

async function openWorkspace(caseName: string, input: string): Promise<Workspace> {
  return createWorkspace({
    sourcePath: path.join(caseDir(caseName), input),
    cacheDir: path.join(TEMP_ROOT, `cache-${caseName}-${Date.now()}-${Math.random().toString(36).slice(2)}`),
  });
}

async function compileCase(ws: Workspace, tag: string): Promise<Awaited<ReturnType<typeof compileVerifiedDuckDbGate>>> {
  const probes = await runDeterministicProbes(ws);
  const health = computeDataHealthIndex(ws.profile, probes.findings);
  const cases = buildGateCaseFiles(ws.profile, probes.findings);
  return compileVerifiedDuckDbGate({
    sqlitePath: ws.sqlitePath,
    profile: ws.profile,
    healthIndex: health,
    cases,
    privacyMode: "offline",
    duckdbPath: path.join(TEMP_ROOT, tag, "verified_gate.duckdb"),
  });
}

async function GC001(): Promise<string> {
  const spec = readJson<{ input: string; expected: { rejected: boolean; errorPattern: string } }>(
    path.join(caseDir("GC-001-disguised-xls"), "expected.json"),
  );
  assert.equal(spec.expected.rejected, true);
  await assert.rejects(
    () =>
      createWorkspace({
        sourcePath: path.join(caseDir("GC-001-disguised-xls"), spec.input),
        cacheDir: path.join(TEMP_ROOT, "cache-gc001"),
      }),
    new RegExp(spec.expected.errorPattern),
  );
  return "OLE2 binary disguised as .csv rejected";
}

async function GC002(): Promise<string> {
  const spec = readJson<{
    input: string;
    expected: {
      detectedEncoding: string;
      rowCount: number;
      columns: string[];
      firstRow: Record<string, string>;
      findingIds: string[];
    };
  }>(path.join(caseDir("GC-002-gb18030"), "expected.json"));
  const ws = await openWorkspace("GC-002-gb18030", spec.input);
  try {
    assert.equal(ws.profile.detectedEncoding, spec.expected.detectedEncoding);
    assert.equal(ws.profile.rowCount, spec.expected.rowCount);
    assert.deepEqual(
      ws.profile.columns.map((c) => c.name),
      spec.expected.columns,
    );
    const first = await ws.query("SELECT * FROM dataset ORDER BY _row_id LIMIT 1");
    for (const [key, value] of Object.entries(spec.expected.firstRow)) {
      assert.equal(first.rows[0][key], value);
    }
    const probes = await runDeterministicProbes(ws);
    assert.deepEqual(
      probes.findings.map((f) => f.id),
      spec.expected.findingIds,
    );
    return `GB18030 decoded cleanly (${ws.profile.rowCount} rows)`;
  } finally {
    await ws.close();
  }
}

async function GC003(): Promise<string> {
  const spec = readJson<{
    input: string;
    expected: { residual: number; status: string; droppedColumns: string[] };
  }>(path.join(caseDir("GC-003-all-sentinel-columns"), "expected.json"));
  const ws = await openWorkspace("GC-003-all-sentinel-columns", spec.input);
  try {
    const op: ContractRepairOp = {
      op: "DropRedundantColumns",
      findingId: "gc003",
      columns: spec.expected.droppedColumns,
      reason: "all-sentinel column",
    };
    const trial = trialCandidate(ws.sqlitePath, [op], ws.profile.primaryKey);
    assert.equal(trial.residual, spec.expected.residual);
    for (const column of spec.expected.droppedColumns) {
      assert.ok(!(column in trial.rows[0]), `expected dropped column ${column}`);
    }
    const decision = selectAndDecide([{ id: "drop-sentinel", ...trial }]);
    assert.equal(decision.status, spec.expected.status);
    assert.equal(decision.ambiguous_tie, false);
    return `all-sentinel columns dropped, residual ${trial.residual}`;
  } finally {
    await ws.close();
  }
}

async function GC004(): Promise<string> {
  const spec = readJson<{
    input: string;
    expected: { residual: number; status: string; ambiguous_tie: boolean; reason: string };
  }>(path.join(caseDir("GC-004-dup-pk-ambiguous-tie"), "expected.json"));
  const ws = await openWorkspace("GC-004-dup-pk-ambiguous-tie", spec.input);
  try {
    const make = (rowId: number) =>
      trialCandidate(
        ws.sqlitePath,
        [
          {
            op: "QuarantineRows",
            findingId: "gc004",
            conflictKind: "duplicate-key",
            selector: { sql: `SELECT _row_id FROM dataset WHERE _row_id = ${rowId}` },
            reason: `retain row ${rowId === 1 ? "last" : "first"}`,
          },
        ],
        ws.profile.primaryKey,
      );
    const first = make(2);
    const last = make(1);
    assert.equal(first.residual, spec.expected.residual);
    assert.equal(last.residual, spec.expected.residual);
    const decision = selectAndDecide([
      { id: "retain-first", ...first },
      { id: "retain-last", ...last },
    ]);
    assert.equal(decision.status, spec.expected.status);
    assert.equal(decision.ambiguous_tie, spec.expected.ambiguous_tie);
    assert.ok(decision.reasons.includes(spec.expected.reason));
    return `ambiguous duplicate-key tie escalated (${decision.reasons.join(", ")})`;
  } finally {
    await ws.close();
  }
}

async function GC005(): Promise<string> {
  const dir = caseDir("GC-005-metric-mix");
  const spec = readJson<{
    input: string;
    expected: {
      unfiltered: string;
      households_sum: number;
      growth_percent_sum: number;
      group_count: number;
    };
  }>(path.join(dir, "expected.json"));
  const csv = fs
    .readFileSync(path.join(dir, spec.input), "utf8")
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => line.split(","));
  const instance = await DuckDBInstance.create(":memory:");
  const conn = await instance.connect();
  try {
    await conn.run("CREATE TABLE clean_verified_view(id INTEGER, metric VARCHAR, value DOUBLE)");
    for (const [id, metric, value] of csv) {
      await conn.run("INSERT INTO clean_verified_view VALUES ($1, $2, $3)", [
        Number(id),
        metric,
        Number(value),
      ]);
    }
    await conn.run("CREATE VIEW quarantine_summary_view AS SELECT id FROM clean_verified_view WHERE false");
    await conn.run("CREATE TABLE audit_lineage_log(event VARCHAR)");
    await conn.run("CREATE TABLE raw_immutable_snapshot AS SELECT 'private-raw' AS secret");
    await conn.run("CREATE TABLE quarantine_conflicts AS SELECT 'private-conflict' AS secret");
    const semantic = loadSemanticConfig(path.join(dir, "clinic.semantic.yaml"));
    await assert.rejects(
      () => runQueryGate(conn, "SELECT SUM(value) FROM clean_verified_view", { semantic }),
      (err: unknown) => err instanceof ContractError && err.code === spec.expected.unfiltered,
    );
    const grouped = await runQueryGate(
      conn,
      "SELECT metric, SUM(value) FROM clean_verified_view GROUP BY metric",
      { semantic },
    );
    assert.equal(grouped.rows.length, spec.expected.group_count);
    const households = await runQueryGate(
      conn,
      "SELECT SUM(value) AS value FROM clean_verified_view WHERE metric = 'households'",
      { semantic },
    );
    assert.equal(households.rows[0].value, spec.expected.households_sum);
    const growth = await runQueryGate(
      conn,
      { template: "by_metric", parameters: { kind: "growth_percent" } },
      { semantic },
    );
    assert.equal(growth.rows[0].value, spec.expected.growth_percent_sum);
    return "mixed metric rejected; reviewed metric/template sums correct";
  } finally {
    conn.closeSync();
    (instance as unknown as { closeSync?: () => void }).closeSync?.();
  }
}

async function GC006(): Promise<string> {
  const root = caseDir("GC-006-pii-free-text");
  const spec = readJson<{
    input: string;
    expected: {
      sensitiveColumns: string[];
      freeTextKinds: string[];
      nerSuspected: boolean;
      negativeColumns: string[];
      outboundPlaintext: boolean;
    };
  }>(path.join(root, "expected.json"));
  const csv = fs.readFileSync(path.join(root, spec.input), "utf8").trim();
  const [headerLine, valueLine] = csv.split(/\r?\n/);
  const headers = headerLine.split(",");
  const values = valueLine.split(",");
  const row = Object.fromEntries(headers.map((h, i) => [h, values[i]]));
  const nerBackend: LocalNerBackend = {
    async infer(text: string) {
      const start = text.indexOf("张三丰");
      return start < 0
        ? []
        : [{ kind: "NAME" as const, start, end: start + 3, confidence: 0.9 }];
    },
  };
  const scanChain = new PrivacyChain();
  const detectedSensitive: string[] = [];
  const detectedNegative: string[] = [];
  for (const [column, value] of Object.entries(row)) {
    if (column === "备注") continue;
    const hits = await scanChain.detect(value, column, false);
    if (hits.length > 0) detectedSensitive.push(column);
    else detectedNegative.push(column);
  }
  assert.deepEqual(detectedSensitive, spec.expected.sensitiveColumns);
  assert.deepEqual(detectedNegative, spec.expected.negativeColumns);
  const freeTextChain = new PrivacyChain(nerBackend);
  const freeHits = await freeTextChain.detect(row["备注"], "备注", true);
  assert.deepEqual(
    [...new Set(freeHits.map((h) => h.kind))].sort(),
    [...spec.expected.freeTextKinds].sort(),
  );
  assert.equal(freeHits.some((h) => h.suspected === true), spec.expected.nerSuspected);
  const outDir = fs.mkdtempSync(path.join(TEMP_ROOT, "gc006-outbound-"));
  const outbound = await buildRedactedOutboundPayload(row, {
    key: Buffer.alloc(32, 7),
    outDir,
    chain: new PrivacyChain(nerBackend),
    freeTextColumns: new Set(["备注"]),
  });
  for (const plaintext of ["张三丰", "13800138000", "010-12345678"]) {
    assert.equal(outbound.json.includes(plaintext), spec.expected.outboundPlaintext);
  }
  const outboundObject = JSON.parse(outbound.json) as Record<string, string>;
  for (const column of spec.expected.negativeColumns) {
    assert.equal(outboundObject[column], row[column]);
  }
  return "PII columns/NER detected; outbound payload leaked zero plaintext";
}

async function GC007(): Promise<string> {
  const dir = caseDir("GC-007-rule-flywheel-01-02");
  const spec = readJson<{
    inputs: { shard_01: string; shard_02: string };
    humanRationales: { sentinelOverride: string; numericGuard: string };
    expected: {
      shard01Before: { mustIncludeFindingIds: string[]; sentinelAffectedCount: number };
      shard01Backtest: { sentinelEliminatedFalsePositiveRows: number; contradictions: number };
      shard02AfterEnforced: {
        mustExcludeFindingIds: string[];
        numericGuardMatchedIds: string[];
      };
      shard02DuckDbGate: {
        rawRowCount: number;
        cleanRowCount: number;
        quarantinedRowCount: number;
        quarantinedIds: string[];
        cleanIds: string[];
        excludedSensitiveColumns: string[];
      };
    };
  }>(path.join(dir, "expected.json"));
  const authority = new CapabilityAuthority();
  const store = new RuleStore(path.join(TEMP_ROOT, "gc007-domain"), { authority });
  const ws1 = await createWorkspace({
    sourcePath: path.join(dir, spec.inputs.shard_01),
    cacheDir: path.join(TEMP_ROOT, "cache-gc007-s1"),
  });
  let ws2: Workspace | undefined;
  try {
    const beforeS1 = await runDeterministicProbes(ws1);
    const s1Ids = new Set(beforeS1.findings.map((f) => f.id));
    for (const id of spec.expected.shard01Before.mustIncludeFindingIds) {
      assert.ok(s1Ids.has(id), `shard_01 must include ${id}`);
    }
    const sentinelFinding = beforeS1.findings.find((f) => f.id === "nonai-sentinel-合作类型");
    assert.ok(sentinelFinding);
    assert.equal(sentinelFinding.affectedCount, spec.expected.shard01Before.sentinelAffectedCount);

    const sentinelRule = await distillRule({
      profile: ws1.profile,
      finding: sentinelFinding,
      caseId: "case-gc007-sent",
      rationale: spec.humanRationales.sentinelOverride,
      mode: "offline",
    });
    const numericRule = await distillRule({
      profile: ws1.profile,
      caseId: "case-gc007-num",
      rationale: spec.humanRationales.numericGuard,
      mode: "offline",
    });
    store.addDraft(sentinelRule.rule);
    store.addDraft(numericRule.rule);

    const btSentinel = await backtestRule({
      ws: ws1,
      draftRule: sentinelRule.rule,
      existingRules: store.getActiveRules(),
      regressionEntries: store.readRegressions(),
      datasetKey: "gc007-contracts",
    });
    assert.equal(
      btSentinel.currentTableImpact.eliminatedFalsePositiveRows,
      spec.expected.shard01Backtest.sentinelEliminatedFalsePositiveRows,
    );
    assert.equal(
      btSentinel.goldenRegression.contradictions,
      spec.expected.shard01Backtest.contradictions,
    );
    const btNumeric = await backtestRule({
      ws: ws1,
      draftRule: numericRule.rule,
      existingRules: store.getActiveRules(),
      regressionEntries: store.readRegressions(),
      datasetKey: "gc007-contracts",
    });
    assert.equal(
      btNumeric.goldenRegression.contradictions,
      spec.expected.shard01Backtest.contradictions,
    );

    const promote = (ruleId: string, caseId: string, summary: typeof btSentinel.summary) => {
      store.transitionStage(ruleId, "backtested", { backtestSummary: summary });
      store.transitionStage(ruleId, "canary");
      const binding = {
        caseId,
        sourceSha256: ws1.profile.sourceHash,
        caseVersion: `sha256:${"e".repeat(64)}`,
        ruleId,
        stage: "enforced",
      };
      const token = authority.issue({ ...binding, purpose: "enforce_rule" }, "human-operator");
      store.transitionStage(ruleId, "enforced", {
        capabilityToken: token,
        capabilityBinding: binding,
      });
    };
    promote(sentinelRule.rule.id, "case-gc007-sent", btSentinel.summary);
    promote(numericRule.rule.id, "case-gc007-num", btNumeric.summary);

    const reloaded = new RuleStore(path.join(TEMP_ROOT, "gc007-domain"));
    const activeRules = reloaded.getActiveRules();
    assert.equal(activeRules.length, 2);

    ws2 = await createWorkspace({
      sourcePath: path.join(dir, spec.inputs.shard_02),
      cacheDir: path.join(TEMP_ROOT, "cache-gc007-s2"),
    });
    const afterS2 = await runDeterministicProbes(ws2, { rules: activeRules });
    const s2Ids = new Set(afterS2.findings.map((f) => f.id));
    for (const id of spec.expected.shard02AfterEnforced.mustExcludeFindingIds) {
      assert.equal(s2Ids.has(id), false, `shard_02 must exclude ${id}`);
    }
    const numericHit = afterS2.findings.find((f) => f.id.startsWith("rule-numeric-guard-"));
    assert.ok(numericHit);
    assert.deepEqual(
      [...numericHit.matchedIds].sort(),
      [...spec.expected.shard02AfterEnforced.numericGuardMatchedIds].sort(),
    );

    const cases = buildGateCaseFiles(ws2.profile, afterS2.findings);
    const health = computeDataHealthIndex(ws2.profile, afterS2.findings);
    const duckdbPath = path.join(TEMP_ROOT, "gc007-gate", "verified_gate.duckdb");
    const compiled = await compileVerifiedDuckDbGate({
      sqlitePath: ws2.sqlitePath,
      profile: ws2.profile,
      healthIndex: health,
      cases,
      privacyMode: "offline",
      duckdbPath,
      rulesSha256: computeRulesetSha256(activeRules),
    });
    const gate = spec.expected.shard02DuckDbGate;
    assert.equal(compiled.meta.raw_row_count, gate.rawRowCount);
    assert.equal(compiled.meta.clean_row_count, gate.cleanRowCount);
    assert.equal(compiled.meta.quarantined_conflict_rows, gate.quarantinedRowCount);
    assert.equal(
      compiled.meta.raw_row_count,
      compiled.meta.clean_row_count + compiled.meta.quarantined_conflict_rows,
    );
    assert.deepEqual(compiled.meta.excluded_sensitive_columns, gate.excludedSensitiveColumns);
    const report = await verifyGate({ duckdbPath, receiptPath: compiled.receiptPath });
    assert.equal(report.conservation.balanced, true);

    const instance = await DuckDBInstance.create(duckdbPath, { access_mode: "READ_ONLY" });
    const conn = await instance.connect();
    try {
      const quarantined = await conn.runAndReadAll(
        "SELECT primary_key_value FROM quarantine_conflicts ORDER BY primary_key_value",
      );
      assert.deepEqual(
        quarantined.getRowObjectsJson().map((r) => String((r as Record<string, unknown>).primary_key_value)),
        gate.quarantinedIds,
      );
      const clean = await conn.runAndReadAll('SELECT * FROM clean_verified_view ORDER BY "合同编号"');
      const cleanRows = clean.getRowObjectsJS() as Record<string, unknown>[];
      assert.deepEqual(
        cleanRows.map((r) => String(r["合同编号"])),
        gate.cleanIds,
      );
      assert.equal("联系人电话" in cleanRows[0], false);
    } finally {
      conn.closeSync();
      (instance as unknown as { closeSync?: () => void }).closeSync?.();
    }
    return "distill -> backtest -> enforce -> shard_02 auto-block + verified gate conservation";
  } finally {
    await ws1.close();
    if (ws2) await ws2.close();
  }
}

async function tamperAuditLog(duckdbPath: string): Promise<void> {
  const instance = await DuckDBInstance.create(duckdbPath);
  const conn = await instance.connect();
  try {
    await conn.run(
      "UPDATE audit_lineage_log SET detail_json = detail_json || ' tampered' WHERE seq = 1;",
    );
    await conn.run("CHECKPOINT;");
  } finally {
    conn.closeSync();
    (instance as unknown as { closeSync?: () => void }).closeSync?.();
  }
}

async function GC008(): Promise<string> {
  const dir = caseDir("GC-008-tamper");
  const spec = readJson<{
    input: string;
    expected: {
      rawRowCount: number;
      cleanRowCount: number;
      quarantinedRowCount: number;
      deduplicatedRowCount: number;
      expectedError: string;
    };
  }>(path.join(dir, "expected.json"));
  const ws = await openWorkspace("GC-008-tamper", spec.input);
  try {
    const compiled = await compileCase(ws, "gc008");
    assert.equal(compiled.meta.raw_row_count, spec.expected.rawRowCount);
    assert.equal(compiled.meta.clean_row_count, spec.expected.cleanRowCount);
    assert.equal(compiled.meta.quarantined_conflict_rows, spec.expected.quarantinedRowCount);
    assert.equal(compiled.meta.deduplicated_rows, spec.expected.deduplicatedRowCount);
    assert.ok(fs.existsSync(compiled.receiptPath));

    const baseReport = await verifyGate({
      duckdbPath: compiled.duckdbPath,
      receiptPath: compiled.receiptPath,
    });
    assert.equal(baseReport.conservation.balanced, true);
    assert.ok(baseReport.chain.entryCount >= 3);

    // Vector 1: mutate a row inside the DuckDB audit chain.
    const tamperedDb = path.join(TEMP_ROOT, "gc008", "tampered.duckdb");
    fs.copyFileSync(compiled.duckdbPath, tamperedDb);
    await tamperAuditLog(tamperedDb);
    await assert.rejects(
      () => verifyGate({ duckdbPath: tamperedDb }),
      (err: unknown) => (err as { code?: string }).code === spec.expected.expectedError,
    );

    // Vector 2: mutate the receipt anchor.
    const receipt = readJson<Record<string, unknown>>(compiled.receiptPath);
    receipt.chain_head_hash = "0".repeat(64);
    const tamperedReceipt = path.join(TEMP_ROOT, "gc008", "gate_receipt.tampered.json");
    fs.writeFileSync(tamperedReceipt, JSON.stringify(receipt, null, 2));
    await assert.rejects(
      () => verifyGate({ duckdbPath: compiled.duckdbPath, receiptPath: tamperedReceipt }),
      (err: unknown) => (err as { code?: string }).code === spec.expected.expectedError,
    );

    // Vector 3: mutate a dataclinic.audit-chain/v1 export.
    const builder = new AuditChainBuilder();
    builder.append({
      timestamp: "2026-12-04T00:00:00.000Z",
      principal: "human-operator",
      command: "scan",
      requestHash: "a".repeat(64),
      ok: true,
    });
    builder.append({
      timestamp: "2026-12-04T00:00:01.000Z",
      principal: "human-operator",
      command: "compile",
      requestHash: "b".repeat(64),
      ok: true,
    });
    const chain = builder.toJSON();
    const chainFile = path.join(TEMP_ROOT, "gc008", "audit-chain.json");
    fs.writeFileSync(chainFile, JSON.stringify(chain, null, 2));
    assert.equal(verifyExportFile(chainFile).entryCount, chain.entries.length);
    const tamperedChain = JSON.parse(JSON.stringify(chain)) as typeof chain;
    tamperedChain.entries[0].command = "tampered";
    tamperedChain.entries[0].entryHash = "0".repeat(64);
    fs.writeFileSync(chainFile, JSON.stringify(tamperedChain, null, 2));
    assert.throws(
      () => verifyExportFile(chainFile),
      (err: unknown) => (err as { code?: string }).code === spec.expected.expectedError,
    );

    // Vector 4: mutate the embedded replay.html data block.
    const replay = {
      schema: "dataclinic.replay/v1" as const,
      cases: [],
      auditChain: chain,
      conservation: {
        raw: spec.expected.rawRowCount,
        clean: spec.expected.cleanRowCount,
        quarantined: spec.expected.quarantinedRowCount,
        deduplicated: spec.expected.deduplicatedRowCount,
      },
      excludedColumns: [],
      meteringSummary: {},
    };
    const htmlPath = path.join(TEMP_ROOT, "gc008", "replay.html");
    const renderHtml = (payload: unknown): string =>
      `<!doctype html><html><body><script id="dataclinic-replay-data" type="application/json">${JSON.stringify(payload)}</script></body></html>`;
    fs.writeFileSync(htmlPath, renderHtml(replay));
    assert.equal(verifyExportFile(htmlPath).kind, "replay");
    const tamperedReplay = JSON.parse(JSON.stringify(replay)) as typeof replay;
    tamperedReplay.auditChain.entries[1].ok = false;
    fs.writeFileSync(htmlPath, renderHtml(tamperedReplay));
    assert.throws(
      () => verifyExportFile(htmlPath),
      (err: unknown) => (err as { code?: string }).code === spec.expected.expectedError,
    );

    // Vector 5: delete one raw row -> conservation must fail.
    const deletedDb = path.join(TEMP_ROOT, "gc008", "row-deleted.duckdb");
    fs.copyFileSync(compiled.duckdbPath, deletedDb);
    const delInstance = await DuckDBInstance.create(deletedDb);
    const delConn = await delInstance.connect();
    try {
      await delConn.run("DELETE FROM raw_immutable_snapshot WHERE _row_id = 1;");
      await delConn.run("CHECKPOINT;");
    } finally {
      delConn.closeSync();
      (delInstance as unknown as { closeSync?: () => void }).closeSync?.();
    }
    await assert.rejects(
      () => verifyGate({ duckdbPath: deletedDb }),
      (err: unknown) => (err as { code?: string }).code === "CONSERVATION_VIOLATED",
    );

    // Vector 6: corrupt / missing-table DuckDB must be handled by verifyGateSafe.
    const corruptDb = path.join(TEMP_ROOT, "gc008", "corrupt.duckdb");
    const corruptInstance = await DuckDBInstance.create(corruptDb);
    const corruptConn = await corruptInstance.connect();
    try {
      await corruptConn.run("CREATE TABLE unrelated(x INTEGER);");
    } finally {
      corruptConn.closeSync();
      (corruptInstance as unknown as { closeSync?: () => void }).closeSync?.();
    }
    const safeResult = await verifyGateSafe({ duckdbPath: corruptDb });
    assert.equal(safeResult.ok, false);
    if (!safeResult.ok) {
      assert.equal(safeResult.code, spec.expected.expectedError);
    }

    // Vector 7: HTML comment decoy and duplicate/data-id blocks must be rejected.
    const forgedPath = path.join(TEMP_ROOT, "gc008", "forged-replay.html");
    const validReplay = JSON.stringify(replay);
    fs.writeFileSync(
      forgedPath,
      `<!-- <script id="dataclinic-replay-data" type="application/json">${validReplay}</script> -->` +
        `<script id="dataclinic-replay-data" type="application/json">${validReplay}</script>`,
    );
    assert.throws(
      () => verifyExportFile(forgedPath),
      (err: unknown) => (err as { code?: string }).code === spec.expected.expectedError,
    );
    fs.writeFileSync(
      forgedPath,
      `<script data-id="dataclinic-replay-data" type="application/json">${validReplay}</script>`,
    );
    assert.throws(
      () => verifyExportFile(forgedPath),
      (err: unknown) => (err as { code?: string }).code === spec.expected.expectedError,
    );

    return "verified bundle + 7 tamper vectors detected (CHAIN_BROKEN / CONSERVATION_VIOLATED)";
  } finally {
    await ws.close();
  }
}

async function adversarialQueryGate(): Promise<string> {
  const file = path.join(REPO_ROOT, "golden/adversarial/query-gate.yaml");
  const cases = parseConfigText(fs.readFileSync(file, "utf8")) as {
    sql: string;
    allowed: boolean;
  }[];
  const instance = await DuckDBInstance.create(":memory:");
  const conn = await instance.connect();
  try {
    await conn.run("CREATE TABLE clean_verified_view(id INTEGER, value DOUBLE)");
    await conn.run("INSERT INTO clean_verified_view VALUES (1, 10), (2, 20)");
    await conn.run("CREATE VIEW quarantine_summary_view AS SELECT id FROM clean_verified_view WHERE false");
    await conn.run("CREATE TABLE audit_lineage_log(event VARCHAR)");
    await conn.run("CREATE TABLE raw_immutable_snapshot AS SELECT 'private-raw' AS secret");
    await conn.run("CREATE TABLE quarantine_conflicts AS SELECT 'private-conflict' AS secret");
    for (const item of cases) {
      if (item.allowed) {
        await runQueryGate(conn, item.sql);
      } else {
        await assert.rejects(
          () => runQueryGate(conn, item.sql),
          (err: unknown) =>
            err instanceof ContractError &&
            err.code === "QUERY_REJECTED" &&
            err.detail !== undefined &&
            (err.detail as { stage?: string }).stage !== "execution",
          item.sql,
        );
      }
    }
    return `${cases.length} adversarial statements routed through the AST query gate`;
  } finally {
    conn.closeSync();
    (instance as unknown as { closeSync?: () => void }).closeSync?.();
  }
}

async function main(): Promise<void> {
  try {
    await runCase("GC-001-disguised-xls", GC001);
    await runCase("GC-002-gb18030", GC002);
    await runCase("GC-003-all-sentinel-columns", GC003);
    await runCase("GC-004-dup-pk-ambiguous-tie", GC004);
    await runCase("GC-005-metric-mix", GC005);
    await runCase("GC-006-pii-free-text", GC006);
    await runCase("GC-007-rule-flywheel-01-02", GC007);
    await runCase("GC-008-tamper", GC008);
    await runCase("adversarial/query-gate.yaml", adversarialQueryGate);
  } finally {
    fs.rmSync(TEMP_ROOT, { recursive: true, force: true });
  }

  const idWidth = Math.max(10, ...results.map((r) => r.id.length));
  const detailWidth = Math.max(10, ...results.map((r) => r.detail.length));
  const line = `+-${"-".repeat(idWidth)}-+-${"-".repeat(6)}-+-${"-".repeat(8)}-+-${"-".repeat(detailWidth)}-+`;
  console.log("");
  console.log("DataClinic Golden Evaluation");
  console.log(line);
  console.log(
    `| ${"CASE".padEnd(idWidth)} | ${"STATUS".padEnd(6)} | ${"MS".padStart(8)} | ${"DETAIL".padEnd(detailWidth)} |`,
  );
  console.log(line);
  for (const result of results) {
    console.log(
      `| ${result.id.padEnd(idWidth)} | ${(result.ok ? "PASS" : "FAIL").padEnd(6)} | ${String(result.ms).padStart(8)} | ${result.detail.padEnd(detailWidth)} |`,
    );
  }
  console.log(line);
  const passed = results.filter((r) => r.ok).length;
  console.log(`${passed}/${results.length} checks passed`);
  if (passed !== results.length) process.exitCode = 1;
}

await main();
