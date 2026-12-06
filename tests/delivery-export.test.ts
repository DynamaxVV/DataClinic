import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { Value } from "typebox/value";
import { ClinicRuleSchema } from "../src/contracts/rule.js";
import {
  EXCEL_MAX_COLS,
  EXCEL_MAX_ROWS,
  buildUtf8BomCsv,
  buildXlsxBuffer,
  escapeFormulaCell,
  exportDeliveryPack,
} from "../src/export/index.js";
import { compileVerifiedDuckDbGate } from "../src/gate/duckdb-compiler.js";
import { computeDataHealthIndex } from "../src/health-index.js";
import { readXlsx } from "../src/ingest/formats.js";
import { runDeterministicProbes } from "../src/inspect/probes.js";
import { computeRulesetSha256, validateClinicRule } from "../src/rules/schema.js";
import { RuleStore } from "../src/rules/store.js";
import { applyHumanDecisions, buildGateCaseFiles } from "../src/state-machine.js";
import { createWorkspace } from "../src/workspace.js";

describe("Domestic delivery pack (.xlsx + UTF-8-BOM .csv) & vertical preset rule packs", () => {
  it("exports a 3-sheet .xlsx + UTF-8-BOM .csv that round-trips via readXlsx, escapes formulas, and strips all PII", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-delivery-export-"));
    const source = path.join(dir, "parking.csv");
    const runDir = path.join(dir, "gate-run");
    const outDir = path.join(dir, "delivery");
    fs.mkdirSync(runDir, { recursive: true });

    const rawPhone1 = "13800138000";
    const rawPhone2 = "13900139000";
    const rawPhoneConflict = "13600136000";
    const rawIdCard = "11010519491231002X";

    fs.writeFileSync(
      source,
      [
        "合同编号,站点名称,泊位数,联系电话,身份证号,备注,附注",
        `HT-001,西湖东站,120.0,${rawPhone1},${rawIdCard},=CMD|'/C calc'!A0,常规`,
        `HT-001,西湖东站,120.0,${rawPhone1},${rawIdCard},=CMD|'/C calc'!A0,常规`,
        `HT-002,+城西枢纽,80,${rawPhone2},,正常记录,联系 ${rawPhone2}`,
        `HT-003,冲突站点A,50,${rawPhoneConflict},,正常,联系 ${rawPhoneConflict}`,
        `HT-003,冲突站点B,95,${rawPhoneConflict},,异常冲突,正常`,
        `HT-004,@滨江站,40,13700137000,,-2+3,常规`,
      ].join("\n") + "\n",
      "utf8",
    );

    const ws = await createWorkspace({ sourcePath: source, cacheDir: path.join(dir, "cache") });
    try {
      const probes = await runDeterministicProbes(ws);
      const healthIndex = computeDataHealthIndex(ws.profile, probes.findings);
      const initialCases = buildGateCaseFiles(ws.profile, probes.findings, {
        autoApproveDeterministic: true,
        autoQuarantineConflicts: true,
      });
      const dupPkDecisions = initialCases
        .filter((c) => c.findingId.startsWith("nonai-dup-pk-"))
        .map((c) => ({ caseId: c.caseId, choiceKey: "Q" }));
      const cases = applyHumanDecisions(
        ws.profile,
        initialCases,
        dupPkDecisions,
        ws.profile.sourceHash,
      );
      const duckdbPath = path.join(runDir, "verified_gate.duckdb");
      const gateRes = await compileVerifiedDuckDbGate({
        sqlitePath: ws.sqlitePath,
        profile: ws.profile,
        healthIndex,
        cases,
        privacyMode: "offline",
        duckdbPath,
        findings: probes.findings,
        policyOverlays: probes.policyOverlays,
      });
      fs.writeFileSync(
        path.join(runDir, "report.json"),
        JSON.stringify({
          generatedAt: new Date().toISOString(),
          strategyId: "non-ai",
          sourcePath: source,
          sourceHash: ws.profile.sourceHash,
          profile: ws.profile,
          metrics: { llmCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, wallTimeMs: 1, toolCalls: 0 },
          findings: probes.findings,
          healthIndex,
        }),
        "utf8",
      );

      const delivered = await exportDeliveryPack({
        runDir,
        format: "both",
        out: outDir,
      });

      assert.ok(delivered.xlsxPath && fs.existsSync(delivered.xlsxPath));
      assert.ok(delivered.csvPath && fs.existsSync(delivered.csvPath));
      assert.equal(delivered.cleanRowCount, 3);
      assert.equal(delivered.quarantinedRowCount, 2);
      assert.equal(delivered.deduplicatedRowCount, 1);
      assert.ok(delivered.excludedSensitiveColumns.includes("联系电话"));
      assert.ok(delivered.excludedSensitiveColumns.includes("身份证号"));

      // Round-trip every sheet of the generated .xlsx through our own readXlsx()
      const xlsxBuf = fs.readFileSync(delivered.xlsxPath);
      const cleanSheet = readXlsx(xlsxBuf, "洁净数据_已脱敏");
      assert.deepEqual(cleanSheet.availableSheets, [
        "洁净数据_已脱敏",
        "隔离冲突核查表",
        "体检与守恒验收单",
      ]);
      assert.ok(!cleanSheet.headers.includes("联系电话"));
      assert.ok(!cleanSheet.headers.includes("身份证号"));
      assert.equal(cleanSheet.rows.length, 3);
      const cleanJoined = JSON.stringify(cleanSheet.rows);
      for (const secret of [rawPhone1, rawPhone2, rawPhoneConflict, rawIdCard]) {
        assert.equal(cleanJoined.includes(secret), false, `Clean XLSX sheet leaked ${secret}`);
      }
      // Verify formula-injection protection on =, +, -, @
      const remarkIdx = cleanSheet.headers.indexOf("备注");
      const nameIdx = cleanSheet.headers.indexOf("站点名称");
      assert.equal(cleanSheet.rows[0][remarkIdx], "'=CMD|'/C calc'!A0");
      assert.equal(cleanSheet.rows[1][nameIdx], "'+城西枢纽");
      assert.equal(cleanSheet.rows[2][nameIdx], "'@滨江站");
      assert.equal(cleanSheet.rows[2][remarkIdx], "'-2+3");

      // Sheet 2: 隔离冲突核查表
      const quarantineSheet = readXlsx(xlsxBuf, "隔离冲突核查表");
      assert.equal(quarantineSheet.rows.length, 2);
      const qJoined = JSON.stringify(quarantineSheet.rows);
      for (const secret of [rawPhone1, rawPhone2, rawPhoneConflict, rawIdCard]) {
        assert.equal(qJoined.includes(secret), false, `Quarantine XLSX sheet leaked ${secret}`);
      }
      assert.ok(qJoined.includes("entity_topology"));

      // Sheet 3: 体检与守恒验收单
      const receiptSheet = readXlsx(xlsxBuf, "体检与守恒验收单");
      const receiptMap = new Map(receiptSheet.rows.map((r) => [String(r[0]), String(r[1])]));
      assert.equal(receiptMap.get("源表 SHA-256"), ws.profile.sourceHash);
      assert.equal(receiptMap.get("审计哈希链头 (chain_head_hash)"), gateRes.chainHeadHash);
      assert.equal(receiptMap.get("四元组行守恒校验"), "通过 (PASS)");
      assert.ok(receiptMap.get("合规与口径声明")?.includes("data_health_index"));
      assert.ok(receiptMap.get("物理剥离敏感列")?.includes("联系电话"));

      // UTF-8-with-BOM CSV verification
      const csvBuf = fs.readFileSync(delivered.csvPath);
      assert.equal(csvBuf[0], 0xef);
      assert.equal(csvBuf[1], 0xbb);
      assert.equal(csvBuf[2], 0xbf);
      const csvText = csvBuf.subarray(3).toString("utf8");
      assert.ok(csvText.startsWith("合同编号,站点名称,泊位数,备注\r\n") || csvText.includes("站点名称"));
      assert.ok(csvText.includes("西湖东站"));
      assert.ok(csvText.includes("'=CMD|'/C calc'!A0"));
      for (const secret of [rawPhone1, rawPhone2, rawPhoneConflict, rawIdCard]) {
        assert.equal(csvText.includes(secret), false, `BOM CSV leaked ${secret}`);
      }
    } finally {
      await ws.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates all 3 vertical preset rule packs against ClinicRuleSchema, lowercase ASCII IDs, and exact computeRulesetSha256", () => {
    const presetDir = path.resolve("examples/rules/presets");
    const files = [
      "clinical-research.rules.json",
      "finance-reconcile.rules.json",
      "bidding-compliance.rules.json",
    ];
    for (const name of files) {
      const fullPath = path.join(presetDir, name);
      assert.ok(fs.existsSync(fullPath), `Missing preset ${name}`);
      const store = new RuleStore(fullPath);
      const loaded = store.read();
      assert.equal(loaded.schemaVersion, "1.0");
      assert.ok(loaded.rules.length >= 5, `${name} should contain domain rules`);
      for (const rule of loaded.rules) {
        assert.equal(Value.Check(ClinicRuleSchema, rule), true, `Invalid rule schema in ${name}: ${rule.id}`);
        validateClinicRule(rule);
        assert.match(rule.id, /^[a-z0-9-]+$/, `Rule ID must be lowercase ASCII in ${name}: ${rule.id}`);
      }
      assert.equal(
        loaded.rules_sha256,
        computeRulesetSha256(loaded.rules),
        `rules_sha256 mismatch in ${name}`,
      );
      // Verify localeCompare and code-point ordering produce identical hashes
      const byLocale = [...loaded.rules].sort((a, b) => a.id.localeCompare(b.id)).map((r) => r.id);
      const byCodePoint = [...loaded.rules].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((r) => r.id);
      assert.deepEqual(byLocale, byCodePoint);
    }
  });

  it("redacts PII-named primaryKey in Sheet 1/2 even without report.json, escapes leading-space formulas, and builds 105k-row XLSX without stack overflow", async () => {
    // 1. Leading-whitespace formula triggers escaped in both escapeFormulaCell and buildUtf8BomCsv
    assert.equal(escapeFormulaCell("  =1+1"), "'  =1+1");
    assert.equal(escapeFormulaCell("\u00A0+cmd"), "'\u00A0+cmd");
    assert.equal(escapeFormulaCell(" -2+3"), "' -2+3");
    assert.equal(escapeFormulaCell(" @SUM(A1)"), "' @SUM(A1)");
    const bomCsv = buildUtf8BomCsv(["备注"], [["  =1+1"], ["正常文本"]]).subarray(3).toString("utf8");
    assert.ok(bomCsv.includes("'  =1+1"));

    // 2. 105k-row XLSX must not throw RangeError: Maximum call stack size exceeded
    const largeRows = Array.from({ length: 105_000 }, (_, i) => [i + 1, "ok"]);
    const largeBuf = buildXlsxBuffer([{ name: "Big", headers: ["id", "v"], rows: largeRows }]);
    assert.ok(largeBuf.length > 1000);

    // 3. PII-named primaryKey (姓名) + missing report.json: zero raw leak in Sheet 1, Sheet 2 (主键值/隔离原因/摘要), or CSV
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-delivery-pii-pk-"));
    const source = path.join(dir, "pii-pk.csv");
    const runDir = path.join(dir, "gate-run");
    const outDir = path.join(dir, "delivery");
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      source,
      [
        "姓名,部门,备注",
        "张三丰,研发部,请联系张三丰",
        "李四光,产品部,由李四光跟进",
        "王五明,财务部,联系张三丰复核",
      ].join("\n") + "\n",
      "utf8",
    );

    const ws = await createWorkspace({
      sourcePath: source,
      preferredPk: "姓名",
      cacheDir: path.join(dir, "cache"),
    });
    try {
      assert.equal(ws.profile.primaryKey, "姓名");
      const quarantineFinding = await ws.verifyDraft({
        id: "test-pii-pk-quarantine",
        kind: "entity_topology",
        tier: "deterministic",
        severity: "high",
        columns: ["姓名", "备注"],
        title: "联系人记录冲突需隔离",
        selector: { type: "sql", query: "SELECT 姓名 FROM dataset WHERE 姓名 = '张三丰'" },
        rootCause: "张三丰记录存在归属冲突",
        suggestion: "隔离复核",
      });
      const findings = [quarantineFinding];
      const healthIndex = computeDataHealthIndex(ws.profile, findings);
      const cases = buildGateCaseFiles(ws.profile, findings, {
        autoApproveDeterministic: true,
        autoQuarantineConflicts: true,
      });
      await compileVerifiedDuckDbGate({
        sqlitePath: ws.sqlitePath,
        profile: ws.profile,
        healthIndex,
        cases,
        privacyMode: "offline",
        duckdbPath: path.join(runDir, "verified_gate.duckdb"),
        findings,
      });
      // Intentionally do NOT write report.json to verify synthetic profile + shared PrivacyChain seeding
      const delivered = await exportDeliveryPack({ runDir, format: "both", out: outDir });
      assert.ok(delivered.xlsxPath && delivered.csvPath);

      const xlsxBuf = fs.readFileSync(delivered.xlsxPath);
      const cleanSheet = readXlsx(xlsxBuf, "洁净数据_已脱敏");
      const quarantineSheet = readXlsx(xlsxBuf, "隔离冲突核查表");
      const csvText = fs.readFileSync(delivered.csvPath).subarray(3).toString("utf8");

      const allOutputs = JSON.stringify(cleanSheet.rows) + JSON.stringify(quarantineSheet.rows) + csvText;
      assert.equal(allOutputs.includes("张三丰"), false, "PII primaryKey 张三丰 leaked into delivery pack");
      assert.equal(allOutputs.includes("李四光"), false, "PII primaryKey 李四光 leaked into delivery pack");
      assert.equal(allOutputs.includes("王五明"), false, "PII primaryKey 王五明 leaked into delivery pack");
      assert.equal(cleanSheet.rows.length, 2);
      assert.equal(quarantineSheet.rows.length, 1);
      assert.match(String(quarantineSheet.rows[0][1]), /^\{\{NAME_[a-z2-7]{8}\}\}$/);

      // 4. Overwrite protection: never overwrite source CSV, gate DB, or existing explicit file without overwrite:true
      await assert.rejects(
        () => exportDeliveryPack({ runDir, format: "csv", out: source, overwrite: true }),
        /Refusing to overwrite/,
      );
      await assert.rejects(
        () => exportDeliveryPack({ runDir, format: "xlsx", out: path.join(runDir, "verified_gate.duckdb"), overwrite: true }),
        /Refusing to overwrite/,
      );
      const explicitTarget = path.join(dir, "existing.xlsx");
      fs.writeFileSync(explicitTarget, "do-not-clobber", "utf8");
      await assert.rejects(
        () => exportDeliveryPack({ runDir, format: "xlsx", out: explicitTarget }),
        /Refusing to overwrite existing file/,
      );
      assert.equal(fs.readFileSync(explicitTarget, "utf8"), "do-not-clobber");
      const forced = await exportDeliveryPack({ runDir, format: "xlsx", out: explicitTarget, overwrite: true });
      assert.equal(forced.xlsxPath, explicitTarget);
    } finally {
      await ws.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("seeds PrivacyChain from raw_immutable_snapshot across 2,000+ rows fast (<2s), preserves __proto__/constructor columns, and computes honest afterHealth", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-delivery-scale-"));
    const source = path.join(dir, "scale-2000.csv");
    const runDir = path.join(dir, "gate-run");
    const outDir = path.join(dir, "delivery");
    fs.mkdirSync(runDir, { recursive: true });

    const lines = ["id,姓名,备注,__proto__,constructor,分值"];
    for (let i = 1; i <= 2000; i += 1) {
      const uniqueName = `客户名_${String(i).padStart(4, "0")}`;
      lines.push(`${i},${uniqueName},请联系${uniqueName}核对,p_${i},c_${i},${i === 1 ? "10.0" : String(i)}`);
    }
    fs.writeFileSync(source, lines.join("\n") + "\n", "utf8");

    const ws = await createWorkspace({ sourcePath: source, cacheDir: path.join(dir, "cache") });
    try {
      const probes = await runDeterministicProbes(ws);
      const healthIndex = computeDataHealthIndex(ws.profile, probes.findings);
      // Leave all findings pending_review (no remediation) to verify honest afterHealth (no upward inflation)
      const cases = buildGateCaseFiles(ws.profile, probes.findings, {
        autoApproveDeterministic: false,
        autoQuarantineConflicts: false,
      });
      await compileVerifiedDuckDbGate({
        sqlitePath: ws.sqlitePath,
        profile: ws.profile,
        healthIndex,
        cases,
        privacyMode: "offline",
        duckdbPath: path.join(runDir, "verified_gate.duckdb"),
        findings: probes.findings,
      });
      fs.writeFileSync(
        path.join(runDir, "report.json"),
        JSON.stringify({
          generatedAt: new Date().toISOString(),
          strategyId: "non-ai",
          sourcePath: source,
          sourceHash: ws.profile.sourceHash,
          profile: ws.profile,
          metrics: { llmCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, wallTimeMs: 1, toolCalls: 0 },
          findings: probes.findings,
          healthIndex,
        }),
        "utf8",
      );

      const t0 = performance.now();
      const delivered = await exportDeliveryPack({ runDir, format: "both", out: outDir });
      const elapsedMs = performance.now() - t0;
      assert.ok(elapsedMs < 2000, `2,000-row delivery pack took ${elapsedMs.toFixed(0)}ms (expected < 2000ms)`);
      assert.equal(delivered.afterHealthScore, delivered.beforeHealthScore, "unremediated run must not inflate afterHealthScore");

      const csvText = fs.readFileSync(delivered.csvPath!).subarray(3).toString("utf8");
      // Names from row 1, row 500, and row 2000 (far outside sampleRows!) must ALL be pseudonymized in free-text 备注
      assert.equal(csvText.includes("客户名_0001"), false);
      assert.equal(csvText.includes("客户名_0500"), false);
      assert.equal(csvText.includes("客户名_2000"), false);
      // __proto__ and constructor columns must survive Sheet 1 intact
      assert.ok(csvText.includes("__proto__"));
      assert.ok(csvText.includes("constructor"));
      assert.ok(csvText.includes("p_2000"));
      assert.ok(csvText.includes("c_2000"));

      // Directory overwrite protection: second export to same directory must fail without overwrite:true
      await assert.rejects(
        () => exportDeliveryPack({ runDir, format: "both", out: outDir }),
        /Refusing to overwrite existing file/,
      );
      const overwritten = await exportDeliveryPack({ runDir, format: "both", out: outDir, overwrite: true });
      assert.ok(overwritten.xlsxPath && overwritten.csvPath);
    } finally {
      await ws.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("R3 regressions: seeds --sensitive-cols, quarantines active CDC soft-deletes, splits oversized XLSX sheets, and preserves catalog & partial-quarantine afterHealth", async () => {
    // 1. XLSX sheet auto-splitting (maxDataRowsPerSheet: 3 on 7 rows -> 3 sheets) & EXCEL_MAX_COLS guard
    const splitRows = Array.from({ length: 7 }, (_, i) => [i + 1, `row_${i + 1}`]);
    const splitBuf = buildXlsxBuffer(
      [{ name: "Data", headers: ["id", "label"], rows: splitRows }],
      { maxDataRowsPerSheet: 3 },
    );
    const part1 = readXlsx(splitBuf, "Data");
    const part2 = readXlsx(splitBuf, "Data_2");
    const part3 = readXlsx(splitBuf, "Data_3");
    assert.deepEqual(part1.availableSheets, ["Data", "Data_2", "Data_3"]);
    assert.equal(part1.rows.length, 3);
    assert.equal(part2.rows.length, 3);
    assert.equal(part3.rows.length, 1);
    assert.deepEqual(part3.headers, ["id", "label"]);
    assert.throws(
      () =>
        buildXlsxBuffer([
          { name: "TooWide", headers: Array.from({ length: EXCEL_MAX_COLS + 1 }, (_, i) => `c${i}`), rows: [] },
        ]),
      /exceeding Excel limit/,
    );

    // 2. Explicit --sensitive-cols (patient_alias) seeding + active CDC soft-delete isolation
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-r3-delivery-"));
    const source = path.join(dir, "clinical-cdc.csv");
    const runDir = path.join(dir, "gate-run");
    const outDir = path.join(dir, "delivery");
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      source,
      [
        "id,patient_alias,is_deleted,备注",
        "1,张三丰,0,请联系张三丰复查",
        "2,李四光,1,已软删除记录",
        "3,王五明,0,常规随访",
      ].join("\n") + "\n",
      "utf8",
    );

    const ws = await createWorkspace({ sourcePath: source, cacheDir: path.join(dir, "cache") });
    try {
      const probes = await runDeterministicProbes(ws);
      assert.ok(probes.findings.some((f) => f.id === "nonai-exposed-cdc-cols"));
      assert.ok(probes.findings.some((f) => f.id === "nonai-cdc-active-soft-delete"));

      const healthIndex = computeDataHealthIndex(ws.profile, probes.findings);
      const cases = buildGateCaseFiles(ws.profile, probes.findings, {
        autoApproveDeterministic: true,
        autoQuarantineConflicts: true,
      });
      const cdcColCase = cases.find((c) => c.findingId === "nonai-exposed-cdc-cols")!;
      const softDelCase = cases.find((c) => c.findingId === "nonai-cdc-active-soft-delete")!;
      assert.equal(cdcColCase.status, "pending_review");
      assert.equal(softDelCase.status, "quarantined");

      await compileVerifiedDuckDbGate({
        sqlitePath: ws.sqlitePath,
        profile: ws.profile,
        healthIndex,
        cases,
        privacyMode: "offline",
        duckdbPath: path.join(runDir, "verified_gate.duckdb"),
        extraSensitiveColumns: ["patient_alias"],
        findings: probes.findings,
        policyOverlays: probes.policyOverlays,
      });

      const delivered = await exportDeliveryPack({ runDir, format: "both", out: outDir });
      assert.equal(delivered.cleanRowCount, 2);
      assert.equal(delivered.quarantinedRowCount, 1);

      const csvText = fs.readFileSync(delivered.csvPath!).subarray(3).toString("utf8");
      const xlsxClean = readXlsx(fs.readFileSync(delivered.xlsxPath!), "洁净数据_已脱敏");
      assert.equal(xlsxClean.rows.length, 2);
      assert.equal(csvText.includes("张三丰"), false, "explicit --sensitive-cols value must not leak into free-text CSV");
      assert.equal(JSON.stringify(xlsxClean.rows).includes("张三丰"), false, "explicit --sensitive-cols value must not leak into XLSX");
      assert.equal(csvText.includes("已软删除记录"), false, "is_deleted=1 row must be quarantined out of clean delivery");

      // 3. Honest afterHealth: partial quarantine must NOT resolve finding, and catalog penalty must be preserved
      const partialRunDir = path.join(dir, "partial-health");
      fs.mkdirSync(partialRunDir, { recursive: true });
      fs.copyFileSync(path.join(runDir, "verified_gate.duckdb"), path.join(partialRunDir, "verified_gate.duckdb"));
      // Simulate a finding claiming affectedCount=3 while only 1 row was quarantined, plus a catalog metadata penalty
      const baseHealth = computeDataHealthIndex(ws.profile, probes.findings);
      const catalogPenalizedHealth = {
        ...baseHealth,
        sub_metrics: {
          ...baseHealth.sub_metrics,
          metadata_alignment: Math.max(0, baseHealth.sub_metrics.metadata_alignment - 30),
        },
        metadata_check: {
          catalog_matched: true,
          actual_row_count: ws.profile.rowCount,
          header_mismatches: ["缺失字典字段: 'foo'"],
        },
      };
      const partialFindings = probes.findings.map((f) =>
        f.id === "nonai-cdc-active-soft-delete" ? { ...f, affectedCount: 3 } : f,
      );
      fs.writeFileSync(
        path.join(partialRunDir, "report.json"),
        JSON.stringify({
          generatedAt: new Date().toISOString(),
          strategyId: "non-ai",
          sourcePath: source,
          sourceHash: ws.profile.sourceHash,
          profile: ws.profile,
          metrics: { llmCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, wallTimeMs: 1, toolCalls: 0 },
          findings: partialFindings,
          healthIndex: catalogPenalizedHealth,
        }),
        "utf8",
      );
      fs.writeFileSync(
        path.join(partialRunDir, "cases_manifest.json"),
        JSON.stringify([
          {
            caseId: softDelCase.caseId,
            findingId: "nonai-cdc-active-soft-delete",
            sourceSha256: ws.profile.sourceHash,
            status: "QUARANTINED",
            updatedAt: new Date().toISOString(),
            uiHints: { approvedOps: softDelCase.approvedOps },
          },
        ]),
        "utf8",
      );
      const partialDelivered = await exportDeliveryPack({
        runDir: partialRunDir,
        format: "csv",
        out: path.join(dir, "partial-out"),
      });
      // Because only 1 of 3 affected rows was quarantined, finding stays unresolved -> score must NOT jump
      assert.equal(partialDelivered.afterHealthScore, partialDelivered.beforeHealthScore);

      // Now test full quarantine (affectedCount=1 matches 1 quarantined row) WITH catalog penalty preserved:
      const fullCatalogRunDir = path.join(dir, "full-catalog-health");
      fs.mkdirSync(fullCatalogRunDir, { recursive: true });
      fs.copyFileSync(path.join(runDir, "verified_gate.duckdb"), path.join(fullCatalogRunDir, "verified_gate.duckdb"));
      fs.writeFileSync(
        path.join(fullCatalogRunDir, "report.json"),
        JSON.stringify({
          generatedAt: new Date().toISOString(),
          strategyId: "non-ai",
          sourcePath: source,
          sourceHash: ws.profile.sourceHash,
          profile: ws.profile,
          metrics: { llmCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, wallTimeMs: 1, toolCalls: 0 },
          findings: probes.findings,
          healthIndex: catalogPenalizedHealth,
        }),
        "utf8",
      );
      fs.writeFileSync(
        path.join(fullCatalogRunDir, "cases_manifest.json"),
        JSON.stringify([
          {
            caseId: softDelCase.caseId,
            findingId: "nonai-cdc-active-soft-delete",
            sourceSha256: ws.profile.sourceHash,
            status: "QUARANTINED",
            updatedAt: new Date().toISOString(),
            uiHints: { approvedOps: softDelCase.approvedOps },
          },
        ]),
        "utf8",
      );
      const catalogDelivered = await exportDeliveryPack({
        runDir: fullCatalogRunDir,
        format: "csv",
        out: path.join(dir, "catalog-out"),
      });
      const unpenalizedPost = computeDataHealthIndex(
        ws.profile,
        probes.findings.filter((f) => f.id !== "nonai-cdc-active-soft-delete"),
      );
      // Catalog penalty (-30 on metadata_alignment * 0.2 = -6 points) must be preserved
      assert.ok(
        catalogDelivered.afterHealthScore < unpenalizedPost.data_health_index,
        `expected catalog penalty preserved (${catalogDelivered.afterHealthScore} < ${unpenalizedPost.data_health_index})`,
      );

      // 4. R4 regressions:
      // (a) Invalid maxDataRowsPerSheet & row-width validation in xlsx-writer
      for (const badMax of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5, EXCEL_MAX_ROWS]) {
        assert.throws(
          () => buildXlsxBuffer([{ name: "S", headers: ["a"], rows: [["1"]] }], { maxDataRowsPerSheet: badMax }),
          /Invalid maxDataRowsPerSheet/,
        );
      }
      assert.throws(
        () => buildXlsxBuffer([{ name: "WideRow", headers: ["a", "b"], rows: [["1", "2", "3"]] }]),
        /exceeding header count/,
      );

      // (b) Explicit --sensitive-cols with ASCII alias ("AliceSmith") and 2-char CJK ("张三") echoed in free-text 备注
      const aliasSource = path.join(dir, "alias-explicit.csv");
      const aliasRunDir = path.join(dir, "alias-run");
      fs.mkdirSync(aliasRunDir, { recursive: true });
      fs.writeFileSync(
        aliasSource,
        ["id,patient_alias,备注", "1,AliceSmith,Please contact AliceSmith today", "2,张三,请联系张三确认"].join("\n") + "\n",
        "utf8",
      );
      const wsAlias = await createWorkspace({ sourcePath: aliasSource, cacheDir: path.join(dir, "cache-alias") });
      try {
        const aliasProbes = await runDeterministicProbes(wsAlias);
        const aliasHealth = computeDataHealthIndex(wsAlias.profile, aliasProbes.findings);
        await compileVerifiedDuckDbGate({
          sqlitePath: wsAlias.sqlitePath,
          profile: wsAlias.profile,
          healthIndex: aliasHealth,
          cases: [],
          privacyMode: "offline",
          duckdbPath: path.join(aliasRunDir, "verified_gate.duckdb"),
          extraSensitiveColumns: ["patient_alias"],
          findings: aliasProbes.findings,
        });
        const aliasDelivered = await exportDeliveryPack({
          runDir: aliasRunDir,
          format: "both",
          out: path.join(dir, "alias-out"),
        });
        const aliasCsv = fs.readFileSync(aliasDelivered.csvPath!).subarray(3).toString("utf8");
        const aliasXlsx = JSON.stringify(readXlsx(fs.readFileSync(aliasDelivered.xlsxPath!), "洁净数据_已脱敏").rows);
        assert.equal(aliasCsv.includes("AliceSmith"), false, "ASCII explicit sensitive alias leaked into CSV");
        assert.equal(aliasCsv.includes("张三"), false, "2-char CJK explicit sensitive alias leaked into CSV");
        assert.equal(aliasXlsx.includes("AliceSmith"), false, "ASCII explicit sensitive alias leaked into XLSX");
        assert.equal(aliasXlsx.includes("张三"), false, "2-char CJK explicit sensitive alias leaked into XLSX");
      } finally {
        await wsAlias.close();
      }

      // (c) Unclamped >= 55-point catalogPenalty (baseline metadata_alignment clamped to 0) + comma-separated finding_id
      const heavyCatRunDir = path.join(dir, "heavy-catalog-run");
      fs.mkdirSync(heavyCatRunDir, { recursive: true });
      fs.copyFileSync(path.join(runDir, "verified_gate.duckdb"), path.join(heavyCatRunDir, "verified_gate.duckdb"));
      const { DuckDBInstance } = await import("@duckdb/node-api");
      const editInst = await DuckDBInstance.create(path.join(heavyCatRunDir, "verified_gate.duckdb"));
      const editConn = await editInst.connect();
      try {
        await editConn.run(
          "UPDATE quarantine_conflicts SET finding_id = 'nonai-cdc-active-soft-delete,extra-q-finding';",
        );
      } finally {
        editConn.closeSync();
        (editInst as unknown as { closeSync?: () => void }).closeSync?.();
      }
      const extraQFinding = {
        ...probes.findings.find((f) => f.id === "nonai-cdc-active-soft-delete")!,
        id: "extra-q-finding",
      };
      const heavyFindings = [...probes.findings, extraQFinding];
      const heavyHealth = {
        ...baseHealth,
        sub_metrics: {
          ...baseHealth.sub_metrics,
          metadata_alignment: 0, // clamped to 0 at baseline
        },
        metadata_check: {
          catalog_matched: true,
          declared_row_count: 100,
          actual_row_count: 3,
          row_count_diff: -97, // >5% -> 15pt
          header_mismatches: [
            "缺失字典字段: 'f1'",
            "缺失字典字段: 'f2'",
            "缺失字典字段: 'f3'",
            "缺失字典字段: 'f4'",
            "缺失字典字段: 'f5'", // 5 * 6 = 30pt
            "字典外溢空表头列: 'Unnamed_9'", // excluded from catalog header penalty
          ],
          stale_warning: "平台更新状态提示：停更", // 10pt -> total catalogPenalty = 55pt
        },
      };
      fs.writeFileSync(
        path.join(heavyCatRunDir, "report.json"),
        JSON.stringify({
          generatedAt: new Date().toISOString(),
          strategyId: "non-ai",
          sourcePath: source,
          sourceHash: ws.profile.sourceHash,
          profile: ws.profile,
          metrics: { llmCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, wallTimeMs: 1, toolCalls: 0 },
          findings: heavyFindings,
          healthIndex: heavyHealth,
        }),
        "utf8",
      );
      fs.writeFileSync(
        path.join(heavyCatRunDir, "cases_manifest.json"),
        JSON.stringify([
          {
            caseId: softDelCase.caseId,
            findingId: "nonai-cdc-active-soft-delete",
            sourceSha256: ws.profile.sourceHash,
            status: "QUARANTINED",
            updatedAt: new Date().toISOString(),
            uiHints: { approvedOps: softDelCase.approvedOps },
          },
          {
            caseId: "case-extra-q",
            findingId: "extra-q-finding",
            sourceSha256: ws.profile.sourceHash,
            status: "QUARANTINED",
            updatedAt: new Date().toISOString(),
            uiHints: { approvedOps: softDelCase.approvedOps },
          },
        ]),
        "utf8",
      );
      const heavyDelivered = await exportDeliveryPack({
        runDir: heavyCatRunDir,
        format: "csv",
        out: path.join(dir, "heavy-cat-out"),
        skipVerify: true, // Synthetic fixture directly mutated quarantine_conflicts via SQL to test afterHealth math
      });
      // Both comma-separated findings resolved; only nonai-exposed-cdc-cols remains (-6 meta).
      // Unclamped catalogPenalty = 15 + 30 + 10 = 55 -> adjustedMeta = 94 - 55 = 39!
      const rawPostHeavy = computeDataHealthIndex(
        ws.profile,
        heavyFindings.filter((f) => f.id !== "nonai-cdc-active-soft-delete" && f.id !== "extra-q-finding"),
      );
      const expectedHeavyMeta = Math.max(0, Number((rawPostHeavy.sub_metrics.metadata_alignment - 55).toFixed(1)));
      const expectedHeavyComposite = Number(
        (
          expectedHeavyMeta * 0.2 +
          rawPostHeavy.sub_metrics.schema_completeness * 0.25 +
          rawPostHeavy.sub_metrics.format_consistency * 0.25 +
          rawPostHeavy.sub_metrics.topology_integrity * 0.3
        ).toFixed(1),
      );
      assert.equal(heavyDelivered.afterHealthScore, expectedHeavyComposite);

      // 5. R5 regressions:
      // (a) Empty headers with non-empty data row throws in xlsx-writer instead of silently dropping data
      assert.throws(
        () => buildXlsxBuffer([{ name: "EmptyHdr", headers: [], rows: [["x"]] }]),
        /exceeding header count/,
      );

      // (b) Source filename PII (`13800138000.csv`) masked in Sheet 3 + freeTextNerApplied/freeTextNerStatus disclosed honestly
      const phoneFileSource = path.join(dir, "13800138000.csv");
      const phoneFileRunDir = path.join(dir, "phone-file-run");
      fs.mkdirSync(phoneFileRunDir, { recursive: true });
      fs.writeFileSync(phoneFileSource, "id,备注\n1,常规记录\n2,复核陈志明\n", "utf8");
      const wsPhoneFile = await createWorkspace({ sourcePath: phoneFileSource, cacheDir: path.join(dir, "cache-pf") });
      try {
        const pfHealth = computeDataHealthIndex(wsPhoneFile.profile, []);
        await compileVerifiedDuckDbGate({
          sqlitePath: wsPhoneFile.sqlitePath,
          profile: wsPhoneFile.profile,
          healthIndex: pfHealth,
          cases: [],
          privacyMode: "offline",
          duckdbPath: path.join(phoneFileRunDir, "verified_gate.duckdb"),
          findings: [],
        });

        // Without NER: freeTextNerApplied=false and filename PII redacted in Sheet 3
        const pfOff = await exportDeliveryPack({
          runDir: phoneFileRunDir,
          format: "xlsx",
          out: path.join(dir, "pf-out-off"),
        });
        assert.equal(pfOff.freeTextNerApplied, false);
        assert.ok(pfOff.freeTextNerStatus.includes("未启用"));
        const pfSheet3Off = readXlsx(fs.readFileSync(pfOff.xlsxPath!), "体检与守恒验收单");
        const pfSheet3Text = JSON.stringify(pfSheet3Off.rows);
        assert.equal(pfSheet3Text.includes("13800138000"), false, "Sheet 3 leaked phone number in source filename");
        assert.ok(pfSheet3Text.includes("自由文本 NER 扫描状态"));
        assert.ok(pfSheet3Text.includes("未启用 (OFF)"));

        // With NER: freeTextNerApplied=true and unknown free-text name 陈志明 redacted
        const mockNer = {
          async infer(text: string) {
            const idx = text.indexOf("陈志明");
            return idx >= 0 ? [{ kind: "NAME" as const, start: idx, end: idx + 3, confidence: 0.95 }] : [];
          },
        };
        const pfOn = await exportDeliveryPack({
          runDir: phoneFileRunDir,
          format: "xlsx",
          out: path.join(dir, "pf-out-on"),
          nerBackend: mockNer,
        });
        assert.equal(pfOn.freeTextNerApplied, true);
        assert.ok(pfOn.freeTextNerStatus.includes("已启用"));
        const pfSheet1On = readXlsx(fs.readFileSync(pfOn.xlsxPath!), "洁净数据_已脱敏");
        const pfSheet3On = readXlsx(fs.readFileSync(pfOn.xlsxPath!), "体检与守恒验收单");
        assert.equal(JSON.stringify(pfSheet1On.rows).includes("陈志明"), false);
        assert.ok(JSON.stringify(pfSheet3On.rows).includes("已启用 (ON)"));
      } finally {
        await wsPhoneFile.close();
      }

      // 6. R6 regressions:
      // (a) Major #4: PII-named column header ("13800138000") is redacted in CSV & XLSX Sheet 1 while non-PII cell values survive intact
      const piiHdrCsv = path.join(dir, "pii-header.csv");
      const piiHdrRunDir = path.join(dir, "pii-header-run");
      fs.mkdirSync(piiHdrRunDir, { recursive: true });
      fs.writeFileSync(piiHdrCsv, "id,13800138000\n1,正常值\n2,另一正常值\n", "utf8");
      const wsPiiHdr = await createWorkspace({ sourcePath: piiHdrCsv, cacheDir: path.join(dir, "cache-pii-hdr") });
      try {
        const hdrHealth = computeDataHealthIndex(wsPiiHdr.profile, []);
        await compileVerifiedDuckDbGate({
          sqlitePath: wsPiiHdr.sqlitePath,
          profile: wsPiiHdr.profile,
          healthIndex: hdrHealth,
          cases: [],
          privacyMode: "offline",
          duckdbPath: path.join(piiHdrRunDir, "verified_gate.duckdb"),
          findings: [],
        });
        const hdrDelivered = await exportDeliveryPack({
          runDir: piiHdrRunDir,
          format: "both",
          out: path.join(dir, "pii-hdr-out"),
        });
        const hdrSheet1 = readXlsx(fs.readFileSync(hdrDelivered.xlsxPath!), "洁净数据_已脱敏");
        assert.equal(hdrSheet1.headers.join(",").includes("13800138000"), false, "XLSX Sheet 1 header leaked raw phone");
        assert.ok(hdrSheet1.headers.some((h) => /\{\{PHONE_[a-z2-7]{8}\}\}/.test(h)), "XLSX Sheet 1 header should be redacted");
        assert.equal(hdrSheet1.rows[0]?.[1], "正常值", "cell value under PII-named header must not turn into null");
        assert.equal(hdrSheet1.rows[1]?.[1], "另一正常值");

        const hdrCsvText = fs.readFileSync(hdrDelivered.csvPath!, "utf8");
        assert.equal(hdrCsvText.includes("13800138000"), false, "CSV header leaked raw phone");
        assert.ok(hdrCsvText.includes("正常值"), "CSV must preserve non-PII cell value under PII-named header");
        assert.ok(hdrCsvText.includes("另一正常值"));
      } finally {
        await wsPiiHdr.close();
      }

      // (b) Major #5 & #6: Sheet 2 `findingId` redacts raw PII (e.g. `nonai-dup-pk-13800138000`)
      // and Sheet 3 `excludedCols`/`droppedCols` run NER to mask person names in stripped/dropped column names
      const nerMetaCsv = path.join(dir, "ner-meta.csv");
      const nerMetaRunDir = path.join(dir, "ner-meta-run");
      fs.mkdirSync(nerMetaRunDir, { recursive: true });
      fs.writeFileSync(
        nerMetaCsv,
        "id,陈志明_联系电话,陈志明_空列,备注\n1,13900139000,,正常\n2,13900139001,,冲突\n",
        "utf8",
      );
      const wsNerMeta = await createWorkspace({ sourcePath: nerMetaCsv, cacheDir: path.join(dir, "cache-ner-meta") });
      try {
        const nerMetaHealth = computeDataHealthIndex(wsNerMeta.profile, []);
        await compileVerifiedDuckDbGate({
          sqlitePath: wsNerMeta.sqlitePath,
          profile: wsNerMeta.profile,
          healthIndex: nerMetaHealth,
          cases: [
            {
              caseId: "case-drop-empty",
              findingId: "nonai-empty-or-unnamed-cols",
              sourceSha256: wsNerMeta.profile.sourceHash,
              title: "drop empty",
              kind: "schema_slice",
              severity: "medium",
              columns: ["陈志明_空列"],
              affectedCount: 2,
              status: "approved_auto",
              routingGate: "auto_recommend",
              options: [],
              selectedOptionKey: "A",
              actor: "deterministic-auto",
              updatedAt: new Date().toISOString(),
              approvedOps: [
                {
                  op: "DropRedundantColumns",
                  findingId: "nonai-empty-or-unnamed-cols",
                  columns: ["陈志明_空列"],
                  reason: "全空列",
                },
              ],
            },
            {
              caseId: "case-pii-fid",
              findingId: "nonai-dup-pk-13800138000",
              sourceSha256: wsNerMeta.profile.sourceHash,
              title: "dup pk",
              kind: "constraint_ref",
              severity: "high",
              columns: ["id"],
              affectedCount: 1,
              status: "quarantined",
              routingGate: "hold_for_human",
              options: [],
              selectedOptionKey: "Q",
              actor: "human-operator",
              updatedAt: new Date().toISOString(),
              approvedOps: [
                {
                  op: "QuarantineRows",
                  findingId: "nonai-dup-pk-13800138000",
                  conflictKind: "constraint_ref",
                  selector: { type: "sql", query: "SELECT id FROM dataset WHERE id = '2'" },
                  reason: "主键冲突",
                },
              ],
            },
          ],
          privacyMode: "offline",
          duckdbPath: path.join(nerMetaRunDir, "verified_gate.duckdb"),
          findings: [],
        });

        const nerForCols = {
          async infer(text: string) {
            const hits: Array<{ kind: "NAME"; start: number; end: number; confidence: number }> = [];
            let pos = 0;
            while ((pos = text.indexOf("陈志明", pos)) >= 0) {
              hits.push({ kind: "NAME", start: pos, end: pos + 3, confidence: 0.96 });
              pos += 3;
            }
            return hits;
          },
        };
        const nerMetaDelivered = await exportDeliveryPack({
          runDir: nerMetaRunDir,
          format: "xlsx",
          out: path.join(dir, "ner-meta-out"),
          nerBackend: nerForCols,
        });
        const nerSheet2 = readXlsx(fs.readFileSync(nerMetaDelivered.xlsxPath!), "隔离冲突核查表");
        const nerSheet2Text = JSON.stringify(nerSheet2.rows);
        assert.equal(nerSheet2Text.includes("13800138000"), false, "Sheet 2 findingId leaked raw phone");
        const findingIdColIdx = nerSheet2.headers.indexOf("病灶ID");
        assert.ok(findingIdColIdx >= 0);
        assert.match(String(nerSheet2.rows[0]?.[findingIdColIdx] ?? ""), /^nonai-dup-pk-\{\{PHONE_[a-z2-7]{8}\}\}$/);

        const nerSheet3 = readXlsx(fs.readFileSync(nerMetaDelivered.xlsxPath!), "体检与守恒验收单");
        const nerSheet3Text = JSON.stringify(nerSheet3.rows);
        assert.equal(nerSheet3Text.includes("陈志明"), false, "Sheet 3 excludedCols/droppedCols leaked NER person name");
        const excludedRow = nerSheet3.rows.find((r) => r[0] === "物理剥离敏感列");
        const droppedRow = nerSheet3.rows.find((r) => r[0] === "剥离冗余/技术列");
        assert.match(String(excludedRow?.[1] ?? ""), /\{\{NAME_[a-z2-7]{8}\}\}_联系电话/);
        assert.match(String(droppedRow?.[1] ?? ""), /\{\{NAME_[a-z2-7]{8}\}\}_空列/);
      } finally {
        await wsNerMeta.close();
      }

      // 7. R7 regressions:
      // (a) Majors #2 & #3: `--sensitive-cols` column containing literal `"header"` and `"病灶ID"` must NEVER corrupt
      // Sheet 1 headers or skip redacting PII inside Sheet 2 `病灶ID`
      const literalKeyCsv = path.join(dir, "literal-key-collision.csv");
      const literalKeyRunDir = path.join(dir, "literal-key-run");
      fs.mkdirSync(literalKeyRunDir, { recursive: true });
      fs.writeFileSync(
        literalKeyCsv,
        "id,secret_tag,地区\n1,header,杭州\n2,病灶ID,宁波\n",
        "utf8",
      );
      const wsLiteralKey = await createWorkspace({ sourcePath: literalKeyCsv, cacheDir: path.join(dir, "cache-lit-key") });
      try {
        const litHealth = computeDataHealthIndex(wsLiteralKey.profile, []);
        await compileVerifiedDuckDbGate({
          sqlitePath: wsLiteralKey.sqlitePath,
          profile: wsLiteralKey.profile,
          healthIndex: litHealth,
          cases: [
            {
              caseId: "case-lit-q",
              findingId: "nonai-dup-pk-13800138000",
              sourceSha256: wsLiteralKey.profile.sourceHash,
              title: "dup pk",
              kind: "constraint_ref",
              severity: "high",
              columns: ["id"],
              affectedCount: 1,
              status: "quarantined",
              routingGate: "hold_for_human",
              options: [],
              selectedOptionKey: "Q",
              actor: "human-operator",
              updatedAt: new Date().toISOString(),
              approvedOps: [
                {
                  op: "QuarantineRows",
                  findingId: "nonai-dup-pk-13800138000",
                  conflictKind: "constraint_ref",
                  selector: { type: "sql", query: "SELECT id FROM dataset WHERE id = '2'" },
                  reason: "冲突 13800138000",
                },
              ],
            },
          ],
          privacyMode: "offline",
          duckdbPath: path.join(literalKeyRunDir, "verified_gate.duckdb"),
          extraSensitiveColumns: ["secret_tag"],
          findings: [],
        });

        const litDelivered = await exportDeliveryPack({
          runDir: literalKeyRunDir,
          format: "both",
          out: path.join(dir, "lit-key-out"),
        });
        const litSheet1 = readXlsx(fs.readFileSync(litDelivered.xlsxPath!), "洁净数据_已脱敏");
        assert.deepEqual(litSheet1.headers, ["id", "地区"], "Sheet 1 headers must stay intact even when excluded PII contains 'header'");
        assert.equal(litSheet1.rows[0]?.[1], "杭州");
        const litCsv = fs.readFileSync(litDelivered.csvPath!, "utf8");
        assert.ok(litCsv.includes("id,地区"), "CSV headers must stay non-blank");

        const litSheet2 = readXlsx(fs.readFileSync(litDelivered.xlsxPath!), "隔离冲突核查表");
        const litFidIdx = litSheet2.headers.indexOf("病灶ID");
        const litReasonIdx = litSheet2.headers.indexOf("隔离原因");
        assert.equal(JSON.stringify(litSheet2.rows).includes("13800138000"), false, "Sheet 2 leaked raw phone");
        assert.match(String(litSheet2.rows[0]?.[litFidIdx] ?? ""), /^nonai-dup-pk-\{\{PHONE_[a-z2-7]{8}\}\}$/);
        assert.match(String(litSheet2.rows[0]?.[litReasonIdx] ?? ""), /(?:\[REDACTED\]|\{\{PHONE_[a-z2-7]{8}\}\})/);
      } finally {
        await wsLiteralKey.close();
      }

      // (b) Major #4: Two distinct columns whose headers redact/NER-mask to colliding strings succeed without
      // throwing "Redacted key collision" and preserve exact 1-to-1 positional cell values in XLSX & CSV
      const { pseudonymWithDigest } = await import("../src/privacy/index.js");
      const fixedKey = Buffer.alloc(32, 0x42);
      const maskedNameToken = pseudonymWithDigest("NAME", "陈志明", fixedKey).placeholder;
      const collidingHeader2 = `${maskedNameToken}_指标`;
      const collideCsv = path.join(dir, "colliding-headers.csv");
      const collideRunDir = path.join(dir, "colliding-headers-run");
      fs.mkdirSync(collideRunDir, { recursive: true });
      fs.writeFileSync(
        collideCsv,
        `id,陈志明_指标,${collidingHeader2}\n1,左列值1,右列值1\n2,左列值2,右列值2\n`,
        "utf8",
      );
      const wsCollide = await createWorkspace({ sourcePath: collideCsv, cacheDir: path.join(dir, "cache-collide") });
      try {
        const collideHealth = computeDataHealthIndex(wsCollide.profile, []);
        await compileVerifiedDuckDbGate({
          sqlitePath: wsCollide.sqlitePath,
          profile: wsCollide.profile,
          healthIndex: collideHealth,
          cases: [],
          privacyMode: "offline",
          duckdbPath: path.join(collideRunDir, "verified_gate.duckdb"),
          findings: [],
        });

        const collideNer = {
          async infer(text: string) {
            const idx = text.indexOf("陈志明");
            return idx >= 0 ? [{ kind: "NAME" as const, start: idx, end: idx + 3, confidence: 0.97 }] : [];
          },
        };
        const collideDelivered = await exportDeliveryPack({
          runDir: collideRunDir,
          format: "both",
          out: path.join(dir, "collide-out"),
          pseudonymKey: fixedKey,
          nerBackend: collideNer,
        });
        const collideSheet1 = readXlsx(fs.readFileSync(collideDelivered.xlsxPath!), "洁净数据_已脱敏");
        assert.deepEqual(collideSheet1.headers, ["id", collidingHeader2, `${collidingHeader2}_2`]);
        assert.deepEqual(collideSheet1.rows[0], ["1", "左列值1", "右列值1"]);
        assert.deepEqual(collideSheet1.rows[1], ["2", "左列值2", "右列值2"]);
        assert.equal(JSON.stringify(collideSheet1).includes("陈志明"), false);

        const collideCsvText = fs.readFileSync(collideDelivered.csvPath!, "utf8");
        assert.equal(collideCsvText.includes("陈志明"), false);
        assert.ok(collideCsvText.includes(`id,${collidingHeader2},${collidingHeader2}_2`));
        assert.ok(collideCsvText.includes("1,左列值1,右列值1"));
        assert.ok(collideCsvText.includes("2,左列值2,右列值2"));

        // R8 [P2]: deduplicateDisplayHeaders avoids both already-used and reserved later headers
        const { deduplicateDisplayHeaders } = await import("../src/export/delivery-pack.js");
        assert.deepEqual(deduplicateDisplayHeaders(["A", "A"]), ["A", "A_2"]);
        assert.deepEqual(deduplicateDisplayHeaders(["A", "A", "A_2"]), ["A", "A_3", "A_2"]);
        assert.deepEqual(
          deduplicateDisplayHeaders(["", "  ", "unnamed_col_2"]),
          ["unnamed_col", "unnamed_col_3", "unnamed_col_2"],
        );

        // R9 Fix 2: Formula escaping runs before header deduplication so '=foo' and "'=foo" emit distinct headers
        const formulaCsv = path.join(dir, "formula-collision.csv");
        const formulaRunDir = path.join(dir, "formula-collision-run");
        fs.mkdirSync(formulaRunDir, { recursive: true });
        fs.writeFileSync(formulaCsv, "id,=foo,'=foo\n1,左值,右值\n", "utf8");
        const wsFormula = await createWorkspace({ sourcePath: formulaCsv, cacheDir: path.join(dir, "cache-formula") });
        try {
          const formulaHealth = computeDataHealthIndex(wsFormula.profile, []);
          await compileVerifiedDuckDbGate({
            sqlitePath: wsFormula.sqlitePath,
            profile: wsFormula.profile,
            healthIndex: formulaHealth,
            cases: [],
            privacyMode: "offline",
            duckdbPath: path.join(formulaRunDir, "verified_gate.duckdb"),
            findings: [],
          });
          const formulaDelivered = await exportDeliveryPack({
            runDir: formulaRunDir,
            format: "both",
            out: path.join(dir, "formula-out"),
          });
          const formulaSheet1 = readXlsx(fs.readFileSync(formulaDelivered.xlsxPath!), "洁净数据_已脱敏");
          assert.deepEqual(formulaSheet1.headers, ["id", "'=foo", "'=foo_2"]);
          assert.deepEqual(formulaSheet1.rows[0], ["1", "左值", "右值"]);
          const formulaCsvText = fs.readFileSync(formulaDelivered.csvPath!, "utf8");
          assert.ok(formulaCsvText.includes("id,'=foo,'=foo_2"), "CSV headers must deduplicate after formula escaping");
        } finally {
          await wsFormula.close();
        }
      } finally {
        await wsCollide.close();
      }
    } finally {
      await ws.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
