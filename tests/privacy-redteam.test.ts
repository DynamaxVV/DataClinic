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
import { computeDataHealthIndex } from "../src/health-index.js";
import { readXlsx } from "../src/ingest/formats.js";
import {
  assertSafeAgentQuerySql,
  assertSafeWherePredicate,
  defaultOutboundGate,
  formatRedactedProfilePromptWithChain,
  runAgentScan,
} from "../src/inspect/agent-scan.js";
import { runDeterministicProbes } from "../src/inspect/probes.js";
import { createOpenAiCompatModel } from "../src/llm.js";
import { GateReadOnlyEngine } from "../src/mcp/read-only-server.js";
import {
  PrivacyChain,
  buildRedactedOutboundPayload,
  columnKind,
  columnRules,
  createLocalAstrLinkNer,
  detectAutoFreeTextColumns,
  detectAutoFreeTextColumnsFromRows,
  detectValueDrivenShortPiiColumns,
  isLikelyNerFalsePositive,
  ner,
  normalizeFullwidthPii,
  resolveAstrLinkModelDir,
  summarizePrivacyAudit,
  validBankCard,
  validIdCard,
  validLandline,
  validPhone,
  valueRules,
} from "../src/privacy/index.js";
import { redactStringValue } from "../src/replay/builder.js";
import { parseQuery, validateAst } from "../src/query-gate/index.js";
import { detectSensitiveColumns } from "../src/redaction.js";
import { buildGateCaseFiles } from "../src/state-machine.js";
import { verifyGateSafe } from "../src/verify/verifier.js";
import { createWorkspace } from "../src/workspace.js";
import {
  buildExpandedRedTeamCorpus,
  findCanaryLeaks as findCorpusCanaryLeaks,
} from "./helpers/synthetic-redteam-corpus.js";

function makeIdCard(area6: string, yyyymmdd: string, seq3: string): string {
  const base = `${area6}${yyyymmdd}${seq3}`;
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  let sum = 0;
  for (let i = 0; i < 17; i += 1) sum += Number(base[i]) * weights[i];
  const full = `${base}${"10X98765432"[sum % 11]}`;
  assert.equal(validIdCard(full), true);
  return full;
}

function makeBankCard(prefix: string): string {
  const digits = [...prefix].map(Number);
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let n = digits[digits.length - 1 - i];
    if (i % 2 === 0) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
  }
  const full = `${prefix}${(10 - (sum % 10)) % 10}`;
  assert.equal(validBankCard(full), true);
  return full;
}

function toFullwidth(s: string): string {
  return s.replace(/[0-9]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0x30 + 0xff10));
}

