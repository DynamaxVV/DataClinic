import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { DuckDBInstance } from "@duckdb/node-api";
import { resolveCacheRoot } from "../src/cache.js";
import { CapabilityAuthority, ContractError } from "../src/contracts/envelope.js";
import { compileVerifiedDuckDbGate } from "../src/gate/duckdb-compiler.js";
import { computeDataHealthIndex } from "../src/health-index.js";
import {
  defaultOutboundGate,
  runAgentScan,
  runDeterministicProbes,
} from "../src/inspect/index.js";
import {
  DEFAULT_AGENT_PROMPT_MAX_CHARS,
  DEFAULT_TOOL_OUTPUT_MAX_CHARS,
} from "../src/inspect/agent-scan.js";
import {
  RuleStore,
  backtestRule,
  computeRulesetSha256,
  createRuleDraft,
  distillRule,
  distillRuleOffline,
  ruleFingerprint,
  validateClinicRule,
} from "../src/rules/index.js";
import { buildGateCaseFiles } from "../src/state-machine.js";
import type { TableProfile, VerifiedFinding, Workspace } from "../src/types.js";
import { createWorkspace } from "../src/workspace.js";

const repoRoot = path.resolve(import.meta.dirname, "..");
const testRoot = path.join(
  resolveCacheRoot(),
  `rules-flywheel-test-${process.pid}-${Date.now()}`,
);
fs.mkdirSync(testRoot, { recursive: true });

