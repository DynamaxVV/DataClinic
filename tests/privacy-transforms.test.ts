import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { DuckDBInstance } from "@duckdb/node-api";
import { exportDeliveryPack } from "../src/export/index.js";
import { compileVerifiedDuckDbGate } from "../src/gate/duckdb-compiler.js";
import type { GateReceipt } from "../src/gate/receipt.js";
import { computeDataHealthIndex } from "../src/health-index.js";
import { readXlsx } from "../src/ingest/formats.js";
import { runDeterministicProbes } from "../src/inspect/probes.js";
import { GateReadOnlyEngine } from "../src/mcp/read-only-server.js";
import {
  applyColumnDecision,
  buildRedactedOutboundPayload,
  computePseudonymKeyFingerprint,
  createColumnPseudonymizer,
  inferStructuredPiiKindFromValues,
  isValidTransformedValue,
  loadOrCreateKey,
  maskPartialColumn,
  maskPartialValue,
  normalizeValueForPseudonym,
  validBankCard,
  validIdCard,
} from "../src/privacy/index.js";
import { backtestRule } from "../src/rules/backtest.js";
import { distillRuleOffline } from "../src/rules/distill.js";
import { createRuleDraft } from "../src/rules/schema.js";
import { RuleStore } from "../src/rules/store.js";
import { applyHumanDecisions, buildGateCaseFiles } from "../src/state-machine.js";
import { createSingleAgentStrategy } from "../src/strategies/single-agent.js";
import { verifyGateSafe } from "../src/verify/index.js";
import { createWorkspace } from "../src/workspace.js";

function makeIdCard(prefix17: string): string {
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const sum = [...prefix17].reduce((acc, ch, idx) => acc + Number(ch) * weights[idx], 0);
  return `${prefix17}${"10X98765432"[sum % 11]}`;
}

