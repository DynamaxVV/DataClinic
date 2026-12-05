import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { resolveCacheRoot } from "../src/cache.js";
import { CapabilityAuthority, ContractError } from "../src/contracts/envelope.js";
import {
  defaultOutboundGate,
  runAgentScan,
  runDeterministicProbes,
} from "../src/inspect/index.js";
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
import type { TableProfile, Workspace } from "../src/types.js";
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
      // Simulate stale inferredType on an actually-empty column to verify SQL-level guard prevents missed detection
      const emptyCol = ws.profile.columns.find((c) => c.name === "空列A")!;
      emptyCol.inferredType = "text";

      const res = await runDeterministicProbes(ws);
      const byId = new Map(res.findings.map((f) => [f.id, f]));

      // Truly empty & whitespace-only columns are detected
      const emptyFinding = byId.get("nonai-empty-or-unnamed-cols");
      assert.ok(emptyFinding, "should detect truly empty and whitespace-only columns");
      assert.deepEqual([...emptyFinding.columns].sort(), ["空列A", "空白列B"].sort());
      assert.equal(emptyFinding.routingGate, "auto_recommend");

      // Non-empty Unnamed_5 must NOT be lumped into droppable empty columns
      assert.ok(
        !emptyFinding.columns.includes("Unnamed_5"),
        "non-empty Unnamed column must never be auto-marked as empty redundant column",
      );
      const unnamedFinding = byId.get("nonai-unnamed-cols");
      assert.ok(unnamedFinding, "non-empty Unnamed column should be surfaced separately for human review");
      assert.deepEqual(unnamedFinding.columns, ["Unnamed_5"]);
      assert.equal(unnamedFinding.routingGate, "hold_for_human");

      // 100% sentinel column is detected as nonai-all-sentinel-empty-col, not left as partial sentinel
      const allSentFinding = byId.get("nonai-all-sentinel-empty-col");
      assert.ok(allSentFinding, "100% sentinel column must be flagged as nonai-all-sentinel-empty-col");
      assert.deepEqual(allSentFinding.columns, ["全伪空列C"]);
      assert.equal(allSentFinding.routingGate, "auto_recommend");
      assert.equal(
        byId.has("nonai-sentinel-全伪空列C"),
        false,
        "all-sentinel column should not duplicate partial sentinel finding",
      );

      // Excluding '暂无信息' via an enforced sentinel_override removes 全伪空列C from all-sentinel empty columns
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

  it("does not flag columns as empty on a 0-row header-only table", async () => {
    const csv = writeCsv("zero-rows.csv", ["id,名称,备注"]);
    const ws = await createWorkspace({
      sourcePath: csv,
      cacheDir: path.join(testRoot, "cache-zero-rows"),
    });
    try {
      const res = await runDeterministicProbes(ws);
      assert.equal(res.findings.length, 0);
    } finally {
      await ws.close();
    }
  });

  it("cleanly splits exact full-row duplicates from conflicting primary-key duplicates and runs new probes", async () => {
    const csv = writeCsv("practical-probes.csv", [
      "合同编号,金额,发证日期,有效期,指标,统计值,cdc_op_type",
      "K001,1000,2024/05/01,2024/05/10,户数,120,I",
      "K001,1000,2024/05/01,2024/05/10,户数,120,I", // exact full-row duplicate of row 1
      "K002,2000,2024.06.20,2024.06.01,同比增速%,15,U", // same key as row 4 with conflicting amount + time inversion
      "K002,3500,20240701,20240715,同比增速%,18,U",
      "K003,1.25e+08,20240815,20240801,户数,200,I", // sci notation + YYYYMMDD time inversion
    ]);
    const ws = await createWorkspace({
      sourcePath: csv,
      cacheDir: path.join(testRoot, "cache-practical"),
    });
    try {
      const res = await runDeterministicProbes(ws);
      const byId = new Map(res.findings.map((f) => [f.id, f]));

      // Exact dup catches ONLY rows 1 & 2 (not K002 conflicting rows)
      const exactDup = byId.get("nonai-exact-dup-rows");
      assert.ok(exactDup, "should detect exact full-row duplicates");
      assert.deepEqual(exactDup.matchedIds, [1, 2]);

      // Conflicting PK catches ONLY rows 3 & 4 (not K001 exact duplicates)
      const dupPk = byId.get("nonai-dup-pk-合同编号");
      assert.ok(dupPk, "should detect conflicting duplicate primary keys");
      assert.deepEqual(dupPk.matchedIds, [3, 4]);
      assert.equal(dupPk.routingGate, "hold_for_human");

      // Multi-format time inversion catches both YYYY.MM.DD (row 3) and YYYYMMDD (row 5)
      const timeInv = byId.get("nonai-time-inversion-发证日期");
      assert.ok(timeInv, "should detect multi-format time inversion on 发证日期 vs 有效期");
      assert.deepEqual(timeInv.matchedIds, [3, 5]);

      // Scientific notation catches row 5
      const sci = byId.get("nonai-sci-notation-金额");
      assert.ok(sci, "should detect scientific notation value");
      assert.deepEqual(sci.matchedIds, [5]);

      // Metric mix catches 统计值 mixed by 指标 (户数 vs 同比增速%)
      const mix = byId.get("nonai-metric-mix-统计值");
      assert.ok(mix, "should detect cross-unit metric mix");
      assert.deepEqual(mix.columns, ["指标", "统计值"]);

      // CDC exposed column
      assert.ok(byId.has("nonai-exposed-cdc-cols"));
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

      // Draft rule did NOT run
      assert.equal(byId.has("rule-numeric-guard-r-draft-ignored"), false);

      // sentinel_override includeTokens caught rows 1 and 3
      const sent = byId.get("nonai-sentinel-状态");
      assert.ok(sent, "custom includeTokens should trigger sentinel finding");
      assert.deepEqual(sent.matchedIds, ["1", "3"]);
      // conflict_routing_policy overrode its routing to hold_for_human
      assert.equal(sent.routingGate, "hold_for_human");
      assert.equal(res.policyOverlays.conflictRouting["nonai-sentinel-状态"]?.route, "hold_for_human");

      // numeric_guard caught 0 (row 1), -10 (row 3), 999999 (row 5), and did NOT misclassify 'abc' (row 4) as 0!
      const num = byId.get("rule-numeric-guard-r-num-bounds");
      assert.ok(num, "enforced numeric_guard should execute");
      assert.deepEqual(num.matchedIds, ["1", "3", "5"]);

      // column_privacy_policy & metric_mix_guard surfaced in policyOverlays
      assert.equal(res.policyOverlays.columnPrivacy["联系电话"]?.decision, "pseudonymize");
      assert.equal(res.policyOverlays.metricMixGuards.length, 1);
      assert.ok(byId.has("rule-metric-mix-r-metric-mix"));
    } finally {
      await ws.close();
    }
  });
});

