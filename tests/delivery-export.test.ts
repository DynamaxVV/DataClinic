import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { Value } from "typebox/value";
import { ClinicRuleSchema } from "../src/contracts/rule.js";
import { exportDeliveryPack } from "../src/export/index.js";
import { compileVerifiedDuckDbGate } from "../src/gate/duckdb-compiler.js";
import { computeDataHealthIndex } from "../src/health-index.js";
import { readXlsx } from "../src/ingest/formats.js";
import { runDeterministicProbes } from "../src/inspect/probes.js";
import { computeRulesetSha256, validateClinicRule } from "../src/rules/schema.js";
import { RuleStore } from "../src/rules/store.js";
import { buildGateCaseFiles } from "../src/state-machine.js";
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
      const cases = buildGateCaseFiles(ws.profile, probes.findings, {
        autoApproveDeterministic: true,
        autoQuarantineConflicts: true,
      });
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
});