after(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

function writeCsv(name: string, lines: string[]): string {
  const file = path.join(testRoot, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
  return file;
}

describe("Inspect probes: empty-column bugfix, practical probes, and rule consumption", () => {
  it("fixes empty/all-sentinel/Unnamed column bugs without false drops or missed empties", async () => {
    const csv = writeCsv("empty-regression.csv", [
      "id,空列A,空白列B,全伪空列C,,正常列",
      "1,,   ,暂无信息,真实业务数据1,正常A",
      "2,,\t,未知,真实业务数据2,正常B",
      "3,,,N/A,真实业务数据3,正常C",
    ]);
    const ws = await createWorkspace({
      sourcePath: csv,
      cacheDir: path.join(testRoot, "cache-empty-reg"),
    });
    try {
      const emptyCol = ws.profile.columns.find((c) => c.name === "空列A")!;
      emptyCol.inferredType = "text";

      const res = await runDeterministicProbes(ws);
      const byId = new Map(res.findings.map((f) => [f.id, f]));

      const emptyFinding = byId.get("nonai-empty-or-unnamed-cols");
      assert.ok(emptyFinding, "should detect truly empty and whitespace-only columns");
      assert.deepEqual([...emptyFinding.columns].sort(), ["空列A", "空白列B"].sort());
      assert.equal(emptyFinding.routingGate, "auto_recommend");

      assert.ok(
        !emptyFinding.columns.includes("Unnamed_5"),
        "non-empty Unnamed column must never be auto-marked as empty redundant column",
      );
      const unnamedFinding = byId.get("nonai-unnamed-cols");
      assert.ok(unnamedFinding, "non-empty Unnamed column should be surfaced separately for human review");
      assert.deepEqual(unnamedFinding.columns, ["Unnamed_5"]);
      assert.equal(unnamedFinding.routingGate, "hold_for_human");

      const allSentFinding = byId.get("nonai-all-sentinel-empty-col");
      assert.ok(allSentFinding, "100% sentinel column must be flagged as nonai-all-sentinel-empty-col");
      assert.deepEqual(allSentFinding.columns, ["全伪空列C"]);
      assert.equal(allSentFinding.routingGate, "auto_recommend");
      assert.equal(
        byId.has("nonai-sentinel-全伪空列C"),
        false,
        "all-sentinel column should not duplicate partial sentinel finding",
      );

      const overrideRule = {
        ...createRuleDraft({
          type: "sentinel_override",
          column: "全伪空列C",
          excludeTokens: ["暂无信息"],
          rationale: "暂无信息在该业务列为合法状态",
        }),
        stage: "enforced" as const,
      };
      const resAfterOverride = await runDeterministicProbes(ws, { rules: [overrideRule] });
      assert.equal(
        resAfterOverride.findings.some((f) => f.id === "nonai-all-sentinel-empty-col"),
        false,
        "column is no longer 100% sentinel after excluding '暂无信息'",
      );
    } finally {
      await ws.close();
    }
  });

  it("does not flag columns as empty on a 0-row header-only table and excludes primaryKey from CDC probe (N2)", async () => {
    const emptyCsv = writeCsv("zero-rows.csv", ["id,名称,备注"]);
    const wsEmpty = await createWorkspace({
      sourcePath: emptyCsv,
      cacheDir: path.join(testRoot, "cache-zero-rows"),
    });
    try {
      const res = await runDeterministicProbes(wsEmpty);
      assert.equal(res.findings.length, 0);
    } finally {
      await wsEmpty.close();
    }

    // N2: primaryKey named cdc_id must NEVER be flagged for CDC auto-drop
    const cdcPkCsv = writeCsv("cdc-pk.csv", [
      "cdc_id,名称,cdc_op_type",
      "1,条目A,I",
      "2,条目B,U",
    ]);
    const wsCdc = await createWorkspace({
      sourcePath: cdcPkCsv,
      cacheDir: path.join(testRoot, "cache-cdc-pk"),
    });
    try {
      assert.equal(wsCdc.profile.primaryKey, "cdc_id");
      const res = await runDeterministicProbes(wsCdc);
      const cdcFinding = res.findings.find((f) => f.id === "nonai-exposed-cdc-cols");
      assert.ok(cdcFinding);
      assert.deepEqual(cdcFinding.columns, ["cdc_op_type"]);
      assert.equal(cdcFinding.columns.includes("cdc_id"), false);
    } finally {
      await wsCdc.close();
    }
  });

  it("cleanly splits exact full-row duplicates from conflicting primary-key duplicates and runs new probes", async () => {
    const csv = writeCsv("practical-probes.csv", [
      "合同编号,金额,发证日期,有效期,指标,统计值,cdc_op_type",
      "K001,1000,2024/05/01,2024/05/10,户数,120,I",
      "K001,1000,2024/05/01,2024/05/10,户数,120,I",
      "K002,2000,2024.06.20,2024.06.01,同比增速%,15,U",
      "K002,3500,20240701,20240715,同比增速%,18,U",
      "K003,1.25e+08,20240815,20240801,户数,200,I",
    ]);
    const ws = await createWorkspace({
      sourcePath: csv,
      cacheDir: path.join(testRoot, "cache-practical"),
    });
    try {
      const res = await runDeterministicProbes(ws);
      const byId = new Map(res.findings.map((f) => [f.id, f]));

      const exactDup = byId.get("nonai-exact-dup-rows");
      assert.ok(exactDup, "should detect exact full-row duplicates");
      assert.deepEqual(exactDup.matchedIds, [1, 2]);

      const dupPk = byId.get("nonai-dup-pk-合同编号");
      assert.ok(dupPk, "should detect conflicting duplicate primary keys");
      assert.deepEqual(dupPk.matchedIds, [3, 4]);
      assert.equal(dupPk.routingGate, "hold_for_human");

      const timeInv = byId.get("nonai-time-inversion-发证日期");
      assert.ok(timeInv, "should detect multi-format time inversion on 发证日期 vs 有效期");
      assert.deepEqual(timeInv.matchedIds, [3, 5]);

      const sci = byId.get("nonai-sci-notation-金额");
      assert.ok(sci, "should detect scientific notation value");
      assert.deepEqual(sci.matchedIds, [5]);

      const mix = byId.get("nonai-metric-mix-统计值");
      assert.ok(mix, "should detect cross-unit metric mix");
      assert.deepEqual(mix.columns, ["指标", "统计值"]);

      assert.ok(byId.has("nonai-exposed-cdc-cols"));
    } finally {
      await ws.close();
    }
  });

  it("enforces distinct 4-route semantics for conflict_routing_policy (M1: skip, deduplicate_exact, quarantine, hold_for_human)", async () => {
    const csv = writeCsv("conflict-routing-4way.csv", [
      "合同编号,金额,开始时间,结束时间,cdc_op_type",
      "K001,1000,2024-05-01,2024-05-10,I",
      "K001,1000,2024-05-01,2024-05-10,I", // exact dup
      "K002,2000,2024-06-20,2024-06-01,U", // dup pk + time inversion
      "K002,3500,2024-07-01,2024-07-15,U",
    ]);
    const ws = await createWorkspace({
      sourcePath: csv,
      cacheDir: path.join(testRoot, "cache-4way"),
    });
    try {
      const skipCdc = {
        ...createRuleDraft({
          id: "r-skip-cdc",
          type: "conflict_routing_policy",
          findingPattern: "nonai-exposed-cdc-cols",
          route: "skip",
          rationale: "下游需要保留 cdc_op_type",
        }),
        stage: "enforced" as const,
      };
      const dedupExact = {
        ...createRuleDraft({
          id: "r-dedup-exact",
          type: "conflict_routing_policy",
          findingPattern: "nonai-exact-dup-rows",
          route: "deduplicate_exact",
          rationale: "精确去重",
        }),
        stage: "enforced" as const,
      };
      const quarantineTime = {
        ...createRuleDraft({
          id: "r-quar-time",
          type: "conflict_routing_policy",
          findingPattern: "nonai-time-inversion-",
          route: "quarantine",
          rationale: "时间倒挂自动隔离",
        }),
        stage: "enforced" as const,
      };
      const holdPk = {
        ...createRuleDraft({
          id: "r-hold-pk",
          type: "conflict_routing_policy",
          findingPattern: "nonai-dup-pk-",
          route: "hold_for_human",
          rationale: "主键冲突交人工裁决",
        }),
        stage: "enforced" as const,
      };

      const res = await runDeterministicProbes(ws, {
        rules: [skipCdc, dedupExact, quarantineTime, holdPk],
      });

      // skip: removed from active findings, moved to skippedFindings, NOT auto_recommend
      assert.equal(
        res.findings.some((f) => f.id === "nonai-exposed-cdc-cols"),
        false,
        "skip route must exclude finding from active findings",
      );
      const skipped = res.skippedFindings.find((f) => f.id === "nonai-exposed-cdc-cols");
      assert.ok(skipped, "skipped finding must appear in skippedFindings");
      assert.equal(skipped.routingGate, undefined, "skipped finding must not collapse to auto_recommend");
      assert.equal(res.policyOverlays.conflictRouting["nonai-exposed-cdc-cols"]?.recommendedOp, "none");

      // deduplicate_exact: distinct DeduplicateExactRows metadata & route tag
      const exact = res.findings.find((f) => f.id === "nonai-exact-dup-rows");
      assert.ok(exact);
      assert.equal(exact.routingGate, "auto_recommend");
      assert.ok(exact.sourceRoles?.includes("route:deduplicate_exact"));
      assert.equal(
        res.policyOverlays.conflictRouting["nonai-exact-dup-rows"]?.recommendedOp,
        "DeduplicateExactRows",
      );

      // quarantine: distinct QuarantineRows metadata & route tag
      const timeF = res.findings.find((f) => f.id === "nonai-time-inversion-开始时间");
      assert.ok(timeF);
      assert.equal(timeF.routingGate, "auto_recommend");
      assert.ok(timeF.sourceRoles?.includes("route:quarantine"));
      assert.equal(
        res.policyOverlays.conflictRouting["nonai-time-inversion-开始时间"]?.recommendedOp,
        "QuarantineRows",
      );

      // hold_for_human: human_review metadata
      const pkF = res.findings.find((f) => f.id === "nonai-dup-pk-合同编号");
      assert.ok(pkF);
      assert.equal(pkF.routingGate, "hold_for_human");
      assert.equal(
        res.policyOverlays.conflictRouting["nonai-dup-pk-合同编号"]?.recommendedOp,
        "human_review",
      );
    } finally {
      await ws.close();
    }
  });

  it("consumes enforced rules across all 5 rule types and ignores draft/backtested/archived/disabled rules", async () => {
    const csv = writeCsv("rules-consumption.csv", [
      "id,状态,金额,联系电话,维度,数值",
      "1,/,0,13800138000,户数,100",
      "2,正常,500,13800138001,户数,200",
      "3,待定,-10,13800138002,类别A,300",
      "4,正常,abc,13800138003,类别B,400",
      "5,正常,999999,13800138004,类别B,500",
    ]);
    const ws = await createWorkspace({
      sourcePath: csv,
      cacheDir: path.join(testRoot, "cache-rules-consume"),
    });
    try {
      const draftOnly = createRuleDraft({
        id: "r-draft-ignored",
        type: "numeric_guard",
        column: "金额",
        disallowZero: true,
        action: "quarantine",
        rationale: "draft must not execute",
      });
      const enforcedSentinel = {
        ...createRuleDraft({
          id: "r-sent-custom",
          type: "sentinel_override",
          column: "状态",
          includeTokens: ["/", "待定"],
          rationale: "/ 和 待定视为缺测",
        }),
        stage: "enforced" as const,
      };
      const enforcedNumeric = {
        ...createRuleDraft({
          id: "r-num-bounds",
          type: "numeric_guard",
          column: "金额",
          disallowZero: true,
          min: 0,
          max: 10000,
          action: "quarantine",
          rationale: "金额需大于0且不超过10000",
        }),
        stage: "enforced" as const,
      };
      const enforcedPrivacy = {
        ...createRuleDraft({
          id: "r-priv-phone",
          type: "column_privacy_policy",
          column: "联系电话",
          decision: "pseudonymize",
          rationale: "联系电话假名化保留统计能力",
        }),
        stage: "enforced" as const,
      };
      const enforcedRouting = {
        ...createRuleDraft({
          id: "r-route-sent",
          type: "conflict_routing_policy",
          findingPattern: "nonai-sentinel-",
          route: "hold_for_human",
          rationale: "伪空值改交人工复核",
        }),
        stage: "enforced" as const,
      };
      const enforcedMetricMix = {
        ...createRuleDraft({
          id: "r-metric-mix",
          type: "metric_mix_guard",
          valueColumn: "数值",
          dimensionColumn: "维度",
          requireFilterOnAggregate: true,
          rationale: "数值按维度混放，禁止无过滤求和",
        }),
        stage: "enforced" as const,
      };

      const res = await runDeterministicProbes(ws, {
        rules: [
          draftOnly,
          enforcedSentinel,
          enforcedNumeric,
          enforcedPrivacy,
          enforcedRouting,
          enforcedMetricMix,
        ],
      });
      const byId = new Map(res.findings.map((f) => [f.id, f]));

      assert.equal(byId.has("rule-numeric-guard-r-draft-ignored"), false);

      const sent = byId.get("nonai-sentinel-状态");
      assert.ok(sent, "custom includeTokens should trigger sentinel finding");
      assert.deepEqual(sent.matchedIds, ["1", "3"]);
      assert.equal(sent.routingGate, "hold_for_human");
      assert.equal(res.policyOverlays.conflictRouting["nonai-sentinel-状态"]?.route, "hold_for_human");

      const num = byId.get("rule-numeric-guard-r-num-bounds");
      assert.ok(num, "enforced numeric_guard should execute");
      assert.deepEqual(num.matchedIds, ["1", "3", "5"]);

      assert.equal(res.policyOverlays.columnPrivacy["联系电话"]?.decision, "pseudonymize");
      assert.equal(res.policyOverlays.metricMixGuards.length, 1);
      assert.ok(byId.has("rule-metric-mix-r-metric-mix"));
    } finally {
      await ws.close();
    }
  });
});

describe("Single-agent scan: B1/M2/M6/M7/N8 security, privacy policies, endpoint alignment & selector pinning", () => {
  it("blocks B1 UNION/parenthesis/CTE PII exfiltration, enforces M7 primary-key pinning, redacts N8 details, and enforces M2/M6", async () => {
    const csv = writeCsv("agent-security.csv", [
      "合同编号,企业名称,联系人姓名,联系电话,内部工号,公开负责人,状态",
      "HT-1,示例公司A,张三,13812345678,EMP-001,王明,异常",
      "HT-2,示例公司B,李四,13987654321,EMP-002,赵强,正常",
      "HT-3,示例公司C,王五,13700001111,EMP-003,陈华,异常",
    ]);
    const ws = await createWorkspace({
      sourcePath: csv,
      cacheDir: path.join(testRoot, "cache-agent-sec"),
    });

    try {
      assert.equal(ws.profile.primaryKey, "合同编号");

      // M6: mismatched options.endpoint without custom agentRunner must Fail-Closed
      const prevBaseUrl = process.env.DATACLINIC_BASE_URL;
      process.env.DATACLINIC_BASE_URL = "http://127.0.0.1:11434/v1";
      try {
        await assert.rejects(
          () =>
            runAgentScan(
              { ws, tools: [], pluginTools: [], budget: { maxTurnsPerAgent: 2 } },
              {
                modelId: "deepseek-chat",
                endpoint: "https://api.deepseek.com/v1",
              },
            ),
          (err: unknown) => err instanceof ContractError && err.code === "OUTBOUND_BLOCKED",
        );
      } finally {
        if (prevBaseUrl === undefined) delete process.env.DATACLINIC_BASE_URL;
        else process.env.DATACLINIC_BASE_URL = prevBaseUrl;
      }

      // Disallowed overseas model is blocked before touching runner
      let runnerCalled = false;
      await assert.rejects(
        () =>
          runAgentScan(
            { ws, tools: [], pluginTools: [], budget: { maxTurnsPerAgent: 2 } },
            {
              modelId: "openai/gpt-4o",
              endpoint: "https://api.deepseek.com/v1",
              agentRunner: async () => {
                runnerCalled = true;
                throw new Error("should not run");
              },
            },
          ),
        /Disallowed overseas\/proxy model/,
      );
      assert.equal(runnerCalled, false);

      // Default outboundGate Fail-Closed on raw inline PII
      const blocked = defaultOutboundGate({
        purpose: "agent_scan",
        endpoint: "http://127.0.0.1:3425/v1",
        modelId: "deepseek-chat",
        sourceSha256: ws.profile.sourceHash,
        payload: { note: "请联系 13812345678" },
      });
      assert.equal(blocked.allowed, false);
      assert.match(blocked.reason ?? "", /OUTBOUND_BLOCKED/);

      // M2 rules: pseudonymize 内部工号 (must be redacted in outbound & query_sql); allow_expose 公开负责人 (audited)
      const pseudoRule = {
        ...createRuleDraft({
          id: "r-pseudo-emp",
          type: "column_privacy_policy",
          column: "内部工号",
          decision: "pseudonymize",
          rationale: "内部工号需假名化",
        }),
        stage: "enforced" as const,
      };
      const exposeRule = {
        ...createRuleDraft({
          id: "r-expose-owner",
          type: "column_privacy_policy",
          column: "公开负责人",
          decision: "allow_expose",
          rationale: "公开负责人为政务公开字段",
        }),
        stage: "enforced" as const,
      };

      const outPayloadPath = path.join(testRoot, "outbound_agent_sec.json");
      let rejectedBySubmit = 0;
      let capturedRunnerEndpoint = "";
      let capturedSubmitDetails: VerifiedFinding | undefined;

      const result = await runAgentScan(
        {
          ws,
          tools: [],
          pluginTools: [],
          budget: { maxTurnsPerAgent: 3 },
          onRejectedSubmission: () => {
            rejectedBySubmit += 1;
          },
        },
        {
          modelId: "deepseek-chat",
          endpoint: "https://api.deepseek.com/v1",
          rules: [pseudoRule, exposeRule],
          outboundPayloadPath: outPayloadPath,
          agentRunner: async (opts) => {
            capturedRunnerEndpoint = opts.endpoint;
            // M2: pseudonymized column EMP-001 must NOT leak in prompt; allow_expose 王明 is present
            assert.ok(!opts.userPrompt.includes("EMP-001"), "pseudonymize column must be redacted in prompt");
            assert.ok(!opts.userPrompt.includes("张三"), "default PII column must be redacted");
            assert.ok(opts.userPrompt.includes("王明"), "allow_expose column is explicitly permitted");

            const sample = opts.tools.find((t) => t.name === "sample_rows")!;
            const query = opts.tools.find((t) => t.name === "query_sql")!;
            const submit = opts.tools.find((t) => t.name === "submit_finding")!;

            // B1: sample_rows rejects UNION / parenthesis escape / comment / subquery
            await assert.rejects(
              () =>
                sample.execute("b1-union", {
                  whereSql:
                    "1=1) UNION ALL SELECT 1, 合同编号, 联系人姓名, 'a', 'b', 'c', 'd', 'e' FROM dataset --",
                }),
              /Redaction guard/,
            );
            await assert.rejects(
              () => sample.execute("b1-comment", { whereSql: "状态 = '异常' -- bypass" }),
              /Redaction guard/,
            );
            await assert.rejects(
              () => sample.execute("b1-subselect", { whereSql: "1=1 AND EXISTS (SELECT 1 FROM dataset)" }),
              /Redaction guard/,
            );
            // Legitimate single WHERE predicate succeeds and still redacts PII + pseudonymized cols
            const okSample = await sample.execute("b1-ok", { whereSql: "状态 = '异常'", limit: 5 });
            const okSampleText = (okSample.content[0] as { text: string }).text;
            assert.ok(!okSampleText.includes("张三"));
            assert.ok(!okSampleText.includes("EMP-001"));
            assert.ok(okSampleText.includes("HT-1"));

            // B1: query_sql rejects UNION remapping, CTE column renaming, and pseudonymized column projection
            await assert.rejects(
              () =>
                query.execute("b1-q-union", {
                  sql: "SELECT 合同编号, 企业名称 FROM dataset UNION ALL SELECT 合同编号, 联系人姓名 FROM dataset",
                }),
              /Redaction guard/,
            );
            await assert.rejects(
              () =>
                query.execute("b1-q-cte", {
                  sql: "WITH t(a,b,c,d,e,f,g,h) AS (SELECT * FROM dataset) SELECT d FROM t",
                }),
              /Redaction guard/,
            );
            await assert.rejects(
              () => query.execute("m2-q-pseudo", { sql: "SELECT 内部工号 FROM dataset" }),
              /Redaction guard/,
            );
            // Safe aggregate query still works
            const aggOut = await query.execute("b1-q-ok", {
              sql: "SELECT 状态, COUNT(*) AS cnt FROM dataset GROUP BY 状态",
            });
            assert.ok((aggOut.content[0] as { text: string }).text.includes("异常"));

            // M7: submit_finding rejects aliased sensitive column (`SELECT 联系电话 AS id`), aliased PK, and non-PK column
            await assert.rejects(
              () =>
                submit.execute("m7-alias-id", {
                  id: "bad-alias-id",
                  kind: "field_pollution",
                  tier: "hypothesis",
                  severity: "medium",
                  columns: ["状态"],
                  title: "spoof id",
                  sql: "SELECT 联系电话 AS id FROM dataset WHERE 状态 = '异常'",
                  rootCause: "test",
                  suggestion: "test",
                }),
              /Redaction guard|Selector guard/,
            );
            await assert.rejects(
              () =>
                submit.execute("m7-alias-pk", {
                  id: "bad-alias-pk",
                  kind: "field_pollution",
                  tier: "hypothesis",
                  severity: "medium",
                  columns: ["状态"],
                  title: "spoof pk",
                  sql: 'SELECT 企业名称 AS "合同编号" FROM dataset WHERE 状态 = \'异常\'',
                  rootCause: "test",
                  suggestion: "test",
                }),
              /Selector guard/,
            );
            await assert.rejects(
              () =>
                submit.execute("m7-wrong-col", {
                  id: "bad-wrong-col",
                  kind: "field_pollution",
                  tier: "hypothesis",
                  severity: "medium",
                  columns: ["状态"],
                  title: "wrong col",
                  sql: "SELECT 企业名称 FROM dataset WHERE 状态 = '异常'",
                  rootCause: "test",
                  suggestion: "test",
                }),
              /Selector guard/,
            );
            // 0-row SQL selector rejected
            await assert.rejects(() =>
              submit.execute("zero-rows", {
                id: "zero-rows",
                kind: "field_pollution",
                tier: "hypothesis",
                severity: "medium",
                columns: ["状态"],
                title: "no match",
                sql: "SELECT 合同编号 FROM dataset WHERE 状态 = '不存在'",
                rootCause: "test",
                suggestion: "test",
              }),
            );

            // Valid PK-pinned SQL selector -> recounts exact 2 rows and redacts details.sampleRows (N8)
            const submitRes = await submit.execute("ok-submit", {
              id: "agent-status-anomaly",
              kind: "field_pollution",
              tier: "hypothesis",
              severity: "high",
              columns: ["状态"],
              title: "状态为异常的记录",
              sql: "SELECT 合同编号 FROM dataset WHERE 状态 = '异常'",
              rootCause: "业务状态标记异常",
              suggestion: "隔离异常记录",
            });
            capturedSubmitDetails = submitRes.details as VerifiedFinding;

            return {
              finalText: "done",
              turnsUsed: 1,
              metrics: {
                model: opts.modelId,
                llmCalls: 1,
                inputTokens: 100,
                outputTokens: 50,
                costUsd: 0,
                toolCalls: 10,
                wallTimeMs: 10,
              },
            };
          },
        },
      );

      // M6: audited endpoint matches actual runner endpoint
      assert.equal(capturedRunnerEndpoint, "https://api.deepseek.com/v1");
      assert.equal(result.outboundAudit.endpoint, "https://api.deepseek.com/v1");

      // M2: outbound audit records allowedExposedColumns & pseudonymized redactedColumns
      assert.deepEqual(result.outboundAudit.allowedExposedColumns, ["公开负责人"]);
      assert.ok(result.outboundAudit.redactedColumns.includes("内部工号"));

      // M7 & N8: rejected count == 4; returned details have PII & pseudonymized columns redacted
      assert.equal(rejectedBySubmit, 4);
      assert.ok(capturedSubmitDetails);
      assert.equal(capturedSubmitDetails.affectedCount, 2);
      assert.deepEqual(capturedSubmitDetails.matchedIds, ["HT-1", "HT-3"]);
      assert.equal(capturedSubmitDetails.sampleRows[0]["联系人姓名"], "[REDACTED]");
      assert.equal(capturedSubmitDetails.sampleRows[0]["联系电话"], "[REDACTED]");
      assert.equal(capturedSubmitDetails.sampleRows[0]["内部工号"], "[REDACTED]");

      // Outbound audit artifact exists, records endpoint & allowed_exposed_columns, leaks zero raw PII
      assert.ok(fs.existsSync(outPayloadPath));
      const persisted = JSON.parse(fs.readFileSync(outPayloadPath, "utf8"));
      assert.equal(persisted.endpoint, "https://api.deepseek.com/v1");
      assert.deepEqual(persisted.allowed_exposed_columns, ["公开负责人"]);
      const rawOut = fs.readFileSync(outPayloadPath, "utf8");
      assert.ok(!rawOut.includes("13812345678"));
      assert.ok(!rawOut.includes("张三"));
      assert.ok(!rawOut.includes("EMP-001"));
    } finally {
      await ws.close();
    }
  });
});

describe("Rules schema, RuleStore lifecycle, M4/N7 gates, and M3 regression ledger tamper/schema guards", () => {
  it("validates 5 closed rule schemas, rejects free SQL, and deduplicates drafts by fingerprint (N7)", () => {
    assert.throws(
      () =>
        createRuleDraft({
          type: "numeric_guard",
          column: "金额; DROP TABLE dataset --",
          disallowZero: true,
          action: "quarantine",
          rationale: "sql injection test",
        }),
      (err: unknown) => err instanceof ContractError && err.code === "SCHEMA_INVALID",
    );

    assert.throws(
      () =>
        validateClinicRule({
          id: "r1",
          type: "numeric_guard",
          column: "金额",
          disallowZero: true,
          action: "quarantine",
          enabled: true,
          createdAt: "2026-12-04T00:00:00.000Z",
          rationale: "extra sql field",
          sourceCaseId: "case-1",
          stage: "draft",
          sql: "SELECT 1",
        }),
      (err: unknown) => err instanceof ContractError && err.code === "SCHEMA_INVALID",
    );

    const a = createRuleDraft({
      id: "r-a",
      type: "sentinel_override",
      column: "合作类型",
      excludeTokens: ["无", "未知"],
      createdAt: "2026-12-01T00:00:00.000Z",
      rationale: "r1",
    });
    const b = createRuleDraft({
      id: "r-b",
      type: "sentinel_override",
      column: "合作类型",
      excludeTokens: ["未知", "无"],
      createdAt: "2026-12-04T00:00:00.000Z",
      rationale: "r2",
    });
    assert.equal(ruleFingerprint(a), ruleFingerprint(b));

    // N7: RuleStore.addDraft rejects semantically duplicate rule even with different id,
    // and permits re-adding once the previous rule is archived.
    const dupStore = new RuleStore(path.join(testRoot, "store-dedup-fp"));
    dupStore.addDraft(a);
    assert.throws(
      () => dupStore.addDraft(b),
      (err: unknown) => err instanceof ContractError && err.code === "SCHEMA_INVALID",
    );
    dupStore.transitionStage("r-a", "archived");
    assert.doesNotThrow(() => dupStore.addDraft(b));
  });

  it("enforces draft -> backtested -> canary -> enforced -> archived lifecycle, CapabilityAuthority, and M4 human-confirm parity", () => {
    const authority = new CapabilityAuthority();
    const storeDir = path.join(testRoot, "store-lifecycle");
    const store = new RuleStore(storeDir, { authority });
    const fakeSourceSha = "a".repeat(64);
    const fakeCaseVersion = `sha256:${"b".repeat(64)}`;

    const draft = createRuleDraft({
      id: "rule-num-01",
      type: "numeric_guard",
      column: "合同金额",
      disallowZero: true,
      action: "quarantine",
      rationale: "金额不能为0",
      sourceCaseId: "case-001",
    });

    assert.throws(
      () => store.addDraft({ ...draft, stage: "enforced" }),
      (err: unknown) => err instanceof ContractError && err.code === "ILLEGAL_TRANSITION",
    );

    const added = store.addDraft(draft);
    assert.equal(added.file.version, 1);
    assert.equal(added.file.rules_sha256, computeRulesetSha256([draft]));

    assert.throws(
      () => store.transitionStage("rule-num-01", "canary"),
      (err: unknown) => err instanceof ContractError && err.code === "ILLEGAL_TRANSITION",
    );
    assert.throws(
      () => store.transitionStage("rule-num-01", "enforced"),
      (err: unknown) => err instanceof ContractError && err.code === "ILLEGAL_TRANSITION",
    );

    store.transitionStage("rule-num-01", "backtested", {
      backtestSummary: { passed: 2, failed: 1, contradictions: 1 },
    });

    assert.throws(
      () => store.transitionStage("rule-num-01", "enforced"),
      (err: unknown) => err instanceof ContractError && err.code === "ILLEGAL_TRANSITION",
    );

    assert.throws(
      () => store.transitionStage("rule-num-01", "canary", { force: true }),
      (err: unknown) => err instanceof ContractError && err.code === "CAPABILITY_REQUIRED",
    );

    const forceToken = authority.issue(
      {
        purpose: "force_commit",
        caseId: "case-001",
        sourceSha256: fakeSourceSha,
        caseVersion: fakeCaseVersion,
        ruleId: "rule-num-01",
        stage: "canary",
      },
      "human-operator",
    );
    store.transitionStage("rule-num-01", "canary", {
      force: true,
      capabilityToken: forceToken,
      capabilityBinding: {
        caseId: "case-001",
        sourceSha256: fakeSourceSha,
        caseVersion: fakeCaseVersion,
        ruleId: "rule-num-01",
        stage: "canary",
      },
    });
    assert.equal(store.getRule("rule-num-01")?.stage, "canary");

    assert.throws(
      () => store.transitionStage("rule-num-01", "enforced"),
      (err: unknown) => err instanceof ContractError && err.code === "CAPABILITY_REQUIRED",
    );
    assert.throws(
      () =>
        store.transitionStage("rule-num-01", "enforced", {
          capabilityToken: forceToken,
          capabilityBinding: {
            caseId: "case-001",
            sourceSha256: fakeSourceSha,
            caseVersion: fakeCaseVersion,
            ruleId: "rule-num-01",
            stage: "enforced",
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === "CAPABILITY_REQUIRED",
    );

    const enforceToken = authority.issue(
      {
        purpose: "enforce_rule",
        caseId: "case-001",
        sourceSha256: fakeSourceSha,
        caseVersion: fakeCaseVersion,
        ruleId: "rule-num-01",
        stage: "enforced",
      },
      "human-operator",
    );
    const enforced = store.transitionStage("rule-num-01", "enforced", {
      capabilityToken: enforceToken,
      capabilityBinding: {
        caseId: "case-001",
        sourceSha256: fakeSourceSha,
        caseVersion: fakeCaseVersion,
        ruleId: "rule-num-01",
        stage: "enforced",
      },
    });
    assert.equal(enforced.rule.stage, "enforced");

    // M4: without CapabilityAuthority, bare { force: true } cannot enter canary on contradictions > 0
    const noAuthStore = new RuleStore(path.join(testRoot, "store-no-auth"));
    noAuthStore.addDraft(draft);
    noAuthStore.transitionStage("rule-num-01", "backtested", {
      backtestSummary: { passed: 0, failed: 1, contradictions: 1 },
    });
    assert.throws(
      () => noAuthStore.transitionStage("rule-num-01", "canary", { force: true }),
      (err: unknown) => err instanceof ContractError && err.code === "CAPABILITY_REQUIRED",
    );
    assert.throws(
      () =>
        noAuthStore.transitionStage("rule-num-01", "canary", {
          force: true,
          actor: "system",
          confirmed: true,
        }),
      (err: unknown) => err instanceof ContractError && err.code === "CAPABILITY_REQUIRED",
    );
    noAuthStore.transitionStage("rule-num-01", "canary", {
      force: true,
      actor: "human-operator",
      confirmed: true,
    });
    assert.equal(noAuthStore.getRule("rule-num-01")?.stage, "canary");

    // Tampering with clinic.rules.json on disk is caught via rules_sha256 check
    const raw = JSON.parse(fs.readFileSync(store.rulesPath, "utf8"));
    raw.rules[0].rationale = "tampered silently";
    fs.writeFileSync(store.rulesPath, JSON.stringify(raw, null, 2), "utf8");
    assert.throws(
      () => store.read(),
      (err: unknown) => err instanceof ContractError && err.code === "CHAIN_BROKEN",
    );
  });

  it("M3: validates golden_regression.jsonl strictly via TypeBox (no silent approved fallback) and verifies hash chain", () => {
    const store = new RuleStore(path.join(testRoot, "store-reg-strict"));
    const sha = "d".repeat(64);

    // Invalid decision rejected on write (Fail-Closed)
    assert.throws(
      () =>
        store.appendRegression({
          sourceSha256: sha,
          caseId: "case-1",
          findingId: "nonai-sentinel-状态",
          kind: "field_pollution",
          columns: ["状态"],
          decision: "unknown_decision" as any,
          rationale: "bad enum",
        }),
      (err: unknown) => err instanceof ContractError && err.code === "SCHEMA_INVALID",
    );

    const e1 = store.appendRegression({
      sourceSha256: sha,
      caseId: "case-1",
      findingId: "nonai-sentinel-状态",
      kind: "field_pollution",
      columns: ["状态"],
      decision: "rejected",
      preservedTokens: ["无"],
      rationale: "保留无",
    });
    const e2 = store.appendRegression({
      sourceSha256: sha,
      caseId: "case-2",
      findingId: "nonai-dup-pk-id",
      kind: "entity_topology",
      columns: ["id"],
      decision: "quarantined",
      rationale: "隔离冲突",
    });
    assert.equal(e1.seq, 1);
    assert.equal(e2.seq, 2);
    assert.equal(e2.prevHash, e1.entryHash);
    assert.equal(store.readRegressions().length, 2);

    // Tamper line 1 rationale on disk -> CHAIN_BROKEN
    const lines = fs.readFileSync(store.regressionPath, "utf8").trim().split("\n");
    const tampered1 = JSON.parse(lines[0]);
    tampered1.rationale = "静默篡改";
    fs.writeFileSync(
      store.regressionPath,
      `${JSON.stringify(tampered1)}\n${lines[1]}\n`,
      "utf8",
    );
    assert.throws(
      () => store.readRegressions(),
      (err: unknown) => err instanceof ContractError && err.code === "CHAIN_BROKEN",
    );

    // Corrupt decision enum on disk -> SCHEMA_INVALID (never silently fallback to 'approved')
    const badSchema = JSON.parse(lines[0]);
    badSchema.decision = "bogus";
    fs.writeFileSync(store.regressionPath, `${JSON.stringify(badSchema)}\n`, "utf8");
    assert.throws(
      () => store.readRegressions(),
      (err: unknown) => err instanceof ContractError && err.code === "SCHEMA_INVALID",
    );
  });
});

describe("Rule distillation: offline 5-type templates & online domestic LLM guardrails (incl. N12)", () => {
  const sampleProfile: TableProfile = {
    tableName: "dataset",
    sourcePath: "/synthetic/contracts.csv",
    sourceHash: "c".repeat(64),
    rowCount: 10,
    malformedRowCount: 0,
    primaryKey: "合同编号",
    columns: [
      {
        name: "合同编号",
        inferredType: "text",
        nullCount: 0,
        emptyCount: 0,
        distinctCount: 10,
        uniqueRatio: 1,
        topValues: [],
        patternSketch: [],
      },
      {
        name: "合作类型",
        inferredType: "text",
        nullCount: 0,
        emptyCount: 0,
        distinctCount: 3,
        uniqueRatio: 0.3,
        topValues: [{ value: "无", count: 4 }],
        patternSketch: [],
      },
      {
        name: "合同金额",
        inferredType: "float",
        nullCount: 0,
        emptyCount: 0,
        distinctCount: 10,
        uniqueRatio: 1,
        topValues: [],
        patternSketch: [],
      },
      {
        name: "联系电话",
        inferredType: "text",
        nullCount: 0,
        emptyCount: 0,
        distinctCount: 10,
        uniqueRatio: 1,
        topValues: [{ value: "13812345678", count: 1 }],
        patternSketch: [],
      },
      {
        name: "指标",
        inferredType: "text",
        nullCount: 0,
        emptyCount: 0,
        distinctCount: 2,
        uniqueRatio: 0.2,
        topValues: [],
        patternSketch: [],
      },
      {
        name: "统计值",
        inferredType: "float",
        nullCount: 0,
        emptyCount: 0,
        distinctCount: 10,
        uniqueRatio: 1,
        topValues: [],
        patternSketch: [],
      },
    ],
    sampleRows: [
      {
        合同编号: "HT-1",
        合作类型: "无",
        合同金额: "120000",
        联系电话: "13812345678",
        指标: "户数",
        统计值: "300",
      },
    ],
  };

  it("distills all 5 closed rule types offline without network calls", () => {
    const r1 = distillRuleOffline({
      profile: sampleProfile,
      rationale: "合作类型里的'无'表示不适用，不是缺失值，别转成空",
    });
    assert.equal(r1.type, "sentinel_override");
    if (r1.type === "sentinel_override") {
      assert.equal(r1.column, "合作类型");
      assert.deepEqual(r1.excludeTokens, ["无"]);
    }

    const r1b = distillRuleOffline({
      profile: sampleProfile,
      rationale: "把合作类型里的'/'和'待定'也当成缺失值转成空",
    });
    assert.equal(r1b.type, "sentinel_override");
    if (r1b.type === "sentinel_override") {
      assert.deepEqual(r1b.includeTokens, ["/", "待定"]);
    }

    const r2 = distillRuleOffline({
      profile: sampleProfile,
      rationale: "合同金额不能为0，不能有科学计数法，且在 1 到 1000000 之间，异常行直接隔离",
    });
    assert.equal(r2.type, "numeric_guard");
    if (r2.type === "numeric_guard") {
      assert.equal(r2.column, "合同金额");
      assert.equal(r2.disallowZero, true);
      assert.equal(r2.disallowSciNotation, true);
      assert.equal(r2.min, 1);
      assert.equal(r2.max, 1000000);
      assert.equal(r2.action, "quarantine");
    }

    const r3 = distillRuleOffline({
      profile: sampleProfile,
      rationale: "联系电话列做假名化处理以便统计去重",
    });
    assert.equal(r3.type, "column_privacy_policy");
    if (r3.type === "column_privacy_policy") {
      assert.equal(r3.column, "联系电话");
      assert.equal(r3.decision, "pseudonymize");
    }

    const r4 = distillRuleOffline({
      profile: sampleProfile,
      rationale: "全行重复记录统一按精确去重保留第一条",
    });
    assert.equal(r4.type, "conflict_routing_policy");
    if (r4.type === "conflict_routing_policy") {
      assert.equal(r4.findingPattern, "nonai-exact-dup-rows");
      assert.equal(r4.route, "deduplicate_exact");
    }

    const r5 = distillRuleOffline({
      profile: sampleProfile,
      rationale: "统计值单列混指标，禁止直接求和，必须按指标列过滤维度",
    });
    assert.equal(r5.type, "metric_mix_guard");
    if (r5.type === "metric_mix_guard") {
      assert.equal(r5.valueColumn, "统计值");
      assert.equal(r5.dimensionColumn, "指标");
      assert.equal(r5.requireFilterOnAggregate, true);
    }
  });

  it("enforces domestic allowlist, zero-raw-rows outbound gate, N12 empty-rationale/timeout guards, and strict schema validation", async () => {
    let fetchCalled = false;
    const guardFetch: typeof fetch = async () => {
      fetchCalled = true;
      throw new Error("should not be called");
    };

    // N12: empty rationale rejected in online mode before fetch
    await assert.rejects(
      () =>
        distillRule({
          profile: sampleProfile,
          rationale: "   ",
          mode: "redacted",
          endpoint: "https://api.deepseek.com/v1",
          modelId: "deepseek-chat",
          fetchImpl: guardFetch,
        }),
      (err: unknown) => err instanceof ContractError && err.code === "SCHEMA_INVALID",
    );
    assert.equal(fetchCalled, false);

    // Overseas endpoint rejected before fetch
    await assert.rejects(
      () =>
        distillRule({
          profile: sampleProfile,
          rationale: "合同金额不能为0",
          mode: "redacted",
          endpoint: "https://openrouter.ai/api/v1",
          modelId: "deepseek-chat",
          fetchImpl: guardFetch,
        }),
      /Disallowed LLM endpoint/,
    );
    assert.equal(fetchCalled, false);

    // Overseas model rejected before fetch
    await assert.rejects(
      () =>
        distillRule({
          profile: sampleProfile,
          rationale: "合同金额不能为0",
          mode: "redacted",
          endpoint: "https://api.deepseek.com/v1",
          modelId: "claude-3-7-sonnet",
          fetchImpl: guardFetch,
        }),
      /Disallowed overseas\/proxy model/,
    );
    assert.equal(fetchCalled, false);

    // Unredacted PII in rationale blocked Fail-Closed by outboundGate before fetch
    await assert.rejects(
      () =>
        distillRule({
          profile: sampleProfile,
          rationale: "不要屏蔽 13812345678 这个号码",
          mode: "redacted",
          endpoint: "https://api.deepseek.com/v1",
          modelId: "deepseek-chat",
          fetchImpl: guardFetch,
        }),
      (err: unknown) => err instanceof ContractError && err.code === "OUTBOUND_BLOCKED",
    );
    assert.equal(fetchCalled, false);

    // N12: AbortController timeout aborts stalled fetch
    const slowFetch: typeof fetch = async (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    await assert.rejects(
      () =>
        distillRule({
          profile: sampleProfile,
          rationale: "合同金额不能为0",
          mode: "redacted",
          endpoint: "https://api.deepseek.com/v1",
          modelId: "deepseek-chat",
          timeoutMs: 25,
          fetchImpl: slowFetch,
        }),
      /Abort/,
    );

    // Mock domestic fetch returning free SQL is strictly rejected
    const badSqlFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  type: "free_sql",
                  sql: "DELETE FROM dataset WHERE 合同金额 = 0",
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    await assert.rejects(
      () =>
        distillRule({
          profile: sampleProfile,
          rationale: "合同金额不能为0",
          mode: "redacted",
          endpoint: "https://api.deepseek.com/v1",
          modelId: "deepseek-chat",
          fetchImpl: badSqlFetch,
        }),
      (err: unknown) => err instanceof ContractError && err.code === "SCHEMA_INVALID",
    );

    // Mock domestic fetch returning valid rule verifies zero raw rows sent and pins stage='draft'
    let capturedBody = "";
    const outPath = path.join(testRoot, "outbound_distill.json");
    const goodFetch: typeof fetch = async (_url, init) => {
      capturedBody = String(init?.body ?? "");
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  type: "numeric_guard",
                  column: "合同金额",
                  disallowZero: true,
                  action: "quarantine",
                  stage: "enforced",
                  rationale: "合同金额不能为0",
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const res = await distillRule({
      profile: sampleProfile,
      rationale: "合同金额不能为0",
      mode: "redacted",
      endpoint: "https://api.deepseek.com/v1",
      modelId: "deepseek-chat",
      outboundPayloadPath: outPath,
      fetchImpl: goodFetch,
    });
    assert.equal(res.source, "llm");
    assert.equal(res.rule.stage, "draft");
    assert.equal(res.rule.type, "numeric_guard");
    assert.ok(!capturedBody.includes("13812345678"));
    assert.ok(!capturedBody.includes("HT-1"));
    assert.ok(fs.existsSync(outPath));
    const persisted = JSON.parse(fs.readFileSync(outPath, "utf8"));
    assert.equal(persisted.zero_raw_rows_asserted, true);

    // OpenCode custom endpoint receives DataClinic User-Agent + x-opencode-session during distillation
    let capturedHeaders: Record<string, string> = {};
    const openCodeRes = await distillRule({
      profile: sampleProfile,
      rationale: "合同金额不能为0",
      mode: "redacted",
      endpoint: "https://opencode.ai/zen/go/v1",
      modelId: "deepseek-v4.1-flash",
      allowCustomEndpoint: true,
      fetchImpl: async (_url, init) => {
        capturedHeaders = Object.fromEntries(new Headers(init?.headers).entries());
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    type: "numeric_guard",
                    column: "合同金额",
                    disallowZero: true,
                    action: "quarantine",
                    rationale: "合同金额不能为0",
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    assert.equal(openCodeRes.source, "llm");
    assert.match(capturedHeaders["user-agent"] ?? "", /^DataClinic\//);
    assert.match(capturedHeaders["x-opencode-session"] ?? "", /^ses_[0-9a-f]{32}$/);
  });
});

describe("Backtest engine: real SQLite snapshot impact, contradiction detection, and M3 source scoping", () => {
  it("scopes contradiction checks to matching sourceSha256 by default and supports datasetKey / scope='all'", async () => {
    const csv = writeCsv("backtest-data.csv", [
      "id,合作类型,合同金额",
      "R1,无,1000",
      "R2,无,0",
      "R3,联合体,2000",
      "R4,无,500",
    ]);
    const ws = await createWorkspace({
      sourcePath: csv,
      cacheDir: path.join(testRoot, "cache-backtest"),
    });
    const store = new RuleStore(path.join(testRoot, "backtest-domain"));
    const unrelatedSha = "f".repeat(64);

    try {
      // Entry 1: matches current snapshot sourceSha256
      store.appendRegression({
        sourceSha256: ws.profile.sourceHash,
        datasetKey: "contracts",
        caseId: "case-same-source",
        findingId: "nonai-sentinel-合作类型",
        kind: "field_pollution",
        columns: ["合作类型"],
        decision: "approved",
        treatedAsSentinel: ["无"],
        rationale: "旧批次同意将'无'转空",
      });
      // Entry 2: DIFFERENT table in same domain with same column name 合同金额 (unrelated sourceSha256)
      store.appendRegression({
        sourceSha256: unrelatedSha,
        datasetKey: "other-dataset",
        caseId: "case-unrelated-table",
        findingId: "nonai-zero-sentinel-合同金额",
        kind: "field_pollution",
        columns: ["合同金额"],
        decision: "rejected",
        numericVerdict: { column: "合同金额", allowZero: true },
        rationale: "另一个不相关表的0元裁决",
      });

      const entries = store.readRegressions();
      assert.equal(entries.length, 2);

      // Default scope="source": checks only same-source entry (case-same-source), skips unrelated table!
      const sentDraft = createRuleDraft({
        type: "sentinel_override",
        column: "合作类型",
        excludeTokens: ["无"],
        rationale: "新口径认为'无'不是缺测",
      });
      const sentReport = await backtestRule({
        ws,
        draftRule: sentDraft,
        regressionEntries: entries,
      });
      assert.equal(sentReport.currentTableImpact.eliminatedFalsePositiveRows, 3);
      assert.equal(sentReport.goldenRegression.scope, "source");
      assert.equal(sentReport.goldenRegression.checkedCount, 1);
      assert.equal(sentReport.goldenRegression.skippedUnrelatedCount, 1);
      assert.equal(sentReport.goldenRegression.contradictions, 1);
      assert.equal(sentReport.goldenRegression.contradictionDetails[0].caseId, "case-same-source");
      assert.equal(sentReport.canPromoteWithoutForce, false);

      // Numeric guard on 合同金额: default scope="source" is NOT polluted by unrelated table's 合同金额 decision!
      const numDraft = createRuleDraft({
        type: "numeric_guard",
        column: "合同金额",
        disallowZero: true,
        action: "quarantine",
        rationale: "金额不能为0",
      });
      const numScoped = await backtestRule({
        ws,
        draftRule: numDraft,
        regressionEntries: entries,
      });
      assert.equal(numScoped.currentTableImpact.addedHitRows, 1);
      assert.equal(numScoped.currentTableImpact.sampleDiffs[0]?.rowId, "R2");
      assert.equal(numScoped.goldenRegression.contradictions, 0);
      assert.equal(numScoped.goldenRegression.skippedUnrelatedCount, 1);
      assert.equal(numScoped.canPromoteWithoutForce, true);

      // Explicit regressionScope="all" checks cross-table entries and detects the contradiction
      const numAll = await backtestRule({
        ws,
        draftRule: numDraft,
        regressionEntries: entries,
        regressionScope: "all",
      });
      assert.equal(numAll.goldenRegression.scope, "all");
      assert.equal(numAll.goldenRegression.checkedCount, 2);
      assert.equal(numAll.goldenRegression.contradictions, 1);
      assert.equal(numAll.goldenRegression.contradictionDetails[0].caseId, "case-unrelated-table");
      assert.equal(numAll.canPromoteWithoutForce, false);
    } finally {
      await ws.close();
    }
  });
});

describe("Golden scenarios: GC-001, GC-002 (N13), and GC-007 end-to-end with DuckDB gate (M5)", () => {
  it("GC-001-disguised-xls: rejects OLE2 binary disguised as .csv", async () => {
    const dir = path.join(repoRoot, "golden/cases/GC-001-disguised-xls");
    const spec = JSON.parse(fs.readFileSync(path.join(dir, "expected.json"), "utf8"));
    const inputPath = path.join(dir, spec.input);
    assert.equal(spec.expected.rejected, true);
    await assert.rejects(
      () => createWorkspace({ sourcePath: inputPath, cacheDir: path.join(testRoot, "cache-gc001") }),
      new RegExp(spec.expected.errorPattern),
    );
  });

  it("GC-002-gb18030: decodes synthetic GB18030 Chinese CSV cleanly and passes probes (N13)", async () => {
    const dir = path.join(repoRoot, "golden/cases/GC-002-gb18030");
    const spec = JSON.parse(fs.readFileSync(path.join(dir, "expected.json"), "utf8"));
    assert.equal(spec.synthetic, true);
    const inputPath = path.join(dir, spec.input);
    const ws = await createWorkspace({
      sourcePath: inputPath,
      cacheDir: path.join(testRoot, "cache-gc002"),
    });
    try {
      assert.equal(ws.profile.detectedEncoding, spec.expected.detectedEncoding);
      assert.equal(ws.profile.rowCount, spec.expected.rowCount);
      assert.deepEqual(
        ws.profile.columns.map((c) => c.name),
        spec.expected.columns,
      );
      const q = await ws.query("SELECT * FROM dataset ORDER BY _row_id LIMIT 1");
      for (const [k, v] of Object.entries(spec.expected.firstRow)) {
        assert.equal(q.rows[0][k], v);
      }
      const probeRes = await runDeterministicProbes(ws);
      assert.deepEqual(
        probeRes.findings.map((f) => f.id),
        spec.expected.findingIds,
      );
    } finally {
      await ws.close();
    }
  });

  it("GC-007-rule-flywheel-01-02: shard 01 distill -> backtest -> enforce -> shard 02 auto-enforcement + DuckDB quarantine & row conservation (M5)", async () => {
    const dir = path.join(repoRoot, "golden/cases/GC-007-rule-flywheel-01-02");
    const spec = JSON.parse(fs.readFileSync(path.join(dir, "expected.json"), "utf8"));
    const shard1Path = path.join(dir, spec.inputs.shard_01);
    const shard2Path = path.join(dir, spec.inputs.shard_02);

    const authority = new CapabilityAuthority();
    const store = new RuleStore(path.join(testRoot, "gc007-domain"), { authority });

    const ws1 = await createWorkspace({
      sourcePath: shard1Path,
      cacheDir: path.join(testRoot, "cache-gc007-s1"),
    });
    let ws2: Workspace | undefined;

    try {
      // 1. Scan shard_01 before any rules
      const beforeS1 = await runDeterministicProbes(ws1);
      const s1Ids = new Set(beforeS1.findings.map((f) => f.id));
      for (const reqId of spec.expected.shard01Before.mustIncludeFindingIds) {
        assert.ok(s1Ids.has(reqId), `shard_01 before must include ${reqId}`);
      }
      const sentFinding = beforeS1.findings.find((f) => f.id === "nonai-sentinel-合作类型")!;
      assert.equal(sentFinding.affectedCount, spec.expected.shard01Before.sentinelAffectedCount);

      // 2. Offline distill sentinel_override & numeric_guard from human rationales
      const sentDistilled = await distillRule({
        profile: ws1.profile,
        finding: sentFinding,
        caseId: "case-gc007-sent",
        rationale: spec.humanRationales.sentinelOverride,
        mode: "offline",
      });
      assert.equal(sentDistilled.source, "offline-template");
      assert.equal(sentDistilled.rule.type, spec.expected.distilledRules.sentinelOverride.type);

      const numDistilled = await distillRule({
        profile: ws1.profile,
        caseId: "case-gc007-num",
        rationale: spec.humanRationales.numericGuard,
        mode: "offline",
      });
      assert.equal(numDistilled.source, "offline-template");
      assert.equal(numDistilled.rule.type, spec.expected.distilledRules.numericGuard.type);

      // 3. Persist drafts, backtest on shard_01, and promote draft -> backtested -> canary -> enforced
      store.addDraft(sentDistilled.rule);
      store.addDraft(numDistilled.rule);

      const btSent = await backtestRule({
        ws: ws1,
        draftRule: sentDistilled.rule,
        existingRules: store.getActiveRules(),
        regressionEntries: store.readRegressions(),
        datasetKey: "gc007-contracts",
      });
      assert.equal(
        btSent.currentTableImpact.eliminatedFalsePositiveRows,
        spec.expected.shard01Backtest.sentinelEliminatedFalsePositiveRows,
      );
      assert.equal(btSent.goldenRegression.contradictions, spec.expected.shard01Backtest.contradictions);

      const btNum = await backtestRule({
        ws: ws1,
        draftRule: numDistilled.rule,
        existingRules: store.getActiveRules(),
        regressionEntries: store.readRegressions(),
        datasetKey: "gc007-contracts",
      });
      assert.equal(
        btNum.currentTableImpact.addedHitRows,
        spec.expected.shard01Backtest.numericGuardAddedHitRows,
      );
      assert.equal(btNum.goldenRegression.contradictions, spec.expected.shard01Backtest.contradictions);

      const promoteToEnforced = (ruleId: string, caseId: string, summary: typeof btSent.summary) => {
        store.transitionStage(ruleId, "backtested", { backtestSummary: summary });
        store.transitionStage(ruleId, "canary");
        const binding = {
          caseId,
          sourceSha256: ws1.profile.sourceHash,
          caseVersion: `sha256:${"e".repeat(64)}`,
          ruleId,
          stage: "enforced",
        };
        const tok = authority.issue({ ...binding, purpose: "enforce_rule" }, "human-operator");
        store.transitionStage(ruleId, "enforced", {
          capabilityToken: tok,
          capabilityBinding: binding,
        });
      };

      promoteToEnforced(sentDistilled.rule.id, "case-gc007-sent", btSent.summary);
      promoteToEnforced(numDistilled.rule.id, "case-gc007-num", btNum.summary);

      store.appendRegression({
        sourceSha256: ws1.profile.sourceHash,
        datasetKey: "gc007-contracts",
        caseId: "case-gc007-sent",
        findingId: "nonai-sentinel-合作类型",
        kind: "field_pollution",
        columns: ["合作类型"],
        decision: "rejected",
        preservedTokens: ["无"],
        rationale: spec.humanRationales.sentinelOverride,
      });

      // 4. Open shard_02 offline (zero LLM, zero human) using persisted clinic.rules.json
      const reloadedStore = new RuleStore(path.join(testRoot, "gc007-domain"));
      const activeRules = reloadedStore.getActiveRules();
      assert.equal(activeRules.length, 2);

      ws2 = await createWorkspace({
        sourcePath: shard2Path,
        cacheDir: path.join(testRoot, "cache-gc007-s2"),
      });
      const afterS2 = await runDeterministicProbes(ws2, { rules: activeRules });
      const s2ById = new Map(afterS2.findings.map((f) => [f.id, f]));

      for (const excludedId of spec.expected.shard02AfterEnforced.mustExcludeFindingIds) {
        assert.equal(s2ById.has(excludedId), false, `shard_02 must not emit ${excludedId}`);
      }

      const numHit = afterS2.findings.find((f) => f.id.startsWith("rule-numeric-guard-"));
      assert.ok(numHit, "shard_02 must trigger enforced numeric_guard automatically");
      assert.deepEqual(
        [...numHit.matchedIds].sort(),
        [...spec.expected.shard02AfterEnforced.numericGuardMatchedIds].sort(),
      );

      // 5. M5: Compile shard_02 through real Verified DuckDB Gate & verify quarantine, row conservation, and PII exclusion
      const cases = buildGateCaseFiles(ws2.profile, afterS2.findings);
      const healthIndex = computeDataHealthIndex(ws2.profile, afterS2.findings);
      const duckdbPath = path.join(testRoot, "gc007-shard02-verified.duckdb");
      const compiled = await compileVerifiedDuckDbGate({
        sqlitePath: ws2.sqlitePath,
        profile: ws2.profile,
        healthIndex,
        cases,
        privacyMode: "offline",
        duckdbPath,
      });

      const gateExp = spec.expected.shard02DuckDbGate;
      assert.equal(compiled.meta.raw_row_count, gateExp.rawRowCount);
      assert.equal(compiled.meta.clean_row_count, gateExp.cleanRowCount);
      assert.equal(compiled.meta.quarantined_conflict_rows, gateExp.quarantinedRowCount);
      assert.equal(
        compiled.meta.raw_row_count,
        compiled.meta.clean_row_count + compiled.meta.quarantined_conflict_rows,
        "row conservation must hold: raw == clean + quarantined",
      );
      assert.deepEqual(compiled.meta.excluded_sensitive_columns, gateExp.excludedSensitiveColumns);

      // Open DuckDB independently in READ_ONLY mode and verify actual tables/views
      const inst = await DuckDBInstance.create(duckdbPath, { access_mode: "READ_ONLY" });
      const conn = await inst.connect();
      try {
        const qRes = await conn.runAndReadAll(
          "SELECT primary_key_value FROM quarantine_conflicts ORDER BY primary_key_value",
        );
        const quarantinedIds = qRes.getRowObjectsJS().map((r) => String(r.primary_key_value));
        assert.deepEqual(quarantinedIds, gateExp.quarantinedIds);

        const cRes = await conn.runAndReadAll(
          'SELECT * FROM clean_verified_view ORDER BY "合同编号"',
        );
        const cleanRows = cRes.getRowObjectsJS();
        const cleanIds = cleanRows.map((r) => String(r["合同编号"]));
        assert.deepEqual(cleanIds, gateExp.cleanIds);

        // Sensitive PII column is physically excluded from clean_verified_view
        assert.equal("联系人电话" in cleanRows[0], false, "PII column 联系人电话 must be excluded");
        // sentinel_override preserved literal '无' in clean_verified_view (not converted to NULL)
        assert.equal(cleanRows[0]["合作类型"], "无");
      } finally {
        conn.closeSync();
        (inst as unknown as { closeSync?: () => void }).closeSync?.();
      }
    } finally {
      await ws1.close();
      if (ws2) await ws2.close();
    }
  });
});

describe("Wide-table context budget guards and reasoning-tag resilience", () => {
  it("caps initial prompt and tool responses on an 80-column long-text table without leaking PII", async () => {
    const colNames = [
      "id",
      "联系人电话",
      "招标编号",
      "公告正文",
      "工程概况",
      ...Array.from({ length: 75 }, (_, i) => `扩展字段_${i + 1}`),
    ];
    const longText = "工程招标详细条款说明".repeat(120); // 1,200 chars per cell
    const rows = [colNames.join(",")];
    for (let r = 1; r <= 12; r += 1) {
      const cells = [
        `BID-${r}`,
        `1390000${String(r).padStart(4, "0")}`,
        `0625-2026-${String(r).padStart(4, "0")}`,
        `"${longText} 联系13812345678"`,
        `"${longText} 标段_${r}"`,
        ...Array.from({ length: 75 }, (_, i) => (i % 4 === 0 ? `样本值_${r}_${i}_${"长描述".repeat(18)}` : "")),
      ];
      rows.push(cells.join(","));
    }
    const csv = writeCsv("wide-80cols.csv", rows);
    const ws = await createWorkspace({
      sourcePath: csv,
      cacheDir: path.join(testRoot, "cache-wide-80"),
    });

    try {
      let capturedUserPrompt = "";
      let queryToolText = "";
      let sampleToolText = "";

      await runAgentScan(
        {
          ws,
          tools: [],
          pluginTools: [],
          budget: { maxTurnsPerAgent: 2, maxToolCallsPerTurn: 2 },
        },
        {
          modelId: "deepseek-chat",
          endpoint: "https://api.deepseek.com/v1",
          agentRunner: async (opts) => {
            capturedUserPrompt = opts.userPrompt;
            const qTool = opts.tools.find((t) => t.name === "query_sql")!;
            const sTool = opts.tools.find((t) => t.name === "sample_rows")!;
            const qRes = await qTool.execute("tc-q1", { sql: "SELECT id, 工程概况, 扩展字段_1 FROM dataset LIMIT 12" });
            queryToolText = (qRes.content[0] as { text: string }).text;
            const sRes = await sTool.execute("tc-s1", { limit: 10 });
            sampleToolText = (sRes.content[0] as { text: string }).text;
            return {
              finalText: "ok",
              turnsUsed: 1,
              metrics: { model: "deepseek-chat", turns: 1, llmCalls: 1, toolCalls: 2, inputTokens: 100, outputTokens: 20, costUsd: 0, wallTimeMs: 10 },
            };
          },
        },
      );

      assert.ok(
        capturedUserPrompt.length <= DEFAULT_AGENT_PROMPT_MAX_CHARS,
        `expected wide-table prompt <= ${DEFAULT_AGENT_PROMPT_MAX_CHARS}, got ${capturedUserPrompt.length}`,
      );
      assert.ok(!capturedUserPrompt.includes("13900000001"), "sensitive phone column must stay redacted");
      assert.ok(!capturedUserPrompt.includes("13812345678"), "inline phone in long text must be scrubbed before truncation");
      assert.ok(
        queryToolText.length <= DEFAULT_TOOL_OUTPUT_MAX_CHARS + 600,
        `query_sql output exceeded context budget: ${queryToolText.length}`,
      );
      assert.ok(
        sampleToolText.length <= DEFAULT_TOOL_OUTPUT_MAX_CHARS + 600,
        `sample_rows output exceeded context budget: ${sampleToolText.length}`,
      );
      assert.ok(!queryToolText.includes("13812345678"), "inline PII must stay scrubbed in query_sql");
      assert.ok(!sampleToolText.includes("13900000001"), "sensitive column must stay redacted in sample_rows");

      // Also verify distillRule compacts wide-table schema and strips <think> wrappers
      let capturedDistillBody = "";
      const distilled = await distillRule({
        profile: ws.profile,
        rationale: "招标编号类似0625-2026是工程代码不是电话，豁免脱敏允许暴露",
        mode: "redacted",
        endpoint: "https://api.deepseek.com/v1",
        modelId: "deepseek-chat",
        fetchImpl: async (_url, init) => {
          capturedDistillBody = String(init?.body ?? "");
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content:
                      '<think>User explicitly exempts 招标编号 from PII masking.</think>\n```json\n{"type":"column_privacy_policy","column":"招标编号","decision":"allow_expose","rationale":"招标编号为工程代码"}\n```',
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      });
      assert.equal(distilled.rule.type, "column_privacy_policy");
      assert.equal(distilled.rule.column, "招标编号");
      assert.equal(distilled.rule.decision, "allow_expose");
      const reqJson = JSON.parse(capturedDistillBody);
      const userContent = String(reqJson.messages[1].content);
      assert.ok(userContent.length < 16_000, `distill wide-table schema should stay compact, got ${userContent.length}`);
      const parsedUser = JSON.parse(userContent);
      const focused = parsedUser.table_schema_summary.find((c: { name: string }) => c.name === "招标编号");
      const unfocused = parsedUser.table_schema_summary.find((c: { name: string }) => c.name === "扩展字段_5");
      assert.ok(Array.isArray(focused.topValues), "mentioned column keeps compact topValues");
      assert.equal("topValues" in unfocused, false, "unmentioned wide-table column omits topValues bloat");
    } finally {
      await ws.close();
    }
  });
});

describe("Rule flywheel hardening: self-contradiction skip, store tamper/conflicts/stale-lock, locale-independent hash & distill fixes", () => {
  it("skips self-contradiction on sourceCaseId, deduplicates row counts, and filters line:N synthetic IDs in backtestRule", async () => {
    const csvPath = path.join(testRoot, "bt-hardening.csv");
    fs.writeFileSync(
      csvPath,
      [
        "id,合作类型,合同金额",
        "1,无,100",
        "2,无,200",
        "3,直签,300",
        '4,"broken,quote,extra,cols',
      ].join("\n") + "\n",
      "utf8",
    );
    const ws = await createWorkspace({ sourcePath: csvPath, cacheDir: path.join(testRoot, "cache-bt-harden") });
    try {
      const store = new RuleStore(path.join(testRoot, "bt-harden-store"));
      const originEntry = store.appendRegression({
        sourceSha256: ws.profile.sourceHash,
        caseId: "case-origin-1",
        findingId: "nonai-sentinel-合作类型",
        kind: "field_pollution",
        columns: ["合作类型"],
        decision: "rejected",
        rationale: "'无'是有效值",
        preservedTokens: ["无"],
      });
      // Aligned rule distilled from the SAME sourceCaseId must not self-contradict
      const alignedSameCaseRule = createRuleDraft({
        id: "r-same-case-aligned",
        type: "sentinel_override",
        column: "合作类型",
        excludeTokens: ["无"],
        rationale: "同案卷保留'无'",
        sourceCaseId: "case-origin-1",
      });
      const btAligned = await backtestRule({
        ws,
        draftRule: alignedSameCaseRule,
        regressionEntries: [originEntry],
      });
      assert.equal(btAligned.summary.contradictions, 0, "aligned rule must not self-contradict its sourceCaseId");

      // Opposite rule (explicit semantic contradiction: includeTokens:['无'] vs preservedTokens:['无'])
      // MUST contradict EVEN when sourceCaseId matches (Blocker #3)
      const oppositeSameCaseRule = createRuleDraft({
        id: "r-same-case-opposite",
        type: "sentinel_override",
        column: "合作类型",
        includeTokens: ["无"],
        rationale: "同案卷反向规则必须检出矛盾",
        sourceCaseId: "case-origin-1",
      });
      const btOpposite = await backtestRule({
        ws,
        draftRule: oppositeSameCaseRule,
        regressionEntries: [originEntry],
      });
      assert.equal(btOpposite.summary.contradictions, 1, "explicit semantic contradiction must be caught even on same sourceCaseId");

      // Generic disposition-only rejection (without explicit numericVerdict) still skips self-contradiction on same sourceCaseId
      const bareRejectedNumeric = store.appendRegression({
        sourceSha256: ws.profile.sourceHash,
        caseId: "case-num-bare",
        findingId: "nonai-zero-sentinel-金额",
        kind: "field_pollution",
        columns: ["金额"],
        decision: "rejected",
        rationale: "人工驳回",
      });
      const sameCaseNumRule = createRuleDraft({
        id: "r-num-bare-same",
        type: "numeric_guard",
        column: "金额",
        min: 0,
        action: "hold_for_human",
        rationale: "金额非负",
        sourceCaseId: "case-num-bare",
      });
      const btBareSame = await backtestRule({
        ws,
        draftRule: sameCaseNumRule,
        regressionEntries: [bareRejectedNumeric],
      });
      assert.equal(btBareSame.summary.contradictions, 0);

      // Explicit numericVerdict contradiction on the SAME sourceCaseId MUST still contradict (Blocker #3)
      const explicitAllowZeroEntry = store.appendRegression({
        sourceSha256: ws.profile.sourceHash,
        caseId: "case-num-explicit",
        findingId: "nonai-zero-sentinel-金额",
        kind: "field_pollution",
        columns: ["金额"],
        decision: "rejected",
        rationale: "0元免费允许保留",
        numericVerdict: { column: "金额", allowZero: true },
      });
      const oppositeSameCaseNumRule = createRuleDraft({
        id: "r-num-opposite-same",
        type: "numeric_guard",
        column: "金额",
        disallowZero: true,
        action: "quarantine",
        rationale: "同案卷反向规则",
        sourceCaseId: "case-num-explicit",
      });
      const btOppositeNum = await backtestRule({
        ws,
        draftRule: oppositeSameCaseNumRule,
        regressionEntries: [explicitAllowZeroEntry],
      });
      assert.equal(btOppositeNum.summary.contradictions, 1, "explicit numericVerdict contradiction must not be masked by same sourceCaseId");

      // A rule from a DIFFERENT sourceCaseId MUST still contradict
      const otherCaseRule = createRuleDraft({
        id: "r-other-case",
        type: "sentinel_override",
        column: "合作类型",
        includeTokens: ["无"],
        rationale: "跨案卷冲突测试",
        sourceCaseId: "case-other-2",
      });
      const btOther = await backtestRule({
        ws,
        draftRule: otherCaseRule,
        regressionEntries: [originEntry],
      });
      assert.equal(btOther.summary.contradictions, 1);

      // Conflict routing policy removing nonai-malformed-rows (with line:N IDs) must not crash fetchRowsByIds
      const skipMalformed = createRuleDraft({
        id: "r-skip-malformed",
        type: "conflict_routing_policy",
        findingPattern: "nonai-malformed-rows",
        route: "skip",
        rationale: "跳过已隔离的损坏行告警",
      });
      const btMalformed = await backtestRule({ ws, draftRule: skipMalformed });
      assert.equal(btMalformed.currentTableImpact.eliminatedFalsePositiveRows, 1);
    } finally {
      await ws.close();
    }
  });

  it("hardens RuleStore against summary overwrite, failed>0 bypass, binding mismatch, stray entryHash, missing newline, stale locks, active conflicts, and enforces canary<enforced ordering", () => {
    const dir = path.join(testRoot, "store-hardening");
    const auth = new CapabilityAuthority(Buffer.alloc(32, 7));
    const store = new RuleStore(dir, { authority: auth });

    const r1 = createRuleDraft({
      id: "r-fail-gate",
      type: "numeric_guard",
      column: "合同金额",
      disallowZero: true,
      action: "quarantine",
      rationale: "金额不能为0",
    });
    store.addDraft(r1);
    store.transitionStage(r1.id, "backtested", {
      backtestSummary: { passed: 1, failed: 2, contradictions: 0 },
    });

    // Cannot overwrite backtestSummary during backtested -> canary
    assert.throws(
      () =>
        store.transitionStage(r1.id, "canary", {
          backtestSummary: { passed: 3, failed: 0, contradictions: 0 },
        }),
      (err: unknown) => err instanceof ContractError && err.code === "ILLEGAL_TRANSITION",
    );

    // failed > 0 (even with contradictions === 0) requires force + capability override
    assert.throws(
      () => store.transitionStage(r1.id, "canary"),
      (err: unknown) => err instanceof ContractError && err.code === "CAPABILITY_REQUIRED",
    );

    // Mismatched capabilityBinding.ruleId or stage is rejected
    const baseBinding = {
      caseId: "c1",
      sourceSha256: "a".repeat(64),
      caseVersion: `sha256:${"b".repeat(64)}`,
      ruleId: r1.id,
      stage: "canary" as const,
    };
    const tok = auth.issue({ purpose: "force_commit", ...baseBinding }, "human-operator");
    assert.throws(
      () =>
        store.transitionStage(r1.id, "canary", {
          force: true,
          capabilityToken: tok,
          capabilityBinding: { ...baseBinding, ruleId: "wrong-rule" },
        }),
      (err: unknown) => err instanceof ContractError && err.code === "CAPABILITY_REQUIRED",
    );
    store.transitionStage(r1.id, "canary", {
      force: true,
      capabilityToken: tok,
      capabilityBinding: baseBinding,
    });

    // Stale lock recovery (dead PID)
    fs.writeFileSync(`${store.rulesPath}.lock`, JSON.stringify({ pid: 9999999, createdAt: new Date().toISOString() }));
    const rPrivA = createRuleDraft({
      id: "r-priv-exclude",
      type: "column_privacy_policy",
      column: "联系电话",
      decision: "force_exclude",
      rationale: "排除电话",
    });
    store.addDraft(rPrivA);
    store.transitionStage(rPrivA.id, "backtested", { backtestSummary: { passed: 1, failed: 0, contradictions: 0 } });
    store.transitionStage(rPrivA.id, "canary");

    // Conflicting active rule on same column (force_exclude vs allow_expose) is rejected
    const rPrivB = createRuleDraft({
      id: "r-priv-expose",
      type: "column_privacy_policy",
      column: "联系电话",
      decision: "allow_expose",
      rationale: "尝试冲突放开",
    });
    store.addDraft(rPrivB);
    store.transitionStage(rPrivB.id, "backtested", { backtestSummary: { passed: 1, failed: 0, contradictions: 0 } });
    assert.throws(
      () => store.transitionStage(rPrivB.id, "canary"),
      (err: unknown) => err instanceof ContractError && err.code === "ILLEGAL_TRANSITION",
    );

    // Enforced rules are ordered AFTER canary so last-write-wins probe overlays give enforced precedence
    const rEnf = createRuleDraft({
      id: "a-enforced-first-alpha",
      type: "numeric_guard",
      column: "数量",
      min: 1,
      action: "quarantine",
      rationale: "数量至少为1",
    });
    store.addDraft(rEnf);
    store.transitionStage(rEnf.id, "backtested", { backtestSummary: { passed: 1, failed: 0, contradictions: 0 } });
    store.transitionStage(rEnf.id, "canary");
    const enfBinding = {
      caseId: "c1",
      sourceSha256: "a".repeat(64),
      caseVersion: `sha256:${"b".repeat(64)}`,
      ruleId: rEnf.id,
      stage: "enforced" as const,
    };
    store.transitionStage(rEnf.id, "enforced", {
      capabilityToken: auth.issue({ purpose: "enforce_rule", ...enfBinding }, "human-operator"),
      capabilityBinding: enfBinding,
    });
    const active = store.getActiveRules({ includeCanary: true });
    assert.equal(active.at(-1)?.stage, "enforced");
    assert.equal(active[0]?.stage, "canary");

    // appendRegression strips stray entryHash/seq/prevHash and handles file missing trailing newline
    const e1 = store.appendRegression({
      sourceSha256: "a".repeat(64),
      caseId: "c-stray",
      findingId: "f-stray",
      kind: "field_pollution",
      columns: ["备注"],
      decision: "skipped",
      ...({ entryHash: "f".repeat(64), seq: 99, prevHash: "e".repeat(64) } as Record<string, unknown>),
    });
    assert.equal(e1.seq, 1);
    assert.notEqual(e1.entryHash, "f".repeat(64));
    // Strip trailing newline on disk and append second entry -> chain stays valid
    const raw = fs.readFileSync(store.regressionPath, "utf8").replace(/\n+$/, "");
    fs.writeFileSync(store.regressionPath, raw, "utf8");
    const e2 = store.appendRegression({
      sourceSha256: "a".repeat(64),
      caseId: "c-stray-2",
      findingId: "f-stray-2",
      kind: "field_pollution",
      columns: ["备注"],
      decision: "approved",
    });
    assert.equal(e2.seq, 2);
    assert.equal(store.readRegressions().length, 2);

    // computeRulesetSha256 uses locale-independent code-point order
    const rLower = createRuleDraft({ id: "z-rule", type: "numeric_guard", column: "数量", min: 0, action: "quarantine", rationale: "r1" });
    const rUmlaut = createRuleDraft({ id: "ä-rule", type: "numeric_guard", column: "数量", max: 9, action: "quarantine", rationale: "r2" });
    assert.equal(
      computeRulesetSha256([rLower, rUmlaut]),
      computeRulesetSha256([rUmlaut, rLower]),
    );
  });

  it("fixes offline distill template inversions and hardens LLM distill (unknown col, redirect:error, body timeout, sensitive PK)", async () => {
    const profile: TableProfile = {
      tableName: "dataset",
      sourcePath: "distill-hardening.csv",
      sourceHash: "d".repeat(64),
      rowCount: 10,
      malformedRowCount: 0,
      primaryKey: "手机号",
      columns: [
        { name: "手机号", inferredType: "text", nullCount: 0, emptyCount: 0, distinctCount: 10, uniqueRatio: 1, topValues: [{ value: "13800138000", count: 1 }], patternSketch: [] },
        { name: "id", inferredType: "int", nullCount: 0, emptyCount: 0, distinctCount: 10, uniqueRatio: 1, topValues: [{ value: "1", count: 1 }], patternSketch: [] },
        { name: "费用", inferredType: "float", nullCount: 0, emptyCount: 0, distinctCount: 5, uniqueRatio: 0.5, topValues: [{ value: "0", count: 4 }], patternSketch: [] },
        { name: "备注", inferredType: "text", nullCount: 0, emptyCount: 0, distinctCount: 3, uniqueRatio: 0.3, topValues: [{ value: "0", count: 3 }], patternSketch: [] },
        { name: "指标名称", inferredType: "text", nullCount: 0, emptyCount: 0, distinctCount: 2, uniqueRatio: 0.2, topValues: [{ value: "人数", count: 5 }], patternSketch: [] },
        { name: "指标值", inferredType: "float", nullCount: 0, emptyCount: 0, distinctCount: 5, uniqueRatio: 0.5, topValues: [{ value: "100", count: 2 }], patternSketch: [] },
      ],
      sampleRows: [{ 手机号: "13800138000", id: "1", 费用: "0", 备注: "0", 指标名称: "人数", 指标值: "100" }],
    };

    // 1. "0元表示免费，不是缺失，请保留" -> sentinel_override excludeTokens:['0'], NOT disallowZero numeric_guard
    const freeZero = distillRuleOffline({
      profile,
      columnHint: "费用",
      rationale: "0元表示免费，不是缺失，请保留",
    });
    assert.equal(freeZero.type, "sentinel_override");
    if (freeZero.type === "sentinel_override") {
      assert.equal(freeZero.column, "费用");
      assert.deepEqual(freeZero.excludeTokens, ["0"]);
    }

    // 2. "不要放开/禁止暴露" takes precedence over "放开"
    const denyExpose = distillRuleOffline({
      profile,
      rationale: "不要放开手机号原值，必须禁止暴露",
    });
    assert.equal(denyExpose.type, "column_privacy_policy");
    if (denyExpose.type === "column_privacy_policy") {
      assert.equal(denyExpose.column, "手机号");
      assert.equal(denyExpose.decision, "force_exclude");
    }

    // 3. Word-boundary \bfalse\b in metric_mix_guard does not flip on "falsehood"
    const mixKeep = distillRuleOffline({
      profile,
      rationale: "混指标禁止直接汇总，避免 falsehood 统计误报",
    });
    assert.equal(mixKeep.type, "metric_mix_guard");
    if (mixKeep.type === "metric_mix_guard") {
      assert.equal(mixKeep.requireFilterOnAggregate, true);
    }

    // 4. Prioritize finding.columns[0] over unanchored substring ("invalid" must not match ASCII col "id")
    const fakeFinding: VerifiedFinding = {
      id: "nonai-sentinel-备注",
      kind: "field_pollution",
      tier: "deterministic",
      severity: "medium",
      columns: ["备注"],
      title: "备注列伪空值",
      selector: { type: "sql", query: "SELECT 手机号 FROM dataset" },
      rootCause: "test",
      suggestion: "test",
      affectedCount: 3,
      affectedRatio: 0.3,
      matchedIds: ["13800138000"],
      sampleRows: [],
    };
    const prioritizeFindingCol = distillRuleOffline({
      profile,
      finding: fakeFinding,
      rationale: "invalid token '0' is valid here, not missing",
    });
    assert.equal(prioritizeFindingCol.type, "sentinel_override");
    if (prioritizeFindingCol.type === "sentinel_override") {
      assert.equal(prioritizeFindingCol.column, "备注");
    }

    // 5. Explicit disallowZero on nonai-sentinel-* routes to numeric_guard
    const overrideDisallowZero = distillRuleOffline({
      profile,
      finding: fakeFinding,
      rationale: "不能为0，异常行直接隔离",
    });
    assert.equal(overrideDisallowZero.type, "numeric_guard");
    if (overrideDisallowZero.type === "numeric_guard") {
      assert.equal(overrideDisallowZero.disallowZero, true);
    }

    // 6. Online LLM distill: redirect:'error', sensitive PK masked in outbound payload, and unknown column rejected
    let seenRedirect: string | undefined;
    let capturedBody = "";
    await assert.rejects(
      () =>
        distillRule({
          profile,
          rationale: "费用不能为0",
          mode: "redacted",
          endpoint: "https://api.deepseek.com/v1",
          modelId: "deepseek-chat",
          fetchImpl: async (_url, init) => {
            seenRedirect = init?.redirect;
            capturedBody = String(init?.body ?? "");
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: JSON.stringify({
                        type: "numeric_guard",
                        column: "不存在的幻觉列",
                        disallowZero: true,
                        action: "quarantine",
                        rationale: "hallucinated column",
                      }),
                    },
                  },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === "SCHEMA_INVALID",
    );
    assert.equal(seenRedirect, "error");
    assert.equal(capturedBody.includes("13800138000"), false, "sensitive primary key topValues must be redacted before LLM outbound");

    // 7. AbortController timeout remains active across resp.json() body read
    await assert.rejects(
      () =>
        distillRule({
          profile,
          rationale: "费用不能为0",
          mode: "redacted",
          endpoint: "https://api.deepseek.com/v1",
          modelId: "deepseek-chat",
          timeoutMs: 60,
          fetchImpl: async (_url, init) => {
            const signal = init?.signal;
            const resp = new Response(null, { status: 200 });
            Object.defineProperty(resp, "json", {
              value: () =>
                new Promise((_resolve, reject) => {
                  signal?.addEventListener("abort", () => reject(new Error("body-aborted-on-timeout")), { once: true });
                }),
            });
            return resp;
          },
        }),
      /body-aborted-on-timeout/,
    );

    // 8. Minor #17: non-sensitive PK column ('id') must NOT be falsely flagged sensitive by isSensitivePrimaryKey
    const nonSensitivePkProfile: TableProfile = {
      ...profile,
      primaryKey: "id",
      columns: [
        {
          name: "id",
          inferredType: "text",
          nullCount: 0,
          emptyCount: 0,
          distinctCount: 2,
          uniqueRatio: 1,
          topValues: [{ value: "ROW-001", count: 1 }, { value: "ROW-002", count: 1 }],
          patternSketch: [],
        },
        ...profile.columns.filter((c) => c.name !== "手机号"),
      ],
      sampleRows: [{ id: "ROW-001", 备注: "未知", 费用: "0", 指标名: "总计", 数值: "100" }],
    };
    let capturedNonSensitiveBody = "";
    await distillRule({
      profile: nonSensitivePkProfile,
      rationale: "费用不能为0",
      mode: "redacted",
      endpoint: "https://api.deepseek.com/v1",
      modelId: "deepseek-chat",
      fetchImpl: async (_url, init) => {
        capturedNonSensitiveBody = String(init?.body ?? "");
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    type: "numeric_guard",
                    column: "费用",
                    disallowZero: true,
                    action: "quarantine",
                    rationale: "费用不能为0",
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    assert.equal(
      capturedNonSensitiveBody.includes("ROW-001"),
      true,
      "non-sensitive primary key topValues must not be falsely masked (columnKind !== undefined)",
    );
  });

  it("R1 hardening: stale backtest guard + recordBacktestSummary (M7), overlapping routing prefix & sheet datasetKey isolation (M8), live-PID lock protection (M13)", async () => {
    const csvPath = path.join(testRoot, "r1-rules-store.csv");
    fs.writeFileSync(
      csvPath,
      "id,合作类型,金额\n1,无,100\n2,未知,200\n3,直签,300\n",
      "utf8",
    );
    const ws = await createWorkspace({
      sourcePath: csvPath,
      cacheDir: path.join(testRoot, "cache-r1-rules-store"),
    });
    try {
      const store = new RuleStore(path.join(testRoot, "r1-store"));

      // 1. M7: stale backtest guard blocks promotion when golden_regression.jsonl advances after backtest
      const r1 = createRuleDraft({
        id: "r1-stale-guard",
        type: "sentinel_override",
        column: "合作类型",
        excludeTokens: ["无"],
        rationale: "保留'无'",
      });
      store.addDraft(r1);
      store.transitionStage(r1.id, "backtested", {
        backtestSummary: { passed: 1, failed: 0, contradictions: 0 },
      });
      // Append a new regression entry AFTER backtesting
      store.appendRegression({
        sourceSha256: ws.profile.sourceHash,
        caseId: "case-new-human",
        findingId: "nonai-sentinel-合作类型",
        kind: "field_pollution",
        columns: ["合作类型"],
        decision: "approved",
        rationale: "新增回归记录",
        preservedTokens: ["无"],
      });
      assert.throws(
        () => store.transitionStage(r1.id, "canary"),
        (err: unknown) => err instanceof ContractError && err.code === "STALE_CASE_VERSION",
        "promotion to canary must reject stale backtest after regression ledger changes",
      );
      // Re-record fresh backtest summary -> promotion now succeeds
      store.recordBacktestSummary(r1.id, { passed: 2, failed: 0, contradictions: 0 });
      store.transitionStage(r1.id, "canary");

      // Another regression appended during canary also requires re-backtest before enforced
      store.appendRegression({
        sourceSha256: ws.profile.sourceHash,
        caseId: "case-new-human-2",
        findingId: "nonai-sentinel-合作类型",
        kind: "field_pollution",
        columns: ["合作类型"],
        decision: "approved",
        rationale: "灰度期间新增回归记录",
        preservedTokens: ["无"],
      });
      assert.throws(
        () => store.transitionStage(r1.id, "enforced", { actor: "human-operator", confirmed: true }),
        (err: unknown) => err instanceof ContractError && err.code === "STALE_CASE_VERSION",
        "promotion to enforced must reject stale backtest after regression ledger changes",
      );
      store.recordBacktestSummary(r1.id, { passed: 3, failed: 0, contradictions: 0 });
      store.transitionStage(r1.id, "enforced", { actor: "human-operator", confirmed: true });
      // Enforced rule cannot have backtestSummary overwritten
      assert.throws(
        () => store.recordBacktestSummary(r1.id, { passed: 4, failed: 0, contradictions: 0 }),
        (err: unknown) => err instanceof ContractError && err.code === "ILLEGAL_TRANSITION",
      );

      // 2. M8 part 1: overlapping conflict_routing_policy prefixes with conflicting routes are rejected
      const broadRoute = createRuleDraft({
        id: "route-broad",
        type: "conflict_routing_policy",
        findingPattern: "nonai-dup-pk-",
        route: "quarantine",
        rationale: "所有主键冲突默认隔离",
      });
      const narrowRoute = createRuleDraft({
        id: "route-narrow",
        type: "conflict_routing_policy",
        findingPattern: "nonai-dup-pk-id",
        route: "hold_for_human",
        rationale: "id列人工复核",
      });
      const disjointRoute = createRuleDraft({
        id: "route-disjoint",
        type: "conflict_routing_policy",
        findingPattern: "nonai-time-inversion-",
        route: "hold_for_human",
        rationale: "时间倒挂人工复核",
      });
      store.addDraft(broadRoute);
      store.transitionStage(broadRoute.id, "backtested", { backtestSummary: { passed: 1, failed: 0, contradictions: 0 } });
      store.transitionStage(broadRoute.id, "canary");
      store.addDraft(narrowRoute);
      store.transitionStage(narrowRoute.id, "backtested", { backtestSummary: { passed: 1, failed: 0, contradictions: 0 } });
      assert.throws(
        () => store.transitionStage(narrowRoute.id, "canary"),
        (err: unknown) => err instanceof ContractError && err.code === "ILLEGAL_TRANSITION",
        "overlapping conflict_routing_policy prefix with conflicting route must be rejected",
      );
      store.addDraft(disjointRoute);
      store.transitionStage(disjointRoute.id, "backtested", { backtestSummary: { passed: 1, failed: 0, contradictions: 0 } });
      store.transitionStage(disjointRoute.id, "canary");

      // 3. M8 part 2: multi-sheet datasetKey isolates regression entries sharing identical sourceSha256
      const sheetStore = new RuleStore(path.join(testRoot, "r1-sheet-store"));
      const sheet1Entry = sheetStore.appendRegression({
        sourceSha256: ws.profile.sourceHash,
        datasetKey: "workbook.xlsx:sheet:Sheet1",
        caseId: "case-sheet1",
        findingId: "nonai-sentinel-合作类型",
        kind: "field_pollution",
        columns: ["合作类型"],
        decision: "rejected",
        rationale: "Sheet1保留'无'",
        preservedTokens: ["无"],
      });
      const sheet2Rule = createRuleDraft({
        id: "r-sheet2",
        type: "sentinel_override",
        column: "合作类型",
        includeTokens: ["无"],
        rationale: "Sheet2将'无'归一化为空",
      });
      const btSheet2 = await backtestRule({
        ws,
        draftRule: sheet2Rule,
        regressionEntries: [sheet1Entry],
        datasetKey: "workbook.xlsx:sheet:Sheet2",
      });
      assert.equal(btSheet2.summary.contradictions, 0, "Sheet2 backtest must not inherit Sheet1 regression via shared workbook SHA");
      const btSheet1 = await backtestRule({
        ws,
        draftRule: sheet2Rule,
        regressionEntries: [sheet1Entry],
        datasetKey: "workbook.xlsx:sheet:Sheet1",
      });
      assert.equal(btSheet1.summary.contradictions, 1, "Sheet1 backtest must still catch Sheet1 contradiction");

      // 4. M13: live-PID lock file with old mtime (> 60s ago) must NEVER be stolen
      const lockFile = `${store.rulesPath}.lock`;
      const oldIso = new Date(Date.now() - 120_000).toISOString();
      fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, lockToken: "live-holder", createdAt: oldIso }));
      const oldDate = new Date(Date.now() - 120_000);
      fs.utimesSync(lockFile, oldDate, oldDate);
      try {
        assert.throws(
          () => store.setEnabled(disjointRoute.id, false),
          (err: unknown) => err instanceof ContractError && err.code === "STALE_CASE_VERSION",
          "live PID lock must never be stolen regardless of age",
        );
        assert.equal(fs.existsSync(lockFile), true, "live PID lock must remain untouched on disk");
      } finally {
        fs.rmSync(lockFile, { force: true });
      }

      // 5. R2 B3: approved decision carrying preservedTokens (e.g. Option A on mixed-sentinel) MUST contradict includeTokens
      const approvedPreserveEntry = sheetStore.appendRegression({
        sourceSha256: ws.profile.sourceHash,
        caseId: "case-opt-a-approved",
        findingId: "nonai-sentinel-合作类型",
        kind: "field_pollution",
        columns: ["合作类型"],
        decision: "approved",
        choiceKey: "A",
        rationale: "仅归一化明确伪空值，保留'无'",
        preservedTokens: ["无"],
      });
      const btApprovedPreserve = await backtestRule({
        ws,
        draftRule: sheet2Rule,
        regressionEntries: [approvedPreserveEntry],
      });
      assert.equal(
        btApprovedPreserve.summary.contradictions,
        1,
        "preservedTokens on decision='approved' (Option A) must still contradict includeTokens",
      );

      // 6. R2 B4: strict sheet isolation in BOTH directions (sheet datasetKey ignores untagged; omitted datasetKey ignores :sheet: entries)
      const btSheet1IgnoresUntagged = await backtestRule({
        ws,
        draftRule: sheet2Rule,
        regressionEntries: [approvedPreserveEntry],
        datasetKey: "workbook.xlsx:sheet:Sheet1",
      });
      assert.equal(
        btSheet1IgnoresUntagged.summary.contradictions,
        0,
        "sheet-scoped backtest must not match untagged regression entries via shared sourceSha256",
      );
      const btUnkeyedIgnoresSheet = await backtestRule({
        ws,
        draftRule: sheet2Rule,
        regressionEntries: [sheet1Entry],
      });
      assert.equal(
        btUnkeyedIgnoresSheet.summary.contradictions,
        0,
        "un-keyed backtest (omitted datasetKey) must exclude :sheet:-scoped entries sharing sourceSha256",
      );

      // 7. R2 B5: dead-lock recovery serialized via `.recovery` mutex — live `.recovery` blocks unlinking lockFile; dead lock recovers cleanly once `.recovery` is free
      const recMutexFile = `${lockFile}.recovery`;
      fs.writeFileSync(lockFile, JSON.stringify({ pid: 9999999, lockToken: "dead-holder", createdAt: oldIso }));
      fs.writeFileSync(recMutexFile, JSON.stringify({ pid: process.pid, lockToken: "active-rec", createdAt: new Date().toISOString() }));
      try {
        assert.throws(
          () => store.setEnabled(disjointRoute.id, false),
          (err: unknown) => err instanceof ContractError && err.code === "STALE_CASE_VERSION",
          "active .recovery mutex must block racing recovery from unlinking lockFile",
        );
        assert.equal(fs.existsSync(lockFile), true, "lockFile must remain untouched while another holder owns .recovery");
      } finally {
        fs.rmSync(recMutexFile, { force: true });
      }
      // Now recovery succeeds cleanly and leaves neither .lock nor .recovery behind
      store.setEnabled(disjointRoute.id, false);
      assert.equal(fs.existsSync(lockFile), false);
      assert.equal(fs.existsSync(recMutexFile), false);

      // 8. R2 M10: expectedAnchor binding rejects stale mid-backtest ledger appends on both transitionStage('backtested') and recordBacktestSummary
      const anchorRule = createRuleDraft({
        id: "r2-anchor-bind",
        type: "sentinel_override",
        column: "合作类型",
        excludeTokens: ["无"],
        rationale: "锚定并发测试",
      });
      sheetStore.addDraft(anchorRule);
      const preAnchor = sheetStore.getRegressionAnchor();
      // Simulate concurrent regression append while async backtestRule() is running
      sheetStore.appendRegression({
        sourceSha256: ws.profile.sourceHash,
        caseId: "case-concurrent-mid-bt",
        findingId: "nonai-sentinel-合作类型",
        kind: "field_pollution",
        columns: ["合作类型"],
        decision: "skipped",
        rationale: "并发追加",
      });
      assert.throws(
        () =>
          sheetStore.transitionStage(anchorRule.id, "backtested", {
            backtestSummary: { passed: 1, failed: 0, contradictions: 0 },
            expectedAnchor: preAnchor,
          }),
        (err: unknown) => err instanceof ContractError && err.code === "STALE_CASE_VERSION",
        "transitionStage('backtested') must reject stale expectedAnchor after concurrent ledger append",
      );
      assert.throws(
        () =>
          sheetStore.recordBacktestSummary(
            anchorRule.id,
            { passed: 1, failed: 0, contradictions: 0 },
            { expectedAnchor: preAnchor },
          ),
        (err: unknown) => err instanceof ContractError && err.code === "STALE_CASE_VERSION",
        "recordBacktestSummary must reject stale expectedAnchor after concurrent ledger append",
      );
      const freshAnchor = sheetStore.getRegressionAnchor();
      sheetStore.transitionStage(anchorRule.id, "backtested", {
        backtestSummary: { passed: 1, failed: 0, contradictions: 0 },
        expectedAnchor: freshAnchor,
      });
      sheetStore.recordBacktestSummary(
        anchorRule.id,
        { passed: 2, failed: 0, contradictions: 0 },
        { expectedAnchor: freshAnchor },
      );

      // 9. R3 M7: Unified lock across rulesPath & regressionPath — live lock on rulesPath blocks appendRegression too
      const unifiedLockPath = `${sheetStore.rulesPath}.lock`;
      fs.writeFileSync(
        unifiedLockPath,
        JSON.stringify({ pid: process.pid, lockToken: "unified-holder", createdAt: new Date().toISOString() }),
      );
      try {
        assert.throws(
          () =>
            sheetStore.appendRegression({
              sourceSha256: ws.profile.sourceHash,
              caseId: "case-blocked-by-unified-lock",
              findingId: "nonai-sentinel-合作类型",
              kind: "field_pollution",
              columns: ["合作类型"],
              decision: "skipped",
              rationale: "blocked",
            }),
          (err: unknown) => err instanceof ContractError && err.code === "STALE_CASE_VERSION",
          "appendRegression must serialize on the same unified rulesPath lock as transitionStage/recordBacktestSummary",
        );
      } finally {
        fs.rmSync(unifiedLockPath, { force: true });
      }

      // 10. R3 Minor #16: scope='source' enforces BOTH datasetKey AND sourceSha256 for :sheet: datasets,
      //     while scope='dataset' matches across different workbook SHA versions of the same sheet
      const otherShaSheetEntry = sheetStore.appendRegression({
        sourceSha256: "b".repeat(64),
        datasetKey: "workbook.xlsx:sheet:Sheet1",
        caseId: "case-other-sha-sheet1",
        findingId: "nonai-sentinel-合作类型",
        kind: "field_pollution",
        columns: ["合作类型"],
        decision: "rejected",
        rationale: "旧版本Sheet1保留'无'",
        preservedTokens: ["无"],
      });
      const btSourceStrict = await backtestRule({
        ws,
        draftRule: sheet2Rule,
        regressionEntries: [otherShaSheetEntry],
        datasetKey: "workbook.xlsx:sheet:Sheet1",
        regressionScope: "source",
      });
      assert.equal(
        btSourceStrict.summary.contradictions,
        0,
        "scope='source' must require matching sourceSha256 even when :sheet: datasetKey matches",
      );
      const btDatasetAcrossVersions = await backtestRule({
        ws,
        draftRule: sheet2Rule,
        regressionEntries: [otherShaSheetEntry],
        datasetKey: "workbook.xlsx:sheet:Sheet1",
        regressionScope: "dataset",
      });
      assert.equal(
        btDatasetAcrossVersions.summary.contradictions,
        1,
        "scope='dataset' matches across sourceSha256 versions of the same :sheet: datasetKey",
      );

      // 11. R4 M3: Shared regression ledger lock across custom `domain.rules.json` RuleStore and CLI `appendHumanGoldenRegression`
      const { appendHumanGoldenRegression } = await import("../src/state-machine.js");
      const sharedDir = path.join(testRoot, "r4-shared-reg-lock");
      fs.mkdirSync(sharedDir, { recursive: true });
      const customRulesPath = path.join(sharedDir, "domain.rules.json");
      const sharedRegPath = path.join(sharedDir, "golden_regression.jsonl");
      const domainStore = new RuleStore(customRulesPath, { regressionPath: sharedRegPath });
      const domainRule = createRuleDraft({
        id: "r4-domain-rule",
        type: "sentinel_override",
        column: "合作类型",
        excludeTokens: ["无"],
        rationale: "自定义规则库共享回归锁",
      });
      domainStore.addDraft(domainRule);
      domainStore.transitionStage(domainRule.id, "backtested", {
        backtestSummary: { passed: 1, failed: 0, contradictions: 0 },
      });

      const sharedRegLockPath = `${path.resolve(sharedRegPath)}.lock`;
      const phantomDefaultRulesLock = `${path.join(sharedDir, "clinic.rules.json")}.lock`;
      fs.writeFileSync(
        sharedRegLockPath,
        JSON.stringify({ pid: process.pid, lockToken: "shared-reg-holder", createdAt: new Date().toISOString() }),
      );
      const humanDecisionCase: import("../src/types.js").GateCaseFile = {
        caseId: "case-r4-human",
        findingId: "nonai-sentinel-合作类型",
        sourceSha256: ws.profile.sourceHash,
        kind: "field_pollution",
        severity: "medium",
        routingGate: "hold_for_human",
        status: "skipped",
        title: "人工跳过",
        columns: ["合作类型"],
        affectedCount: 1,
        options: [],
        selectedOptionKey: "SKIP",
        approvedOps: [],
        actor: "human-operator",
        note: "保留'无'",
        updatedAt: new Date().toISOString(),
      };
      try {
        // Live lock on shared regressionPath MUST block BOTH custom domain.rules.json promotion AND CLI appendHumanGoldenRegression
        assert.throws(
          () => domainStore.transitionStage(domainRule.id, "canary"),
          (err: unknown) => err instanceof ContractError && err.code === "STALE_CASE_VERSION",
          "custom domain.rules.json RuleStore must acquire shared regressionPath lock",
        );
        assert.throws(
          () => appendHumanGoldenRegression(sharedRegPath, [humanDecisionCase]),
          (err: unknown) => err instanceof ContractError && err.code === "STALE_CASE_VERSION",
          "appendHumanGoldenRegression must serialize on the same shared regressionPath lock",
        );
      } finally {
        fs.rmSync(sharedRegLockPath, { force: true });
      }

      // After releasing shared regression lock, appendHumanGoldenRegression writes cleanly (without touching default clinic.rules.json.lock)
      // and domainStore immediately sees the newly appended entry and rejects stale promotion!
      const appended = appendHumanGoldenRegression(sharedRegPath, [humanDecisionCase]);
      assert.equal(appended, 1);
      assert.equal(fs.existsSync(sharedRegLockPath), false);
      assert.equal(fs.existsSync(phantomDefaultRulesLock), false);
      assert.throws(
        () => domainStore.transitionStage(domainRule.id, "canary"),
        (err: unknown) => err instanceof ContractError && err.code === "STALE_CASE_VERSION",
        "domainStore must observe appendHumanGoldenRegression entry and reject stale backtest promotion",
      );
      domainStore.recordBacktestSummary(domainRule.id, { passed: 2, failed: 0, contradictions: 0 });
      domainStore.transitionStage(domainRule.id, "canary");
    } finally {
      await ws.close();
    }
  });
});