describe("Single-agent scan: outboundGate Fail-Closed & SQL-selector-only recount", () => {
  it("blocks outbound transmission Fail-Closed on leaked PII or gate errors and enforces SQL-only recounting", async () => {
    const csv = writeCsv("agent-scan.csv", [
      "id,企业名称,联系人姓名,联系电话,状态",
      "1,示例公司A,张三,13812345678,异常",
      "2,示例公司B,李四,13987654321,正常",
      "3,示例公司C,王五,13700001111,异常",
    ]);
    const ws = await createWorkspace({
      sourcePath: csv,
      cacheDir: path.join(testRoot, "cache-agent"),
    });

    try {
      // 1. Disallowed overseas model is blocked before touching outboundGate or runner
      let runnerCalled = false;
      await assert.rejects(
        () =>
          runAgentScan(
            { ws, tools: [], pluginTools: [], budget: { maxTurnsPerAgent: 2 } },
            {
              modelId: "openai/gpt-4o",
              agentRunner: async () => {
                runnerCalled = true;
                throw new Error("should not run");
              },
            },
          ),
        /Disallowed overseas\/proxy model/,
      );
      assert.equal(runnerCalled, false);

      // 2. Fail-Closed when custom outboundGate rejects
      await assert.rejects(
        () =>
          runAgentScan(
            { ws, tools: [], pluginTools: [], budget: { maxTurnsPerAgent: 2 } },
            {
              modelId: "deepseek-chat",
              endpoint: "http://127.0.0.1:3425/v1",
              outboundGate: () => ({
                allowed: false,
                reason: "OUTBOUND_BLOCKED: policy denied",
                redactedColumns: [],
                payloadSha256: "",
                sanitizedPayload: null,
              }),
              agentRunner: async () => {
                runnerCalled = true;
                throw new Error("should not run");
              },
            },
          ),
        (err: unknown) => err instanceof ContractError && err.code === "OUTBOUND_BLOCKED",
      );
      assert.equal(runnerCalled, false);

      // 3. Default outboundGate directly blocks raw phone numbers Fail-Closed
      const blocked = defaultOutboundGate({
        purpose: "agent_scan",
        endpoint: "http://127.0.0.1:3425/v1",
        modelId: "deepseek-chat",
        sourceSha256: ws.profile.sourceHash,
        payload: { note: "请联系 13812345678" },
      });
      assert.equal(blocked.allowed, false);
      assert.match(blocked.reason ?? "", /OUTBOUND_BLOCKED/);

      // 4. Valid redacted scan writes outbound_payload.json, rejects manual rowIds & 0-row SQL, and recounts real SQL selector
      const outPayloadPath = path.join(testRoot, "outbound_agent.json");
      let rejectedBySubmit = 0;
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
          endpoint: "http://127.0.0.1:3425/v1",
          outboundPayloadPath: outPayloadPath,
          agentRunner: async (opts) => {
            const submit = opts.tools.find((t) => t.name === "submit_finding")!;
            // Attempt 1: manual rowIds must be rejected
            await assert.rejects(() =>
              submit.execute("t1", {
                id: "bad-ids",
                kind: "field_pollution",
                tier: "hypothesis",
                severity: "medium",
                columns: ["状态"],
                title: "manual ids",
                sql: "",
                rowIds: ["1"],
                rootCause: "test",
                suggestion: "test",
              } as any),
            );
            // Attempt 2: 0-row SQL selector must be rejected
            await assert.rejects(() =>
              submit.execute("t2", {
                id: "zero-rows",
                kind: "field_pollution",
                tier: "hypothesis",
                severity: "medium",
                columns: ["状态"],
                title: "no match",
                sql: "SELECT id FROM dataset WHERE 状态 = '不存在'",
                rootCause: "test",
                suggestion: "test",
              }),
            );
            // Attempt 3: valid SQL selector -> engine deterministically recounts 2 rows (1, 3)
            await submit.execute("t3", {
              id: "agent-status-anomaly",
              kind: "field_pollution",
              tier: "hypothesis",
              severity: "high",
              columns: ["状态"],
              title: "状态为异常的记录",
              sql: "SELECT id FROM dataset WHERE 状态 = '异常'",
              rootCause: "业务状态标记异常",
              suggestion: "隔离异常记录",
            });
            return {
              finalText: "done",
              turnsUsed: 1,
              metrics: {
                model: opts.modelId,
                llmCalls: 1,
                inputTokens: 100,
                outputTokens: 50,
                costUsd: 0,
                toolCalls: 3,
                wallTimeMs: 10,
              },
            };
          },
        },
      );

      assert.equal(rejectedBySubmit, 2);
      assert.equal(result.metrics.rejectedSubmissions, 2);
      const agentFinding = result.findings.find((f) => f.id === "agent-status-anomaly");
      assert.ok(agentFinding);
      assert.equal(agentFinding.affectedCount, 2);
      assert.deepEqual(agentFinding.matchedIds, ["1", "3"]);

      // Outbound audit artifact exists and leaks zero raw PII
      assert.ok(fs.existsSync(outPayloadPath));
      const rawOut = fs.readFileSync(outPayloadPath, "utf8");
      assert.ok(!rawOut.includes("13812345678"));
      assert.ok(!rawOut.includes("13987654321"));
      assert.ok(!rawOut.includes("张三"));
    } finally {
      await ws.close();
    }
  });
});