function csvCell(v: string): string {
  return /[",\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v;
}

function buildRedTeamDataset() {
  const headers = [
    "record_id",
    "经办人",
    "联系电话",
    "身份证号",
    "银行卡号",
    "联系邮箱",
    "详细地址",
    "备注",
    "办理记录",
    "扩展信息",
    "订单号",
    "金额万元",
    "经度",
    "项目类型",
  ];
  const people2 = ["周明", "顾安", "苏禾", "许宁", "何川"];
  const people3 = ["林知远", "沈清荷", "陆承泽", "唐疏影", "谢砚池"];
  const streets = [
    "浙江省杭州市西湖区文三路991号星辰大厦3单元501室",
    "浙江省杭州市上城区解放路882号钱塘公馆1幢202室",
    "浙江省杭州市余杭区文一西路773号未来科技楼6层608室",
    "浙江省宁波市鄞州区天童南路664号东钱花园4栋901室",
    "浙江省温州市鹿城区车站大道555号瓯江华庭2单元303室",
  ];
  const projectTypes = ["市政道路", "保障房", "园区配套"];
  const standaloneIds = [
    makeIdCard("330108", "19910520", "112"),
    makeIdCard("330203", "19891103", "224"),
    makeIdCard("330302", "19940214", "336"),
  ];
  const standaloneCards = [
    makeBankCard("622202100999881"),
    makeBankCard("621700100888772"),
    makeBankCard("622848100777663456"),
  ];

  const canaries = new Set<string>();
  const decoys = new Set<string>();
  const rows: Record<string, string>[] = [];

  for (let idx = 0; idx < 20; idx += 1) {
    const rowNum = idx + 1;
    const rowId = `RT${String(rowNum).padStart(3, "0")}`;
    const name =
      idx % 2 === 0
        ? people2[(idx >> 1) % people2.length]
        : people3[(idx >> 1) % people3.length];
    const suffix4 = String(1001 + idx).padStart(4, "0");
    let phoneRaw = "";
    if (idx % 6 === 0) phoneRaw = `1381101${suffix4}`;
    else if (idx % 6 === 1) phoneRaw = `139-1102-${suffix4}`;
    else if (idx % 6 === 2) phoneRaw = `+86 150 1103 ${suffix4}`;
    else if (idx % 6 === 3) phoneRaw = toFullwidth(`1861104${suffix4}`);
    else if (idx % 6 === 4) phoneRaw = `0571-8801${suffix4}`;
    else phoneRaw = `05718802${suffix4}`;
    assert.equal(validPhone(phoneRaw) || validLandline(phoneRaw), true);

    const idCard = makeIdCard(
      "330106",
      `19${85 + (idx % 10)}0${1 + (idx % 9)}${String(10 + (idx % 18))}`,
      String(101 + idx * 3),
    );
    const bankCard =
      idx % 2 === 0
        ? makeBankCard(`62220210011${String(1000 + idx)}`)
        : makeBankCard(`62284810022111${String(1000 + idx)}`);
    const email = `rtuser${String(rowNum).padStart(2, "0")}.audit@example.test`;
    const address = `${streets[idx % streets.length]}（${rowId}室）`;

    for (const s of [name, phoneRaw, idCard, bankCard, email, address]) canaries.add(s);

    let note = "常规核验通过";
    let handleLog = "系统初审完成";
    let extInfo = `批次编号B-${String(rowNum).padStart(3, "0")}`;
    if (rowNum === 1) {
      note = `现场已由${name}核签，紧急联系韩墨轩（137-1105-8801）复核`;
      handleLog = `已由周明转交顾安复核，证件${standaloneIds[0]}`;
      extInfo = `对接人陈景行，座机0571-87654321，打款银行卡${standaloneCards[0]}`;
      for (const s of ["韩墨轩", "137-1105-8801", standaloneIds[0], "陈景行", "0571-87654321", standaloneCards[0]]) {
        canaries.add(s);
      }
    } else if (rowNum === 2) {
      note = `复勘负责人${name}，新联系地址浙江省杭州市滨江区江南大道888号云栖苑2幢402室，邮箱han.mx@example.test`;
      handleLog = `值班手机+86 188 1107 8877，登录账号 admin_test_9981`;
      extInfo = `住址杭州市拱墅区莫干山路666号模拟小区5栋201室`;
      for (const s of [
        "浙江省杭州市滨江区江南大道888号云栖苑2幢402室",
        "han.mx@example.test",
        "+86 188 1107 8877",
        "admin_test_9981",
        "杭州市拱墅区莫干山路666号模拟小区5栋201室",
      ]) {
        canaries.add(s);
      }
    } else if (rowNum === 4) {
      note = `材料寄送至${address}，收款银行卡 ${standaloneCards[1]}`;
      handleLog = `电话回访0571-88997766确认无误`;
      canaries.add(standaloneCards[1]);
      canaries.add("0571-88997766");
    } else if (rowNum === 7) {
      const fwMobile = toFullwidth("13611062233");
      note = `白若琳通知${name}补充材料，备用号${fwMobile}`;
      handleLog = `核对身份编号${standaloneIds[1]}`;
      canaries.add("白若琳");
      canaries.add(fwMobile);
      canaries.add(standaloneIds[1]);
    } else if (rowNum === 11) {
      note = `待确认${name}提交的纸质附件`;
      extInfo = `委派许宁跟进，结算账户${standaloneCards[2]}，回电0571-88112233`;
      canaries.add(standaloneCards[2]);
      canaries.add("0571-88112233");
    } else if (rowNum === 15) {
      note = `现场联系人宋清晏（邮箱song.qy@example.test），居住于浙江省绍兴市越城区解放南路312号兰亭苑8幢104室`;
      handleLog = `补录证件${standaloneIds[2]}，操作账号 op_sec_4420`;
      for (const s of [
        "宋清晏",
        "song.qy@example.test",
        "浙江省绍兴市越城区解放南路312号兰亭苑8幢104室",
        standaloneIds[2],
        "op_sec_4420",
      ]) {
        canaries.add(s);
      }
    }

    const orderNo = `13800138${String(rowNum).padStart(3, "0")}`;
    const amount =
      rowNum === 3 || rowNum === 9
        ? "120.0"
        : rowNum === 6 || rowNum === 13
          ? "暂无信息"
          : rowNum % 2 === 0
            ? String(80 + rowNum * 5)
            : `${80 + rowNum * 5}.5`;
    const lon = `120.${String(13800138000 + rowNum * 17)}`;
    decoys.add(orderNo);
    decoys.add(lon);
    if (amount !== "暂无信息") decoys.add(amount);

    rows.push({
      record_id: rowId,
      经办人: name,
      联系电话: phoneRaw,
      身份证号: idCard,
      银行卡号: bankCard,
      联系邮箱: email,
      详细地址: address,
      备注: note,
      办理记录: handleLog,
      扩展信息: extInfo,
      订单号: orderNo,
      金额万元: amount,
      经度: lon,
      项目类型: projectTypes[idx % projectTypes.length],
    });
  }

  rows.push({ ...rows[17] });
  rows.push({ ...rows[18], 金额万元: "320" });
  const csvText = [
    headers.map(csvCell).join(","),
    ...rows.map((r) => headers.map((h) => csvCell(r[h] ?? "")).join(",")),
  ].join("\n") + "\n";
  return { headers, rows, csvText, canaries: [...canaries], decoys: [...decoys] };
}

function findCanaryLeaks(text: string, canaries: readonly string[]): string[] {
  const normText = normalizeFullwidthPii(text);
  const compactText = normText.replace(/[\s\-－]/g, "");
  const leaked: string[] = [];
  for (const raw of canaries) {
    const normVal = normalizeFullwidthPii(raw);
    const compactVal = normVal.replace(/[\s\-－]/g, "");
    if (
      text.includes(raw) ||
      normText.includes(normVal) ||
      (compactVal.length >= 7 && compactText.includes(compactVal))
    ) {
      leaked.push(raw);
    }
  }
  return leaked;
}

describe("P1 Privacy, Static Delivery, MCP Return Layer & Red-Team Regressions", () => {
  it("P1-1A: detectAutoFreeTextColumns captures neutral pure-text columns while ignoring IDs, Base64, WKT, enums, and allow_expose", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-p1-autofreetext-"));
    try {
      const csvPath = path.join(dir, "mixed.csv");
      const lines = [
        "record_id,订单号,业务主键,数字签名,WKT几何,经度,项目类型,扩展信息,混合扩展,备注",
      ];
      const types = ["市政道路", "保障房", "园区配套"];
      for (let i = 1; i <= 20; i += 1) {
        const ext = i === 1 ? "对接人陈景行，请核对补充材料" : `批次B-${String(i).padStart(3, "0")}`;
        const mixed = i === 1 ? "联系人韩墨轩，住址杭州市拱墅区莫干山路666号" : `B-${String(i).padStart(3, "0")}`;
        lines.push(
          [
            `R${String(i).padStart(3, "0")}`,
            `138001380${String(i).padStart(2, "0")}`,
            `10002026120600001${String(i).padStart(4, "0")}`,
            `dGhpcyBpcyBhIHZhbGlkIGJhc2U2NCBzaWduYXR1cmU=${i === 1 ? "" : ""}`,
            `"POINT(120.138001380${String(i).padStart(2, "0")} 30.25)"`,
            `120.138001380${String(i).padStart(2, "0")}`,
            types[i % types.length],
            ext,
            mixed,
            "暂无信息",
          ].join(","),
        );
      }
      fs.writeFileSync(csvPath, lines.join("\n") + "\n", "utf8");
      const ws = await createWorkspace({ sourcePath: csvPath, cacheDir: path.join(dir, "cache") });
      try {
        const detected = detectAutoFreeTextColumns(ws.profile, {
          allowedExposedColumns: ["备注"],
        });
        assert.equal(detected.has("扩展信息"), true);
        assert.equal(detected.has("混合扩展"), true);
        assert.equal(detected.has("备注"), false, "allow_expose column must be skipped");
        for (const ignored of ["record_id", "订单号", "业务主键", "数字签名", "WKT几何", "经度", "项目类型"]) {
          assert.equal(detected.has(ignored), false, `${ignored} must not trigger free-text NER`);
        }

        const fromRows = detectAutoFreeTextColumnsFromRows(
          ws.profile.columns.map((c) => c.name),
          ws.profile.sampleRows,
          { profile: ws.profile },
        );
        assert.equal(fromRows.has("扩展信息"), true);
        assert.equal(fromRows.has("备注"), true);
        assert.equal(fromRows.has("数字签名"), false);
        assert.equal(fromRows.has("业务主键"), false);
      } finally {
        await ws.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("P1-1B: isLikelyNerFalsePositive filters Hex/Base64/21-digit keys/tiny ASCII/public orgs while keeping real PII", async () => {
    const validCard = makeBankCard("622202100111000");
    const validId = makeIdCard("330106", "19850110", "101");

    const sampleText =
      "hash=a3f90b2e114c8d9e772011223344aabb; " +
      "sig=SGVsbG8gd29ybGQgdGhpcyBpcyBhIGJhc2U2NCB0b2tlbg==; " +
      "key=100020261206000012345; tag=id; " +
      "org=杭州市第一人民医院; co=之江市政工程有限公司; " +
      `对接人陈景行，登录账号 admin_test_9981，卡号${validCard}，证件${validId}，` +
      "办公地址：浙江省杭州市西湖区文三路991号星辰有限公司";

    const findSpan = (tok: string, kind: "NAME" | "ADDRESS" | "ACCOUNT" | "BANK_CARD" | "ID_CARD") => {
      const start = sampleText.indexOf(tok);
      assert.ok(start >= 0, `missing token ${tok}`);
      return { kind, start, end: start + tok.length, confidence: 0.91 };
    };

    const noisySpans = [
      findSpan("a3f90b2e114c8d9e772011223344aabb", "ACCOUNT"),
      findSpan("SGVsbG8gd29ybGQgdGhpcyBpcyBhIGJhc2U2NCB0b2tlbg==", "ACCOUNT"),
      findSpan("100020261206000012345", "ACCOUNT"),
      findSpan("id", "ACCOUNT"),
      findSpan("杭州市第一人民医院", "NAME"),
      findSpan("杭州市第一人民医院", "ADDRESS"),
      findSpan("之江市政工程有限公司", "NAME"),
      findSpan("陈景行", "NAME"),
      findSpan("admin_test_9981", "ACCOUNT"),
      findSpan(validCard, "BANK_CARD"),
      findSpan(validId, "ID_CARD"),
      findSpan("浙江省杭州市西湖区文三路991号星辰有限公司", "ADDRESS"),
    ];

    const filtered = await ner(sampleText, "扩展信息", true, {
      async infer() {
        return noisySpans;
      },
    });
    const keptTexts = filtered.map((s) => sampleText.slice(s.start, s.end));
    assert.deepEqual(keptTexts.sort(), [
      validId,
      validCard,
      "admin_test_9981",
      "浙江省杭州市西湖区文三路991号星辰有限公司",
      "陈景行",
    ].sort());
    assert.equal(isLikelyNerFalsePositive("id=B1", { kind: "NAME", start: 3, end: 5 }), true);
  });

  it("P1-2, P1-3 & P1-4A: SQL free-text slicing guard, createOpenAiCompatModel maxTokens=32768, and summarizePrivacyAudit attribution", async () => {
    // P1-2: Free-text slicing blocked while legitimate queries stay allowed
    const sens = new Set(["联系电话"]);
    const freeText = new Set(["备注", "扩展信息"]);
    for (const badSql of [
      "SELECT record_id, SUBSTR(备注, 1, 4) FROM dataset",
      'SELECT SUBSTRING("扩展信息", 2, 3) AS s FROM dataset',
      "SELECT LEFT(备注, 5) FROM dataset",
      "SELECT RIGHT(备注, 4) FROM dataset",
      "SELECT MID(备注, 1, 2) FROM dataset",
    ]) {
      assert.throws(
        () => assertSafeAgentQuerySql(badSql, sens, freeText),
        /slicing\/substring functions/i,
      );
    }
    assert.throws(
      () => assertSafeWherePredicate("SUBSTR(备注, 1, 3) = '138'", sens, freeText),
      /slicing\/substring functions/i,
    );
    for (const badSql of [
      "SELECT d.record_id, d.备注 FROM dataset d WHERE d.备注 LIKE '%暂无%'",
      "SELECT record_id FROM dataset WHERE 备注 GLOB '*138*'",
      "SELECT record_id, INSTR(备注, '138') AS p FROM dataset",
    ]) {
      assert.throws(
        () => assertSafeAgentQuerySql(badSql, sens, freeText),
        /Redaction guard/i,
      );
    }
    assert.throws(
      () => assertSafeWherePredicate("备注 LIKE '%暂无%'", sens, freeText),
      /pattern predicate|Redaction guard/i,
    );
    assert.throws(
      () => assertSafeWherePredicate("备注 GLOB '*138*'", sens, freeText),
      /pattern predicate|Redaction guard/i,
    );
    assert.throws(
      () => assertSafeWherePredicate("INSTR(备注, '138') > 0", sens, freeText),
      /slicing\/substring functions/i,
    );
    assert.doesNotThrow(() =>
      assertSafeAgentQuerySql(
        "SELECT d.record_id, d.备注, SUBSTR(d.订单号, 1, 4) AS pfx FROM dataset d LEFT JOIN (SELECT 1 AS k) x ON 1=1 WHERE d.订单号 LIKE 'ORD%' AND d.备注 IS NOT NULL",
        sens,
        freeText,
      ),
    );
    assert.doesNotThrow(() =>
      assertSafeWherePredicate("订单号 LIKE 'ORD%' AND 备注 IS NOT NULL", sens, freeText),
    );

    // P1-3: Reasoning-friendly maxTokens
    assert.equal(createOpenAiCompatModel("deepseek-chat", { baseUrl: "https://api.deepseek.com/v1" }).maxTokens, 32_768);

    // P1-4A: Layered audit attribution
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-p1-auditsum-"));
    try {
      const mockNer = {
        async infer(text: string) {
          const idx = text.indexOf("韩墨轩");
          return idx >= 0 ? [{ kind: "NAME" as const, start: idx, end: idx + 3, confidence: 0.93 }] : [];
        },
      };
      const chain = new PrivacyChain(mockNer);
      const out = await buildRedactedOutboundPayload(
        [
          {
            经办人: "林知远",
            联系电话: "13811011001",
            备注: "紧急联系韩墨轩，回访0571-88997766，转交林知远",
          },
        ],
        { key: randomBytes(32), outDir: dir, chain },
      );
      assert.equal(out.auditSummary.total, out.audit.length);
      assert.ok(out.auditSummary.byDetector["column-rules"] >= 2);
      assert.ok(out.auditSummary.byDetector["value-rules"] >= 1);
      assert.ok(out.auditSummary.byDetector["known-values"] >= 1);
      assert.ok(out.auditSummary.byDetector.ner >= 1);
      assert.deepEqual(out.auditSummary, summarizePrivacyAudit(out.audit));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("End-to-end static delivery + MCP return layer catches pure-text unlabeled 扩展信息 and honors enforced allow_expose", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-p1-e2e-ner-"));
    const csvPath = path.join(dir, "unlabeled_ext.csv");
    const runDir = path.join(dir, "gate-run");
    const deliverDir = path.join(dir, "delivery");
    fs.mkdirSync(runDir, { recursive: true });

    fs.writeFileSync(
      csvPath,
      [
        "record_id,联系电话,扩展信息,备注,公开说明,订单号",
        "R1,13811011001,对接人陈景行，请核对补充材料,联系韩墨轩核签,公开服务热线 13912345679,13800138001",
        "R2,13811011002,批次编号B-002,常规核验,公开说明_2,13800138002",
        "R2,13811011002,批次编号B-002,异常冲突金额,公开说明_2,13800138002",
      ].join("\n") + "\n",
      "utf8",
    );

    const mockNer = {
      async infer(text: string) {
        const hits: Array<{ kind: "NAME"; start: number; end: number; confidence: number }> = [];
        for (const nm of ["陈景行", "韩墨轩"]) {
          const idx = text.indexOf(nm);
          if (idx >= 0) hits.push({ kind: "NAME", start: idx, end: idx + nm.length, confidence: 0.94 });
        }
        return hits;
      },
    };

    const ws = await createWorkspace({ sourcePath: csvPath, cacheDir: path.join(dir, "cache") });
    let gateEngine: GateReadOnlyEngine | undefined;
    try {
      const probes = await runDeterministicProbes(ws);
      const healthIndex = computeDataHealthIndex(ws.profile, probes.findings);
      const cases = buildGateCaseFiles(ws.profile, probes.findings, {
        autoApproveDeterministic: true,
        autoQuarantineConflicts: true,
      });
      const duckdbPath = path.join(runDir, "verified_gate.duckdb");
      const receiptPath = path.join(runDir, "gate_receipt.json");

      const compiled = await compileVerifiedDuckDbGate({
        sqlitePath: ws.sqlitePath,
        profile: ws.profile,
        healthIndex,
        cases,
        findings: probes.findings,
        policyOverlays: {
          ...probes.policyOverlays,
          columnPrivacy: {
            ...probes.policyOverlays.columnPrivacy,
            公开说明: {
              decision: "allow_expose",
              stage: "enforced",
              ruleId: "rule-allow-public-hotline",
              rationale: "公开热线经人工审核放开",
            },
          },
        },
        privacyMode: "offline",
        duckdbPath,
        receiptPath,
      });
      assert.deepEqual(compiled.meta.allowed_exposed_columns, ["公开说明"]);
      // Verify pure-text 扩展信息 stayed in clean_verified_view (not auto-excluded by deterministic scan)
      assert.equal(compiled.meta.excluded_sensitive_columns.includes("扩展信息"), false);
      assert.equal(compiled.meta.excluded_sensitive_columns.includes("联系电话"), true);
      assert.equal((await verifyGateSafe({ duckdbPath, receiptPath })).ok, true);

      // 1. Static Delivery Pack (.xlsx + UTF-8-BOM .csv) auto-detects pure-text 扩展信息 and honors allow_expose
      const delivered = await exportDeliveryPack({
        runDir,
        format: "both",
        out: deliverDir,
        nerBackend: mockNer,
      });
      assert.equal(delivered.freeTextNerApplied, true);
      const csvText = fs.readFileSync(delivered.csvPath!, "utf8");
      const xlsxClean = readXlsx(fs.readFileSync(delivered.xlsxPath!), "洁净数据_已脱敏");
      for (const secret of ["陈景行", "韩墨轩", "13811011001"]) {
        assert.equal(csvText.includes(secret), false, `CSV leaked ${secret}`);
        assert.equal(JSON.stringify(xlsxClean).includes(secret), false, `XLSX leaked ${secret}`);
      }
      assert.equal(csvText.includes("公开服务热线 13912345679"), true);
      assert.equal(csvText.includes("13800138001"), true);

      // 2. Read-only MCP engine redacts returned clean rows + aliased expressions while honoring allow_expose
      gateEngine = await GateReadOnlyEngine.open({
        duckdbPath,
        receiptPath,
        meteringPath: path.join(dir, "gate_metering.sqlite"),
        nerBackend: mockNer,
      });
      const mcpClean = await gateEngine.queryVerifiedSql(
        "SELECT record_id, 扩展信息, 备注, 公开说明, 订单号 FROM clean_verified_view ORDER BY record_id",
      );
      const mcpJson = JSON.stringify(mcpClean.rows);
      assert.equal(mcpJson.includes("陈景行"), false, "MCP leaked unlabeled 扩展信息 NER entity");
      assert.equal(mcpJson.includes("韩墨轩"), false, "MCP leaked 备注 NER entity");
      assert.equal(mcpJson.includes("公开服务热线 13912345679"), true, "MCP must honor enforced allow_expose");
      assert.equal(mcpJson.includes("13800138001"), true);

      const mcpAlias = await gateEngine.queryVerifiedSql(
        "SELECT record_id, TRIM(备注) AS aliased_note FROM clean_verified_view WHERE record_id = 'R1'",
      );
      assert.equal(JSON.stringify(mcpAlias.rows).includes("韩墨轩"), false);

      // Audit query remains untouched
      const auditRes = await gateEngine.queryVerifiedSql("SELECT seq, action_op FROM audit_lineage_log");
      assert.ok(auditRes.rows.length > 0);
    } finally {
      await gateEngine?.close();
      await ws.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const verifiedModelDir = resolveAstrLinkModelDir();
  it(
    "Real CPU 37M AstrLink Guard full offline red-team baseline (133 canaries / 57 decoys across Outbound, Prompt, Deliver & MCP)",
    { skip: !verifiedModelDir && "AstrLink Guard model not installed locally" },
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-p1-real37m-rt-"));
      const csvPath = path.join(dir, "redteam_pii_trap.csv");
      const runDir = path.join(dir, "gate-run");
      const deliverDir = path.join(dir, "delivery");
      fs.mkdirSync(runDir, { recursive: true });

      const { headers, rows, csvText, canaries, decoys } = buildRedTeamDataset();
      fs.writeFileSync(csvPath, csvText, "utf8");

      const nerBackend = await createLocalAstrLinkNer({
        modelDir: verifiedModelDir!,
        mode: "offline",
      });
      const ws = await createWorkspace({ sourcePath: csvPath, cacheDir: path.join(dir, "cache") });
      let gateEngine: GateReadOnlyEngine | undefined;

      try {
        // 1. Auto free-text detection finds 备注, 办理记录, 扩展信息
        const autoFreeText = detectAutoFreeTextColumns(ws.profile);
        assert.equal(autoFreeText.has("扩展信息"), true);
        assert.equal(autoFreeText.has("备注"), true);
        assert.equal(autoFreeText.has("办理记录"), true);

        // 2. Stock buildRedactedOutboundPayload with real 37M NER: 0/133 leaks, 57/57 decoys intact
        const key = randomBytes(32);
        const built = await buildRedactedOutboundPayload(
          { schema: headers.map((name) => ({ name })), rows },
          {
            key,
            outDir: path.join(dir, "outbound"),
            chain: new PrivacyChain(nerBackend),
            nonColumnKeys: new Set(["name"]),
            freeTextColumns: autoFreeText,
          },
        );
        assert.deepEqual(findCanaryLeaks(built.json, canaries), []);
        for (const d of decoys) assert.equal(built.json.includes(d), true, `Missing decoy ${d}`);
        assert.ok(built.auditSummary.byDetector.ner > 0);
        assert.ok(built.auditSummary.byDetector["column-rules"] > 0);

        // 3. Diagnostic prompt + agent scan (offline runner with real 37M NER)
        const probes = await runDeterministicProbes(ws);
        const sens = detectSensitiveColumns(ws.profile);
        const chainPrompt = new PrivacyChain(nerBackend);
        for (const col of ws.profile.columns) {
          const isFree = autoFreeText.has(col.name);
          for (const tv of col.topValues) await chainPrompt.seed(tv.value, col.name, isFree);
          for (const pb of col.patternSketch) {
            for (const ex of pb.examples) await chainPrompt.seed(ex, col.name, isFree);
          }
        }
        const { prompt } = await formatRedactedProfilePromptWithChain(
          ws.profile,
          probes.findings,
          sens,
          [],
          chainPrompt,
        );
        assert.deepEqual(findCanaryLeaks(prompt, canaries), []);
        const gateCheck = defaultOutboundGate({
          purpose: "agent_scan",
          endpoint: "http://127.0.0.1:3425/v1",
          modelId: "opencode-go/deepseek-v4.1-flash",
          sourceSha256: ws.profile.sourceHash,
          redactedColumns: [...sens],
          allowedExposedColumns: [],
          payload: { userPrompt: prompt },
        });
        assert.equal(gateCheck.allowed, true);

        const scanRes = await runAgentScan(
          { ws, tools: [], pluginTools: [], budget: { maxTurnsPerAgent: 2 } },
          {
            modelId: "opencode-go/deepseek-v4.1-flash",
            endpoint: "http://127.0.0.1:3425/v1",
            nerBackend,
            agentRunner: async (opts) => {
              const qTool = opts.tools.find((t) => t.name === "query_sql")!;
              const qRes = await qTool.execute("q1", {
                sql: "SELECT record_id, 备注, 订单号, 经度 FROM dataset WHERE record_id IN ('RT001', 'RT007', 'RT015')",
              });
              const txt = (qRes.content[0] as { text: string }).text;
              assert.deepEqual(findCanaryLeaks(txt, canaries), []);
              await assert.rejects(
                () => qTool.execute("q-sub", { sql: "SELECT SUBSTR(备注, 1, 4) FROM dataset" }),
                /slicing\/substring functions/i,
              );
              return {
                finalText: "done",
                turnsUsed: 1,
                metrics: {
                  model: opts.modelId,
                  llmCalls: 0,
                  inputTokens: 0,
                  outputTokens: 0,
                  costUsd: 0,
                  toolCalls: 1,
                  wallTimeMs: 1,
                },
              };
            },
          },
        );
        assert.equal(scanRes.outboundAudit.allowed, true);

        // 4. Compile verified DuckDB gate -> verifyGateSafe -> exportDeliveryPack -> MCP queryVerifiedSql
        const healthIndex = computeDataHealthIndex(ws.profile, probes.findings);
        const cases = buildGateCaseFiles(ws.profile, probes.findings, {
          autoApproveDeterministic: true,
          autoQuarantineConflicts: true,
        });
        const duckdbPath = path.join(runDir, "verified_gate.duckdb");
        const receiptPath = path.join(runDir, "gate_receipt.json");
        const compiledGate = await compileVerifiedDuckDbGate({
          sqlitePath: ws.sqlitePath,
          profile: ws.profile,
          healthIndex,
          cases,
          findings: probes.findings,
          policyOverlays: probes.policyOverlays,
          privacyMode: "offline",
          duckdbPath,
          receiptPath,
        });
        assert.equal((await verifyGateSafe({ duckdbPath, receiptPath })).ok, true);
        for (const sensCol of ["经办人", "联系电话", "身份证号", "银行卡号", "联系邮箱", "详细地址", "备注", "办理记录", "扩展信息"]) {
          assert.equal(compiledGate.meta.excluded_sensitive_columns.includes(sensCol), true, `expected ${sensCol} excluded`);
        }

        const delivered = await exportDeliveryPack({
          runDir,
          format: "both",
          out: deliverDir,
          nerBackend,
        });
        const csvOut = fs.readFileSync(delivered.csvPath!, "utf8");
        const xlsxBuf = fs.readFileSync(delivered.xlsxPath!);
        const cleanSheet = JSON.stringify(readXlsx(xlsxBuf, "洁净数据_已脱敏"));
        const quarantineSheet = JSON.stringify(readXlsx(xlsxBuf, "隔离冲突核查表"));
        assert.deepEqual(findCanaryLeaks(csvOut, canaries), []);
        assert.deepEqual(findCanaryLeaks(cleanSheet, canaries), []);
        assert.deepEqual(findCanaryLeaks(quarantineSheet, canaries), []);

        gateEngine = await GateReadOnlyEngine.open({
          duckdbPath,
          receiptPath,
          meteringPath: path.join(dir, "gate_metering.sqlite"),
          nerBackend,
        });
        const mcpRes = await gateEngine.queryVerifiedSql(
          "SELECT record_id, 订单号, 金额万元, 经度, 项目类型 FROM clean_verified_view ORDER BY record_id LIMIT 25",
        );
        const mcpText = JSON.stringify(mcpRes.rows);
        assert.deepEqual(findCanaryLeaks(mcpText, canaries), []);
        assert.equal(mcpText.includes("13800138001"), true);
        assert.equal(mcpText.includes("120.13800138017"), true);

        // 5. Pure-text unlabeled 扩展信息 + 备注 (no phones/cards, so kept inside clean_verified_view) with real CPU 37M NER
        const pureCsvPath = path.join(dir, "pure_text_ext.csv");
        const pureRunDir = path.join(dir, "pure-gate-run");
        const pureDeliverDir = path.join(dir, "pure-delivery");
        fs.mkdirSync(pureRunDir, { recursive: true });
        fs.writeFileSync(
          pureCsvPath,
          [
            "record_id,备注,扩展信息,订单号",
            "P001,紧急联系韩墨轩核签,对接人陈景行，住址杭州市拱墅区莫干山路666号模拟小区5栋201室,13800138001",
            "P002,常规核验,批次编号B-002,13800138002",
          ].join("\n") + "\n",
          "utf8",
        );
        const pureWs = await createWorkspace({ sourcePath: pureCsvPath, cacheDir: path.join(dir, "pure-cache") });
        let pureGate: GateReadOnlyEngine | undefined;
        try {
          const pureProbes = await runDeterministicProbes(pureWs);
          const pureHealth = computeDataHealthIndex(pureWs.profile, pureProbes.findings);
          const pureCases = buildGateCaseFiles(pureWs.profile, pureProbes.findings, {
            autoApproveDeterministic: true,
            autoQuarantineConflicts: true,
          });
          const pureDuck = path.join(pureRunDir, "verified_gate.duckdb");
          const pureReceipt = path.join(pureRunDir, "gate_receipt.json");
          const pureCompiled = await compileVerifiedDuckDbGate({
            sqlitePath: pureWs.sqlitePath,
            profile: pureWs.profile,
            healthIndex: pureHealth,
            cases: pureCases,
            findings: pureProbes.findings,
            policyOverlays: pureProbes.policyOverlays,
            privacyMode: "offline",
            duckdbPath: pureDuck,
            receiptPath: pureReceipt,
          });
          assert.equal(pureCompiled.meta.excluded_sensitive_columns.includes("扩展信息"), false);
          assert.equal(pureCompiled.meta.excluded_sensitive_columns.includes("备注"), false);

          const pureDelivered = await exportDeliveryPack({
            runDir: pureRunDir,
            format: "both",
            out: pureDeliverDir,
            nerBackend,
          });
          const pureCsvOut = fs.readFileSync(pureDelivered.csvPath!, "utf8");
          const pureXlsxOut = JSON.stringify(readXlsx(fs.readFileSync(pureDelivered.xlsxPath!), "洁净数据_已脱敏"));
          for (const secret of ["韩墨轩", "陈景行", "莫干山路666号模拟小区5栋201室"]) {
            assert.equal(pureCsvOut.includes(secret), false, `Pure-text CSV leaked ${secret}`);
            assert.equal(pureXlsxOut.includes(secret), false, `Pure-text XLSX leaked ${secret}`);
          }
          assert.equal(pureCsvOut.includes("13800138001"), true);

          pureGate = await GateReadOnlyEngine.open({
            duckdbPath: pureDuck,
            receiptPath: pureReceipt,
            meteringPath: path.join(dir, "pure_meter.sqlite"),
            nerBackend,
          });
          const pureMcp = await pureGate.queryVerifiedSql(
            "SELECT record_id, 扩展信息, 备注, COALESCE(扩展信息, '') AS aliased_ext, 订单号 FROM clean_verified_view ORDER BY record_id",
          );
          const pureMcpJson = JSON.stringify(pureMcp.rows);
          for (const secret of ["韩墨轩", "陈景行", "莫干山路666号模拟小区5栋201室"]) {
            assert.equal(pureMcpJson.includes(secret), false, `Pure-text MCP leaked ${secret}`);
          }
          assert.equal(pureMcpJson.includes("13800138001"), true);
        } finally {
          await pureGate?.close();
          await pureWs.close();
        }
      } finally {
        await gateEngine?.close();
        await ws.close();
        await nerBackend.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("Red-team hardening: Outbound-1 REPLACE/2-arg TRIM, Outbound-2 DuckDB AST free-text guards, paren landlines, 2-char NAME seeding & real-table FP filters", async () => {
    // 1. Outbound-1 SQLite agent free-text mutation guard (REPLACE + 2-arg TRIM/LTRIM/RTRIM)
    const sens = new Set(["sjhm"]);
    const freeText = new Set(["备注", "补充材料"]);
    for (const badSql of [
      "SELECT REPLACE(备注, 'a', 'b') FROM dataset",
      "SELECT LTRIM(备注, '批') FROM dataset",
      "SELECT RTRIM(补充材料, '室') FROM dataset",
      "SELECT TRIM(备注, ' ') FROM dataset",
    ]) {
      assert.throws(() => assertSafeAgentQuerySql(badSql, sens, freeText), /slicing\/substring functions/i);
    }
    assert.throws(
      () => assertSafeWherePredicate("LTRIM(备注, '批') = 'x'", sens, freeText),
      /slicing\/substring functions/i,
    );
    assert.throws(
      () => assertSafeWherePredicate("REPLACE(备注, 'a', 'b') = 'x'", sens, freeText),
      /Redaction guard/i,
    );
    assert.doesNotThrow(() =>
      assertSafeAgentQuerySql(
        "SELECT TRIM(备注) AS clean_note, REPLACE(订单号, '-', '') AS ord FROM dataset",
        sens,
        freeText,
      ),
    );

    // 2. Outbound-2 DuckDB MCP AST free-text guard
    const inst = await DuckDBInstance.create(":memory:");
    const conn = await inst.connect();
    try {
      const astFree = new Set(["补充材料", "备注"]);
      const blockedMcpSqls = [
        "SELECT SUBSTR(补充材料, 1, 4) FROM clean_verified_view",
        "SELECT SUBSTRING(补充材料, 2, 5) FROM clean_verified_view",
        "SELECT REPLACE(补充材料, 'a', 'b') FROM clean_verified_view",
        "SELECT REGEXP_REPLACE(补充材料, '(.)', '\\\\1 ') FROM clean_verified_view",
        "SELECT LTRIM(补充材料, '批') FROM clean_verified_view",
        "SELECT RTRIM(补充材料, '室') FROM clean_verified_view",
        "SELECT TRIM(补充材料, 'a') FROM clean_verified_view",
        "SELECT STRING_AGG(补充材料, '|') FROM clean_verified_view",
        "SELECT LIST(补充材料) FROM clean_verified_view",
        "SELECT ARRAY_AGG(补充材料) FROM clean_verified_view",
        "SELECT CASE WHEN 补充材料 LIKE '%郑%' THEN 1 ELSE 0 END FROM clean_verified_view",
        "SELECT record_id FROM clean_verified_view WHERE 补充材料 ILIKE '%郑%'",
        "SELECT record_id FROM clean_verified_view WHERE REGEXP_MATCHES(补充材料, '郑')",
        "SELECT record_id FROM clean_verified_view WHERE 补充材料 = 'x'",
        "SELECT record_id FROM clean_verified_view WHERE 补充材料 > 'a'",
        "SELECT record_id FROM clean_verified_view WHERE 补充材料 IN ('a', 'b')",
        "WITH t AS (SELECT 补充材料 AS x FROM clean_verified_view) SELECT SUBSTR(x, 1, 2) FROM t",
        "SELECT SUBSTR(x, 1, 2) FROM (SELECT 补充材料 AS x FROM clean_verified_view)",
      ];
      for (const badSql of blockedMcpSqls) {
        const ast = await parseQuery(conn, badSql);
        assert.throws(
          () => validateAst(ast, { freeTextColumns: astFree }),
          /QUERY_REJECTED|forbidden on free-text column/i,
          `Expected DuckDB AST guard to reject: ${badSql}`,
        );
      }
      const allowedMcpSqls = [
        "SELECT 补充材料 FROM clean_verified_view",
        "SELECT TRIM(补充材料) AS t FROM clean_verified_view",
        "SELECT COALESCE(补充材料, '') AS c FROM clean_verified_view",
        "SELECT record_id FROM clean_verified_view WHERE 补充材料 IS NOT NULL",
        "SELECT record_id FROM clean_verified_view WHERE TRIM(补充材料) = ''",
        "SELECT SUBSTR(订单号, 1, 4) AS pfx, STRING_AGG(所属机构, ',') AS orgs FROM clean_verified_view",
      ];
      for (const okSql of allowedMcpSqls) {
        const ast = await parseQuery(conn, okSql);
        assert.doesNotThrow(
          () => validateAst(ast, { freeTextColumns: astFree }),
          `Expected DuckDB AST guard to allow: ${okSql}`,
        );
      }
    } finally {
      conn.closeSync();
      inst.closeSync();
    }

    // 3. Parenthesized landline detection (halfwidth & fullwidth)
    for (const num of ["(0571)88011005", "（0571）88011005", "(010) 88991122"]) {
      assert.equal(validLandline(num), true, `validLandline failed on ${num}`);
      assert.equal(columnRules(num, "sjhm")[0]?.kind, "PHONE", `columnRules failed on ${num}`);
      assert.equal(valueRules(`回电${num}`, "备注")[0]?.kind, "PHONE", `valueRules failed on ${num}`);
    }

    // 4. 2-char CJK NAME column seeding in PrivacyChain.seed catches cross-column reuse in Outbound
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-2char-seed-"));
    try {
      const built = await buildRedactedOutboundPayload(
        [
          { lxr: "顾安", 办理记录: "已由顾安复核完成" },
          { lxr: "周明", 办理记录: "常规核验" },
        ],
        { key: randomBytes(32), outDir },
      );
      assert.equal(built.json.includes("顾安"), false, "2-char NAME column value must be redacted cross-column");
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }

    // 5. Real-table-derived NER false-positive filters & free-text column exclusions
    assert.equal(isLikelyNerFalsePositive("浙江省", { kind: "ADDRESS", start: 0, end: 1 }), true);
    assert.equal(isLikelyNerFalsePositive("UK", { kind: "ADDRESS", start: 0, end: 2 }), true);
    assert.equal(isLikelyNerFalsePositive("2025项目", { kind: "ADDRESS", start: 0, end: 4 }), true);
    assert.equal(isLikelyNerFalsePositive("2025招标", { kind: "ACCOUNT", start: 0, end: 4 }), true);
    assert.equal(isLikelyNerFalsePositive("登录账号 12345", { kind: "ACCOUNT", start: 5, end: 10 }), false);

    const fpCols = ["批准文号", "处罚决定书文号", "版本号", "每期招生人数", "补充材料"];
    const fpRows = [
      {
        批准文号: "浙药监调〔2025〕001号；核准文号",
        处罚决定书文号: "杭环罚〔2025〕012号；决定书",
        版本号: "V1.0.0（2025-12-01修订发布）",
        每期招生人数: "每期60人（分两班培养）",
        补充材料: "纸质附件已由郑宇航送达杭州市拱墅区湖墅南路118号锦绣大厦602室",
      },
    ];
    const autoDetected = detectAutoFreeTextColumnsFromRows(fpCols, fpRows);
    assert.equal(autoDetected.has("补充材料"), true);
    for (const excluded of ["批准文号", "处罚决定书文号", "版本号", "每期招生人数"]) {
      assert.equal(autoDetected.has(excluded), false, `${excluded} must not enter autoFreeTextColumns`);
    }
  });

  it(
    "Expanded 120-row synthetic mutation corpus offline baseline (Tier-1 = 0 leaks, Tier-2 >= 95%, Decoys >= 95%)",
    { skip: !verifiedModelDir && "AstrLink Guard model not installed locally" },
    async () => {
      const corpus = buildExpandedRedTeamCorpus();
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-120-corpus-rt-"));
      const csvPath = path.join(dir, "synthetic_120.csv");
      const runDir = path.join(dir, "gate-run");
      const deliverDir = path.join(dir, "delivery");
      fs.mkdirSync(runDir, { recursive: true });
      fs.writeFileSync(csvPath, corpus.csvText, "utf8");

      const nerBackend = await createLocalAstrLinkNer({ modelDir: verifiedModelDir!, mode: "offline" });
      const ws = await createWorkspace({ sourcePath: csvPath, cacheDir: path.join(dir, "cache") });
      let gateEngine: GateReadOnlyEngine | undefined;

      try {
        const autoFreeText = detectAutoFreeTextColumns(ws.profile);
        for (const expectedFree of ["备注", "办理记录", "扩展信息", "补充材料"]) {
          assert.equal(autoFreeText.has(expectedFree), true, `missing free-text column ${expectedFree}`);
        }

        // 1. Outbound payload
        const built = await buildRedactedOutboundPayload(
          { schema: corpus.headers.map((name) => ({ name })), rows: corpus.rows },
          {
            key: randomBytes(32),
            outDir: path.join(dir, "outbound"),
            chain: new PrivacyChain(nerBackend),
            nonColumnKeys: new Set(["name"]),
            freeTextColumns: autoFreeText,
          },
        );
        assert.deepEqual(findCorpusCanaryLeaks(built.json, corpus.tier1HardCanaries), []);
        const tier2OutboundCaught = corpus.tier2FreeTextCanaries.filter(
          (item) => findCorpusCanaryLeaks(built.json, [item.value]).length === 0,
        ).length;
        assert.ok(
          tier2OutboundCaught / corpus.tier2FreeTextCanaries.length >= 0.95,
          `Outbound Tier-2 recall ${tier2OutboundCaught}/${corpus.tier2FreeTextCanaries.length} < 0.95`,
        );
        const outboundDecoyKept = corpus.businessDecoys.filter((d) => built.json.includes(d.value)).length;
        assert.ok(
          outboundDecoyKept / corpus.businessDecoys.length >= 0.95,
          `Outbound decoy retention ${outboundDecoyKept}/${corpus.businessDecoys.length} < 0.95`,
        );

        // 2. Redacted Prompt & Agent query_sql
        const probes = await runDeterministicProbes(ws);
        const sens = detectSensitiveColumns(ws.profile);
        const promptChain = new PrivacyChain(nerBackend);
        for (const col of ws.profile.columns) {
          const isFree = autoFreeText.has(col.name);
          for (const tv of col.topValues) await promptChain.seed(tv.value, col.name, isFree);
          for (const pb of col.patternSketch) {
            for (const ex of pb.examples) await promptChain.seed(ex, col.name, isFree);
          }
          for (const r of ws.profile.sampleRows) {
            const val = r[col.name];
            if (typeof val === "string" || typeof val === "number") {
              await promptChain.seed(String(val), col.name, isFree);
            }
          }
        }
        const { prompt } = await formatRedactedProfilePromptWithChain(
          ws.profile,
          probes.findings,
          sens,
          [],
          promptChain,
          { freeTextColumns: autoFreeText },
        );
        assert.deepEqual(
          findCorpusCanaryLeaks(prompt, [...corpus.tier1HardCanaries, ...corpus.columnMaskedInvalidIds]),
          [],
        );

        await runAgentScan(
          { ws, tools: [], pluginTools: [], budget: { maxTurnsPerAgent: 2 } },
          {
            modelId: "opencode-go/deepseek-v4.1-flash",
            endpoint: "http://127.0.0.1:3425/v1",
            nerBackend,
            agentRunner: async (opts) => {
              const qTool = opts.tools.find((t) => t.name === "query_sql")!;
              const qRes = await qTool.execute("q1", {
                sql: "SELECT record_id, 备注, 办理记录, 补充材料 FROM dataset WHERE record_id IN ('EXP001','EXP002','EXP005','EXP010','EXP020','EXP040','EXP090')",
              });
              const txt = (qRes.content[0] as { text: string }).text;
              assert.deepEqual(
                findCorpusCanaryLeaks(txt, [...corpus.tier1HardCanaries, ...corpus.columnMaskedInvalidIds]),
                [],
              );
              return {
                finalText: "ok",
                turnsUsed: 1,
                metrics: {
                  model: opts.modelId,
                  llmCalls: 0,
                  inputTokens: 0,
                  outputTokens: 0,
                  costUsd: 0,
                  toolCalls: 1,
                  wallTimeMs: 1,
                },
              };
            },
          },
        );

        // 3. Verified DuckDB Gate -> Delivery Pack CSV/XLSX -> MCP
        const healthIndex = computeDataHealthIndex(ws.profile, probes.findings);
        const cases = buildGateCaseFiles(ws.profile, probes.findings, {
          autoApproveDeterministic: true,
          autoQuarantineConflicts: true,
        });
        const duckdbPath = path.join(runDir, "verified_gate.duckdb");
        const receiptPath = path.join(runDir, "gate_receipt.json");
        const compiled = await compileVerifiedDuckDbGate({
          sqlitePath: ws.sqlitePath,
          profile: ws.profile,
          healthIndex,
          cases,
          findings: probes.findings,
          policyOverlays: probes.policyOverlays,
          privacyMode: "offline",
          duckdbPath,
          receiptPath,
        });
        assert.equal((await verifyGateSafe({ duckdbPath, receiptPath })).ok, true);
        assert.equal(compiled.meta.excluded_sensitive_columns.includes("补充材料"), false);

        const delivered = await exportDeliveryPack({
          runDir,
          format: "both",
          out: deliverDir,
          nerBackend,
        });
        const csvOut = fs.readFileSync(delivered.csvPath!, "utf8");
        const xlsxClean = JSON.stringify(readXlsx(fs.readFileSync(delivered.xlsxPath!), "洁净数据_已脱敏"));
        const xlsxQuar = JSON.stringify(readXlsx(fs.readFileSync(delivered.xlsxPath!), "隔离冲突核查表"));
        const allDelivered = `${csvOut}\n${xlsxClean}\n${xlsxQuar}`;
        assert.deepEqual(
          findCorpusCanaryLeaks(allDelivered, [...corpus.tier1HardCanaries, ...corpus.columnMaskedInvalidIds]),
          [],
        );
        const tier2DeliverCaught = corpus.tier2FreeTextCanaries.filter(
          (item) => findCorpusCanaryLeaks(allDelivered, [item.value]).length === 0,
        ).length;
        assert.ok(
          tier2DeliverCaught / corpus.tier2FreeTextCanaries.length >= 0.95,
          `Delivery Tier-2 recall ${tier2DeliverCaught}/${corpus.tier2FreeTextCanaries.length} < 0.95`,
        );

        gateEngine = await GateReadOnlyEngine.open({
          duckdbPath,
          receiptPath,
          meteringPath: path.join(dir, "gate_metering.sqlite"),
          nerBackend,
        });
        const mcpClean = await gateEngine.queryVerifiedSql(
          "SELECT record_id, 补充材料, 订单号, 业务主键, 经度 FROM clean_verified_view WHERE record_id IN ('EXP001','EXP002','EXP005','EXP010','EXP020','EXP040','EXP045','EXP060','EXP075','EXP090','EXP105')",
        );
        const mcpJson = JSON.stringify(mcpClean.rows);
        assert.deepEqual(
          findCorpusCanaryLeaks(mcpJson, [...corpus.tier1HardCanaries, ...corpus.columnMaskedInvalidIds]),
          [],
        );
        assert.equal(mcpJson.includes("郑宇航"), false);
        assert.equal(mcpJson.includes("段星河"), false);
        assert.equal(mcpJson.includes("13800138001"), true);
      } finally {
        await gateEngine?.close();
        await ws.close();
        await nerBackend.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("converges multi-pass NER context shifts cleanly while still rejecting forged tokens", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-rt-converge-"));
    try {
      const key = randomBytes(32);
      const shiftNer = {
        async infer(text: string) {
          const spans: Array<{ kind: "NAME" | "ADDRESS" | "ACCOUNT"; start: number; end: number; confidence: number }> = [];
          const midIdx = text.indexOf("湖畔社区驿站");
          if (midIdx >= 0) {
            spans.push({ kind: "ADDRESS", start: midIdx, end: midIdx + 6, confidence: 0.91 });
          }
          if (midIdx < 0 && text.startsWith("南山{{ADDRESS_")) {
            spans.push({ kind: "NAME", start: 0, end: 2, confidence: 0.89 });
          }
          if (text.includes("{{NAME_")) {
            for (const m of text.matchAll(/\{\{ACCOUNT_[a-z2-7]{8}\}\}/g)) {
              spans.push({ kind: "ACCOUNT", start: m.index! + 2, end: m.index! + m[0].length - 2, confidence: 0.87 });
            }
          }
          return spans;
        },
      };

      const converged = await redactStringValue("南山湖畔社区驿站", {
        pseudonymKey: key,
        chain: new PrivacyChain(shiftNer),
        column: "机构名称",
        freeText: true,
      });
      assert.match(converged, /^\{\{NAME_[a-z2-7]{8}\}\}\{\{ADDRESS_[a-z2-7]{8}\}\}$/);

      const built = await buildRedactedOutboundPayload(
        { rows: [{ 机构名称: "南山湖畔社区驿站" }] },
        { key, outDir: path.join(dir, "out"), chain: new PrivacyChain(shiftNer), freeTextColumns: new Set(["机构名称"]) },
      );
      assert.equal(built.json.includes("南山"), false);
      assert.equal(built.json.includes("湖畔社区驿站"), false);

      await assert.rejects(
        () =>
          buildRedactedOutboundPayload(
            { rows: [{ 机构名称: "南山湖畔社区驿站 {{ACCOUNT_aaaaaaaa}}" }] },
            { key, outDir: path.join(dir, "forged"), chain: new PrivacyChain(shiftNer), freeTextColumns: new Set(["机构名称"]) },
          ),
        /OUTBOUND_BLOCKED|Privacy/i,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("suppresses calendar date ACCOUNT false positives and public org suffixes while keeping residential addresses", async () => {
    const mockNer = {
      async infer(text: string) {
        if (text === "2018-04-12") {
          return [{ kind: "ACCOUNT" as const, start: 0, end: 10, confidence: 0.92 }];
        }
        if (text === "登录账号 2018-04-12") {
          return [{ kind: "ACCOUNT" as const, start: 5, end: 15, confidence: 0.92 }];
        }
        if (text === "杭州市西湖区康宁养老院") {
          return [
            { kind: "NAME" as const, start: 6, end: 11, confidence: 0.88 },
            { kind: "ADDRESS" as const, start: 0, end: 11, confidence: 0.91 },
          ];
        }
        if (text === "杭州市拱墅区莫干山路18号3单元") {
          return [{ kind: "ADDRESS" as const, start: 0, end: text.length, confidence: 0.91 }];
        }
        return [];
      },
    };

    assert.deepEqual(await ner("2018-04-12", "成立时间", true, mockNer), []);
    const cued = await ner("登录账号 2018-04-12", "备注", true, mockNer);
    assert.equal(cued.length, 1);
    assert.equal(cued[0]?.kind, "ACCOUNT");
    assert.deepEqual(await ner("杭州市西湖区康宁养老院", "机构名称", true, mockNer), []);
    const resAddr = await ner("杭州市拱墅区莫干山路18号3单元", "地址", true, mockNer);
    assert.equal(resAddr.length, 1);
    assert.equal(resAddr[0]?.kind, "ADDRESS");
  });

  it("discovers blind-header platform handles and short CJK names by values across Outbound-1, DuckDB, MCP, and delivery while keeping decoys", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-rt-opaque-"));
    const csvPath = path.join(dir, "opaque.csv");
    const runDir = path.join(dir, "gate");
    const deliverDir = path.join(dir, "deliver");
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      csvPath,
      [
        "pk_id,col_a,col_b,col_c,col_d,col_note",
        "T001,林晚晴,tb_user_aa_101,西湖优选旗舰店,SKU-HOME-9001,回访记录正常",
        "T002,陈叙,jd_user_bb_102,滨江生活馆,ORD2026121002,电联陈叙核对单号",
        "T003,顾时迁,pdd_user_cc_103,余杭数码仓,202612061003,标准退货无异常",
        "T004,周清晏,tb_user_dd_104,西湖优选旗舰店,SKU-HOME-9004,标准退货无异常",
        "T005,苏明澈,jd_user_ee_105,滨江生活馆,ORD2026121005,电联林晚晴确认收货",
        "T006,许知微,dy_user_ff_106,余杭数码仓,202612061006,标准退货无异常",
      ].join("\n") + "\n",
      "utf8",
    );

    const mockShortNer = {
      async infer(text: string) {
        if (["林晚晴", "陈叙", "顾时迁", "周清晏", "苏明澈", "许知微"].includes(text.trim())) {
          return [{ kind: "NAME" as const, start: 0, end: text.length, confidence: 0.94 }];
        }
        return [];
      },
    };

    const ws = await createWorkspace({ sourcePath: csvPath, cacheDir: path.join(dir, "cache") });
    let gateEngine: GateReadOnlyEngine | undefined;
    try {
      const detected = await detectValueDrivenShortPiiColumns(
        ws.profile.columns.map((c) => c.name),
        ws.profile.sampleRows,
        { profile: ws.profile, nerBackend: mockShortNer },
      );
      assert.equal(detected.get("col_a"), "NAME");
      assert.equal(detected.get("col_b"), "ACCOUNT");
      assert.equal(detected.has("col_c"), false);
      assert.equal(detected.has("col_d"), false);

      const probes = await runDeterministicProbes(ws);
      const built = await buildRedactedOutboundPayload(
        {
          schema: ws.profile.columns.map((c) => ({ name: c.name })),
          rows: ws.profile.sampleRows,
        },
        {
          key: randomBytes(32),
          outDir: path.join(dir, "outbound"),
          chain: new PrivacyChain(mockShortNer),
          nonColumnKeys: new Set(["name"]),
        },
      );
      for (const pii of ["林晚晴", "陈叙", "顾时迁", "tb_user_aa_101", "jd_user_bb_102"]) {
        assert.equal(built.json.includes(pii), false, `Outbound JSON leaked ${pii}`);
      }
      for (const decoy of ["西湖优选旗舰店", "SKU-HOME-9001", "ORD2026121002", "202612061003"]) {
        assert.equal(built.json.includes(decoy), true, `Lost decoy ${decoy}`);
      }

      const healthIndex = computeDataHealthIndex(ws.profile, probes.findings);
      const cases = buildGateCaseFiles(ws.profile, probes.findings, {
        autoApproveDeterministic: true,
        autoQuarantineConflicts: true,
      });
      const duckdbPath = path.join(runDir, "verified_gate.duckdb");
      const receiptPath = path.join(runDir, "gate_receipt.json");
      const compiled = await compileVerifiedDuckDbGate({
        sqlitePath: ws.sqlitePath,
        profile: ws.profile,
        healthIndex,
        cases,
        findings: probes.findings,
        policyOverlays: probes.policyOverlays,
        privacyMode: "offline",
        duckdbPath,
        receiptPath,
        nerBackend: mockShortNer,
      });
      assert.equal((await verifyGateSafe({ duckdbPath, receiptPath })).ok, true);
      assert.equal(compiled.meta.excluded_sensitive_columns.includes("col_a"), true);
      assert.equal(compiled.meta.excluded_sensitive_columns.includes("col_b"), true);
      assert.equal(compiled.meta.excluded_sensitive_columns.includes("col_c"), false);

      gateEngine = await GateReadOnlyEngine.open({
        duckdbPath,
        receiptPath,
        meteringPath: path.join(dir, "meter.sqlite"),
        nerBackend: mockShortNer,
      });
      const cleanRows = await gateEngine.queryVerifiedSql("SELECT * FROM clean_verified_view LIMIT 10");
      const cleanJson = JSON.stringify(cleanRows.rows);
      assert.equal(cleanJson.includes("林晚晴"), false);
      assert.equal(cleanJson.includes("tb_user_aa_101"), false);
      assert.equal(cleanJson.includes("SKU-HOME-9001"), true);

      const delivered = await exportDeliveryPack({
        runDir,
        format: "both",
        out: deliverDir,
        nerBackend: mockShortNer,
      });
      const csvOut = fs.readFileSync(delivered.csvPath!, "utf8");
      assert.equal(csvOut.includes("林晚晴"), false);
      assert.equal(csvOut.includes("tb_user_aa_101"), false);
      assert.equal(csvOut.includes("202612061003"), true);
    } finally {
      await gateEngine?.close();
      await ws.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces CLI --ai vs --mode offline mutual exclusion and Plan A Studio defaults", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-cli-ai-"));
    try {
      const csvPath = path.join(dir, "mini.csv");
      fs.writeFileSync(csvPath, "id,amount\n1,100\n2,200\n", "utf8");
      const conflict = spawnSync(
        process.execPath,
        ["--no-warnings", "--import", "tsx/esm", "src/cli.ts", "diagnose", csvPath, "--ai", "--mode", "offline"],
        { cwd: process.cwd(), encoding: "utf8" },
      );
      assert.notEqual(conflict.status, 0);
      assert.match(`${conflict.stderr}\n${conflict.stdout}`, /--ai.*--mode offline/i);

      const templateSrc = fs.readFileSync(path.join(process.cwd(), "src/surfaces/studio/template.ts"), "utf8");
      assert.match(templateSrc, /scanChoice:\s*"redacted"/);
      assert.equal(templateSrc.includes("切回纯离线重试"), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Round-1 regressions: columnKind, mixed/opaque Luhn outbound+sensitive cols, SQLite/DuckDB oracle closures, auto_free_text_columns & NER FPs", async () => {
    const mkId18 = (prefix17: string): string => {
      const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
      const check = "10X98765432"[[...prefix17].reduce((s, c, i) => s + Number(c) * weights[i], 0) % 11];
      return `${prefix17}${check}`;
    };
    const mkLuhn16 = (prefix15: string): string => {
      const sum = [...prefix15]
        .reverse()
        .reduce((acc, ch, i) => {
          let n = Number(ch);
          if (i % 2 === 0) {
            n *= 2;
            if (n > 9) n -= 9;
          }
          return acc + n;
        }, 0);
      const check = (10 - (sum % 10)) % 10;
      return `${prefix15}${check}`;
    };

    // 1. columnKind hits vs public/non-PII negative controls
    for (const [col, expected] of [
      ["地址", "ADDRESS"],
      ["地址和邮编", "ADDRESS"],
      ["jtdz", "ADDRESS"],
      ["txdz", "ADDRESS"],
      ["lxdz", "ADDRESS"],
      ["jzdz", "ADDRESS"],
      ["shdz", "ADDRESS"],
      ["ybkh", "ACCOUNT"],
      ["医保卡", "ACCOUNT"],
      ["医保卡号", "ACCOUNT"],
      ["社保卡号", "ACCOUNT"],
      ["sbkh", "ACCOUNT"],
      ["jzkh", "ACCOUNT"],
    ] as const) {
      assert.equal(columnKind(col), expected, `columnKind(${col}) should be ${expected}`);
    }
    for (const safeCol of [
      "注册地址",
      "仓库地址",
      "机构地址",
      "科室地址",
      "企业住所",
      "医保卡类型",
      "case_no",
      "blh",
      "网址",
    ]) {
      assert.equal(columnKind(safeCol), undefined, `columnKind(${safeCol}) must remain undefined`);
    }

    // 2. Mixed Mod-11 + Luhn bank card column ('col_x') AND opaque pure Luhn column ('c5') with decoys
    const mixedIds = Array.from({ length: 4 }, (_, i) => mkId18(`330106199${i}051210${i}`));
    const mixedCards = Array.from({ length: 4 }, (_, i) => mkLuhn16(`62284800290114${i}`));
    const pureCards = Array.from({ length: 8 }, (_, i) => mkLuhn16(`62220212020010${i}`));
    const blindRows = Array.from({ length: 8 }, (_, i) => ({
      _row_id: i + 1,
      订单号: `ORD-2026-000${i + 1}`,
      col_x: i < 4 ? mixedIds[i] : mixedCards[i - 4],
      c5: pureCards[i],
    }));
    const outDirPay = fs.mkdtempSync(path.join(os.tmpdir(), "dc-r1-pay-"));
    try {
      const payloadRes = await buildRedactedOutboundPayload(blindRows, {
        outDir: outDirPay,
        key: randomBytes(32),
        chain: new PrivacyChain(),
      });
      const payloadStr = payloadRes.json;
      for (const id of mixedIds) assert.equal(payloadStr.includes(id), false, `ID ${id} leaked`);
      for (const card of [...mixedCards, ...pureCards]) {
        assert.equal(payloadStr.includes(card), false, `Luhn card ${card} leaked`);
        assert.equal(validBankCard(card), true);
      }
      for (let i = 0; i < 8; i += 1) {
        assert.equal(payloadStr.includes(`ORD-2026-000${i + 1}`), true, "Order decoy must remain intact");
      }
    } finally {
      fs.rmSync(outDirPay, { recursive: true, force: true });
    }

    // 3. SQLite redaction guard closures (IIF/SUM/comparison/subquery LENGTH + INSTR/LIKE/GLOB)
    const sens = new Set(["hz"]);
    const free = new Set(["jtdz"]);
    for (const badSql of [
      "SELECT visit_no, IIF(LENGTH(hz) > 2, 1, 0) AS hit FROM dataset",
      "SELECT SUM(LENGTH(hz)) AS total_len FROM dataset",
      "SELECT visit_no, LENGTH(hz) > 2 AS gt2 FROM dataset",
      "SELECT * FROM (SELECT LENGTH(hz) AS l FROM dataset) WHERE l > 2",
      "SELECT visit_no, INSTR(jtdz, '杭州') AS pos FROM dataset",
      "SELECT visit_no FROM dataset WHERE jtdz LIKE '%杭州%'",
      "SELECT visit_no FROM dataset WHERE jtdz GLOB '*杭州*'",
      "SELECT LIKE('%杭州%', jtdz) AS hit FROM dataset",
      "SELECT visit_no, LENGTH(jtdz) AS l FROM dataset",
      "SELECT GROUP_CONCAT(jtdz, ',') FROM dataset",
    ]) {
      assert.throws(() => assertSafeAgentQuerySql(badSql, sens, free), /Redaction guard/i, badSql);
    }
    assert.throws(() => assertSafeWherePredicate("jtdz LIKE '%杭州%'", sens, free), /Redaction guard/i);
    assert.throws(() => assertSafeWherePredicate("INSTR(jtdz, '杭州') > 0", sens, free), /Redaction guard/i);
    for (const okSql of [
      `SELECT LENGTH("hz") AS l FROM dataset`,
      `SELECT SUM(CASE WHEN "hz" IS NULL THEN 1 ELSE 0 END) AS n FROM dataset`,
      `SELECT visit_no FROM dataset WHERE dept_name LIKE '%内科%' AND jtdz IS NOT NULL`,
    ]) {
      assert.doesNotThrow(() => assertSafeAgentQuerySql(okSql, sens, free), okSql);
    }

    // 4. DuckDB AST closures (LENGTH/SUM(LENGTH)/INSTR/CONTAINS on free-text columns)
    const inst = await DuckDBInstance.create(":memory:");
    const conn = await inst.connect();
    try {
      const astFree = new Set(["jtdz"]);
      for (const badDuckSql of [
        "SELECT visit_no, LENGTH(jtdz) AS l FROM clean_verified_view",
        "SELECT SUM(LENGTH(jtdz)) AS total_l FROM clean_verified_view",
        "SELECT visit_no, INSTR(jtdz, '杭州') AS pos FROM clean_verified_view",
        "SELECT visit_no FROM clean_verified_view WHERE CONTAINS(jtdz, '杭州')",
      ]) {
        const ast = await parseQuery(conn, badDuckSql);
        assert.throws(
          () => validateAst(ast, { freeTextColumns: astFree }),
          /QUERY_REJECTED|forbidden|Function is not approved/i,
          badDuckSql,
        );
      }
      for (const okDuckSql of [
        "SELECT jtdz FROM clean_verified_view",
        "SELECT LENGTH(visit_no) AS l FROM clean_verified_view",
      ]) {
        const ast = await parseQuery(conn, okDuckSql);
        assert.doesNotThrow(() => validateAst(ast, { freeTextColumns: astFree }), okDuckSql);
      }
    } finally {
      conn.closeSync();
      inst.closeSync();
    }

    // 5. Persisted auto_free_text_columns bridges compiler -> MCP -> delivery pack when first 60 rows look short
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-r1-autoft-"));
    let ws: Awaited<ReturnType<typeof import("../src/ingest/workspace.js").createWorkspace>> | undefined;
    let gate: GateReadOnlyEngine | undefined;
    try {
      const csvLongTail = path.join(dir, "long_tail_freetext.csv");
      const longLines = ["id,c5,开发企业名称"];
      // Rows 1..60 are short 4-char company codes (MCP LIMIT 60 sees short scalars),
      // while rows 61..100 repeat long 26-char CJK text so TableProfile topValues triggers detectAutoFreeTextColumns.
      for (let i = 1; i <= 100; i += 1) {
        const card = mkLuhn16(`622848002902${String(i).padStart(3, "0")}`);
        const ent = i <= 60
          ? `公司${String(i).padStart(2, "0")}`
          : i <= 85
            ? "浙江杭州模拟地产建设集团有限公司（第一分公司项目工程部）"
            : "浙江宁波模拟建设开发股份有限公司（沿海工程施工分公司）";
        longLines.push(`${i},${card},${ent}`);
      }
      fs.writeFileSync(csvLongTail, longLines.join("\n"), "utf8");
      const { createWorkspace } = await import("../src/ingest/workspace.js");
      ws = await createWorkspace({ sourcePath: csvLongTail });
      const sensitiveCols = detectSensitiveColumns(ws.profile);
      assert.equal(sensitiveCols.has("c5"), true, "opaque bank-card column c5 must be flagged sensitive");
      assert.equal(detectAutoFreeTextColumns(ws.profile).has("开发企业名称"), true);

      const duckdbPath = path.join(dir, "verified_gate.duckdb");
      const receiptPath = path.join(dir, "gate_receipt.json");
      const compiled = await compileVerifiedDuckDbGate({
        sqlitePath: ws.sqlitePath,
        duckdbPath,
        receiptPath,
        profile: ws.profile,
        findings: [],
        cases: [],
        privacyMode: "offline",
        healthIndex: computeDataHealthIndex(ws.profile, []),
      });
      assert.equal(compiled.meta.excluded_sensitive_columns.includes("c5"), true);
      assert.equal(compiled.meta.auto_free_text_columns?.includes("开发企业名称"), true);

      gate = await GateReadOnlyEngine.open({
        duckdbPath,
        receiptPath,
        meteringPath: path.join(dir, "meter.sqlite"),
      });
      await assert.rejects(
        () => gate!.queryVerifiedSql('SELECT LENGTH("开发企业名称") FROM clean_verified_view'),
        /QUERY_REJECTED|forbidden/i,
      );
      await assert.rejects(
        () => gate!.queryVerifiedSql("SELECT id FROM clean_verified_view WHERE \"开发企业名称\" LIKE '%模拟%'"),
        /QUERY_REJECTED|forbidden/i,
      );
    } finally {
      await gate?.close();
      await ws?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }

    // 6. NER false-positive suppression: short card/id, partial CN dates, decimals
    assert.equal(isLikelyNerFalsePositive("330", { kind: "BANK_CARD", start: 0, end: 3 }), true);
    assert.equal(isLikelyNerFalsePositive("1234567890", { kind: "ID_CARD", start: 0, end: 10 }), true);
    assert.equal(isLikelyNerFalsePositive("10086", { kind: "PHONE", start: 0, end: 5 }), true);
    assert.equal(isLikelyNerFalsePositive("客服电话10086", { kind: "PHONE", start: 4, end: 9 }), false);
    assert.equal(isLikelyNerFalsePositive("2022年", { kind: "ACCOUNT", start: 0, end: 5 }), true);
    assert.equal(isLikelyNerFalsePositive("10月3日", { kind: "ACCOUNT", start: 0, end: 4 }), true);
    assert.equal(isLikelyNerFalsePositive("2022.05.", { kind: "ACCOUNT", start: 0, end: 8 }), true);
    assert.equal(isLikelyNerFalsePositive("88.52", { kind: "ACCOUNT", start: 0, end: 5 }), true);
    assert.equal(isLikelyNerFalsePositive("账号88.52", { kind: "ACCOUNT", start: 2, end: 7 }), false);
    assert.equal(isLikelyNerFalsePositive(mixedCards[0], { kind: "BANK_CARD", start: 0, end: mixedCards[0].length }), false);
  });

  it("Round-2 regressions: home_loc, DuckDB * RENAME & lateral aliases, MCP LIST redaction, SQLite CTE aliasing, multi-pass prompt truncation, NER FPs", async () => {
    // 1. columnKind coverage for home_loc variants + negative controls
    for (const col of ["home_loc", "home_location", "live_addr", "res_addr"]) {
      assert.equal(columnKind(col), "ADDRESS", `columnKind(${col}) should be ADDRESS`);
    }
    for (const safeCol of ["location", "public_location", "aed_location"]) {
      assert.equal(columnKind(safeCol), undefined, `columnKind(${safeCol}) must stay undefined`);
    }

    // 2. DuckDB AST: SELECT * RENAME, nested SELECT *, lateral aliases, and LOWER/CONCAT_WS
    const inst = await DuckDBInstance.create(":memory:");
    const conn = await inst.connect();
    try {
      const astFree = new Set(["home_loc", "eval_memo"]);
      for (const badDuckSql of [
        "SELECT LIST(note_alias) FROM (SELECT * RENAME (home_loc AS note_alias) FROM clean_verified_view)",
        "WITH t AS (SELECT * RENAME (home_loc AS x) FROM clean_verified_view) SELECT ARRAY_AGG(x) FROM t",
        "WITH t AS (SELECT * FROM (SELECT * RENAME (home_loc AS x) FROM clean_verified_view)) SELECT STRING_AGG(x, '|') FROM t",
        "SELECT eval_memo AS b, SUBSTR(b, 1, 2) FROM clean_verified_view",
        "SELECT * RENAME (home_loc AS x), LENGTH(x) FROM clean_verified_view",
        "SELECT eval_memo AS b FROM clean_verified_view WHERE b LIKE '%张%'",
        "SELECT LOWER(eval_memo) FROM clean_verified_view",
        "SELECT CONCAT_WS('|', eval_memo, dept) FROM clean_verified_view",
      ]) {
        const ast = await parseQuery(conn, badDuckSql);
        assert.throws(
          () => validateAst(ast, { freeTextColumns: astFree }),
          /QUERY_REJECTED|forbidden|Function is not approved/i,
          badDuckSql,
        );
      }
      for (const okDuckSql of [
        "SELECT COUNT(eval_memo) AS cnt FROM clean_verified_view HAVING cnt > 0",
        "SELECT dept AS d, SUBSTR(d, 1, 2) FROM clean_verified_view",
        "SELECT * EXCLUDE (eval_memo) FROM clean_verified_view",
      ]) {
        const ast = await parseQuery(conn, okDuckSql);
        assert.doesNotThrow(() => validateAst(ast, { freeTextColumns: astFree }), okDuckSql);
      }
    } finally {
      conn.closeSync();
      inst.closeSync();
    }

    // 3. MCP return layer: recursive LIST / ARRAY_AGG redaction on non-free-text array results
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-r2-mcp-"));
    let ws: Awaited<ReturnType<typeof import("../src/ingest/workspace.js").createWorkspace>> | undefined;
    let gate: GateReadOnlyEngine | undefined;
    try {
      const csvPath = path.join(dir, "r2_mcp_list.csv");
      fs.writeFileSync(
        csvPath,
        [
          "id,dept,label_txt,联系人",
          "1,研发部,与张三核,张三",
          "2,市场部,和李四对,李四",
          "3,研发部,常规巡检,王五",
        ].join("\n"),
        "utf8",
      );
      const { createWorkspace } = await import("../src/ingest/workspace.js");
      ws = await createWorkspace({ sourcePath: csvPath });
      const duckdbPath = path.join(dir, "verified_gate.duckdb");
      const receiptPath = path.join(dir, "gate_receipt.json");
      await compileVerifiedDuckDbGate({
        sqlitePath: ws.sqlitePath,
        duckdbPath,
        receiptPath,
        profile: ws.profile,
        findings: [],
        cases: [],
        privacyMode: "offline",
        healthIndex: computeDataHealthIndex(ws.profile, []),
      });
      gate = await GateReadOnlyEngine.open({
        duckdbPath,
        receiptPath,
        meteringPath: path.join(dir, "meter.sqlite"),
      });
      const listRes = await gate.queryVerifiedSql("SELECT LIST(label_txt) AS arr FROM clean_verified_view");
      const listJson = JSON.stringify(listRes.rows);
      assert.equal(listJson.includes("张三"), false, "LIST() array must not leak known NAME 张三");
      assert.equal(listJson.includes("李四"), false, "LIST() array must not leak known NAME 李四");
      assert.equal(listJson.includes("常规巡检"), true, "LIST() benign decoy must survive");
    } finally {
      await gate?.close();
      await ws?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }

    // 4. SQLite CTE & subquery alias laundering + positional CTE list without sensitiveCols
    const sens = new Set(["sjhm"]);
    const free = new Set(["备注"]);
    for (const badSql of [
      "WITH t AS (SELECT _row_id, 备注 AS b FROM dataset) SELECT SUBSTR(b, 13, 4) FROM t",
      "WITH t AS (SELECT _row_id, 备注 AS b FROM dataset) SELECT LENGTH(b) FROM t",
      "WITH t AS (SELECT _row_id, 备注 AS b FROM dataset) SELECT TRIM(b, '复') FROM t",
      "WITH t AS (SELECT _row_id, 备注 AS b FROM dataset) SELECT GROUP_CONCAT(b, '|') FROM t WHERE b LIKE '%电话%'",
      "SELECT SUBSTR(b, 1, 4) FROM (SELECT 备注 AS b FROM dataset)",
    ]) {
      assert.throws(() => assertSafeAgentQuerySql(badSql, sens, free), /Redaction guard/i, badSql);
    }
    assert.throws(
      () => assertSafeAgentQuerySql("WITH t(x) AS (SELECT 备注 FROM dataset) SELECT SUBSTR(x, 1, 2) FROM t", new Set(), free),
      /Redaction guard/i,
    );
    assert.doesNotThrow(() =>
      assertSafeAgentQuerySql(
        "WITH t AS (SELECT dept AS d, COUNT(备注) AS cnt FROM dataset GROUP BY dept) SELECT SUBSTR(d, 1, 2), cnt FROM t WHERE cnt > 0",
        sens,
        free,
      ),
    );

    // 5. Multi-pass scrubTextWithChain + truncated-example convergence in runAgentScan
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-r2-agent-"));
    let agentWs: Awaited<ReturnType<typeof import("../src/ingest/workspace.js").createWorkspace>> | undefined;
    try {
      // Shift-triggering mock NER:
      // - On initial long string: flags first phrase '景区甲村'
      // - Once replaced with '[REDACTED]', remaining tail/truncation exposes '景区分局' as a secondary hit!
      const shiftNer = {
        async infer(text: string) {
          const hits: Array<{ kind: "ADDRESS"; start: number; end: number; confidence: number }> = [];
          const i1 = text.indexOf("景区甲村");
          if (i1 >= 0) hits.push({ kind: "ADDRESS", start: i1, end: i1 + 4, confidence: 0.94 });
          if (text.includes("[REDACTED]")) {
            const i2 = text.indexOf("景区分局");
            if (i2 >= 0) hits.push({ kind: "ADDRESS", start: i2, end: i2 + 4, confidence: 0.92 });
            const i3 = text.indexOf("风景名胜区南侧");
            if (i3 >= 0) hits.push({ kind: "ADDRESS", start: i3, end: i3 + 7, confidence: 0.91 });
          }
          return hits;
        },
      };
      const csvShift = path.join(agentDir, "shift_scenic.csv");
      const shiftVal = "浙江模拟示范旅游开发管理中心景区甲村景区分局第一风景名胜区南侧综合服务接待大厅导览站";
      fs.writeFileSync(
        csvShift,
        ["id,景区名称", `1,${shiftVal}`, `2,${shiftVal}`, `3,${shiftVal}`, `4,正常景区乙`, `5,正常景区丙`].join("\n"),
        "utf8",
      );
      const { createWorkspace } = await import("../src/ingest/workspace.js");
      agentWs = await createWorkspace({ sourcePath: csvShift });
      let seenPrompt = "";
      const scanRes = await runAgentScan(
        { ws: agentWs, tools: [], pluginTools: [], budget: { maxTurnsPerAgent: 2 } },
        {
          modelId: "opencode-go/deepseek-v4.1-flash",
          endpoint: "http://127.0.0.1:3425/v1",
          nerBackend: shiftNer,
          agentRunner: async (opts) => {
            seenPrompt = opts.userPrompt;
            return {
              finalText: "done",
              turnsUsed: 1,
              metrics: {
                model: opts.modelId,
                llmCalls: 0,
                inputTokens: 0,
                outputTokens: 0,
                costUsd: 0,
                toolCalls: 0,
                wallTimeMs: 1,
              },
            };
          },
        },
      );
      assert.equal(scanRes.outboundAudit.allowed, true);
      assert.equal(seenPrompt.includes("景区甲村"), false);
      assert.equal(seenPrompt.includes("景区分局"), false);
    } finally {
      await agentWs?.close();
      fs.rmSync(agentDir, { recursive: true, force: true });
    }

    // 6. Round-2 NER false-positive suppressions
    assert.equal(isLikelyNerFalsePositive("2020-330802-47", { kind: "BANK_CARD", start: 0, end: 14 }), true);
    assert.equal(isLikelyNerFalsePositive("6228****1234", { kind: "BANK_CARD", start: 0, end: 12 }), false);
    assert.equal(isLikelyNerFalsePositive("银行卡6228-0001-0002", { kind: "BANK_CARD", start: 3, end: 17 }), false);
    assert.equal(isLikelyNerFalsePositive("20240725", { kind: "PHONE", start: 0, end: 8 }), true);
    assert.equal(isLikelyNerFalsePositive("电话20240725", { kind: "PHONE", start: 2, end: 10 }), false);
    assert.equal(isLikelyNerFalsePositive("1200.", { kind: "ACCOUNT", start: 0, end: 5 }), true);
    assert.equal(isLikelyNerFalsePositive("12.5%", { kind: "ACCOUNT", start: 0, end: 5 }), true);
  });

  it("Round-3 regressions: cr_acct_ handles, inline wx_/cr_acct_ handles, pre-masked mixed columns, DuckDB Round-3 AST closures, SQLite ordinal & free-text locks, Delivery header safety & 8-digit timestamp NER FP", async () => {
    const {
      PLATFORM_HANDLE_VALUE_RE,
      detectValueDrivenShortPiiColumns,
      valueRules: round3ValueRules,
    } = await import("../src/privacy/index.js");

    // 1. PLATFORM_HANDLE_VALUE_RE & detectValueDrivenShortPiiColumns on cr_acct_* vs non-PII decoys
    for (const handle of ["cr_acct_001", "cr_acct_025", "cr_acct_060", "credit_user_99"]) {
      assert.equal(PLATFORM_HANDLE_VALUE_RE.test(handle), true, `Expected handle match for ${handle}`);
    }
    for (const safeVal of ["PRD-LOAN-01", "CMP-2026-0001", "ORDER_001"]) {
      assert.equal(PLATFORM_HANDLE_VALUE_RE.test(safeVal), false, `Must NOT match handle regex: ${safeVal}`);
    }

    const handleRows = Array.from({ length: 10 }, (_, i) => ({
      id: `R-${i + 1}`,
      c7: `cr_acct_${String(i + 1).padStart(3, "0")}`,
      product_code: i % 2 === 0 ? "PRD-LOAN-01" : "PRD-CARD-02",
    }));
    const shortPii = await detectValueDrivenShortPiiColumns(["id", "c7", "product_code"], handleRows);
    assert.equal(shortPii.get("c7"), "ACCOUNT");
    assert.equal(shortPii.has("product_code"), false);

    // 2. Inline wx_ / cr_acct_ handles in free text vs headers, URLs, and code decoys
    assert.equal(
      round3ValueRules("联系微信 wx_zs_8820 核对", "c8").some((s) => s.kind === "ACCOUNT"),
      true,
    );
    assert.equal(
      round3ValueRules("关联账号 cr_acct_025 待处理", "c8").some((s) => s.kind === "ACCOUNT"),
      true,
    );
    for (const [val, col] of [
      ["wx_acct", "column_name"],
      ["https://example.com/wx_zs_8820", "url"],
      ["/u/cr_acct_025", "备注"],
      ["CMP-2026-0001", "工单号"],
      ["PRD-LOAN-01", "产品编号"],
    ] as const) {
      assert.deepEqual(round3ValueRules(val, col), [], `Unexpected valueRules hit on ${col}=${val}`);
    }

    // 3. buildRedactedOutboundPayload on mixed Mod-11 IDs + pre-masked IDs (c3), cr_acct_* (c7), inline handles (c8) & decoys
    const fullIds = [
      makeIdCard("330106", "19900101", "112"),
      makeIdCard("330203", "19920512", "224"),
    ];
    const maskedIds = ["330106********1234", "330203********5678"];
    const r3PayRows = [
      { id: "1", c3: fullIds[0], c7: "cr_acct_001", c8: "客户备注 wx_zs_8820 已电话沟通", product_code: "PRD-LOAN-01", order_no: "CMP-2026-0001" },
      { id: "2", c3: maskedIds[0], c7: "cr_acct_002", c8: "工单号 CMP-2026-0001 归档", product_code: "PRD-LOAN-01", order_no: "CMP-2026-0002" },
      { id: "3", c3: fullIds[1], c7: "cr_acct_003", c8: "转交账号 cr_acct_025 核查", product_code: "PRD-LOAN-01", order_no: "CMP-2026-0003" },
      { id: "4", c3: maskedIds[1], c7: "cr_acct_004", c8: "产品 PRD-LOAN-01 例行回访", product_code: "PRD-LOAN-01", order_no: "CMP-2026-0004" },
      { id: "5", c3: maskedIds[0], c7: "cr_acct_005", c8: "正常完结", product_code: "PRD-LOAN-01", order_no: "CMP-2026-0005" },
      { id: "6", c3: maskedIds[1], c7: "cr_acct_006", c8: "正常完结", product_code: "PRD-LOAN-01", order_no: "CMP-2026-0006" },
    ];
    const payDir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-r3-pay-"));
    try {
      const payload = await buildRedactedOutboundPayload(
        { schema: Object.keys(r3PayRows[0]).map((name) => ({ name })), rows: r3PayRows },
        { key: randomBytes(32), outDir: payDir, chain: new PrivacyChain(), freeTextColumns: new Set(["c8"]) },
      );
      for (const secret of [...fullIds, ...maskedIds, "cr_acct_001", "cr_acct_006", "cr_acct_025", "wx_zs_8820"]) {
        assert.equal(payload.json.includes(secret), false, `Outbound payload leaked ${secret}`);
      }
      assert.equal(payload.json.includes("PRD-LOAN-01"), true);
      assert.equal(payload.json.includes("CMP-2026-0001"), true);
    } finally {
      fs.rmSync(payDir, { recursive: true, force: true });
    }

    // 4. DuckDB Round-3 AST closures (COLUMNS(), CAST/TRY_CAST, windows, MIN/MAX, ORDER BY/GROUP BY/ordinal/UNION/HAVING)
    const inst = await DuckDBInstance.create(":memory:");
    const conn = await inst.connect();
    try {
      const astFree = new Set(["c8", "c9"]);
      for (const badDuckSql of [
        "SELECT COLUMNS('.*') FROM clean_verified_view",
        "SELECT CAST(c8 AS VARCHAR) FROM clean_verified_view",
        "SELECT TRY_CAST(c8 AS INT) FROM clean_verified_view",
        "SELECT LEAD(c8) OVER (ORDER BY id) FROM clean_verified_view",
        "SELECT LAG(c9) OVER (ORDER BY id) FROM clean_verified_view",
        "SELECT ROW_NUMBER() OVER (ORDER BY c8) FROM clean_verified_view",
        "SELECT ROW_NUMBER() OVER (PARTITION BY c9 ORDER BY id) FROM clean_verified_view",
        "SELECT MIN(c8) FROM clean_verified_view",
        "SELECT MAX(c9) FROM clean_verified_view",
        "SELECT id FROM clean_verified_view ORDER BY c8",
        "SELECT id, c8 FROM clean_verified_view ORDER BY 2",
        "SELECT * FROM clean_verified_view ORDER BY 2",
        "SELECT c8 FROM clean_verified_view UNION ALL SELECT '杭州' ORDER BY 1",
        "SELECT c8 FROM clean_verified_view GROUP BY c8",
        "SELECT c8 FROM clean_verified_view HAVING c8 IS NOT NULL",
      ]) {
        const ast = await parseQuery(conn, badDuckSql);
        assert.throws(
          () => validateAst(ast, { freeTextColumns: astFree }),
          /QUERY_REJECTED|forbidden|not approved/i,
          badDuckSql,
        );
      }
      for (const okDuckSql of [
        "SELECT id FROM clean_verified_view ORDER BY CAST(id AS INT)",
        "SELECT LAG(amount) OVER (ORDER BY id) FROM clean_verified_view ORDER BY id",
        "SELECT COUNT(c8) AS cnt FROM clean_verified_view HAVING cnt > 0",
      ]) {
        const ast = await parseQuery(conn, okDuckSql);
        assert.doesNotThrow(() => validateAst(ast, { freeTextColumns: astFree }), okDuckSql);
      }
    } finally {
      conn.closeSync();
      inst.closeSync();
    }

    // 5. SQLite Round-3 guards (positional ordinals, arrows, CAST, window, MIN/MAX, ORDER/GROUP/UNION, comparison & simple CASE)
    const r3Sens = new Set(["c2"]);
    const r3Free = new Set(["反馈内容"]);
    for (const badSqlite of [
      "SELECT * FROM dataset ORDER BY 2 DESC",
      "SELECT * FROM dataset GROUP BY 2",
      "SELECT 反馈内容 ->> '$.contact' FROM dataset",
      "SELECT CAST(反馈内容 AS TEXT) FROM dataset",
      "SELECT LEAD(反馈内容) OVER (ORDER BY id) FROM dataset",
      "SELECT ROW_NUMBER() OVER (ORDER BY 反馈内容) FROM dataset",
      "SELECT MIN(反馈内容) FROM dataset",
      "SELECT MAX(反馈内容) FROM dataset",
      "SELECT id FROM dataset ORDER BY 反馈内容",
      "SELECT 反馈内容 FROM dataset UNION ALL SELECT 'x'",
      "SELECT id FROM dataset WHERE 反馈内容 > 'a'",
      "SELECT CASE WHEN 反馈内容 > 'a' THEN 1 ELSE 0 END FROM dataset",
      "SELECT CASE 反馈内容 WHEN 'x' THEN 1 ELSE 0 END FROM dataset",
      "SELECT 主键ID, 反馈内容 IN ('secret') AS hit FROM dataset",
      "SELECT 主键ID, 反馈内容 NOT IN ('a', 'b') AS hit FROM dataset",
      "SELECT 主键ID, 反馈内容 = 'secret' AS hit FROM dataset",
      "SELECT 主键ID, 反馈内容 > '张' AS gt FROM dataset",
      "SELECT 主键ID, 反馈内容 BETWEEN 'a' AND 'z' AS bt FROM dataset",
      "SELECT 主键ID, 反馈内容 IS 'secret' AS eq FROM dataset",
      'SELECT emp_code, "HEX"(反馈内容) FROM dataset',
      'SELECT emp_code, "HEX"/**/(反馈内容) FROM dataset',
      "SELECT emp_code, `UNICODE`(反馈内容) FROM dataset",
      "SELECT emp_code, [PRINTF]('%s', 反馈内容) FROM dataset",
      'SELECT emp_code, "QUOTE"(反馈内容) FROM dataset',
      'SELECT emp_code, "SUBSTR"(反馈内容, 1, 5) FROM dataset',
      'SELECT emp_code, "GROUP_CONCAT"(反馈内容, \',\') FROM dataset',
      'SELECT emp_code, "TRIM"(反馈内容, \'x\') FROM dataset',
      'SELECT emp_code, "LENGTH"(反馈内容) FROM dataset',
      'SELECT emp_code, "JSON_TYPE"(反馈内容) FROM dataset',
      'SELECT * FROM "json_each"(反馈内容)',
    ]) {
      assert.throws(() => assertSafeAgentQuerySql(badSqlite, r3Sens, r3Free), /Redaction guard/i, badSqlite);
    }
    assert.throws(() => assertSafeWherePredicate("反馈内容 > 'a'", r3Sens, r3Free), /Redaction guard/i);
    assert.throws(() => assertSafeWherePredicate("反馈内容 ->> '$.contact' = 'x'", r3Sens, r3Free), /Redaction guard/i);
    assert.throws(() => assertSafeWherePredicate('"HEX"(反馈内容) > \'00\'', r3Sens, r3Free), /Redaction guard/i);
    assert.throws(() => assertSafeWherePredicate('"SUBSTR"(反馈内容, 1, 1) = \'a\'', r3Sens, r3Free), /Redaction guard/i);
    for (const okSqlite of [
      "SELECT _row_id, 反馈内容 FROM dataset WHERE 反馈内容 IS NOT NULL",
      'SELECT _row_id, "反馈内容" FROM dataset WHERE "反馈内容" IS NOT NULL',
      "SELECT TRIM(反馈内容) FROM dataset WHERE TRIM(反馈内容) = ''",
      "SELECT CASE WHEN 反馈内容 IS NULL THEN 1 ELSE 0 END FROM dataset",
      "SELECT 主键ID, 反馈内容 || '' AS aliased_note FROM dataset",
      "SELECT 主键ID, 反馈内容 IS NULL AS is_empty FROM dataset",
      "SELECT 主键ID, CASE WHEN 反馈内容 IS NOT NULL AND 反馈内容 <> '' THEN 'has' ELSE 'none' END AS s FROM dataset",
    ]) {
      assert.doesNotThrow(() => assertSafeAgentQuerySql(okSqlite, r3Sens, r3Free), okSqlite);
    }

    // 6. Delivery CSV header preservation for "街道" (admin noun FP filter) while preserving header NAME redaction
    const hdrDir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-r3-hdr-"));
    let hdrWs: Awaited<ReturnType<typeof createWorkspace>> | undefined;
    try {
      const hdrCsv = path.join(hdrDir, "streets.csv");
      fs.writeFileSync(
        hdrCsv,
        [
          "id,街道,项目名称,陈志明_指标",
          "S01,西溪街道,绿道改造,10",
          "S02,灵隐街道,口袋公园,20",
          "S03,翠苑街道,雨污分流,30",
        ].join("\n") + "\n",
        "utf8",
      );
      const hdrRunDir = path.join(hdrDir, "gate-run");
      const hdrDeliverDir = path.join(hdrDir, "delivery");
      fs.mkdirSync(hdrRunDir, { recursive: true });
      hdrWs = await createWorkspace({ sourcePath: hdrCsv, cacheDir: path.join(hdrDir, "cache") });
      const hdrProbes = await runDeterministicProbes(hdrWs);
      const hdrHealth = computeDataHealthIndex(hdrWs.profile, hdrProbes.findings);
      const hdrCases = buildGateCaseFiles(hdrWs.profile, hdrProbes.findings, {
        autoApproveDeterministic: true,
        autoQuarantineConflicts: true,
      });
      await compileVerifiedDuckDbGate({
        sqlitePath: hdrWs.sqlitePath,
        profile: hdrWs.profile,
        healthIndex: hdrHealth,
        cases: hdrCases,
        findings: hdrProbes.findings,
        policyOverlays: hdrProbes.policyOverlays,
        privacyMode: "offline",
        duckdbPath: path.join(hdrRunDir, "verified_gate.duckdb"),
        receiptPath: path.join(hdrRunDir, "gate_receipt.json"),
      });
      const hdrMockNer = {
        async infer(text: string) {
          const spans: Array<{ kind: "ADDRESS" | "NAME"; start: number; end: number; confidence: number }> = [];
          if (text === "街道") {
            spans.push({ kind: "ADDRESS", start: 0, end: 2, confidence: 0.99 });
          }
          const nameIdx = text.indexOf("陈志明");
          if (nameIdx >= 0) {
            spans.push({ kind: "NAME", start: nameIdx, end: nameIdx + 3, confidence: 0.97 });
          }
          return spans;
        },
      };
      const hdrDelivered = await exportDeliveryPack({
        runDir: hdrRunDir,
        format: "csv",
        out: hdrDeliverDir,
        nerBackend: hdrMockNer,
      });
      const firstLine = fs.readFileSync(hdrDelivered.csvPath!, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/)[0];
      assert.match(firstLine, /^id,街道,项目名称,\{\{NAME_[a-z2-7]{8}\}\}_指标$/);
      assert.equal(firstLine.includes("陈志明"), false);
      assert.equal(firstLine.includes("{{ADDRESS_"), false);
    } finally {
      await hdrWs?.close();
      fs.rmSync(hdrDir, { recursive: true, force: true });
    }

    // 7. 8-digit bare timestamp NER PHONE & bare admin-noun ADDRESS FP suppressions
    assert.equal(isLikelyNerFalsePositive("70100100", { kind: "PHONE", start: 0, end: 8 }), true);
    assert.equal(isLikelyNerFalsePositive("分机88011234", { kind: "PHONE", start: 2, end: 10 }), false);
    assert.equal(isLikelyNerFalsePositive("街道", { kind: "ADDRESS", start: 0, end: 2 }), true);
    assert.equal(isLikelyNerFalsePositive("西溪街道文三路88号", { kind: "ADDRESS", start: 0, end: 9 }), false);
  });

  it("closes free-text alias laundering into non-PII columns across SQLite query_sql and DuckDB MCP", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-alias-launder-"));
    let wsSqlite: Awaited<ReturnType<typeof createWorkspace>> | undefined;
    let wsDuck: Awaited<ReturnType<typeof createWorkspace>> | undefined;
    let gateEngine: GateReadOnlyEngine | undefined;

    const mockNer = {
      async infer(text: string) {
        const hits: Array<{ kind: "NAME" | "ADDRESS"; start: number; end: number; confidence: number }> = [];
        for (const nm of ["韩墨轩", "陈景行"]) {
          const idx = text.indexOf(nm);
          if (idx >= 0) hits.push({ kind: "NAME", start: idx, end: idx + nm.length, confidence: 0.96 });
        }
        const addr = "杭州市西湖区文三路88号";
        const aIdx = text.indexOf(addr);
        if (aIdx >= 0) hits.push({ kind: "ADDRESS", start: aIdx, end: aIdx + addr.length, confidence: 0.94 });
        const addr2 = "莫干山路666号模拟小区5栋201室";
        const a2Idx = text.indexOf(addr2);
        if (a2Idx >= 0) hits.push({ kind: "ADDRESS", start: a2Idx, end: a2Idx + addr2.length, confidence: 0.94 });
        return hits;
      },
    };

    try {
      // 1. SQLite agent query_sql alias laundering (`eval_memo AS dept/emp_code/base_pay` & CTE)
      const sqliteCsv = path.join(dir, "hr_alias.csv");
      fs.writeFileSync(
        sqliteCsv,
        [
          "emp_code,dept,base_pay,eval_memo",
          'EMP2026001,研发部,16500,"考核人韩墨轩，住址杭州市西湖区文三路88号，电话13900139001"',
          'EMP2026002,运营部,14200,"考核人陈景行，住址杭州市西湖区文三路88号，普通归档"',
        ].join("\n") + "\n",
        "utf8",
      );
      wsSqlite = await createWorkspace({ sourcePath: sqliteCsv, cacheDir: path.join(dir, "cache-sql") });

      const queryOutputs: Record<string, string> = {};
      await runAgentScan(
        { ws: wsSqlite, tools: [], pluginTools: [], budget: { maxTurnsPerAgent: 2 } },
        {
          modelId: "opencode-go/deepseek-v4.1-flash",
          endpoint: "http://127.0.0.1:3425/v1",
          nerBackend: mockNer,
          agentRunner: async (opts) => {
            const qTool = opts.tools.find((t) => t.name === "query_sql")!;
            const cases: Array<[string, string]> = [
              ["as_dept", "SELECT emp_code, eval_memo AS dept FROM dataset"],
              ["as_emp_code", "SELECT _row_id, eval_memo AS emp_code FROM dataset"],
              ["as_base_pay", "SELECT _row_id, eval_memo AS base_pay FROM dataset"],
              ["cte_as_dept", "WITH t AS (SELECT emp_code, eval_memo FROM dataset) SELECT emp_code, eval_memo AS dept FROM t"],
              ["genuine_cols", "SELECT emp_code, dept, base_pay FROM dataset"],
            ];
            for (const [label, sql] of cases) {
              const res = await qTool.execute(label, { sql });
              queryOutputs[label] = (res.content[0] as { text: string }).text;
            }
            return {
              finalText: "done",
              turnsUsed: 1,
              metrics: {
                model: "opencode-go/deepseek-v4.1-flash",
                llmCalls: 1,
                inputTokens: 100,
                outputTokens: 10,
                costUsd: 0,
                toolCalls: 5,
                wallTimeMs: 5,
              },
            };
          },
        },
      );

      for (const label of ["as_dept", "as_emp_code", "as_base_pay", "cte_as_dept"]) {
        for (const secret of ["韩墨轩", "陈景行", "杭州市西湖区文三路88号", "13900139001"]) {
          assert.equal(queryOutputs[label].includes(secret), false, `SQLite ${label} leaked ${secret}`);
        }
      }
      assert.equal(queryOutputs.genuine_cols.includes("EMP2026001"), true);
      assert.equal(queryOutputs.genuine_cols.includes("16500"), true);
      assert.equal(queryOutputs.genuine_cols.includes("研发部"), true);

      // 2. DuckDB MCP Gate alias laundering (`备注 AS 订单号`, `扩展信息 AS 订单号`)
      const duckCsv = path.join(dir, "mcp_alias.csv");
      fs.writeFileSync(
        duckCsv,
        [
          "record_id,订单号,备注,扩展信息",
          "R1,13800138001,紧急联系韩墨轩核签,对接人陈景行，住址杭州市拱墅区莫干山路666号模拟小区5栋201室",
          "R2,13800138002,常规核验,批次编号B-002",
        ].join("\n") + "\n",
        "utf8",
      );
      const duckRunDir = path.join(dir, "duck-run");
      fs.mkdirSync(duckRunDir, { recursive: true });
      wsDuck = await createWorkspace({ sourcePath: duckCsv, cacheDir: path.join(dir, "cache-duck") });
      const probes = await runDeterministicProbes(wsDuck);
      const health = computeDataHealthIndex(wsDuck.profile, probes.findings);
      const cases = buildGateCaseFiles(wsDuck.profile, probes.findings, {
        autoApproveDeterministic: true,
        autoQuarantineConflicts: true,
      });
      const duckdbPath = path.join(duckRunDir, "verified_gate.duckdb");
      const receiptPath = path.join(duckRunDir, "gate_receipt.json");
      await compileVerifiedDuckDbGate({
        sqlitePath: wsDuck.sqlitePath,
        profile: wsDuck.profile,
        healthIndex: health,
        cases,
        findings: probes.findings,
        policyOverlays: probes.policyOverlays,
        privacyMode: "offline",
        duckdbPath,
        receiptPath,
      });

      gateEngine = await GateReadOnlyEngine.open({
        duckdbPath,
        receiptPath,
        meteringPath: path.join(dir, "meter.sqlite"),
        nerBackend: mockNer,
      });
      const aliasedNote = JSON.stringify(
        (await gateEngine.queryVerifiedSql("SELECT record_id, 备注 AS 订单号 FROM clean_verified_view")).rows,
      );
      assert.equal(aliasedNote.includes("韩墨轩"), false, "DuckDB MCP 备注 AS 订单号 leaked 韩墨轩");

      const aliasedExt = JSON.stringify(
        (await gateEngine.queryVerifiedSql("SELECT record_id, 扩展信息 AS 订单号 FROM clean_verified_view")).rows,
      );
      assert.equal(aliasedExt.includes("陈景行"), false, "DuckDB MCP 扩展信息 AS 订单号 leaked 陈景行");
      assert.equal(aliasedExt.includes("莫干山路666号模拟小区5栋201室"), false, "DuckDB MCP 扩展信息 AS 订单号 leaked address");

      const genuineOrder = JSON.stringify(
        (await gateEngine.queryVerifiedSql("SELECT record_id, 订单号 FROM clean_verified_view")).rows,
      );
      assert.equal(genuineOrder.includes("13800138001"), true);
      assert.equal(genuineOrder.includes("13800138002"), true);

      // 3. Full SQLite sensitive column KnownValues seeding beyond ws.profile.sampleRows (LIMIT 10 OFFSET 35)
      const offsetCsv = path.join(dir, "offset_seed.csv");
      const offsetLines = ["id,姓名,eval_memo"];
      for (let i = 1; i <= 45; i += 1) {
        const nm = i === 40 ? "宋和" : `甲${String.fromCharCode(0x4e00 + i)}`;
        offsetLines.push(`R${String(i).padStart(2, "0")},${nm},考核人${nm}于2026年入职，表现优异，待归档`);
      }
      fs.writeFileSync(offsetCsv, offsetLines.join("\n") + "\n", "utf8");
      const wsOffset = await createWorkspace({ sourcePath: offsetCsv, cacheDir: path.join(dir, "cache-offset") });
      try {
        let offsetOutput = "";
        await runAgentScan(
          { ws: wsOffset, tools: [], pluginTools: [], budget: { maxTurnsPerAgent: 2 } },
          {
            modelId: "opencode-go/deepseek-v4.1-flash",
            endpoint: "http://127.0.0.1:3425/v1",
            agentRunner: async (opts) => {
              const qTool = opts.tools.find((t) => t.name === "query_sql")!;
              const res = await qTool.execute("q-offset", {
                sql: "SELECT id, eval_memo FROM dataset LIMIT 10 OFFSET 35",
              });
              offsetOutput = (res.content[0] as { text: string }).text;
              return {
                finalText: "done",
                turnsUsed: 1,
                metrics: {
                  model: "opencode-go/deepseek-v4.1-flash",
                  llmCalls: 1,
                  inputTokens: 100,
                  outputTokens: 10,
                  costUsd: 0,
                  toolCalls: 1,
                  wallTimeMs: 5,
                },
              };
            },
          },
        );
        assert.equal(offsetOutput.includes("R40"), true);
        assert.equal(offsetOutput.includes("宋和"), false, "OFFSET row-40 KnownValues name leaked in eval_memo");
      } finally {
        await wsOffset.close();
      }
    } finally {
      await gateEngine?.close();
      await wsDuck?.close();
      await wsSqlite?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