function makeBankCard(prefixWithoutCheck: string): string {
  const rev = [...prefixWithoutCheck].map(Number).reverse();
  let sum = 0;
  for (let i = 0; i < rev.length; i += 1) {
    let d = rev[i];
    if (i % 2 === 0) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  const check = (10 - (sum % 10)) % 10;
  return `${prefixWithoutCheck}${check}`;
}

function addEnforcedPrivacyRule(
  store: RuleStore,
  id: string,
  column: string,
  decision: "mask_partial" | "pseudonymize",
  stage: "canary" | "enforced",
): void {
  const draft = createRuleDraft({
    id,
    type: "column_privacy_policy",
    column,
    decision,
    rationale: `${column} ${decision}`,
  });
  store.addDraft(draft);
  store.transitionStage(id, "backtested", {
    actor: "human-operator",
    backtestSummary: { passed: 1, failed: 0, contradictions: 0 },
  });
  store.transitionStage(id, "canary", { actor: "human-operator", confirmed: true });
  if (stage === "enforced") {
    store.transitionStage(id, "enforced", { actor: "human-operator", confirmed: true });
  }
}

function runCli(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  return spawnSync(
    process.execPath,
    ["--no-warnings", "--import", "tsx/esm", "src/cli.ts", ...args],
    { cwd: process.cwd(), encoding: "utf8" },
  );
}

describe("Tiered feature-preserving redaction (pseudonymize + mask_partial + cross-table linkage)", () => {
  it("deterministically masks PHONE / ID_CARD / BANK_CARD / EMAIL, canonicalizes pseudonyms, and fails closed on malformed or unsupported inputs", () => {
    const idCard = makeIdCard("33010619920518432");
    assert.equal(validIdCard(idCard), true);
    const bankCard = makeBankCard("622848001234567");
    assert.equal(validBankCard(bankCard), true);

    assert.equal(maskPartialValue("13812345678", "PHONE"), "138****5678");
    assert.equal(maskPartialValue("+86 １３８-1234-5678", "PHONE"), "138****5678");
    assert.equal(maskPartialValue("(0571)88886666", "PHONE"), "0571-****6666");
    assert.equal(maskPartialValue("0571-8886666", "PHONE"), "0571-***6666");
    assert.equal(maskPartialValue("138****5678", "PHONE"), "138****5678");
    assert.equal(maskPartialValue("not-a-phone", "PHONE"), "[MASKED]");
    assert.equal(maskPartialValue("暂无信息", "PHONE"), null);
    assert.equal(maskPartialValue("", "PHONE"), "");
    assert.equal(maskPartialValue(null, "PHONE"), null);

    // ID_CARD keeps ONLY the 6-digit admin area prefix — zero birth date or tail 4
    const maskedId = maskPartialValue(idCard, "ID_CARD");
    assert.equal(maskedId, "330106************");
    assert.equal(maskedId?.includes("1992"), false);
    assert.equal(maskedId?.includes(idCard.slice(-4)), false);
    assert.equal(maskPartialValue("330106************", "ID_CARD"), "330106************");
    assert.equal(maskPartialValue("330106199205189999", "ID_CARD"), "[MASKED]");

    assert.equal(maskPartialValue(bankCard, "BANK_CARD"), `622848******${bankCard.slice(-4)}`);
    assert.equal(maskPartialValue("411111111111111", "BANK_CARD"), "[MASKED]");

    assert.equal(maskPartialValue("Alice.Zhang@Corp.COM", "EMAIL"), "A***@corp.com");
    assert.equal(maskPartialValue("bad-email", "EMAIL"), "[MASKED]");

    // Unsupported kinds fail closed to `undefined`
    assert.equal(maskPartialColumn(["张三"], "NAME"), undefined);
    assert.equal(maskPartialColumn(["杭州市西湖区文三路10号"], "ADDRESS"), undefined);

    const key = Buffer.alloc(32, 7);
    assert.equal(
      applyColumnDecision(["Alice@CORP.com", "暂无"], "EMAIL", "mask_partial", key)?.[0],
      "A***@corp.com",
    );
    assert.throws(
      () => applyColumnDecision(["13812345678"], "PHONE", "allow_expose", key),
      /Human capability required/,
    );

    const colPs = createColumnPseudonymizer("PHONE", key);
    assert.equal(
      colPs("13812345678"),
      colPs("+86 １３８-1234-5678"),
      "canonical normalization yields identical cross-format pseudonym",
    );
    assert.equal(colPs("暂无信息"), null);
    assert.equal(colPs(""), "");
    assert.match(colPs("13812345678") ?? "", /^\{\{PHONE_[a-z2-7]{8}\}\}$/);
    assert.equal(normalizeValueForPseudonym("Alice@Corp.COM", "EMAIL"), "alice@corp.com");
    assert.equal(
      inferStructuredPiiKindFromValues([idCard, "暂无", makeIdCard("33010219900101123")]),
      "ID_CARD",
    );
    assert.equal(inferStructuredPiiKindFromValues(["13812345678", "13987654321"]), "PHONE");
    assert.equal(isValidTransformedValue("138****5678", "mask_partial", "PHONE"), true);
    assert.equal(isValidTransformedValue("13812345678", "mask_partial", "PHONE"), false);
    assert.equal(computePseudonymKeyFingerprint(key).length, 12);
  });

  it("supports ephemeral pseudonymize cardinality, cross-table --pseudonym-key JOIN linkage without leaking key material, and fails on insecure key files", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-xtab-pseudonym-"));
    try {
      const ordersCsv = path.join(dir, "orders.csv");
      const ticketsCsv = path.join(dir, "tickets.csv");
      fs.writeFileSync(
        ordersCsv,
        [
          "order_id,客户姓名,联系电话,消费金额,备注",
          "O-1,张三,13812345678,120,客户张三下单",
          "O-2,张三,13812345678,80,二次下单",
          "O-3,李四,13987654321,200,李四致电13987654321",
        ].join("\n"),
      );
      fs.writeFileSync(
        ticketsCsv,
        [
          "ticket_id,user_name,c_tel,问题分类",
          "T-1,张三,+86 １３８-1234-5678,发票",
          "T-2,王五,13600001111,退货",
        ].join("\n"),
      );

      // Rulesets enforcing pseudonymize on both primary and secondary tables
      const rulesDirA = path.join(dir, "rules-a");
      const storeA = new RuleStore(rulesDirA);
      addEnforcedPrivacyRule(storeA, "ps-name", "客户姓名", "pseudonymize", "enforced");
      addEnforcedPrivacyRule(storeA, "ps-phone", "联系电话", "pseudonymize", "enforced");

      const rulesDirB = path.join(dir, "rules-b");
      const storeB = new RuleStore(rulesDirB);
      addEnforcedPrivacyRule(storeB, "ps-b-name", "user_name", "pseudonymize", "enforced");
      addEnforcedPrivacyRule(storeB, "ps-b-phone", "c_tel", "pseudonymize", "enforced");

      // 1. Ephemeral default: two compiles yield different tokens yet keep COUNT(DISTINCT) accuracy
      const ephOut1 = path.join(dir, "eph-1");
      const ephOut2 = path.join(dir, "eph-2");
      assert.equal(runCli("gate", ordersCsv, "--rules", rulesDirA, "--out", ephOut1).status, 0);
      assert.equal(runCli("gate", ordersCsv, "--rules", rulesDirA, "--out", ephOut2).status, 0);
      assert.equal(
        (
          await verifyGateSafe({
            duckdbPath: path.join(ephOut1, "verified_gate.duckdb"),
            receiptPath: path.join(ephOut1, "gate_receipt.json"),
          })
        ).ok,
        true,
      );

      let ephEngine1: Awaited<ReturnType<typeof GateReadOnlyEngine.open>> | undefined;
      let ephEngine2: Awaited<ReturnType<typeof GateReadOnlyEngine.open>> | undefined;
      try {
        ephEngine1 = await GateReadOnlyEngine.open({
          duckdbPath: path.join(ephOut1, "verified_gate.duckdb"),
          meteringPath: path.join(dir, "m-eph1.sqlite"),
        });
        ephEngine2 = await GateReadOnlyEngine.open({
          duckdbPath: path.join(ephOut2, "verified_gate.duckdb"),
          meteringPath: path.join(dir, "m-eph2.sqlite"),
        });
        const cardRes = await ephEngine1.queryVerifiedSql(
          'SELECT "客户姓名", COUNT(*) AS cnt FROM clean_verified_view GROUP BY "客户姓名" ORDER BY cnt DESC',
        );
        assert.equal(cardRes.rows.length, 2);
        assert.equal(Number(cardRes.rows[0].cnt), 2);
        assert.match(String(cardRes.rows[0]["客户姓名"]), /^\{\{NAME_[a-z2-7]{8}\}\}$/);

        const q2 = await ephEngine2.queryVerifiedSql(
          'SELECT "客户姓名" FROM clean_verified_view ORDER BY "order_id" ASC',
        );
        assert.notEqual(
          q2.rows[0]["客户姓名"],
          cardRes.rows[0]["客户姓名"],
          "ephemeral keys must unlink separate compiles by default",
        );
      } finally {
        ephEngine1?.close();
        ephEngine2?.close();
      }

      // 2. Reject insecure 0644 or symlink --pseudonym-key files before touching output
      const badPermKey = path.join(dir, "bad-perm.key");
      fs.writeFileSync(badPermKey, randomBytes(32), { mode: 0o644 });
      assert.notEqual(
        runCli(
          "gate",
          ordersCsv,
          "--rules",
          rulesDirA,
          "--pseudonym-key",
          badPermKey,
          "--out",
          path.join(dir, "bad-perm-out"),
        ).status,
        0,
      );
      assert.equal(fs.existsSync(path.join(dir, "bad-perm-out", "verified_gate.duckdb")), false);

      const goodKeyPath = path.join(dir, "shared.key");
      const symlinkKeyPath = path.join(dir, "link.key");
      fs.writeFileSync(goodKeyPath, randomBytes(32), { mode: 0o600 });
      fs.symlinkSync(goodKeyPath, symlinkKeyPath);
      assert.notEqual(
        runCli(
          "gate",
          ordersCsv,
          "--rules",
          rulesDirA,
          "--pseudonym-key",
          symlinkKeyPath,
          "--out",
          path.join(dir, "symlink-out"),
        ).status,
        0,
      );

      // 3. Cross-table linkage via CLI --pseudonym-key (auto-creates 0600 file on first run)
      const sharedKeyPath = path.join(dir, "keys", "linkage.key");
      const outA = path.join(dir, "out-a");
      const outB = path.join(dir, "out-b");
      const resA = runCli("gate", ordersCsv, "--rules", rulesDirA, "--pseudonym-key", sharedKeyPath, "--out", outA);
      assert.equal(resA.status, 0, resA.stderr || resA.stdout);
      assert.equal(fs.statSync(sharedKeyPath).mode & 0o777, 0o600);
      const resB = runCli("gate", ticketsCsv, "--rules", rulesDirB, "--pseudonym-key", sharedKeyPath, "--out", outB);
      assert.equal(resB.status, 0, resB.stderr || resB.stdout);

      const rawKeyBuf = await loadOrCreateKey(sharedKeyPath);
      const rawKeyHex = rawKeyBuf.toString("hex");
      const rawKeyBase64 = rawKeyBuf.toString("base64");
      const expectedFingerprint = computePseudonymKeyFingerprint(rawKeyBuf);

      const receiptA = JSON.parse(fs.readFileSync(path.join(outA, "gate_receipt.json"), "utf8")) as GateReceipt;
      const receiptB = JSON.parse(fs.readFileSync(path.join(outB, "gate_receipt.json"), "utf8")) as GateReceipt;
      assert.equal(receiptA.transformed_sensitive_columns?.length, 2);
      assert.equal(receiptB.transformed_sensitive_columns?.length, 2);
      assert.equal(receiptA.transformed_sensitive_columns?.[0].key_scope, "external_key");
      assert.equal(receiptA.transformed_sensitive_columns?.[0].key_fingerprint, expectedFingerprint);
      assert.equal(receiptB.transformed_sensitive_columns?.[1].key_fingerprint, expectedFingerprint);

      // Verify both gates independently
      for (const targetOut of [outA, outB]) {
        const verified = await verifyGateSafe({
          duckdbPath: path.join(targetOut, "verified_gate.duckdb"),
          receiptPath: path.join(targetOut, "gate_receipt.json"),
        });
        assert.equal(verified.ok, true, verified.ok ? "" : verified.message);
      }

      // Join across both verified DuckDB clean views on formatted vs clean phones!
      const joinInst = await DuckDBInstance.create(":memory:");
      const joinConn = await joinInst.connect();
      try {
        await joinConn.run(
          `ATTACH '${path.join(outA, "verified_gate.duckdb").replaceAll("'", "''")}' AS a (READ_ONLY);`,
        );
        await joinConn.run(
          `ATTACH '${path.join(outB, "verified_gate.duckdb").replaceAll("'", "''")}' AS b (READ_ONLY);`,
        );
        const joined = await joinConn.runAndReadAll(`
          SELECT a_v.order_id, b_v.ticket_id, a_v."联系电话" AS phone_tok, a_v."客户姓名" AS name_tok, b_v."问题分类"
          FROM a.clean_verified_view a_v
          INNER JOIN b.clean_verified_view b_v
            ON a_v."联系电话" = b_v.c_tel AND a_v."客户姓名" = b_v.user_name
          ORDER BY a_v.order_id ASC;
        `);
        const rows = joined.getRowObjectsJson() as Array<Record<string, unknown>>;
        assert.equal(rows.length, 2);
        assert.deepEqual(
          rows.map((r) => r.order_id),
          ["O-1", "O-2"],
        );
        assert.match(String(rows[0].phone_tok), /^\{\{PHONE_[a-z2-7]{8}\}\}$/);
        assert.match(String(rows[0].name_tok), /^\{\{NAME_[a-z2-7]{8}\}\}$/);
      } finally {
        joinConn.closeSync();
        (joinInst as unknown as { closeSync?: () => void }).closeSync?.();
      }

      // Ensure raw key bytes/hex/base64 never appear in any output artifact
      const deliveryB = await exportDeliveryPack({ runDir: outB, format: "both" });
      for (const fileToCheck of [
        path.join(outA, "gate_receipt.json"),
        path.join(outA, "gate_summary.json"),
        path.join(outA, "gate_summary.md"),
        path.join(outB, "gate_receipt.json"),
        deliveryB.csvPath!,
      ]) {
        const text = fs.readFileSync(fileToCheck, "utf8");
        assert.equal(text.includes(rawKeyHex), false, `raw key hex leaked in ${fileToCheck}`);
        assert.equal(text.includes(rawKeyBase64), false, `raw key base64 leaked in ${fileToCheck}`);
      }
      const dbBytesA = fs.readFileSync(path.join(outA, "verified_gate.duckdb"));
      assert.equal(dbBytesA.includes(rawKeyBuf), false, "raw key bytes must never exist in DuckDB");
      assert.equal(dbBytesA.toString("latin1").includes(rawKeyHex), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("applies enforced mask_partial end-to-end across compiler, independent verifier, MCP, and delivery pack while keeping free-text and fail-closed guards strict", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-mask-partial-"));
    try {
      const id1 = makeIdCard("33010619920518432");
      const id2 = makeIdCard("33010219881103041");
      const card1 = makeBankCard("622848001234567");
      const card2 = makeBankCard("622202100112233");
      const source = path.join(dir, "members.csv");
      fs.writeFileSync(
        source,
        [
          "会员编号,姓名,手机号,身份证号,银行卡号,邮箱,备注",
          `M-1,张三,13812345678,${id1},${card1},Alice.Zhang@Corp.COM,请回电13812345678或联系张三`,
          `M-2,李四,13899990000,${id2},${card2},bob@example.org,正常记录`,
          `M-3,王五,0571-88886666,bad-id,${card1},Carol@Corp.COM,常规`,
          `M-4,赵六,13911112222,${id1},${card2},dave@other.net,正常`,
          `M-4,冲突赵六,13933334444,${id2},${card1},conflict@other.net,冲突联系13933334444`,
        ].join("\n"),
      );

      // Distill & validate offline mask_partial intent + backtest diff + Outbound-1 PK guard
      const wsForDistill = await createWorkspace({ sourcePath: source });
      try {
        const distilled = distillRuleOffline({
          profile: wsForDistill.profile,
          columnHint: "手机号",
          rationale: "手机号改用部分脱敏，保留号段掩码统计分布",
        });
        assert.equal(distilled.type, "column_privacy_policy");
        if (distilled.type === "column_privacy_policy") {
          assert.equal(distilled.column, "手机号");
          assert.equal(distilled.decision, "mask_partial");
        }
        const bt = await backtestRule({ ws: wsForDistill, draftRule: distilled });
        assert.equal(bt.currentTableImpact.sampleDiffs.some((d) => d.change === "policy_changed"), true);
      } finally {
        await wsForDistill.close();
      }

      const rulesDir = path.join(dir, "rules");
      const store = new RuleStore(rulesDir);
      addEnforcedPrivacyRule(store, "mp-phone", "手机号", "mask_partial", "enforced");
      addEnforcedPrivacyRule(store, "mp-id", "身份证号", "mask_partial", "enforced");
      addEnforcedPrivacyRule(store, "mp-card", "银行卡号", "mask_partial", "enforced");
      addEnforcedPrivacyRule(store, "mp-email", "邮箱", "mask_partial", "enforced");
      addEnforcedPrivacyRule(store, "mp-memo-bad", "备注", "mask_partial", "enforced");
      addEnforcedPrivacyRule(store, "mp-name-unsupported", "姓名", "mask_partial", "enforced");

      const ws = await createWorkspace({ sourcePath: source, preferredPk: "手机号" });
      try {
        const activeRules = store.getActiveRules({ includeCanary: true });
        // Outbound-1 strategy MUST treat mask_partial PK as sensitive & refuse before external LLM call
        const sa = createSingleAgentStrategy("mock-model", undefined, undefined, {
          rules: activeRules,
        });
        assert.throws(
          () =>
            sa.run({
              ws,
              tools: [],
              pluginTools: [],
              budget: { maxTurnsPerAgent: 1 },
            }),
          /Sensitive primary key cannot be exposed/,
        );
      } finally {
        await ws.close();
      }

      const wsMain = await createWorkspace({ sourcePath: source });
      try {
        const activeRules = store.getActiveRules({ includeCanary: true });
        const probeRes = await runDeterministicProbes(wsMain, {
          rules: activeRules,
          includeCanary: true,
        });
        const healthIndex = computeDataHealthIndex(wsMain.profile, probeRes.findings);
        const draftCases = buildGateCaseFiles(wsMain.profile, probeRes.findings, {
          rules: activeRules,
        });
        const cases = applyHumanDecisions(wsMain.profile, draftCases, [
          { findingId: "nonai-dup-pk-会员编号", choiceKey: "Q", note: "隔离主键冲突行" },
        ]);

        // Outbound-1 payload must STILL scrub all mask_partial columns!
        const outbound = await buildRedactedOutboundPayload(
          { rows: wsMain.profile.sampleRows },
          { key: randomBytes(32), outDir: dir },
        );
        assert.ok(!outbound.json.includes("13812345678"));
        assert.ok(!outbound.json.includes(id1));
        assert.ok(!outbound.json.includes(card1));
        assert.ok(!outbound.json.includes("Alice.Zhang@Corp.COM"));

        const runDir = path.join(dir, "gate-run");
        const duckdbPath = path.join(runDir, "verified_gate.duckdb");
        const compiled = await compileVerifiedDuckDbGate({
          sqlitePath: wsMain.sqlitePath,
          profile: wsMain.profile,
          healthIndex,
          cases,
          privacyMode: "offline",
          duckdbPath,
          findings: probeRes.findings,
          policyOverlays: probeRes.policyOverlays,
        });

        // 姓名 (unsupported kind for mask_partial) and 备注 (narrative free-text) MUST fail closed to excluded!
        assert.equal(compiled.meta.excluded_sensitive_columns.includes("姓名"), true);
        assert.equal(compiled.meta.excluded_sensitive_columns.includes("备注"), true);
        assert.deepEqual(
          compiled.meta.transformed_sensitive_columns?.map((c) => c.column),
          ["手机号", "身份证号", "银行卡号", "邮箱"],
        );
        assert.equal(compiled.meta.quarantined_conflict_rows, 2);

        const verifyRes = await verifyGateSafe({ duckdbPath, receiptPath: compiled.receiptPath });
        assert.equal(verifyRes.ok, true, verifyRes.ok ? "" : verifyRes.message);
        if (verifyRes.ok) {
          assert.equal(
            verifyRes.report.checks.includes("transformed_sensitive_columns grammar verification"),
            true,
          );
        }
      } finally {
        await wsMain.close();
      }

      // Second scenario: canary stays closed, --sensitive-cols wins, and MCP/Delivery preserve
      // transformed values while scrubbing raw PII values embedded inside visible 备注 (row > 60)!
      const src2 = path.join(dir, "members2.csv");
      const safe10Remarks = [
        "已完成常规核验处理甲",
        "已完成常规核验处理乙",
        "已完成常规核验处理丙",
        "已完成常规核验处理丁",
        "已完成常规核验处理戊",
        "已完成常规核验处理己",
        "已完成常规核验处理庚",
        "已完成常规核验处理辛",
        "已完成常规核验处理壬",
        "已完成常规核验处理癸",
      ];
      const safe8Remarks = ["常规记录归档处理", "标准流程核查完成"];
      const src2Lines = [
        "会员编号,姓名,手机号,身份证号,邮箱,备注",
        `M-1,陈志明,13812345678,${id1},Alice@Corp.COM,${safe10Remarks[0]}`,
        `M-2,陈志明,13812345678,${id1},alice@corp.com,${safe8Remarks[0]}`,
      ];
      for (let r = 3; r <= 61; r += 1) {
        const remark = r <= 51 ? safe10Remarks[(r - 3) % safe10Remarks.length] : safe8Remarks[(r - 52) % safe8Remarks.length];
        src2Lines.push(
          `M-${r},周敏,13987654321,${id2},Bob${r}@Example.org,${remark}`,
        );
      }
      src2Lines.push(`M-62,陈志明,13812345678,${id1},Alice@Corp.COM,请对接陈志明跟进处理`);
      src2Lines.push(`M-3,冲突周敏,13900001111,${id2},bad@Example.org,冲突联系周敏处理`);
      fs.writeFileSync(src2, src2Lines.join("\n"));

      const canaryRulesDir = path.join(dir, "rules-canary");
      const canaryStore = new RuleStore(canaryRulesDir);
      addEnforcedPrivacyRule(canaryStore, "canary-mp-phone", "手机号", "mask_partial", "canary");

      const canaryOut = path.join(dir, "canary-out");
      assert.equal(
        runCli("gate", src2, "--rules", canaryRulesDir, "--include-canary", "--out", canaryOut).status,
        0,
      );
      const canaryReceipt = JSON.parse(
        fs.readFileSync(path.join(canaryOut, "gate_receipt.json"), "utf8"),
      ) as GateReceipt;
      assert.equal(canaryReceipt.excluded_sensitive_columns.includes("手机号"), true);
      assert.equal(canaryReceipt.transformed_sensitive_columns, undefined);

      // Enforced mask_partial + pseudonymize with quarantine + MCP + delivery
      const enfRulesDir = path.join(dir, "rules-enf2");
      const enfStore = new RuleStore(enfRulesDir);
      addEnforcedPrivacyRule(enfStore, "enf-name", "姓名", "pseudonymize", "enforced");
      addEnforcedPrivacyRule(enfStore, "enf-phone", "手机号", "mask_partial", "enforced");
      addEnforcedPrivacyRule(enfStore, "enf-id", "身份证号", "mask_partial", "enforced");
      addEnforcedPrivacyRule(enfStore, "enf-email", "邮箱", "mask_partial", "enforced");

      const enfOut = path.join(dir, "enf-out");
      const decisionsPath = path.join(dir, "decisions.json");
      fs.writeFileSync(
        decisionsPath,
        JSON.stringify([{ findingId: "nonai-dup-pk-会员编号", choiceKey: "Q", note: "隔离主键冲突" }]),
      );
      const cliEnf = runCli(
        "gate",
        src2,
        "--rules",
        enfRulesDir,
        "--decisions",
        decisionsPath,
        "--sensitive-cols",
        "邮箱",
        "--out",
        enfOut,
      );
      assert.equal(cliEnf.status, 0, cliEnf.stderr || cliEnf.stdout);

      const enfReceipt = JSON.parse(
        fs.readFileSync(path.join(enfOut, "gate_receipt.json"), "utf8"),
      ) as GateReceipt;
      assert.equal(enfReceipt.excluded_sensitive_columns.includes("邮箱"), true);
      assert.equal(enfReceipt.excluded_sensitive_columns.includes("备注"), false);
      assert.deepEqual(
        enfReceipt.transformed_sensitive_columns?.map((t) => t.column),
        ["姓名", "手机号", "身份证号"],
      );
      assert.equal(
        (
          await verifyGateSafe({
            duckdbPath: path.join(enfOut, "verified_gate.duckdb"),
            receiptPath: path.join(enfOut, "gate_receipt.json"),
          })
        ).ok,
        true,
      );

      // Query via MCP GateReadOnlyEngine: GROUP BY, WHERE =, COUNT(DISTINCT), no double-redaction,
      // AND raw PII occurring inside 备注 is scrubbed!
      const mcp = await GateReadOnlyEngine.open({
        duckdbPath: path.join(enfOut, "verified_gate.duckdb"),
        meteringPath: path.join(dir, "enf-meter.sqlite"),
      });
      try {
        const grouped = await mcp.queryVerifiedSql(
          'SELECT "手机号", "身份证号", COUNT(DISTINCT "姓名") AS uniq_names FROM clean_verified_view GROUP BY "手机号", "身份证号" ORDER BY "手机号" ASC',
        );
        assert.equal(grouped.rows.length, 2);
        assert.equal(grouped.rows[0]["手机号"], "138****5678");
        assert.equal(grouped.rows[0]["身份证号"], "330106************");
        assert.equal(Number(grouped.rows[0].uniq_names), 1);

        const filtered = await mcp.queryVerifiedSql(
          'SELECT "会员编号", "姓名", "手机号", "备注" FROM clean_verified_view WHERE "手机号" = \'138****5678\' ORDER BY "会员编号" ASC',
        );
        assert.equal(filtered.rows.length, 3);
        assert.match(String(filtered.rows[0]["姓名"]), /^\{\{NAME_[a-z2-7]{8}\}\}$/);
        assert.equal(filtered.rows[0]["手机号"], "138****5678");
        const memoLate = String(filtered.rows[2]["备注"]);
        assert.equal(memoLate.includes("陈志明"), false, "MCP must still scrub raw name from transformed col in 备注");
      } finally {
        mcp.close();
      }

      // Delivery Pack: Sheet 1 preserves 138****5678 / 330106************ / {{NAME_...}},
      // Sheet 2 scrubs all raw PII in quarantine rows, Sheet 3 lists 特征保留脱敏列.
      const delivered = await exportDeliveryPack({ runDir: enfOut, format: "both" });
      assert.equal(delivered.transformedSensitiveColumns?.length, 3);
      const csvText = fs.readFileSync(delivered.csvPath!, "utf8");
      assert.ok(csvText.includes("138****5678"));
      assert.ok(csvText.includes("330106************"));
      assert.equal(csvText.includes("13812345678"), false);
      assert.equal(csvText.includes("陈志明"), false);
      assert.equal(csvText.includes("Alice@Corp.COM"), false);

      const xlsxBuf = fs.readFileSync(delivered.xlsxPath!);
      const sheet1 = readXlsx(xlsxBuf, "洁净数据_已脱敏");
      const sheet2 = readXlsx(xlsxBuf, "隔离冲突核查表");
      const sheet3 = readXlsx(xlsxBuf, "体检与守恒验收单");
      assert.equal(sheet1.headers.includes("邮箱"), false);
      assert.ok(JSON.stringify(sheet1.rows).includes("138****5678"));
      assert.equal(JSON.stringify(sheet2.rows).includes("13900001111"), false);
      assert.equal(JSON.stringify(sheet2.rows).includes("冲突周敏"), false);
      const receiptRow = sheet3.rows.find((r) => r[0] === "特征保留脱敏列");
      assert.ok(receiptRow && String(receiptRow[1]).includes("手机号"));

      // Tamper test 1: modifying gate_receipt.json transformed_sensitive_columns -> CHAIN_BROKEN
      const badReceiptPath = path.join(dir, "tampered-receipt.json");
      const tamperedReceipt = { ...enfReceipt, transformed_sensitive_columns: [] };
      fs.writeFileSync(badReceiptPath, JSON.stringify(tamperedReceipt, null, 2));
      const vTamperReceipt = await verifyGateSafe({
        duckdbPath: path.join(enfOut, "verified_gate.duckdb"),
        receiptPath: badReceiptPath,
      });
      assert.equal(vTamperReceipt.ok, false);
      if (!vTamperReceipt.ok) assert.equal(vTamperReceipt.code, "CHAIN_BROKEN");

      // Tamper test 2: overwriting transformed cell in _repaired_stage_table with raw phone -> CHAIN_BROKEN
      const tamperedDbPath = path.join(dir, "tampered.duckdb");
      fs.copyFileSync(path.join(enfOut, "verified_gate.duckdb"), tamperedDbPath);
      const inst = await DuckDBInstance.create(tamperedDbPath);
      const conn = await inst.connect();
      try {
        await conn.run('UPDATE _repaired_stage_table SET "手机号" = \'13812345678\' WHERE _row_id = 1;');
      } finally {
        conn.closeSync();
        (inst as unknown as { closeSync?: () => void }).closeSync?.();
      }
      const vTamperCell = await verifyGateSafe({ duckdbPath: tamperedDbPath });
      assert.equal(vTamperCell.ok, false);
      if (!vTamperCell.ok) assert.equal(vTamperCell.code, "CHAIN_BROKEN");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