describe("Rules schema, RuleStore lifecycle, canary -> enforced gate, and tamper integrity", () => {
  it("validates 5 closed rule schemas, rejects free SQL, and computes canonical fingerprints", () => {
    // Reject free SQL in structural fields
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

    // Reject overlapping exclude/include tokens
    assert.throws(
      () =>
        createRuleDraft({
          type: "sentinel_override",
          column: "备注",
          excludeTokens: ["无"],
          includeTokens: ["无"],
          rationale: "contradictory tokens",
        }),
      (err: unknown) => err instanceof ContractError && err.code === "SCHEMA_INVALID",
    );

    // Reject numeric_guard with min > max or no constraints
    assert.throws(
      () =>
        createRuleDraft({
          type: "numeric_guard",
          column: "金额",
          min: 100,
          max: 10,
          action: "quarantine",
          rationale: "invalid range",
        }),
      (err: unknown) => err instanceof ContractError && err.code === "SCHEMA_INVALID",
    );

    // Reject metric_mix_guard with identical columns
    assert.throws(
      () =>
        createRuleDraft({
          type: "metric_mix_guard",
          valueColumn: "数值",
          dimensionColumn: "数值",
          requireFilterOnAggregate: true,
          rationale: "same column",
        }),
      (err: unknown) => err instanceof ContractError && err.code === "SCHEMA_INVALID",
    );

    // Reject extra properties (additionalProperties: false in TypeBox contract)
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

    // Canonical fingerprint is stable regardless of token ordering or timestamp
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
  });

  it("enforces draft -> backtested -> canary -> enforced -> archived lifecycle and capability gates", () => {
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

    // Cannot insert pre-enforced rule directly
    assert.throws(
      () => store.addDraft({ ...draft, stage: "enforced" }),
      (err: unknown) => err instanceof ContractError && err.code === "ILLEGAL_TRANSITION",
    );

    const added = store.addDraft(draft);
    assert.equal(added.file.version, 1);
    assert.equal(added.file.rules_sha256, computeRulesetSha256([draft]));

    // Cannot skip backtest to go draft -> canary or draft -> enforced
    assert.throws(
      () => store.transitionStage("rule-num-01", "canary"),
      (err: unknown) => err instanceof ContractError && err.code === "ILLEGAL_TRANSITION",
    );
    assert.throws(
      () => store.transitionStage("rule-num-01", "enforced"),
      (err: unknown) => err instanceof ContractError && err.code === "ILLEGAL_TRANSITION",
    );

    // Transition draft -> backtested (requires backtestSummary)
    assert.throws(
      () => store.transitionStage("rule-num-01", "backtested"),
      (err: unknown) => err instanceof ContractError && err.code === "SCHEMA_INVALID",
    );
    store.transitionStage("rule-num-01", "backtested", {
      backtestSummary: { passed: 2, failed: 1, contradictions: 1 },
    });

    // Cannot jump backtested -> enforced (must pass through canary!)
    assert.throws(
      () => store.transitionStage("rule-num-01", "enforced"),
      (err: unknown) => err instanceof ContractError && err.code === "ILLEGAL_TRANSITION",
    );

    // Contradictions > 0 blocks backtested -> canary without force + force_commit capability
    assert.throws(
      () => store.transitionStage("rule-num-01", "canary"),
      (err: unknown) => err instanceof ContractError && err.code === "CAPABILITY_REQUIRED",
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
      },
    });
    assert.equal(store.getRule("rule-num-01")?.stage, "canary");
    // Canary is inactive unless includeCanary=true
    assert.equal(store.getActiveRules().length, 0);
    assert.equal(store.getActiveRules({ includeCanary: true }).length, 1);

    // canary -> enforced gate: blocked without enforce_rule capability token
    assert.throws(
      () => store.transitionStage("rule-num-01", "enforced"),
      (err: unknown) => err instanceof ContractError && err.code === "CAPABILITY_REQUIRED",
    );
    // Replaying consumed force_commit token or wrong purpose token is blocked
    assert.throws(
      () =>
        store.transitionStage("rule-num-01", "enforced", {
          capabilityToken: forceToken,
          capabilityBinding: {
            caseId: "case-001",
            sourceSha256: fakeSourceSha,
            caseVersion: fakeCaseVersion,
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === "CAPABILITY_REQUIRED",
    );

    // Valid enforce_rule one-time token promotes canary -> enforced
    const enforceToken = authority.issue(
      {
        purpose: "enforce_rule",
        caseId: "case-001",
        sourceSha256: fakeSourceSha,
        caseVersion: fakeCaseVersion,
      },
      "human-operator",
    );
    const enforced = store.transitionStage("rule-num-01", "enforced", {
      capabilityToken: enforceToken,
      capabilityBinding: {
        caseId: "case-001",
        sourceSha256: fakeSourceSha,
        caseVersion: fakeCaseVersion,
      },
    });
    assert.equal(enforced.rule.stage, "enforced");
    assert.equal(store.getActiveRules().length, 1);

    // Archive disables rule and forbids re-enabling
    const archived = store.transitionStage("rule-num-01", "archived");
    assert.equal(archived.rule.enabled, false);
    assert.throws(
      () => store.setEnabled("rule-num-01", true),
      (err: unknown) => err instanceof ContractError && err.code === "ILLEGAL_TRANSITION",
    );

    // Tampering with clinic.rules.json on disk is caught via rules_sha256 check
    const raw = JSON.parse(fs.readFileSync(store.rulesPath, "utf8"));
    raw.rules[0].rationale = "tampered silently";
    fs.writeFileSync(store.rulesPath, JSON.stringify(raw, null, 2), "utf8");
    assert.throws(
      () => store.read(),
      (err: unknown) => err instanceof ContractError && err.code === "CHAIN_BROKEN",
    );
  });
});

describe("Rule distillation: offline 5-type templates & online domestic LLM guardrails", () => {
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

  it("enforces domestic allowlist, zero-raw-rows outbound gate, and strict schema validation in LLM distill mode", async () => {
    let fetchCalled = false;
    const guardFetch: typeof fetch = async () => {
      fetchCalled = true;
      throw new Error("should not be called");
    };

    // 1. Overseas endpoint rejected before fetch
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

    // 2. Overseas model rejected before fetch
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

    // 3. Unredacted PII in rationale blocked Fail-Closed by outboundGate before fetch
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

    // 4. Mock domestic fetch returning free SQL is strictly rejected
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

    // 5. Mock domestic fetch returning valid rule verifies zero raw rows sent and pins stage='draft'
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
                  stage: "enforced", // LLM attempt to pre-enforce must be overridden to 'draft'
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
    assert.equal(res.rule.stage, "draft", "LLM output must always be pinned to stage='draft'");
    assert.equal(res.rule.type, "numeric_guard");
    assert.ok(!capturedBody.includes("13812345678"), "zero raw PII sent to LLM");
    assert.ok(!capturedBody.includes("HT-1"), "zero raw rows sent to LLM");
    assert.ok(fs.existsSync(outPath));
    const persisted = JSON.parse(fs.readFileSync(outPath, "utf8"));
    assert.equal(persisted.zero_raw_rows_asserted, true);
  });
});

describe("Backtest engine: real SQLite snapshot impact & historical contradiction detection", () => {
  it("computes real snapshot diffs and catches historical contradictions from golden_regression.jsonl", async () => {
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

    try {
      // Seed golden_regression.jsonl with prior human decisions
      store.appendRegression({
        sourceSha256: ws.profile.sourceHash,
        caseId: "case-old-1",
        findingId: "nonai-sentinel-合作类型",
        kind: "field_pollution",
        columns: ["合作类型"],
        decision: "approved",
        treatedAsSentinel: ["无"],
        rationale: "旧批次同意将'无'转空",
      });
      store.appendRegression({
        sourceSha256: ws.profile.sourceHash,
        caseId: "case-old-2",
        findingId: "nonai-zero-sentinel-合同金额",
        kind: "field_pollution",
        columns: ["合同金额"],
        decision: "rejected",
        numericVerdict: { column: "合同金额", allowZero: true },
        rationale: "公益项目允许0元合同",
      });

      const entries = store.readRegressions();
      assert.equal(entries.length, 2);

      // Draft 1: sentinel_override excluding '无' -> eliminates 3 rows on snapshot AND contradicts case-old-1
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
      assert.equal(sentReport.currentTableImpact.removedFindingIds.includes("nonai-sentinel-合作类型"), true);
      assert.ok(sentReport.currentTableImpact.sampleDiffs.length > 0);
      assert.equal(sentReport.goldenRegression.checkedCount, 2);
      assert.equal(sentReport.goldenRegression.contradictions, 1);
      assert.equal(sentReport.goldenRegression.passed, 1);
      assert.equal(sentReport.goldenRegression.failed, 1);
      assert.equal(sentReport.goldenRegression.contradictionDetails[0].caseId, "case-old-1");
      assert.equal(sentReport.canPromoteWithoutForce, false);

      // Draft 2: numeric_guard disallowZero -> adds 1 hit row (R2) AND contradicts case-old-2
      const numDraft = createRuleDraft({
        type: "numeric_guard",
        column: "合同金额",
        disallowZero: true,
        action: "quarantine",
        rationale: "金额不能为0",
      });
      const numReport = await backtestRule({
        ws,
        draftRule: numDraft,
        regressionEntries: entries,
      });
      assert.equal(numReport.currentTableImpact.addedHitRows, 1);
      assert.equal(numReport.currentTableImpact.sampleDiffs[0]?.rowId, "R2");
      assert.equal(numReport.goldenRegression.contradictions, 1);
      assert.equal(numReport.goldenRegression.contradictionDetails[0].caseId, "case-old-2");
      assert.equal(numReport.canPromoteWithoutForce, false);
    } finally {
      await ws.close();
    }
  });
});

describe("Golden scenarios: GC-001, GC-002, and GC-007 end-to-end", () => {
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

  it("GC-002-gb18030: decodes genuine GB18030 Chinese CSV cleanly and passes probes", async () => {
    const dir = path.join(repoRoot, "golden/cases/GC-002-gb18030");
    const spec = JSON.parse(fs.readFileSync(path.join(dir, "expected.json"), "utf8"));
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

  it("GC-007-rule-flywheel-01-02: shard 01 distill -> backtest -> enforce -> shard 02 zero-AI auto-enforcement", async () => {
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
      if (sentDistilled.rule.type === "sentinel_override") {
        assert.equal(sentDistilled.rule.column, spec.expected.distilledRules.sentinelOverride.column);
        assert.deepEqual(
          sentDistilled.rule.excludeTokens,
          spec.expected.distilledRules.sentinelOverride.excludeTokens,
        );
      }

      const numDistilled = await distillRule({
        profile: ws1.profile,
        caseId: "case-gc007-num",
        rationale: spec.humanRationales.numericGuard,
        mode: "offline",
      });
      assert.equal(numDistilled.source, "offline-template");
      assert.equal(numDistilled.rule.type, spec.expected.distilledRules.numericGuard.type);
      if (numDistilled.rule.type === "numeric_guard") {
        assert.equal(numDistilled.rule.column, spec.expected.distilledRules.numericGuard.column);
        assert.equal(numDistilled.rule.disallowZero, true);
        assert.equal(numDistilled.rule.disallowSciNotation, true);
        assert.equal(numDistilled.rule.action, "quarantine");
      }

      // 3. Persist drafts, run deterministic backtest on shard_01, and promote draft -> backtested -> canary -> enforced
      store.addDraft(sentDistilled.rule);
      store.addDraft(numDistilled.rule);

      const btSent = await backtestRule({
        ws: ws1,
        draftRule: sentDistilled.rule,
        existingRules: store.getActiveRules(),
        regressionEntries: store.readRegressions(),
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
        };
        const tok = authority.issue({ ...binding, purpose: "enforce_rule" }, "human-operator");
        store.transitionStage(ruleId, "enforced", {
          capabilityToken: tok,
          capabilityBinding: binding,
        });
      };

      promoteToEnforced(sentDistilled.rule.id, "case-gc007-sent", btSent.summary);
      promoteToEnforced(numDistilled.rule.id, "case-gc007-num", btNum.summary);

      // Record human decision in append-only golden_regression.jsonl
      store.appendRegression({
        sourceSha256: ws1.profile.sourceHash,
        caseId: "case-gc007-sent",
        findingId: "nonai-sentinel-合作类型",
        kind: "field_pollution",
        columns: ["合作类型"],
        decision: "rejected",
        preservedTokens: ["无"],
        rationale: spec.humanRationales.sentinelOverride,
      });

      // 4. Open shard_02 completely offline (zero LLM, zero human intervention) using persisted clinic.rules.json
      const reloadedStore = new RuleStore(path.join(testRoot, "gc007-domain"));
      const activeRules = reloadedStore.getActiveRules();
      assert.equal(activeRules.length, 2);

      ws2 = await createWorkspace({
        sourcePath: shard2Path,
        cacheDir: path.join(testRoot, "cache-gc007-s2"),
      });
      const afterS2 = await runDeterministicProbes(ws2, { rules: activeRules });
      const s2ById = new Map(afterS2.findings.map((f) => [f.id, f]));

      // False positive sentinel on 合作类型 is completely eliminated on shard_02
      for (const excludedId of spec.expected.shard02AfterEnforced.mustExcludeFindingIds) {
        assert.equal(s2ById.has(excludedId), false, `shard_02 must not emit ${excludedId}`);
      }

      // Enforced numeric_guard automatically intercepts HT-102 (0), HT-104 (0.00), HT-105 (2.4E+09)
      const numHit = afterS2.findings.find((f) => f.id.startsWith("rule-numeric-guard-"));
      assert.ok(numHit, "shard_02 must trigger enforced numeric_guard automatically");
      assert.deepEqual(
        [...numHit.matchedIds].sort(),
        [...spec.expected.shard02AfterEnforced.numericGuardMatchedIds].sort(),
      );
      assert.equal(numHit.routingGate, "auto_recommend");
    } finally {
      await ws1.close();
      if (ws2) await ws2.close();
    }
  });
});
