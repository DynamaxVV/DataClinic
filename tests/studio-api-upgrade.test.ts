import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { writeManifest } from "../src/cases/store.js";
import type { Case } from "../src/contracts/case.js";
import type { ClinicRule } from "../src/contracts/rule.js";
import { buildXlsxBuffer } from "../src/export/index.js";
import { runDeterministicProbes } from "../src/inspect/probes.js";
import { RuleStore } from "../src/rules/store.js";
import { buildGateCaseFiles, toStudioCases } from "../src/state-machine.js";
import {
  startStudioServer,
  type StudioBatchRecheckResult,
  type StudioCaseSummary,
  type StudioDeliveryExportResult,
  type StudioDemoPresetsResult,
  type StudioHealthSummary,
  type StudioNerSandboxResult,
  type StudioNerStatus,
  type StudioServerHandle,
  type StudioTamperDrillResult,
} from "../src/surfaces/studio/index.js";
import { verifyExportFile } from "../src/verify/index.js";
import { createWorkspace } from "../src/workspace.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

interface SseClientHandle {
  waitFor(eventName: string, timeoutMs?: number): Promise<{ type: string; data: unknown }>;
  close(): void;
}

function connectSse(url: string): Promise<SseClientHandle> {
  return new Promise((resolve, reject) => {
    const events: Array<{ type: string; data: unknown }> = [];
    const waiters: Array<{
      eventName: string;
      resolve: (ev: { type: string; data: unknown }) => void;
    }> = [];

    const req = http.get(url, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`SSE failed with HTTP ${res.statusCode}`));
        return;
      }
      res.setEncoding("utf8");
      let buf = "";
      res.on("data", (chunk: string) => {
        buf += chunk;
        let idx = buf.indexOf("\n\n");
        while (idx !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let evType = "message";
          let dataRaw = "";
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) evType = line.slice(6).trim();
            if (line.startsWith("data:")) dataRaw += line.slice(5).trim();
          }
          if (dataRaw) {
            let parsed: unknown = dataRaw;
            try {
              parsed = JSON.parse(dataRaw);
            } catch {
              // Keep raw string
            }
            const ev = { type: evType, data: parsed };
            const waiterIdx = waiters.findIndex((w) => w.eventName === evType);
            if (waiterIdx !== -1) {
              const [w] = waiters.splice(waiterIdx, 1);
              w.resolve(ev);
            } else {
              events.push(ev);
            }
          }
          idx = buf.indexOf("\n\n");
        }
      });

      resolve({
        waitFor(eventName: string, timeoutMs = 4000) {
          const existingIdx = events.findIndex((e) => e.type === eventName);
          if (existingIdx !== -1) {
            const [ev] = events.splice(existingIdx, 1);
            return Promise.resolve(ev);
          }
          return new Promise((resEv, rejEv) => {
            const timer = setTimeout(() => {
              const i = waiters.findIndex((w) => w.resolve === wrappedResolve);
              if (i !== -1) waiters.splice(i, 1);
              rejEv(new Error(`Timed out waiting for SSE event '${eventName}'`));
            }, timeoutMs);
            const wrappedResolve = (ev: { type: string; data: unknown }) => {
              clearTimeout(timer);
              resEv(ev);
            };
            waiters.push({ eventName, resolve: wrappedResolve });
          });
        },
        close() {
          req.destroy();
          res.destroy();
        },
      });
    });
    req.on("error", reject);
  });
}

describe("Studio W2-A backend upgrades & deferred Wave 1 fixes", () => {
  it("Wave 1 #1: decide persists full semantic regression fields & fires backtest contradictions symmetrically", async () => {
    const dir = makeTempDir("dataclinic-w2a-decide-reg-");
    const manifestPath = path.join(dir, "cases_manifest.json");
    const rulesDir = path.join(dir, "rules");
    const csvPath = path.join(dir, "semantic_regression.csv");
    const csvLines = [
      "记录编号,姓名,联系电话,收费标准,备注,金额,指标名称,数值",
      "R1,张三,13812345678,无,暂无信息,0,总收入(亿元),120",
      "R2,李四,13912345678,无,正常,0,总收入(亿元),150",
      "R3,王五,13712345678,暂无信息,暂无数据,0,同比增长率(%),12.5",
      "R4,赵六,13612345678,5元/小时,正常,0,同比增长率(%),8.8",
      "R5,钱七,13512345678,10元/小时,正常,0,总收入(亿元),210",
      "R6,孙八,13412345678,10元/小时,正常,100.5,总收入(亿元),180",
      "R6,孙八,13412345678,10元/小时,正常,100.5,总收入(亿元),180",
      "R7,周九,13312345678,10元/小时,正常,200.25,总收入(亿元),190",
      "R7,周九,13312345678,10元/小时,正常,350.75,总收入(亿元),190",
    ];
    fs.writeFileSync(csvPath, csvLines.join("\n") + "\n", "utf8");

    const ws = await createWorkspace({ sourcePath: csvPath });
    let studio: StudioServerHandle | undefined;
    try {
      const probes = await runDeterministicProbes(ws);
      const gateCases = buildGateCaseFiles(ws.profile, probes.findings, {
        autoApproveDeterministic: false,
        autoQuarantineConflicts: false,
      });
      writeManifest(manifestPath, toStudioCases(gateCases));
      new RuleStore(rulesDir);

      studio = await startStudioServer({
        manifestPath,
        rulesDirOrPath: rulesDir,
        sourcePath: csvPath,
        outDir: dir,
        ws,
        findings: probes.findings,
        port: 0,
      });
      const sessHeaders = {
        "Content-Type": "application/json",
        "X-Studio-Token": studio.sessionToken,
      };

      const st = (await (await fetch(`${studio.url}/api/state`, { headers: sessHeaders })).json()) as {
        sourceSha256: string;
        datasetKey: string | null;
        cases: StudioCaseSummary[];
      };
      assert.equal(st.datasetKey, st.sourceSha256);

      const sentinelCase = st.cases.find((c) => c.findingId === "nonai-sentinel-收费标准");
      const approvedSentinelCase = st.cases.find((c) => c.findingId === "nonai-sentinel-备注");
      const zeroCase = st.cases.find((c) => c.findingId === "nonai-zero-sentinel-金额");
      const exactDupCase = st.cases.find((c) => c.findingId === "nonai-exact-dup-rows");
      const dupPkCase = st.cases.find((c) => c.findingId?.startsWith("nonai-dup-pk-"));
      const metricMixCase = st.cases.find((c) => c.findingId === "nonai-metric-mix-数值");
      assert.ok(sentinelCase, "expected sentinel case on 收费标准");
      assert.ok(approvedSentinelCase, "expected sentinel case on 备注");
      assert.ok(zeroCase, "expected zero-sentinel case on 金额");
      assert.ok(exactDupCase, "expected exact duplicate rows case");
      assert.ok(dupPkCase, "expected duplicate PK conflict case");
      assert.ok(metricMixCase, "expected metric mix case on 数值");

      // 1) Reject sentinel case preserving '无'
      const rSent = await fetch(`${studio.url}/api/cases/${encodeURIComponent(sentinelCase.caseId)}/decide`, {
        method: "POST",
        headers: sessHeaders,
        body: JSON.stringify({
          to: "REJECTED",
          sourceSha256: st.sourceSha256,
          caseVersion: sentinelCase.caseVersion,
          reason: "「无」表示免费停放，属于有效业务值",
        }),
      });
      assert.equal(rSent.status, 200);

      // 1b) Approve sentinel case on 备注 -> treatedAsSentinel recorded
      const rSentApprove = await fetch(
        `${studio.url}/api/cases/${encodeURIComponent(approvedSentinelCase.caseId)}/decide`,
        {
          method: "POST",
          headers: sessHeaders,
          body: JSON.stringify({
            to: "APPROVED",
            sourceSha256: st.sourceSha256,
            caseVersion: approvedSentinelCase.caseVersion,
            reason: "将「暂无信息」转为 NULL",
          }),
        },
      );
      assert.equal(rSentApprove.status, 200);

      // 2) Reject zero-sentinel case with numeric bounds + explicit force_exclude privacyDecision
      const rZero = await fetch(`${studio.url}/api/cases/${encodeURIComponent(zeroCase.caseId)}/decide`, {
        method: "POST",
        headers: sessHeaders,
        body: JSON.stringify({
          to: "REJECTED",
          sourceSha256: st.sourceSha256,
          caseVersion: zeroCase.caseVersion,
          reason: "金额允许为0，允许低至 0，允许高达 5000",
          privacyDecision: "force_exclude",
        }),
      });
      assert.equal(rZero.status, 200);

      // 3) Approve exact duplicate case -> decision='deduplicated' & conflictRoute='deduplicate_exact'
      const rDup = await fetch(`${studio.url}/api/cases/${encodeURIComponent(exactDupCase.caseId)}/decide`, {
        method: "POST",
        headers: sessHeaders,
        body: JSON.stringify({
          to: "APPROVED",
          sourceSha256: st.sourceSha256,
          caseVersion: exactDupCase.caseVersion,
          reason: "批准全列精确去重",
        }),
      });
      assert.equal(rDup.status, 200);

      // 4) Quarantine PK conflict -> decision='quarantined' & conflictRoute='quarantine'
      const rQuar = await fetch(`${studio.url}/api/cases/${encodeURIComponent(dupPkCase.caseId)}/decide`, {
        method: "POST",
        headers: sessHeaders,
        body: JSON.stringify({
          to: "QUARANTINED",
          sourceSha256: st.sourceSha256,
          caseVersion: dupPkCase.caseVersion,
          reason: "同记录编号金额不一致，执行隔离",
        }),
      });
      assert.equal(rQuar.status, 200);

      // 5) Reject metric-mix case -> metricMixProtected.requireFilterOnAggregate === false
      const rMix = await fetch(`${studio.url}/api/cases/${encodeURIComponent(metricMixCase.caseId)}/decide`, {
        method: "POST",
        headers: sessHeaders,
        body: JSON.stringify({
          to: "REJECTED",
          sourceSha256: st.sourceSha256,
          caseVersion: metricMixCase.caseVersion,
          reason: "内部汇总场景不需要强制过滤",
        }),
      });
      assert.equal(rMix.status, 200);

      // Inspect persisted golden_regression.jsonl entries directly via RuleStore
      const regressions = studio.ruleStore.readRegressions();
      const sentEntry = regressions.find((e) => e.caseId === sentinelCase.caseId);
      assert.ok(sentEntry);
      assert.equal(sentEntry.decision, "rejected");
      assert.equal(sentEntry.datasetKey, st.sourceSha256);
      assert.deepEqual(sentEntry.preservedTokens, ["无"]);

      const sentApprovedEntry = regressions.find((e) => e.caseId === approvedSentinelCase.caseId);
      assert.ok(sentApprovedEntry);
      assert.equal(sentApprovedEntry.decision, "approved");
      assert.ok(
        sentApprovedEntry.treatedAsSentinel && sentApprovedEntry.treatedAsSentinel.includes("暂无信息"),
        "approved sentinel decision must persist treatedAsSentinel",
      );

      const zeroEntry = regressions.find((e) => e.caseId === zeroCase.caseId);
      assert.ok(zeroEntry);
      assert.equal(zeroEntry.decision, "rejected");
      assert.deepEqual(zeroEntry.preservedTokens, ["0"]);
      assert.deepEqual(zeroEntry.numericVerdict, {
        column: "金额",
        allowZero: true,
        min: 0,
        max: 5000,
      });
      assert.equal(zeroEntry.privacyDecision, "force_exclude");

      const dupEntry = regressions.find((e) => e.caseId === exactDupCase.caseId);
      assert.ok(dupEntry);
      assert.equal(dupEntry.decision, "deduplicated");
      assert.equal(dupEntry.conflictRoute, "deduplicate_exact");

      const quarEntry = regressions.find((e) => e.caseId === dupPkCase.caseId);
      assert.ok(quarEntry);
      assert.equal(quarEntry.decision, "quarantined");
      assert.equal(quarEntry.conflictRoute, "quarantine");

      const mixEntry = regressions.find((e) => e.caseId === metricMixCase.caseId);
      assert.ok(mixEntry);
      assert.deepEqual(mixEntry.metricMixProtected, {
        dimensionColumn: "指标名称",
        valueColumn: "数值",
        requireFilterOnAggregate: false,
      });

      // Verify backtest detects contradiction against Studio-recorded preservedTokens & numericVerdict
      const conflictingSentinelRule: ClinicRule = {
        id: "rule-conflict-include-wu",
        type: "sentinel_override",
        stage: "draft",
        enabled: true,
        createdAt: new Date().toISOString(),
        rationale: "测试与历史 preservedTokens 冲突",
        sourceCaseId: "case-external-other",
        column: "收费标准",
        includeTokens: ["无"],
      };
      const conflictingNumericRule: ClinicRule = {
        id: "rule-conflict-disallow-zero",
        type: "numeric_guard",
        stage: "draft",
        enabled: true,
        createdAt: new Date().toISOString(),
        rationale: "测试与历史 numericVerdict.allowZero=true 冲突",
        sourceCaseId: "case-external-other-2",
        column: "金额",
        disallowZero: true,
        action: "quarantine",
      };
      studio.ruleStore.addDraft(conflictingSentinelRule);
      studio.ruleStore.addDraft(conflictingNumericRule);

      const btSent = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(conflictingSentinelRule.id)}/backtest`,
        { method: "POST", headers: sessHeaders, body: "{}" },
      );
      assert.equal(btSent.status, 200);
      const btSentBody = (await btSent.json()) as {
        ok: true;
        data: { summary: { contradictions: number }; report: { canPromoteWithoutForce: boolean } };
      };
      assert.ok(btSentBody.data.summary.contradictions >= 1, "expected contradiction on preservedTokens=['无']");
      assert.equal(btSentBody.data.report.canPromoteWithoutForce, false);

      const btNum = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(conflictingNumericRule.id)}/backtest`,
        { method: "POST", headers: sessHeaders, body: "{}" },
      );
      assert.equal(btNum.status, 200);
      const btNumBody = (await btNum.json()) as {
        ok: true;
        data: { summary: { contradictions: number }; report: { canPromoteWithoutForce: boolean } };
      };
      assert.ok(btNumBody.data.summary.contradictions >= 1, "expected contradiction on numericVerdict.allowZero=true");
      assert.equal(btNumBody.data.report.canPromoteWithoutForce, false);
    } finally {
      await studio?.close();
      await ws.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Wave 1 #2 & Wave 2 #5: backtest anchor binding, refresh on draft/backtested/canary, fail-closed on enforced/archived, and rule archive + SSE", async () => {
    const dir = makeTempDir("dataclinic-w2a-backtest-archive-");
    const runsDir = path.join(dir, "runs");
    const csvPath = path.join(dir, "backtest_lifecycle.csv");
    fs.writeFileSync(
      csvPath,
      [
        "编号,收费标准,金额",
        "A1,无,0",
        "A2,无,0",
        "A3,无,0",
        "A4,无,0",
        "A5,10元,0",
        "A6,20元,50.5",
        "A7,30元,88.25",
      ].join("\n") + "\n",
      "utf8",
    );

    let studio: StudioServerHandle | undefined;
    let sse: SseClientHandle | undefined;
    try {
      studio = await startStudioServer({ runsDir, port: 0 });
      const headers = {
        "Content-Type": "application/json",
        "X-Studio-Token": studio.sessionToken,
      };
      sse = await connectSse(`${studio.url}/api/events?token=${encodeURIComponent(studio.sessionToken)}`);
      await sse.waitFor("connected");

      const openRes = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "path", path: csvPath }),
      });
      assert.equal(openRes.status, 200);
      const openData = ((await openRes.json()) as { data: { sessionId: string; runId: string } }).data;
      const sessHeaders = { ...headers, "X-Studio-Session-Id": openData.sessionId };

      const st0 = (await (await fetch(`${studio.url}/api/state`, { headers: sessHeaders })).json()) as {
        sourceSha256: string;
        cases: StudioCaseSummary[];
      };
      const zeroCase = st0.cases.find((c) => c.findingId === "nonai-zero-sentinel-金额")!;
      const sentCase = st0.cases.find((c) => c.findingId === "nonai-sentinel-收费标准")!;
      assert.ok(zeroCase && sentCase);

      // Distill without autoBacktest so rule stays in `draft`
      const distillRes = await fetch(`${studio.url}/api/rules/distill`, {
        method: "POST",
        headers: sessHeaders,
        body: JSON.stringify({
          caseId: zeroCase.caseId,
          reason: "金额为0表示免费，不要把0当成伪空值",
          rejectFirst: true,
          autoBacktest: false,
          sourceSha256: st0.sourceSha256,
          caseVersion: zeroCase.caseVersion,
        }),
      });
      assert.equal(distillRes.status, 200);
      const distilled = ((await distillRes.json()) as {
        data: { ruleId: string; rule: ClinicRule; caseVersion: string };
      }).data;
      assert.equal(distilled.rule.stage, "draft");

      // 1) Backtest draft -> backtested (anchors current regression ledger head)
      const btDraft = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(distilled.ruleId)}/backtest`,
        { method: "POST", headers: sessHeaders, body: "{}" },
      );
      assert.equal(btDraft.status, 200);
      const btDraftBody = (await btDraft.json()) as { data: { rule: ClinicRule } };
      assert.equal(btDraftBody.data.rule.stage, "backtested");
      const rulesFileAfterDraft = studio.ruleStore.read();
      assert.ok(rulesFileAfterDraft.backtestAnchors?.[distilled.ruleId], "backtest anchor must be persisted");

      // 2) Refresh backtest while already in `backtested` stage
      const btRefreshBacktested = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(distilled.ruleId)}/backtest`,
        { method: "POST", headers: sessHeaders, body: "{}" },
      );
      assert.equal(btRefreshBacktested.status, 200);
      assert.equal(
        ((await btRefreshBacktested.json()) as { data: { rule: ClinicRule } }).data.rule.stage,
        "backtested",
      );

      // 3) Promote backtested -> canary
      const commitCanary = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(distilled.ruleId)}/commit`,
        {
          method: "POST",
          headers: sessHeaders,
          body: JSON.stringify({
            caseId: zeroCase.caseId,
            sourceSha256: st0.sourceSha256,
            caseVersion: distilled.caseVersion,
            stage: "canary",
          }),
        },
      );
      assert.equal(commitCanary.status, 200);
      const canaryCaseVer = ((await commitCanary.json()) as { data: { caseVersion: string } }).data
        .caseVersion;

      // 4) Append another human decision -> regression head advances, making canary anchor stale
      const decideOther = await fetch(
        `${studio.url}/api/cases/${encodeURIComponent(sentCase.caseId)}/decide`,
        {
          method: "POST",
          headers: sessHeaders,
          body: JSON.stringify({
            to: "REJECTED",
            sourceSha256: st0.sourceSha256,
            caseVersion: sentCase.caseVersion,
            reason: "「无」在此表保留",
          }),
        },
      );
      assert.equal(decideOther.status, 200);

      // Attempting canary -> enforced before refreshing backtest MUST fail with 409 STALE_CASE_VERSION
      const staleEnforce = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(distilled.ruleId)}/commit`,
        {
          method: "POST",
          headers: sessHeaders,
          body: JSON.stringify({
            caseId: zeroCase.caseId,
            sourceSha256: st0.sourceSha256,
            caseVersion: canaryCaseVer,
            stage: "enforced",
            confirmCapability: true,
          }),
        },
      );
      assert.equal(staleEnforce.status, 409);
      assert.equal(
        ((await staleEnforce.json()) as { error: { code: string } }).error.code,
        "STALE_CASE_VERSION",
      );

      // 5) Refresh backtest while in `canary` stage -> updates backtestSummary + anchor cleanly!
      const btRefreshCanary = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(distilled.ruleId)}/backtest`,
        { method: "POST", headers: sessHeaders, body: "{}" },
      );
      assert.equal(btRefreshCanary.status, 200);
      assert.equal(
        ((await btRefreshCanary.json()) as { data: { rule: ClinicRule } }).data.rule.stage,
        "canary",
      );

      // Now canary -> enforced succeeds!
      const promoteEnforced = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(distilled.ruleId)}/commit`,
        {
          method: "POST",
          headers: sessHeaders,
          body: JSON.stringify({
            caseId: zeroCase.caseId,
            sourceSha256: st0.sourceSha256,
            caseVersion: canaryCaseVer,
            stage: "enforced",
            confirmCapability: true,
          }),
        },
      );
      assert.equal(promoteEnforced.status, 200);

      // 6) Backtest on `enforced` rule MUST fail closed (400 ILLEGAL_TRANSITION)
      const btEnforced = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(distilled.ruleId)}/backtest`,
        { method: "POST", headers: sessHeaders, body: "{}" },
      );
      assert.equal(btEnforced.status, 400);
      assert.equal(
        ((await btEnforced.json()) as { error: { code: string } }).error.code,
        "ILLEGAL_TRANSITION",
      );

      // 7) Wave 2 #5: POST /api/rules/:id/archive transitions enforced -> archived & broadcasts SSE `rule_archived`
      const archWait = sse.waitFor("rule_archived");
      const archiveRes = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(distilled.ruleId)}/archive`,
        { method: "POST", headers: sessHeaders, body: "{}" },
      );
      assert.equal(archiveRes.status, 200);
      const archiveBody = (await archiveRes.json()) as {
        ok: true;
        data: { ruleId: string; rule: ClinicRule; rules: ClinicRule[] };
      };
      assert.equal(archiveBody.data.ruleId, distilled.ruleId);
      assert.equal(archiveBody.data.rule.stage, "archived");
      assert.equal(archiveBody.data.rule.enabled, false);
      assert.equal(archiveBody.data.rules.length, 1);

      const archEv = await archWait;
      const archPayload = (archEv.data as { payload: { ruleId: string; stage: string } }).payload;
      assert.equal(archPayload.ruleId, distilled.ruleId);
      assert.equal(archPayload.stage, "archived");

      // Re-archiving or backtesting an `archived` rule fails closed with 400 ILLEGAL_TRANSITION
      const archiveAgain = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(distilled.ruleId)}/archive`,
        { method: "POST", headers: sessHeaders, body: "{}" },
      );
      assert.equal(archiveAgain.status, 400);

      const btArchived = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(distilled.ruleId)}/backtest`,
        { method: "POST", headers: sessHeaders, body: "{}" },
      );
      assert.equal(btArchived.status, 400);
    } finally {
      sse?.close();
      await studio?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Wave 1 #3 & Wave 2 #2/#3/#4: compile pending block (409 PENDING_CASES_BLOCK), allowPending, rule reconcile, live healthIndex & redacted trialDiffs", async () => {
    const dir = makeTempDir("dataclinic-w2a-compile-state-");
    const runsDir = path.join(dir, "runs");
    const csvPath = path.join(dir, "health_and_compile.csv");
    fs.writeFileSync(
      csvPath,
      [
        "编号,姓名,联系电话,收费标准,金额",
        "P1,张三,13812345678,暂无信息,0",
        "P2,李四,13912345678,无,0",
        "P3,王五,13712345678,5元/时,0",
        "P4,赵六,13612345678,10元/时,0",
        "P5,钱七,13512345678,10元/时,0",
        "P6,孙八,13412345678,10元/时,100.5",
        "P7,周九,13312345678,10元/时,150.25",
      ].join("\n") + "\n",
      "utf8",
    );

    let studio: StudioServerHandle | undefined;
    try {
      studio = await startStudioServer({ runsDir, port: 0 });
      const headers = {
        "Content-Type": "application/json",
        "X-Studio-Token": studio.sessionToken,
      };

      // Pre-session GET /api/state contract
      const preStateText = await (await fetch(`${studio.url}/api/state`, { headers })).text();
      assert.equal(preStateText.includes("/Users/"), false, "pre-session /api/state must not leak host paths");
      const preState = JSON.parse(preStateText) as {
        hasSession: boolean;
        healthIndex: StudioHealthSummary | null;
        pendingCount: number;
        pendingCaseIds: string[];
        datasetKey: string | null;
        nerStatus: StudioNerStatus;
      };
      assert.equal(preState.hasSession, false);
      assert.equal(preState.healthIndex, null);
      assert.equal(preState.pendingCount, 0);
      assert.deepEqual(preState.pendingCaseIds, []);
      assert.equal(preState.datasetKey, null);
      assert.equal(typeof preState.nerStatus.available, "boolean");
      assert.equal(typeof preState.nerStatus.modelDirPresent, "boolean");
      assert.ok(
        preState.nerStatus.engine === "onnx-local" || preState.nerStatus.engine === "regex-fallback",
      );

      // Open dirty table
      const openRes = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "path", path: csvPath }),
      });
      assert.equal(openRes.status, 200);
      const openData = ((await openRes.json()) as { data: { sessionId: string; runId: string } }).data;
      const sessHeaders = { ...headers, "X-Studio-Session-Id": openData.sessionId };

      // Upgraded GET /api/state checks
      const stateRaw = await (await fetch(`${studio.url}/api/state`, { headers: sessHeaders })).text();
      assert.equal(stateRaw.includes("/Users/"), false, "/api/state must not leak /Users/ paths");
      assert.equal(stateRaw.includes("gb_48562_score"), false, "must never emit gb_48562_score");
      assert.equal(stateRaw.includes("13812345678"), false, "/api/state must redact phone PII");
      assert.equal(stateRaw.includes("张三"), false, "/api/state must redact name PII");

      const st1 = JSON.parse(stateRaw) as {
        sourceSha256: string;
        healthIndex: StudioHealthSummary;
        pendingCount: number;
        pendingCaseIds: string[];
        datasetKey: string | null;
        nerStatus: StudioNerStatus;
        cases: StudioCaseSummary[];
      };
      assert.ok(st1.pendingCount >= 2);
      assert.equal(st1.pendingCaseIds.length, st1.pendingCount);
      assert.equal(st1.datasetKey, st1.sourceSha256);
      assert.ok(st1.healthIndex);
      assert.ok(st1.healthIndex.subMetrics);
      assert.equal(st1.healthIndex.dimensions?.length, 4);
      assert.deepEqual(
        st1.healthIndex.dimensions?.map((d) => [d.key, d.label, d.weight]),
        [
          ["metadata_alignment", "元数据对齐", 0.2],
          ["schema_completeness", "模式完整性", 0.3],
          ["format_consistency", "格式一致性", 0.2],
          ["topology_integrity", "拓扑与约束", 0.3],
        ],
      );
      assert.ok(st1.healthIndex.afterEstimate);
      assert.equal(
        st1.healthIndex.afterEstimate.lift,
        Number((st1.healthIndex.afterEstimate.score - st1.healthIndex.score).toFixed(1)),
      );
      assert.ok(st1.healthIndex.complianceNotice?.includes("data_health_index"));

      // Upgraded GET /api/cases: every case carries redacted `trialDiffs` array (defaults to [])
      const casesText = await (await fetch(`${studio.url}/api/cases`, { headers: sessHeaders })).text();
      assert.equal(casesText.includes("13812345678"), false, "/api/cases must not leak raw phone");
      assert.equal(casesText.includes("张三"), false, "/api/cases must not leak raw name");
      const casesJson = JSON.parse(casesText) as { ok: true; cases: StudioCaseSummary[] };
      assert.ok(casesJson.cases.length >= 2);
      for (const c of casesJson.cases) {
        assert.ok(Array.isArray(c.trialDiffs), `case ${c.caseId} must have trialDiffs array`);
      }
      const sentCase = casesJson.cases.find((c) => c.findingId === "nonai-sentinel-收费标准")!;
      assert.ok(sentCase.trialDiffs.length > 0, "sentinel case must include SAVEPOINT preview trialDiffs");

      // Default POST /api/compile MUST block with 409 PENDING_CASES_BLOCK while pending cases exist
      const blockedCompile = await fetch(`${studio.url}/api/compile`, {
        method: "POST",
        headers: sessHeaders,
        body: "{}",
      });
      assert.equal(blockedCompile.status, 409);
      const blockedBody = (await blockedCompile.json()) as {
        ok: false;
        error: { code: string; message: string; pendingCount: number; pendingCaseIds: string[] };
      };
      assert.equal(blockedBody.ok, false);
      assert.equal(blockedBody.error.code, "PENDING_CASES_BLOCK");
      assert.equal(blockedBody.error.pendingCount, st1.pendingCount);
      assert.deepEqual(blockedBody.error.pendingCaseIds, st1.pendingCaseIds);

      // POST /api/compile with { allowPending: true } succeeds and returns healthIndex
      const allowedCompile = await fetch(`${studio.url}/api/compile`, {
        method: "POST",
        headers: sessHeaders,
        body: JSON.stringify({ allowPending: true }),
      });
      assert.equal(allowedCompile.status, 200);
      const allowedBody = (await allowedCompile.json()) as {
        ok: true;
        conservation: { raw: number; clean: number; quarantined: number; deduplicated: number };
        audit: { seq: number; entryHash: string };
        healthIndex: StudioHealthSummary;
      };
      assert.equal(allowedBody.ok, true);
      assert.equal(allowedBody.conservation.raw, 7);
      assert.ok(allowedBody.healthIndex?.subMetrics);
      assert.equal(allowedBody.healthIndex?.dimensions?.length, 4);
      assert.ok(allowedBody.healthIndex?.afterEstimate);

      // Approve sentinel case -> live afterEstimate lifts immediately on GET /api/state
      const beforeAfterEst = st1.healthIndex.afterEstimate!.score;
      const approveSent = await fetch(
        `${studio.url}/api/cases/${encodeURIComponent(sentCase.caseId)}/decide`,
        {
          method: "POST",
          headers: sessHeaders,
          body: JSON.stringify({
            to: "APPROVED",
            sourceSha256: st1.sourceSha256,
            caseVersion: sentCase.caseVersion,
            reason: "清洗明确占位词",
          }),
        },
      );
      assert.equal(approveSent.status, 200);
      const st2 = (await (await fetch(`${studio.url}/api/state`, { headers: sessHeaders })).json()) as {
        healthIndex: StudioHealthSummary;
        pendingCount: number;
        cases: StudioCaseSummary[];
      };
      assert.equal(st2.pendingCount, st1.pendingCount - 1);
      assert.ok(
        st2.healthIndex.afterEstimate!.score > beforeAfterEst,
        `expected afterEstimate to lift after approving sentinel repair (${beforeAfterEst} -> ${st2.healthIndex.afterEstimate!.score})`,
      );
      assert.ok(st2.healthIndex.afterEstimate!.lift > 0);

      // Enforce rule covering the remaining zero-sentinel pending case WITHOUT manually deciding it,
      // then call POST /api/compile with default allowPending=false -> reconcile drops rule-covered pending case and compiles!
      const zeroCase = st2.cases.find((c) => c.findingId === "nonai-zero-sentinel-金额")!;
      assert.equal(zeroCase.status, "AWAITING_HUMAN");
      const suppressRule: ClinicRule = {
        id: "rule-suppress-zero-amount",
        type: "sentinel_override",
        stage: "draft",
        enabled: true,
        createdAt: new Date().toISOString(),
        rationale: "金额为0有效，排除0占位",
        sourceCaseId: zeroCase.caseId,
        column: "金额",
        excludeTokens: ["0"],
      };
      studio.ruleStore.addDraft(suppressRule);
      const btRes = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(suppressRule.id)}/backtest`,
        { method: "POST", headers: sessHeaders, body: "{}" },
      );
      assert.equal(btRes.status, 200);
      studio.ruleStore.transitionStage(suppressRule.id, "canary", {
        actor: "human-operator",
        confirmed: true,
      });
      studio.ruleStore.transitionStage(suppressRule.id, "enforced", {
        actor: "human-operator",
        confirmed: true,
      });

      const compileReconciled = await fetch(`${studio.url}/api/compile`, {
        method: "POST",
        headers: sessHeaders,
        body: "{}",
      });
      assert.equal(
        compileReconciled.status,
        200,
        "compile with active rule covering remaining pending case must reconcile & succeed without allowPending",
      );
      const stAfterReconcile = (await (
        await fetch(`${studio.url}/api/state`, { headers: sessHeaders })
      ).json()) as { pendingCount: number; cases: StudioCaseSummary[] };
      assert.equal(stAfterReconcile.pendingCount, 0);
      assert.equal(
        stAfterReconcile.cases.some((c) => c.findingId === "nonai-zero-sentinel-金额"),
        false,
        "reconciled manifest must persist removal of rule-covered stale case",
      );

      // Major #2: DETECTED & TRIALED cases are non-overridable -> 400 ILLEGAL_TRANSITION (never 409 PENDING_CASES_BLOCK), even with allowPending: true
      const manifestPath = path.join(runsDir, openData.runId, "cases_manifest.json");
      const existingCases = studio.caseStore.read();
      for (const unreadyStatus of ["DETECTED", "TRIALED"] as const) {
        const unreadyCase: Case = {
          caseId: `case-${unreadyStatus.toLowerCase()}-block`,
          sourceSha256: st1.sourceSha256,
          status: unreadyStatus,
          findingId: sentCase.findingId,
          updatedAt: new Date().toISOString(),
        };
        writeManifest(manifestPath, [...existingCases, unreadyCase]);
        const blockedDefault: Response = await fetch(`${studio.url}/api/compile`, {
          method: "POST",
          headers: sessHeaders,
          body: "{}",
        });
        assert.equal(blockedDefault.status, 400);
        const blockedDefBody = (await blockedDefault.json()) as {
          error: { code: string };
        };
        assert.equal(blockedDefBody.error.code, "ILLEGAL_TRANSITION");

        const blockedOverride: Response = await fetch(`${studio.url}/api/compile`, {
          method: "POST",
          headers: sessHeaders,
          body: JSON.stringify({ allowPending: true }),
        });
        assert.equal(blockedOverride.status, 400);
        const blockedOvBody = (await blockedOverride.json()) as {
          error: { code: string };
        };
        assert.equal(blockedOvBody.error.code, "ILLEGAL_TRANSITION");
      }
      writeManifest(manifestPath, existingCases);
    } finally {
      await studio?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Wave 1 #4: preserves untrimmed sheetName with leading/trailing spaces across open, settings switch, runs list, and restore", async () => {
    const dir = makeTempDir("dataclinic-w2a-untrimmed-sheet-");
    const runsDir = path.join(dir, "runs");
    const xlsxPath = path.join(dir, "spaced_sheets.xlsx");
    const sheetA = "Sheet A ";
    const sheetB = " Sheet B";
    const buf = buildXlsxBuffer([
      {
        name: sheetA,
        headers: ["编号", "城市", "数量"],
        rows: [
          ["S1", "杭州", 10],
          ["S2", "宁波", 20],
        ],
      },
      {
        name: sheetB,
        headers: ["编号", "行业", "营收"],
        rows: [
          ["B1", "制造", 100],
          ["B2", "软件", 200],
        ],
      },
    ]);
    fs.writeFileSync(xlsxPath, buf);

    let studio: StudioServerHandle | undefined;
    try {
      studio = await startStudioServer({ runsDir, port: 0 });
      const headers = {
        "Content-Type": "application/json",
        "X-Studio-Token": studio.sessionToken,
      };

      const openA = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "path", path: xlsxPath, sheet: sheetA }),
      });
      assert.equal(openA.status, 200);
      const dataA = ((await openA.json()) as {
        data: { sessionId: string; runId: string; sheetName: string; availableSheets: string[] };
      }).data;
      assert.equal(dataA.sheetName, sheetA);
      assert.deepEqual(dataA.availableSheets, [sheetA, sheetB]);

      const stateA = (await (
        await fetch(`${studio.url}/api/state`, {
          headers: { ...headers, "X-Studio-Session-Id": dataA.sessionId },
        })
      ).json()) as { sheetName: string; datasetKey: string };
      assert.equal(stateA.sheetName, sheetA);
      assert.ok(stateA.datasetKey.endsWith(`:sheet:${sheetA}`));

      // Switch to sheetB with leading space via /api/session/settings
      const swB = await fetch(`${studio.url}/api/session/settings`, {
        method: "POST",
        headers: { ...headers, "X-Studio-Session-Id": dataA.sessionId },
        body: JSON.stringify({ sheet: sheetB }),
      });
      assert.equal(swB.status, 200);
      const dataB = ((await swB.json()) as {
        data: { sessionId: string; runId: string; sheetName: string };
      }).data;
      assert.equal(dataB.sheetName, sheetB);

      // GET /api/runs preserves untrimmed sheet names
      const runsResp = (await (await fetch(`${studio.url}/api/runs`, { headers })).json()) as {
        data: { runs: Array<{ runId: string; sheetName: string | null }> };
      };
      assert.equal(runsResp.data.runs.find((r) => r.runId === dataA.runId)?.sheetName, sheetA);
      assert.equal(runsResp.data.runs.find((r) => r.runId === dataB.runId)?.sheetName, sheetB);

      // Restore runA via mode: "run"
      const restoreA = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "run", runId: dataA.runId }),
      });
      assert.equal(restoreA.status, 200);
      const restoredData = ((await restoreA.json()) as { data: { sheetName: string } }).data;
      assert.equal(restoredData.sheetName, sheetA);
    } finally {
      await studio?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Wave 2 #6: tamper-drill, ner-sandbox, batch-recheck, export-delivery (+download security), and demo-presets", async () => {
    const dir = makeTempDir("dataclinic-w2a-endpoints-");
    const runsDir = path.join(dir, "runs");
    const fakeRepo = path.join(dir, "repo");
    fs.mkdirSync(path.join(fakeRepo, "examples", "sample-data"), { recursive: true });
    const sampleCsv = path.join(fakeRepo, "examples", "sample-data", "demo_clinic.csv");
    fs.writeFileSync(
      sampleCsv,
      [
        "编号,姓名,联系电话,指标名称,数值,备注",
        "D1,张三,13812345678,客流量,120,正常",
        "D2,李四,13912345678,客流量,150,正常",
        "D3,王五,13712345678,满意度(%),92,暂无信息",
        "D4,赵六,13612345678,满意度(%),88,正常",
      ].join("\n") + "\n",
      "utf8",
    );
    // Plant a symlink in examples to verify discoverDemoDatasets skips symlinks safely
    const externalSecretCsv = path.join(dir, "outside.csv");
    fs.writeFileSync(externalSecretCsv, "id,v\n1,2\n", "utf8");
    fs.symlinkSync(externalSecretCsv, path.join(fakeRepo, "examples", "sample-data", "symlink_escape.csv"));

    // Multi-sheet workbook for batch-recheck
    const wbPath = path.join(dir, "multi_sheet.xlsx");
    fs.writeFileSync(
      wbPath,
      buildXlsxBuffer([
        {
          name: "洁净表",
          headers: ["编号", "城市", "数量"],
          rows: [
            ["C1", "杭州", 10],
            ["C2", "宁波", 20],
          ],
        },
        {
          name: "脏数据表",
          headers: ["编号", "说明", "金额"],
          rows: [
            ["M1", "暂无信息", "0"],
            ["M2", "暂无信息", "0"],
            ["M3", "暂无信息", "0"],
            ["M4", "暂无信息", "0"],
            ["M5", "暂无信息", "0"],
          ],
        },
      ]),
    );

    const nerInferCalls: string[] = [];
    let studio: StudioServerHandle | undefined;
    try {
      studio = await startStudioServer({
        runsDir,
        repoRoot: fakeRepo,
        port: 0,
        nerBackend: {
          async infer(text: string) {
            nerInferCalls.push(text);
            const idx = text.indexOf("王小明");
            if (idx === -1) return [];
            return [{ kind: "NAME", start: idx, end: idx + 3, confidence: 0.96 }];
          },
        },
      });
      const headers = {
        "Content-Type": "application/json",
        "X-Studio-Token": studio.sessionToken,
      };

      // --- 1. GET /api/demo-presets (before session) ---
      const presetsPreRes = await fetch(`${studio.url}/api/demo-presets`, { headers });
      assert.equal(presetsPreRes.status, 200);
      const presetsPre = ((await presetsPreRes.json()) as {
        ok: true;
        data: StudioDemoPresetsResult;
      }).data;
      assert.ok(presetsPre.datasets.some((d) => d.fileName === "demo_clinic.csv"));
      assert.equal(
        presetsPre.datasets.some((d) => d.fileName === "symlink_escape.csv"),
        false,
        "demo-presets must skip symlinks",
      );
      assert.equal(presetsPre.sqlProbes.length, 4);
      assert.deepEqual(
        presetsPre.sqlProbes.map((p) => [p.category, p.expectBlocked]),
        [
          ["safe", false],
          ["pii", true],
          ["raw_or_mix", true],
          ["dml", true],
        ],
      );

      // --- 2. POST /api/privacy/ner-sandbox ---
      const emptySandbox = await fetch(`${studio.url}/api/privacy/ner-sandbox`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "   " }),
      });
      assert.equal(emptySandbox.status, 400);

      const longSandbox = await fetch(`${studio.url}/api/privacy/ner-sandbox`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "a".repeat(8193) }),
      });
      assert.equal(longSandbox.status, 400);

      const sandboxText = "联系人王小明，手机 13812345678，邮箱 alice@example.com，证件 11010519491231002X";
      const nerRes = await fetch(`${studio.url}/api/privacy/ner-sandbox`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: sandboxText, sensitiveCols: ["备注"] }),
      });
      assert.equal(nerRes.status, 200);
      const nerRaw = await nerRes.text();
      for (const secret of ["王小明", "13812345678", "alice@example.com", "11010519491231002X"]) {
        assert.equal(nerRaw.includes(secret), false, `ner-sandbox leaked raw PII: ${secret}`);
      }
      const nerBody = (JSON.parse(nerRaw) as { ok: true; data: StudioNerSandboxResult }).data;
      assert.equal(nerBody.engine, "onnx-local");
      assert.equal(nerBody.nerLoaded, true);
      assert.ok(nerBody.stats.totalSpans >= 4);
      assert.ok(nerBody.entities.some((e) => e.kind === "PHONE" && e.detector === "value-rules"));
      assert.ok(nerBody.entities.some((e) => e.kind === "EMAIL"));
      assert.ok(nerBody.entities.some((e) => e.kind === "ID_CARD"));
      assert.ok(nerBody.entities.some((e) => e.kind === "NAME" && e.detector === "ner" && e.suspected === true));
      assert.ok(nerInferCalls.length >= 1);

      // --- 3. Open sampleCsv & test demo-presets adapted SQL probes against /api/probe-query ---
      const openSample = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "path", path: sampleCsv }),
      });
      assert.equal(openSample.status, 200);
      const sampleSession = ((await openSample.json()) as {
        data: { sessionId: string; runId: string };
      }).data;
      const sessHeaders = { ...headers, "X-Studio-Session-Id": sampleSession.sessionId };

      const presetsActive = ((await (
        await fetch(`${studio.url}/api/demo-presets`, { headers: sessHeaders })
      ).json()) as { ok: true; data: StudioDemoPresetsResult }).data;
      assert.equal(presetsActive.sqlProbes.length, 4);
      for (const probe of presetsActive.sqlProbes) {
        const probeRes: Response = await fetch(`${studio.url}/api/probe-query`, {
          method: "POST",
          headers: sessHeaders,
          body: JSON.stringify({ sql: probe.sql }),
        });
        if (probe.expectBlocked) {
          assert.equal(probeRes.status, 400, `probe ${probe.id} should be blocked: ${probe.sql}`);
        } else {
          assert.equal(probeRes.status, 200, `probe ${probe.id} should succeed: ${probe.sql}`);
        }
      }

      // --- 4. POST /api/tamper-drill (non-destructive isolated drill) ---
      const runDir = path.join(runsDir, sampleSession.runId);
      const liveDbPath = path.join(runDir, "verified_gate.duckdb");
      const liveReceiptPath = path.join(runDir, "gate_receipt.json");
      const dbShaBefore = sha256File(liveDbPath);
      const receiptShaBefore = sha256File(liveReceiptPath);

      const drillRes = await fetch(`${studio.url}/api/tamper-drill`, {
        method: "POST",
        headers: sessHeaders,
        body: "{}",
      });
      assert.equal(drillRes.status, 200);
      const drillRaw = await drillRes.text();
      assert.equal(drillRaw.includes(runDir), false, "tamper-drill must scrub live outDir path");
      assert.equal(drillRaw.includes("/Users/"), false, "tamper-drill must scrub host paths");
      const drillData = (JSON.parse(drillRaw) as { ok: true; data: StudioTamperDrillResult }).data;
      assert.equal(drillData.intactBefore, true);
      assert.equal(drillData.tamperedDetected, true);
      assert.match(drillData.originalHeadHash ?? "", /^[a-f0-9]{64}$/);
      assert.equal(drillData.errorCode, "CHAIN_BROKEN");
      assert.ok(drillData.errorMessage && drillData.errorMessage.length > 0);
      assert.equal(drillData.steps.length, 3);
      assert.equal(drillData.steps[0].status, "pass");
      assert.equal(drillData.steps[2].status, "blocked");

      // Live gate files MUST be byte-for-byte untouched and still pass 6/6 verify checks
      assert.equal(sha256File(liveDbPath), dbShaBefore);
      assert.equal(sha256File(liveReceiptPath), receiptShaBefore);
      const verifyAfterDrill = (await (
        await fetch(`${studio.url}/api/verify`, { headers: sessHeaders })
      ).json()) as { gate: { ok: boolean; allChecksPassed: boolean } };
      assert.equal(verifyAfterDrill.gate.ok, true);
      assert.equal(verifyAfterDrill.gate.allChecksPassed, true);

      // --- 5. POST /api/export-delivery & GET /api/export-delivery/download ---
      const exportAllRes = await fetch(`${studio.url}/api/export-delivery`, {
        method: "POST",
        headers: sessHeaders,
        body: JSON.stringify({ format: "all", escapeFormulas: true }),
      });
      assert.equal(exportAllRes.status, 200);
      const exportData = ((await exportAllRes.json()) as {
        ok: true;
        data: StudioDeliveryExportResult;
      }).data;
      assert.equal(exportData.files.length, 3);
      assert.deepEqual(
        exportData.files.map((f) => f.kind).sort(),
        ["csv", "replay", "xlsx"],
      );
      assert.match(exportData.replaySha256 ?? "", /^[a-f0-9]{64}$/);
      assert.ok(exportData.healthBefore && exportData.healthAfter);
      for (const f of exportData.files) {
        assert.ok(f.sizeBytes > 0);
        assert.ok(f.downloadUrl.startsWith("/api/export-delivery/download?file="));
        assert.equal(f.downloadUrl.includes("token="), false, "downloadUrl must never embed sessionToken");
      }

      // Download security checks: missing token -> 403; query token ONLY -> 403; path traversal -> 400; bad ext -> 400
      const dlNoAuth = await fetch(`${studio.url}${exportData.files[0].downloadUrl}`);
      assert.equal(dlNoAuth.status, 403);
      const dlQueryTokenOnly = await fetch(
        `${studio.url}${exportData.files[0].downloadUrl}&token=${encodeURIComponent(studio.sessionToken)}`,
      );
      assert.equal(dlQueryTokenOnly.status, 403, "download must require X-Studio-Token header, never query token");

      const dlTraversal = await fetch(
        `${studio.url}/api/export-delivery/download?file=${encodeURIComponent("../gate_receipt.json")}`,
        { headers: sessHeaders },
      );
      assert.equal(dlTraversal.status, 400);

      const dlBadExt = await fetch(
        `${studio.url}/api/export-delivery/download?file=${encodeURIComponent("verified_gate.duckdb")}`,
        { headers: sessHeaders },
      );
      assert.equal(dlBadExt.status, 400);

      const dlMissing = await fetch(
        `${studio.url}/api/export-delivery/download?file=${encodeURIComponent("nonexistent.csv")}`,
        { headers: sessHeaders },
      );
      assert.equal(dlMissing.status, 404);

      // Plant symlink inside delivery-pack and verify download rejects it
      const deliveryDir = path.join(runDir, "delivery-pack");
      fs.symlinkSync(externalSecretCsv, path.join(deliveryDir, "evil_link.csv"));
      const dlSymlink = await fetch(
        `${studio.url}/api/export-delivery/download?file=${encodeURIComponent("evil_link.csv")}`,
        { headers: sessHeaders },
      );
      assert.equal(dlSymlink.status, 400);
      fs.unlinkSync(path.join(deliveryDir, "evil_link.csv"));

      // Download each real artifact and verify headers + content
      const xlsxMeta = exportData.files.find((f) => f.kind === "xlsx")!;
      const xlsxDl = await fetch(`${studio.url}${xlsxMeta.downloadUrl}`, { headers: sessHeaders });
      assert.equal(xlsxDl.status, 200);
      assert.equal(xlsxDl.headers.get("x-content-type-options"), "nosniff");
      assert.equal(xlsxDl.headers.get("cache-control"), "no-store");
      assert.ok(xlsxDl.headers.get("content-disposition")?.includes(xlsxMeta.fileName));
      const xlsxBytes = Buffer.from(await xlsxDl.arrayBuffer());
      assert.deepEqual(xlsxBytes.subarray(0, 4), Buffer.from([0x50, 0x4b, 0x03, 0x04]));

      const csvMeta = exportData.files.find((f) => f.kind === "csv")!;
      const csvDl = await fetch(`${studio.url}${csvMeta.downloadUrl}`, { headers: sessHeaders });
      assert.equal(csvDl.status, 200);
      const csvText = await csvDl.text();
      assert.equal(csvText.includes("13812345678"), false, "exported clean CSV must exclude phone PII");

      const replayMeta = exportData.files.find((f) => f.kind === "replay")!;
      const replayDl = await fetch(`${studio.url}${replayMeta.downloadUrl}`, { headers: sessHeaders });
      assert.equal(replayDl.status, 200);
      const replayHtml = await replayDl.text();
      assert.ok(replayHtml.includes("<!doctype html>") || replayHtml.includes("<html"));
      const replayOnDisk = path.join(deliveryDir, replayMeta.fileName);
      const verifiedExport = verifyExportFile(replayOnDisk);
      assert.equal(verifiedExport.ok, true);
      assert.equal(verifiedExport.kind, "replay");

      // Tamper-drill fails closed with 400 SCHEMA_INVALID when gate_receipt.json is removed
      fs.rmSync(liveReceiptPath, { force: true });
      const drillMissingReceipt = await fetch(`${studio.url}/api/tamper-drill`, {
        method: "POST",
        headers: sessHeaders,
        body: "{}",
      });
      assert.equal(drillMissingReceipt.status, 400);
      assert.equal(
        ((await drillMissingReceipt.json()) as { error: { code: string } }).error.code,
        "SCHEMA_INVALID",
      );

      // --- 6. POST /api/batch-recheck (multi-sheet XLSX + CSV recent runs) ---
      const wbShaBefore = sha256File(wbPath);
      const openWb = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "path", path: wbPath, sheet: "洁净表" }),
      });
      assert.equal(openWb.status, 200);
      const wbSession = ((await openWb.json()) as { data: { sessionId: string } }).data;
      const wbHeaders = { ...headers, "X-Studio-Session-Id": wbSession.sessionId };

      const batchMultiRes = await fetch(`${studio.url}/api/batch-recheck`, {
        method: "POST",
        headers: wbHeaders,
        body: "{}",
      });
      assert.equal(batchMultiRes.status, 200);
      const batchMulti = ((await batchMultiRes.json()) as {
        ok: true;
        data: StudioBatchRecheckResult;
      }).data;
      assert.equal(batchMulti.items.length, 2);
      assert.equal(batchMulti.summary.total, 2);
      assert.equal(
        batchMulti.summary.passed + batchMulti.summary.warned + batchMulti.summary.failed,
        batchMulti.summary.total,
      );
      const cleanItem = batchMulti.items.find((i) => i.sheetName === "洁净表")!;
      const dirtyItem = batchMulti.items.find((i) => i.sheetName === "脏数据表")!;
      assert.equal(cleanItem.rowCount, 2);
      assert.equal(cleanItem.status, "pass");
      assert.equal(dirtyItem.rowCount, 5);
      assert.ok(dirtyItem.findingCount > 0);
      assert.ok(dirtyItem.healthScore < cleanItem.healthScore);
      assert.equal(sha256File(wbPath), wbShaBefore, "batch-recheck must never mutate source workbook");

      // Switch back to CSV run and verify batch-recheck checks active CSV + recent runs
      const reopenCsv = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "run", runId: sampleSession.runId }),
      });
      assert.equal(reopenCsv.status, 200);
      const reopenedSessId = ((await reopenCsv.json()) as { data: { sessionId: string } }).data.sessionId;
      const batchCsvRes = await fetch(`${studio.url}/api/batch-recheck`, {
        method: "POST",
        headers: { ...headers, "X-Studio-Session-Id": reopenedSessId },
        body: "{}",
      });
      assert.equal(batchCsvRes.status, 200);
      const batchCsv = ((await batchCsvRes.json()) as {
        ok: true;
        data: StudioBatchRecheckResult;
      }).data;
      assert.ok(batchCsv.items.length >= 2, "CSV batch-recheck should include active source + recent valid runs");
      assert.ok(batchCsv.items.length <= 12);
    } finally {
      await studio?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Wave 2 #6: ner-sandbox lazy local NER or regex-fallback works cleanly without custom nerBackend and closes cleanly", async () => {
    const dir = makeTempDir("dataclinic-w2a-ner-lazy-");
    const runsDir = path.join(dir, "runs");
    let studio: StudioServerHandle | undefined;
    try {
      studio = await startStudioServer({ runsDir, port: 0 });
      const headers = {
        "Content-Type": "application/json",
        "X-Studio-Token": studio.sessionToken,
      };
      const text = "紧急联系人：陈志强，电话 13987654321，邮箱 chen@example.org";
      const res = await fetch(`${studio.url}/api/privacy/ner-sandbox`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text }),
      });
      assert.equal(res.status, 200);
      const raw = await res.text();
      assert.equal(raw.includes("13987654321"), false);
      assert.equal(raw.includes("chen@example.org"), false);
      const body = (JSON.parse(raw) as { ok: true; data: StudioNerSandboxResult }).data;
      assert.ok(body.engine === "onnx-local" || body.engine === "regex-fallback");
      assert.equal(typeof body.nerLoaded, "boolean");
      assert.equal(typeof body.latencyMs, "number");
      assert.ok(body.entities.some((e) => e.kind === "PHONE"));
      assert.ok(body.entities.some((e) => e.kind === "EMAIL"));
      if (body.engine === "onnx-local") {
        assert.equal(body.nerLoaded, true);
        assert.equal(raw.includes("陈志强"), false, "local ONNX NER must redact free-text Chinese person name");
      }
    } finally {
      await studio?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Pre-loaded manifestPath mode also produces upgraded healthIndex & redacted trialDiffs cleanly", async () => {
    const dir = makeTempDir("dataclinic-w2a-preload-");
    const csvPath = path.join(dir, "preload.csv");
    const manifestPath = path.join(dir, "cases_manifest.json");
    const rulesDir = path.join(dir, "rules");
    fs.writeFileSync(
      csvPath,
      [
        "编号,姓名,数量",
        "K1,张三,10.0",
        "K2,李四,20.0",
        "K3,王五,30",
      ].join("\n") + "\n",
      "utf8",
    );
    const ws = await createWorkspace({ sourcePath: csvPath });
    let studio: StudioServerHandle | undefined;
    try {
      const probes = await runDeterministicProbes(ws);
      const gateCases = buildGateCaseFiles(ws.profile, probes.findings, { autoApproveDeterministic: false });
      writeManifest(manifestPath, toStudioCases(gateCases));
      new RuleStore(rulesDir);

      studio = await startStudioServer({
        manifestPath,
        rulesDirOrPath: rulesDir,
        sourcePath: csvPath,
        outDir: dir,
        ws,
        findings: probes.findings,
        port: 0,
      });
      const headers = { "X-Studio-Token": studio.sessionToken };
      const st = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        healthIndex: StudioHealthSummary;
        cases: StudioCaseSummary[];
        pendingCount: number;
      };
      assert.ok(st.healthIndex.subMetrics);
      assert.equal(st.healthIndex.dimensions?.length, 4);
      assert.ok(st.healthIndex.afterEstimate);
      assert.ok(st.cases.length >= 1);
      const floatCase = st.cases.find((c) => c.findingId === "nonai-float-drift-数量")!;
      assert.ok(floatCase.trialDiffs.length >= 1);
      assert.equal(floatCase.trialDiffs[0].before, "10.0");
      assert.equal(floatCase.trialDiffs[0].after, "10");
    } finally {
      await studio?.close();
      await ws.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Regression: PENDING_CASES_BLOCK does not double-count a renumbered pending finding when an active rule suppresses an earlier finding", async () => {
    const dir = makeTempDir("dataclinic-w2a-renumber-");
    const runsDir = path.join(dir, "runs");
    const csvPath = path.join(dir, "renumber.csv");
    fs.writeFileSync(
      csvPath,
      [
        "编号,收费标准,指标名称,数值",
        "N1,无,总收入(亿元),100",
        "N2,无,同比增长率(%),12.5",
        "N3,10元,总收入(亿元),200",
      ].join("\n") + "\n",
      "utf8",
    );

    let studio: StudioServerHandle | undefined;
    try {
      studio = await startStudioServer({ runsDir, port: 0 });
      const headers = {
        "Content-Type": "application/json",
        "X-Studio-Token": studio.sessionToken,
      };
      const openRes = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "path", path: csvPath }),
      });
      assert.equal(openRes.status, 200);
      const { sessionId } = ((await openRes.json()) as { data: { sessionId: string } }).data;
      const sessHeaders = { ...headers, "X-Studio-Session-Id": sessionId };

      const st = (await (await fetch(`${studio.url}/api/state`, { headers: sessHeaders })).json()) as {
        cases: StudioCaseSummary[];
      };
      const sentCase = st.cases.find((c) => c.findingId === "nonai-sentinel-收费标准")!;
      const mixCase = st.cases.find((c) => c.findingId === "nonai-metric-mix-数值")!;
      assert.ok(sentCase && mixCase);

      // Suppress the earlier finding so baseline renumbers the later pending finding (e.g. case-002 -> case-001)
      const rule: ClinicRule = {
        id: "rule-exclude-wu-renumber",
        type: "sentinel_override",
        stage: "draft",
        enabled: true,
        createdAt: new Date().toISOString(),
        rationale: "排除无占位词",
        sourceCaseId: sentCase.caseId,
        column: "收费标准",
        excludeTokens: ["无"],
      };
      studio.ruleStore.addDraft(rule);
      studio.ruleStore.transitionStage(rule.id, "backtested", {
        backtestSummary: { passed: 0, failed: 0, contradictions: 0 },
      });
      studio.ruleStore.transitionStage(rule.id, "canary", {
        actor: "human-operator",
        confirmed: true,
      });
      studio.ruleStore.transitionStage(rule.id, "enforced", {
        actor: "human-operator",
        confirmed: true,
      });

      const blocked = await fetch(`${studio.url}/api/compile`, {
        method: "POST",
        headers: sessHeaders,
        body: "{}",
      });
      assert.equal(blocked.status, 409);
      const body = (await blocked.json()) as {
        ok: false;
        error: { code: string; pendingCount: number; pendingCaseIds: string[] };
      };
      assert.equal(body.error.code, "PENDING_CASES_BLOCK");
      assert.equal(body.error.pendingCount, 1);
      assert.deepEqual(body.error.pendingCaseIds, [mixCase.caseId]);
    } finally {
      await studio?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("P0 #1: distill rejectFirst uses ALLOWED_TRANSITIONS (allows AUTO_APPROVED & QUARANTINED; blocks COMPILED & ARCHIVED)", async () => {
    const dir = makeTempDir("dataclinic-w2a-rejectfirst-guard-");
    const manifestPath = path.join(dir, "cases_manifest.json");
    const rulesDir = path.join(dir, "rules");
    const csvPath = path.join(dir, "rejectfirst_states.csv");
    fs.writeFileSync(
      csvPath,
      [
        "记录编号,收费标准,备注,金额",
        "T1,暂无信息,暂无数据,100",
        "T2,暂无信息,暂无数据,200",
        "T3,10元/时,正常,300",
        "T4,10元/时,正常,400",
        "T5,10元/时,正常,410",
        "T6,10元/时,正常,420",
        "T7,10元/时,正常,430",
        "T8,10元/时,正常,440",
        "T9,10元/时,正常,450",
        "T9,10元/时,正常,550",
      ].join("\n") + "\n",
      "utf8",
    );

    const ws = await createWorkspace({ sourcePath: csvPath });
    let studio: StudioServerHandle | undefined;
    try {
      const probes = await runDeterministicProbes(ws);
      const gateCases = buildGateCaseFiles(ws.profile, probes.findings, {
        autoApproveDeterministic: true,
        autoQuarantineConflicts: true,
      });
      const studioCases = toStudioCases(gateCases);
      const sentCase = studioCases.find((c) => c.findingId === "nonai-sentinel-收费标准");
      const noteCase = studioCases.find((c) => c.findingId === "nonai-sentinel-备注");
      const pkCase = studioCases.find((c) => c.findingId?.startsWith("nonai-dup-pk-"));
      assert.ok(sentCase && noteCase && pkCase);
      assert.equal(sentCase.status, "AUTO_APPROVED");

      const quarantinedPkCase: Case = {
        ...pkCase,
        status: "QUARANTINED",
      };
      const compiledCase: Case = {
        ...noteCase,
        caseId: "case-terminal-compiled",
        status: "COMPILED",
      };
      const archivedCase: Case = {
        ...noteCase,
        caseId: "case-terminal-archived",
        status: "ARCHIVED",
      };
      writeManifest(manifestPath, [sentCase, quarantinedPkCase, compiledCase, archivedCase]);
      new RuleStore(rulesDir);

      studio = await startStudioServer({
        manifestPath,
        rulesDirOrPath: rulesDir,
        sourcePath: csvPath,
        outDir: dir,
        ws,
        findings: probes.findings,
        port: 0,
      });
      const headers = {
        "Content-Type": "application/json",
        "X-Studio-Token": studio.sessionToken,
      };
      const st = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        sourceSha256: string;
        cases: StudioCaseSummary[];
      };

      // 1) AUTO_APPROVED -> rejectFirst succeeds
      const autoCaseView = st.cases.find((c) => c.caseId === sentCase.caseId)!;
      const autoRes = await fetch(`${studio.url}/api/rules/distill`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          caseId: autoCaseView.caseId,
          reason: "列 收费标准 中的「暂无信息」保留原样，不转空",
          rejectFirst: true,
          sourceSha256: st.sourceSha256,
          caseVersion: autoCaseView.caseVersion,
        }),
      });
      assert.equal(autoRes.status, 200, await autoRes.clone().text());
      const autoBody = (await autoRes.json()) as {
        ok: true;
        data: { ruleId: string; caseStatus: string; rule: ClinicRule };
      };
      assert.equal(autoBody.data.caseStatus, "RULE_DRAFTED");
      assert.equal(autoBody.data.rule.type, "sentinel_override");

      // 2) QUARANTINED -> rejectFirst succeeds
      const quarCaseView = st.cases.find((c) => c.caseId === pkCase.caseId)!;
      const quarRes = await fetch(`${studio.url}/api/rules/distill`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          caseId: quarCaseView.caseId,
          reason: "该主键冲突按人工复核路由，先挂起不自动隔离",
          rejectFirst: true,
          sourceSha256: st.sourceSha256,
          caseVersion: quarCaseView.caseVersion,
        }),
      });
      assert.equal(quarRes.status, 200, await quarRes.clone().text());
      const quarBody = (await quarRes.json()) as {
        ok: true;
        data: { ruleId: string; caseStatus: string; rule: ClinicRule };
      };
      assert.equal(quarBody.data.caseStatus, "RULE_DRAFTED");
      assert.equal(quarBody.data.rule.type, "conflict_routing_policy");

      // 3) COMPILED -> blocked with 400 ILLEGAL_TRANSITION
      const compView = st.cases.find((c) => c.caseId === "case-terminal-compiled")!;
      const compRes = await fetch(`${studio.url}/api/rules/distill`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          caseId: compView.caseId,
          reason: "尝试驳回已编译终态案卷",
          rejectFirst: true,
          sourceSha256: st.sourceSha256,
          caseVersion: compView.caseVersion,
        }),
      });
      assert.equal(compRes.status, 400);
      assert.equal(((await compRes.json()) as { error: { code: string } }).error.code, "ILLEGAL_TRANSITION");

      // 4) ARCHIVED -> blocked with 400 ILLEGAL_TRANSITION
      const archView = st.cases.find((c) => c.caseId === "case-terminal-archived")!;
      const archRes = await fetch(`${studio.url}/api/rules/distill`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          caseId: archView.caseId,
          reason: "尝试驳回已归档终态案卷",
          rejectFirst: true,
          sourceSha256: st.sourceSha256,
          caseVersion: archView.caseVersion,
        }),
      });
      assert.equal(archRes.status, 400);
      assert.equal(((await archRes.json()) as { error: { code: string } }).error.code, "ILLEGAL_TRANSITION");
    } finally {
      await studio?.close();
      await ws.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("P0 #2: computeConservation uncompiled fallback counts exact-dup excess rows (not full group count) on AUTO_APPROVED/COMPILED", async () => {
    const dir = makeTempDir("dataclinic-w2a-conservation-dedup-");
    const manifestPath = path.join(dir, "cases_manifest.json");
    const rulesDir = path.join(dir, "rules");
    const csvPath = path.join(dir, "exact_dup_3x.csv");
    // 6 total rows: 1 duplicate group with 3 identical rows -> 2 excess rows deduplicated, 4 clean rows
    fs.writeFileSync(
      csvPath,
      [
        "编号,城市,金额",
        "D1,杭州,100",
        "D1,杭州,100",
        "D1,杭州,100",
        "D2,宁波,200",
        "D3,温州,300",
        "D4,嘉兴,400",
      ].join("\n") + "\n",
      "utf8",
    );

    const ws = await createWorkspace({ sourcePath: csvPath });
    let studio: StudioServerHandle | undefined;
    try {
      const probes = await runDeterministicProbes(ws);
      const dupFinding = probes.findings.find((f) => f.id === "nonai-exact-dup-rows");
      assert.ok(dupFinding, "expected nonai-exact-dup-rows finding");
      assert.equal(dupFinding.affectedCount, 3, "duplicate group spans 3 physical rows");
      assert.match(dupFinding.title, /多余\s*2\s*行/);

      const gateCases = buildGateCaseFiles(ws.profile, probes.findings, {
        autoApproveDeterministic: true,
      });
      const studioCases = toStudioCases(gateCases);
      const dupCase = studioCases.find((c) => c.findingId === "nonai-exact-dup-rows")!;
      assert.equal(dupCase.status, "AUTO_APPROVED");
      writeManifest(manifestPath, studioCases);
      new RuleStore(rulesDir);

      // Start without compiled gate / initialConservation so computeConservation fallback runs
      studio = await startStudioServer({
        manifestPath,
        rulesDirOrPath: rulesDir,
        sourcePath: csvPath,
        ws,
        findings: probes.findings,
        port: 0,
      });
      const headers = { "X-Studio-Token": studio.sessionToken };
      const stAuto = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        conservation: { raw: number; clean: number; quarantined: number; deduplicated: number };
      };
      assert.deepEqual(stAuto.conservation, {
        raw: 6,
        clean: 4,
        quarantined: 0,
        deduplicated: 2,
      });

      // Also verify COMPILED status using uiHints.title fallback (without findings in session)
      writeManifest(manifestPath, [{ ...dupCase, status: "COMPILED" }]);
      await studio.close();
      studio = await startStudioServer({
        manifestPath,
        rulesDirOrPath: rulesDir,
        sourcePath: csvPath,
        ws,
        port: 0,
      });
      const stCompiled = (await (
        await fetch(`${studio.url}/api/state`, {
          headers: { "X-Studio-Token": studio.sessionToken },
        })
      ).json()) as {
        conservation: { raw: number; clean: number; quarantined: number; deduplicated: number };
      };
      assert.deepEqual(stCompiled.conservation, {
        raw: 6,
        clean: 4,
        quarantined: 0,
        deduplicated: 2,
      });
    } finally {
      await studio?.close();
      await ws.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("R1 Blocker #1: canary backtest contradictions block canary->enforced without force, reject stale anchor, and allow explicit force override", async () => {
    const dir = makeTempDir("dataclinic-r1-b1-canary-enforced-");
    const runsDir = path.join(dir, "runs");
    const csvPath = path.join(dir, "canary_contradiction.csv");
    fs.writeFileSync(
      csvPath,
      [
        "id,出境人数,备注",
        "1,0,正常",
        "2,0,正常",
        "3,0,暂无信息",
        "4,0,暂无信息",
        "5,12.5,正常",
        "6,25.25,正常",
      ].join("\n") + "\n",
      "utf8",
    );

    let studio: StudioServerHandle | undefined;
    try {
      studio = await startStudioServer({ runsDir, port: 0 });
      const baseHeaders = {
        "X-Studio-Token": studio.sessionToken,
        "Content-Type": "application/json",
      };
      const openRes = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({ mode: "path", path: csvPath, strategy: "non-ai" }),
      });
      assert.equal(openRes.status, 200);
      const openData = ((await openRes.json()) as { data: { sessionId: string } }).data;
      const sessHeaders = { ...baseHeaders, "X-Studio-Session-Id": openData.sessionId };

      const st0 = (await (await fetch(`${studio.url}/api/state`, { headers: sessHeaders })).json()) as {
        sourceSha256: string;
        cases: StudioCaseSummary[];
      };
      const zeroCase = st0.cases.find((c) => c.findingId === "nonai-zero-sentinel-出境人数");
      assert.ok(zeroCase, "expected zero-sentinel case");

      // 1) draft -> backtested (0 contradictions) -> canary
      const distillRes = await fetch(`${studio.url}/api/rules/distill`, {
        method: "POST",
        headers: sessHeaders,
        body: JSON.stringify({
          caseId: zeroCase.caseId,
          reason: "列 出境人数 中的 '0' 是合法零值，不是缺失值，保留",
          rejectFirst: true,
          autoBacktest: true,
          sourceSha256: st0.sourceSha256,
          caseVersion: zeroCase.caseVersion,
        }),
      });
      assert.equal(distillRes.status, 200);
      const distillData = ((await distillRes.json()) as {
        data: { ruleId: string; caseVersion: string; backtestSummary: { contradictions: number } };
      }).data;
      assert.equal(distillData.backtestSummary.contradictions, 0);

      // Verify backtested -> enforced with force: true STILL fails (must go through canary first)
      const skipCanaryForce = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(distillData.ruleId)}/commit`,
        {
          method: "POST",
          headers: sessHeaders,
          body: JSON.stringify({
            caseId: zeroCase.caseId,
            sourceSha256: st0.sourceSha256,
            caseVersion: distillData.caseVersion,
            stage: "enforced",
            force: true,
            confirmCapability: true,
          }),
        },
      );
      assert.equal(skipCanaryForce.status, 400);
      assert.equal(
        ((await skipCanaryForce.json()) as { error: { code: string } }).error.code,
        "ILLEGAL_TRANSITION",
      );

      // Promote backtested -> canary
      const toCanary = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(distillData.ruleId)}/commit`,
        {
          method: "POST",
          headers: sessHeaders,
          body: JSON.stringify({
            caseId: zeroCase.caseId,
            sourceSha256: st0.sourceSha256,
            caseVersion: distillData.caseVersion,
            stage: "canary",
          }),
        },
      );
      assert.equal(toCanary.status, 200);
      const canaryCaseVersion = ((await toCanary.json()) as { data: { caseVersion: string } }).data
        .caseVersion;

      // 2) Append a conflicting human decision (treating "0" as sentinel on 出境人数)
      studio.ruleStore.appendRegression({
        sourceSha256: st0.sourceSha256,
        caseId: zeroCase.caseId,
        findingId: zeroCase.findingId!,
        kind: "field_pollution",
        columns: ["出境人数"],
        decision: "approved",
        treatedAsSentinel: ["0"],
        rationale: "人工决定将出境人数中的 0 视作缺失占位",
      });

      // Attempting canary -> enforced BEFORE re-backtest MUST fail with 409 STALE_CASE_VERSION (even with force: true)
      const stalePromote = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(distillData.ruleId)}/commit`,
        {
          method: "POST",
          headers: sessHeaders,
          body: JSON.stringify({
            caseId: zeroCase.caseId,
            sourceSha256: st0.sourceSha256,
            caseVersion: canaryCaseVersion,
            stage: "enforced",
            force: true,
            confirmCapability: true,
          }),
        },
      );
      assert.equal(stalePromote.status, 409);
      assert.equal(
        ((await stalePromote.json()) as { error: { code: string } }).error.code,
        "STALE_CASE_VERSION",
      );

      // 3) Re-backtest canary rule -> detects contradictions > 0
      const reBacktest = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(distillData.ruleId)}/backtest`,
        { method: "POST", headers: sessHeaders, body: "{}" },
      );
      assert.equal(reBacktest.status, 200);
      const reBtBody = (await reBacktest.json()) as {
        data: { summary: { contradictions: number }; rule: ClinicRule };
      };
      assert.ok(reBtBody.data.summary.contradictions >= 1, "expected canary backtest contradiction >= 1");
      assert.equal(reBtBody.data.rule.stage, "canary");

      // 4) Promote canary -> enforced WITHOUT force MUST fail with 400 ILLEGAL_TRANSITION
      const promoteNoForce = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(distillData.ruleId)}/commit`,
        {
          method: "POST",
          headers: sessHeaders,
          body: JSON.stringify({
            caseId: zeroCase.caseId,
            sourceSha256: st0.sourceSha256,
            caseVersion: canaryCaseVersion,
            stage: "enforced",
            confirmCapability: true,
          }),
        },
      );
      assert.equal(promoteNoForce.status, 400);
      assert.equal(
        ((await promoteNoForce.json()) as { error: { code: string } }).error.code,
        "ILLEGAL_TRANSITION",
      );
      assert.equal(studio.ruleStore.getRule(distillData.ruleId)?.stage, "canary");

      // 5) Promote canary -> enforced WITH force: true & confirmCapability: true SUCCEEDS
      const promoteWithForce = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(distillData.ruleId)}/commit`,
        {
          method: "POST",
          headers: sessHeaders,
          body: JSON.stringify({
            caseId: zeroCase.caseId,
            sourceSha256: st0.sourceSha256,
            caseVersion: canaryCaseVersion,
            stage: "enforced",
            force: true,
            confirmCapability: true,
          }),
        },
      );
      assert.equal(promoteWithForce.status, 200);
      const promotedBody = (await promoteWithForce.json()) as { data: { stage: string; rule: ClinicRule } };
      assert.equal(promotedBody.data.stage, "enforced");
      assert.equal(promotedBody.data.rule.stage, "enforced");
    } finally {
      await studio?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('R1 Blocker #2: preserves verbatim datasetKey with trailing space ("Sheet A ") and isolates contradictions from "Sheet A"', async () => {
    const dir = makeTempDir("dataclinic-r1-b2-sheet-key-");
    const runsDir = path.join(dir, "runs");
    const xlsxPath = path.join(dir, "trailing_space_sheets.xlsx");
    const sharedRulesDir = path.join(dir, "shared-rules");
    fs.mkdirSync(sharedRulesDir, { recursive: true });
    const sheetHeaders = ["id", "备注", "数值"];
    const sheetRows = [
      ["1", "无", "10"],
      ["2", "无", "20"],
      ["3", "正常", "30"],
      ["4", "正常", "40"],
    ];
    const buf = buildXlsxBuffer([
      { name: "Sheet A ", headers: sheetHeaders, rows: sheetRows },
      { name: "Sheet A", headers: sheetHeaders, rows: sheetRows },
    ]);
    fs.writeFileSync(xlsxPath, buf);

    let wsTrailing: Awaited<ReturnType<typeof createWorkspace>> | undefined;
    let wsPlain: Awaited<ReturnType<typeof createWorkspace>> | undefined;
    let studioA: StudioServerHandle | undefined;
    let studioB: StudioServerHandle | undefined;
    try {
      wsTrailing = await createWorkspace({ sourcePath: xlsxPath, sheet: "Sheet A " });
      wsPlain = await createWorkspace({ sourcePath: xlsxPath, sheet: "Sheet A" });
      const probesTrailing = await runDeterministicProbes(wsTrailing);
      const probesPlain = await runDeterministicProbes(wsPlain);
      const casesTrailing = toStudioCases(
        buildGateCaseFiles(wsTrailing.profile, probesTrailing.findings),
      );
      const casesPlain = toStudioCases(
        buildGateCaseFiles(wsPlain.profile, probesPlain.findings),
      );
      const manifestA = path.join(dir, "manifest_a.json");
      const manifestB = path.join(dir, "manifest_b.json");
      writeManifest(manifestA, casesTrailing);
      writeManifest(manifestB, casesPlain);

      studioA = await startStudioServer({
        manifestPath: manifestA,
        rulesDirOrPath: sharedRulesDir,
        runsDir,
        sourcePath: xlsxPath,
        ws: wsTrailing,
        findings: probesTrailing.findings,
        port: 0,
      });
      const headersA = {
        "X-Studio-Token": studioA.sessionToken,
        "Content-Type": "application/json",
      };
      const stA = (await (await fetch(`${studioA.url}/api/state`, { headers: headersA })).json()) as {
        sourceSha256: string;
        datasetKey: string;
        sheetName: string;
        cases: StudioCaseSummary[];
      };
      assert.equal(stA.sheetName, "Sheet A ");
      assert.equal(stA.datasetKey, `${stA.sourceSha256}:sheet:Sheet A `);

      const sentCaseA = stA.cases.find((c) => c.findingId === "nonai-sentinel-备注");
      assert.ok(sentCaseA, "expected sentinel finding on Sheet A ");

      // Reject on "Sheet A " -> regression ledger MUST persist untrimmed `:sheet:Sheet A `
      const decideA = await fetch(
        `${studioA.url}/api/cases/${encodeURIComponent(sentCaseA.caseId)}/decide`,
        {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({
            to: "REJECTED",
            sourceSha256: stA.sourceSha256,
            caseVersion: sentCaseA.caseVersion,
            reason: "列 备注 中的 '无' 在 Sheet A (trailing) 必须保留",
          }),
        },
      );
      assert.equal(decideA.status, 200);
      const regs = studioA.ruleStore.readRegressions();
      assert.equal(regs.length, 1);
      assert.equal(
        regs[0].datasetKey,
        `${stA.sourceSha256}:sheet:Sheet A `,
        "regression datasetKey must preserve trailing space verbatim",
      );

      // Add a conflicting sentinel_override draft that adds '无' as sentinel (contradicts preservedTokens:['无'])
      const conflictRule = studioA.ruleStore.addDraft({
        id: "rule-conflict-trailing-space",
        type: "sentinel_override",
        column: "备注",
        includeTokens: ["无"],
        enabled: true,
        stage: "draft",
        rationale: "尝试把无加回缺失值",
        sourceCaseId: sentCaseA.caseId,
        createdAt: "2026-12-06T00:00:00.000Z",
      }).rule;

      // Backtest on "Sheet A " MUST detect the contradiction
      const btA = await fetch(
        `${studioA.url}/api/rules/${encodeURIComponent(conflictRule.id)}/backtest`,
        { method: "POST", headers: headersA, body: "{}" },
      );
      assert.equal(btA.status, 200);
      const btABody = (await btA.json()) as {
        data: { summary: { contradictions: number } };
      };
      assert.ok(btABody.data.summary.contradictions >= 1, "Sheet A  backtest must fire contradiction");

      // Backtest the SAME rule on "Sheet A" (no trailing space) sharing the same RuleStore MUST be isolated (0 contradictions)
      studioB = await startStudioServer({
        manifestPath: manifestB,
        rulesDirOrPath: sharedRulesDir,
        runsDir,
        sourcePath: xlsxPath,
        ws: wsPlain,
        findings: probesPlain.findings,
        port: 0,
      });
      const headersB = {
        "X-Studio-Token": studioB.sessionToken,
        "Content-Type": "application/json",
      };
      const stB = (await (await fetch(`${studioB.url}/api/state`, { headers: headersB })).json()) as {
        sourceSha256: string;
        datasetKey: string;
        sheetName: string;
      };
      assert.equal(stB.sheetName, "Sheet A");
      assert.equal(stB.datasetKey, `${stB.sourceSha256}:sheet:Sheet A`);

      const btB = await fetch(
        `${studioB.url}/api/rules/${encodeURIComponent(conflictRule.id)}/backtest`,
        { method: "POST", headers: headersB, body: "{}" },
      );
      assert.equal(btB.status, 200);
      const btBBody = (await btB.json()) as {
        data: { summary: { contradictions: number } };
      };
      assert.equal(
        btBBody.data.summary.contradictions,
        0,
        "Sheet A (no trailing space) must NOT inherit contradictions from Sheet A ",
      );
    } finally {
      await studioA?.close();
      await studioB?.close();
      await wsTrailing?.close();
      await wsPlain?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("R1 Blockers #3, #4, #6: delivery freshness/invalidation, session-epoch binding on download/ner-sandbox/demo-presets, and replay privacyWarnings + requireNerOnReplay", async () => {
    const dir = makeTempDir("dataclinic-r1-b346-delivery-session-ner-");
    const runsDir = path.join(dir, "runs");
    const csvA = path.join(dir, "table_a.csv");
    const csvB = path.join(dir, "table_b.csv");
    fs.writeFileSync(
      csvA,
      [
        "id,备注,金额",
        "1,暂无信息,100",
        "2,暂无信息,200",
        "3,正常,300",
        "4,正常,400",
      ].join("\n") + "\n",
      "utf8",
    );
    fs.writeFileSync(
      csvB,
      [
        "id,说明,数量",
        "10,正常,1",
        "11,正常,2",
        "12,正常,3",
      ].join("\n") + "\n",
      "utf8",
    );

    let studioFallback: StudioServerHandle | undefined;
    let studioStrictNer: StudioServerHandle | undefined;
    try {
      // 1) Blocker #6 fail-closed when requireNerOnReplay=true and NER unavailable
      studioStrictNer = await startStudioServer({
        runsDir,
        port: 0,
        disableAutoNer: true,
        requireNerOnReplay: true,
      });
      const strictHeaders = {
        "X-Studio-Token": studioStrictNer.sessionToken,
        "Content-Type": "application/json",
      };
      const strictOpen = await fetch(`${studioStrictNer.url}/api/session/open`, {
        method: "POST",
        headers: strictHeaders,
        body: JSON.stringify({ mode: "path", path: csvA, strategy: "non-ai" }),
      });
      assert.equal(strictOpen.status, 200);
      const strictSessId = ((await strictOpen.json()) as { data: { sessionId: string } }).data.sessionId;
      const strictExport = await fetch(`${studioStrictNer.url}/api/export-delivery`, {
        method: "POST",
        headers: { ...strictHeaders, "X-Studio-Session-Id": strictSessId },
        body: JSON.stringify({ format: "all" }),
      });
      assert.equal(strictExport.status, 422);
      assert.equal(
        ((await strictExport.json()) as { error: { code: string } }).error.code,
        "OUTBOUND_BLOCKED",
      );
      await studioStrictNer.close();
      studioStrictNer = undefined;

      // 2) Blocker #3 + #4 + #6 (disableAutoNer=true, requireNerOnReplay=false -> privacyWarnings surfaced!)
      studioFallback = await startStudioServer({
        runsDir,
        port: 0,
        disableAutoNer: true,
        requireNerOnReplay: false,
      });
      const baseHeaders = {
        "X-Studio-Token": studioFallback.sessionToken,
        "Content-Type": "application/json",
      };

      // Launcher mode (no session): GET /api/demo-presets works cleanly with no session header
      const launcherPresets = await fetch(`${studioFallback.url}/api/demo-presets`, {
        headers: baseHeaders,
      });
      assert.equal(launcherPresets.status, 200);

      // Open table A
      const openA = await fetch(`${studioFallback.url}/api/session/open`, {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({ mode: "path", path: csvA, strategy: "non-ai" }),
      });
      assert.equal(openA.status, 200);
      const openAData = ((await openA.json()) as { data: { sessionId: string; runId: string } }).data;
      const headersA = { ...baseHeaders, "X-Studio-Session-Id": openAData.sessionId };

      // Fresh compiled export succeeds and surfaces non-empty privacyWarnings
      const expFresh = await fetch(`${studioFallback.url}/api/export-delivery`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({ format: "all" }),
      });
      assert.equal(expFresh.status, 200);
      const expFreshData = ((await expFresh.json()) as { data: StudioDeliveryExportResult }).data;
      assert.ok(
        Array.isArray(expFreshData.privacyWarnings) && expFreshData.privacyWarnings.length > 0,
        "export-delivery must surface replay/delivery privacyWarnings when NER is unavailable",
      );
      const replayFile = expFreshData.files.find((f) => f.kind === "replay")!;
      assert.ok(replayFile);
      const dlFresh = await fetch(`${studioFallback.url}${replayFile.downloadUrl}`, {
        headers: headersA,
      });
      assert.equal(dlFresh.status, 200);

      // Mutate a case via decide -> delivery-pack MUST be invalidated, download & export MUST return 409 STALE_CASE_VERSION
      const stA = (await (await fetch(`${studioFallback.url}/api/state`, { headers: headersA })).json()) as {
        sourceSha256: string;
        cases: StudioCaseSummary[];
      };
      const sentCase = stA.cases.find((c) => c.findingId === "nonai-sentinel-备注")!;
      const decideRes = await fetch(
        `${studioFallback.url}/api/cases/${encodeURIComponent(sentCase.caseId)}/decide`,
        {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({
            to: "REJECTED",
            reason: "保留暂无信息以验证交付包失效",
            sourceSha256: stA.sourceSha256,
            caseVersion: sentCase.caseVersion,
          }),
        },
      );
      assert.equal(decideRes.status, 200);

      const deliveryDir = path.join(runsDir, openAData.runId, "delivery-pack");
      assert.equal(
        fs.existsSync(deliveryDir) ? fs.readdirSync(deliveryDir).length : 0,
        0,
        "decide must clear stale files inside delivery-pack/",
      );

      const dlAfterDecide = await fetch(`${studioFallback.url}${replayFile.downloadUrl}`, {
        headers: headersA,
      });
      assert.equal(dlAfterDecide.status, 409);
      assert.equal(
        ((await dlAfterDecide.json()) as { error: { code: string } }).error.code,
        "STALE_CASE_VERSION",
      );

      const expStale = await fetch(`${studioFallback.url}/api/export-delivery`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({ format: "all" }),
      });
      assert.equal(expStale.status, 409);
      assert.equal(
        ((await expStale.json()) as { error: { code: string } }).error.code,
        "STALE_CASE_VERSION",
      );

      // Recompile -> export & download succeed again
      const recompile = await fetch(`${studioFallback.url}/api/compile`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({ allowPending: true }),
      });
      assert.equal(recompile.status, 200);
      const expAgain = await fetch(`${studioFallback.url}/api/export-delivery`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({ format: "replay" }),
      });
      assert.equal(expAgain.status, 200);

      // Settings change invalidates delivery pack too
      const settingsRes = await fetch(`${studioFallback.url}/api/session/settings`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({ distillMode: "offline" }),
      });
      assert.equal(settingsRes.status, 200);
      const dlAfterSettings = await fetch(`${studioFallback.url}${replayFile.downloadUrl}`, {
        headers: headersA,
      });
      assert.equal(dlAfterSettings.status, 409);
      assert.equal(
        ((await dlAfterSettings.json()) as { error: { code: string } }).error.code,
        "STALE_CASE_VERSION",
      );

      // Modify source file -> export-delivery returns 409 SOURCE_HASH_DRIFT
      fs.appendFileSync(csvA, "5,正常,500\n", "utf8");
      const expDrift = await fetch(`${studioFallback.url}/api/export-delivery`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({ format: "replay" }),
      });
      assert.equal(expDrift.status, 409);
      assert.equal(
        ((await expDrift.json()) as { error: { code: string } }).error.code,
        "SOURCE_HASH_DRIFT",
      );

      // Blocker #4: Switch session to table B -> old sessionId rejected on download, ner-sandbox, demo-presets
      const openB = await fetch(`${studioFallback.url}/api/session/open`, {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({ mode: "path", path: csvB, strategy: "non-ai" }),
      });
      assert.equal(openB.status, 200);
      const openBData = ((await openB.json()) as { data: { sessionId: string } }).data;
      const headersB = { ...baseHeaders, "X-Studio-Session-Id": openBData.sessionId };
      assert.notEqual(openBData.sessionId, openAData.sessionId);

      const expB = await fetch(`${studioFallback.url}/api/export-delivery`, {
        method: "POST",
        headers: headersB,
        body: JSON.stringify({ format: "replay" }),
      });
      assert.equal(expB.status, 200);

      // Download with old sessionId -> 409; download with NO sessionId after switch -> 409
      const dlOldSess = await fetch(`${studioFallback.url}/api/export-delivery/download?file=replay.html`, {
        headers: headersA,
      });
      assert.equal(dlOldSess.status, 409);
      assert.equal(((await dlOldSess.json()) as { error: { code: string } }).error.code, "STALE_CASE_VERSION");

      const dlNoSess = await fetch(`${studioFallback.url}/api/export-delivery/download?file=replay.html`, {
        headers: baseHeaders,
      });
      assert.equal(dlNoSess.status, 409);
      assert.equal(((await dlNoSess.json()) as { error: { code: string } }).error.code, "STALE_CASE_VERSION");

      // ner-sandbox with old sessionId -> 409; without sessionId after switch -> 409; with current sessionId -> 200
      const nerOldSess = await fetch(`${studioFallback.url}/api/privacy/ner-sandbox`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({ text: "电话13800138000" }),
      });
      assert.equal(nerOldSess.status, 409);
      const nerNoSess = await fetch(`${studioFallback.url}/api/privacy/ner-sandbox`, {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({ text: "电话13800138000" }),
      });
      assert.equal(nerNoSess.status, 409);
      const nerCurrSess = await fetch(`${studioFallback.url}/api/privacy/ner-sandbox`, {
        method: "POST",
        headers: headersB,
        body: JSON.stringify({ text: "电话13800138000" }),
      });
      assert.equal(nerCurrSess.status, 200);

      // demo-presets with old sessionId -> 409; with current sessionId -> 200; with no session header -> 200
      const presetsOldSess = await fetch(`${studioFallback.url}/api/demo-presets`, {
        headers: headersA,
      });
      assert.equal(presetsOldSess.status, 409);
      const presetsCurrSess = await fetch(`${studioFallback.url}/api/demo-presets`, {
        headers: headersB,
      });
      assert.equal(presetsCurrSess.status, 200);
      const presetsNoSess = await fetch(`${studioFallback.url}/api/demo-presets`, {
        headers: baseHeaders,
      });
      assert.equal(presetsNoSess.status, 200);
    } finally {
      await studioStrictNer?.close();
      await studioFallback?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("R1 Blocker #5: ner-sandbox regex-fallback masks labeled Chinese contact names + phone and returns explicit warnings", async () => {
    const dir = makeTempDir("dataclinic-r1-b5-ner-fallback-");
    const runsDir = path.join(dir, "runs");
    let studio: StudioServerHandle | undefined;
    try {
      studio = await startStudioServer({ runsDir, port: 0, disableAutoNer: true });
      const headers = {
        "X-Studio-Token": studio.sessionToken,
        "Content-Type": "application/json",
      };
      const res = await fetch(`${studio.url}/api/privacy/ner-sandbox`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "联系人陈志强，电话13800138000，负责人王敏" }),
      });
      assert.equal(res.status, 200);
      const data = ((await res.json()) as { data: StudioNerSandboxResult }).data;
      assert.equal(data.engine, "regex-fallback");
      assert.equal(data.nerLoaded, false);
      assert.ok(Array.isArray(data.warnings) && data.warnings.length > 0, "regex-fallback must return explicit warnings");
      assert.equal(data.maskedText.includes("陈志强"), false, "labeled Chinese name must be masked");
      assert.equal(data.maskedText.includes("王敏"), false, "second labeled Chinese name must be masked");
      assert.equal(data.maskedText.includes("13800138000"), false, "phone number must be masked");
      assert.equal(data.maskedText.includes("联系人"), true, "label prefix should stay readable");
      assert.equal(data.maskedText.includes("负责人"), true, "label prefix should stay readable");
      const fallbackNames = data.entities.filter(
        (e) => e.kind === "NAME" && e.detector === "regex-fallback" && e.suspected === true,
      );
      assert.equal(fallbackNames.length, 2);
      assert.ok(data.entities.some((e) => e.kind === "PHONE"));
    } finally {
      await studio?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("R1 Blockers #7 & #9: masks numeric sensitive PK in trialDiffs.rowId and scrubs raw phone PK from BacktestReport & /api/state", async () => {
    const dir = makeTempDir("dataclinic-r1-b79-pii-scrub-");
    const csvCardPath = path.join(dir, "bank_pk.csv");
    fs.writeFileSync(
      csvCardPath,
      [
        "bank_card_id,金额",
        "6222021234567890,100.0",
        "6222021234567891,200",
        "6222021234567892,300",
        "6222021234567893,400",
      ].join("\n") + "\n",
      "utf8",
    );
    const csvPhonePath = path.join(dir, "phone_pk.csv");
    fs.writeFileSync(
      csvPhonePath,
      [
        "phone_id,出境人数,备注",
        "13800138001,0,正常",
        "13800138002,0,正常",
        "13800138003,0,暂无信息",
        "13800138004,0,暂无信息",
        "13800138005,12.5,正常",
        "13800138006,25.25,正常",
      ].join("\n") + "\n",
      "utf8",
    );

    let wsCard: Awaited<ReturnType<typeof createWorkspace>> | undefined;
    let wsPhone: Awaited<ReturnType<typeof createWorkspace>> | undefined;
    let studioCard: StudioServerHandle | undefined;
    let studioPhone: StudioServerHandle | undefined;
    try {
      // Blocker #7: numeric sensitive bank-card PK in uiHints.trialDiffs
      wsCard = await createWorkspace({ sourcePath: csvCardPath });
      assert.equal(wsCard.profile.primaryKey, "bank_card_id");
      const manifestCard = path.join(dir, "manifest_card.json");
      const rulesCardDir = path.join(dir, "rules_card");
      fs.mkdirSync(rulesCardDir, { recursive: true });
      writeManifest(manifestCard, [
        {
          caseId: "case-card-pk",
          sourceSha256: wsCard.profile.sourceHash,
          status: "AWAITING_HUMAN",
          findingId: "nonai-float-drift-金额",
          updatedAt: new Date().toISOString(),
          uiHints: {
            title: "金额小数漂移",
            column: "金额",
            columns: ["金额"],
            trialDiffs: [
              { rowId: 6222021234567890, column: "金额", before: "100.0", after: "100" },
              { rowId: "6222021234567891", column: "金额", before: "200.0", after: "200" },
            ],
          },
        },
      ]);
      studioCard = await startStudioServer({
        manifestPath: manifestCard,
        rulesDirOrPath: rulesCardDir,
        sourcePath: csvCardPath,
        ws: wsCard,
        port: 0,
      });
      const cardHeaders = { "X-Studio-Token": studioCard.sessionToken };
      const cardCasesRaw = await (await fetch(`${studioCard.url}/api/cases`, { headers: cardHeaders })).text();
      assert.equal(cardCasesRaw.includes("6222021234567890"), false, "numeric bank card PK must be masked");
      assert.equal(cardCasesRaw.includes("6222021234567891"), false, "string bank card PK must be masked");
      const cardCases = (JSON.parse(cardCasesRaw) as { cases: StudioCaseSummary[] }).cases;
      assert.equal(cardCases[0].trialDiffs.length, 2);
      assert.equal(cardCases[0].trialDiffs[0].rowId, "[REDACTED]");
      assert.equal(cardCases[0].trialDiffs[1].rowId, "[REDACTED]");

      // Blocker #9: phone-number PK table runs backtest -> zero raw phone in /api/rules/:id/backtest or /api/state
      wsPhone = await createWorkspace({ sourcePath: csvPhonePath });
      assert.equal(wsPhone.profile.primaryKey, "phone_id");
      const probesPhone = await runDeterministicProbes(wsPhone);
      const manifestPhone = path.join(dir, "manifest_phone.json");
      const rulesPhoneDir = path.join(dir, "rules_phone");
      fs.mkdirSync(rulesPhoneDir, { recursive: true });
      const phoneCases = toStudioCases(buildGateCaseFiles(wsPhone.profile, probesPhone.findings));
      writeManifest(manifestPhone, phoneCases);

      studioPhone = await startStudioServer({
        manifestPath: manifestPhone,
        rulesDirOrPath: rulesPhoneDir,
        sourcePath: csvPhonePath,
        ws: wsPhone,
        findings: probesPhone.findings,
        port: 0,
      });
      const phoneHeaders = {
        "X-Studio-Token": studioPhone.sessionToken,
        "Content-Type": "application/json",
      };
      // Seed a regression with a phone number in rationale too, and a draft rule that produces sampleDiffs on phone-PK rows
      studioPhone.ruleStore.appendRegression({
        sourceSha256: wsPhone.profile.sourceHash,
        caseId: "case-phone-reg",
        findingId: "nonai-zero-sentinel-出境人数",
        kind: "field_pollution",
        columns: ["出境人数"],
        decision: "approved",
        treatedAsSentinel: ["0"],
        rationale: "客户电话 13800138001 确认 0 为缺失",
      });
      const ruleDraft = studioPhone.ruleStore.addDraft({
        id: "rule-phone-pk-zero",
        type: "sentinel_override",
        column: "出境人数",
        excludeTokens: ["0"],
        enabled: true,
        stage: "draft",
        rationale: "保留出境人数中的0",
        sourceCaseId: "case-phone-zero",
        createdAt: "2026-12-06T00:00:00.000Z",
      }).rule;

      const btRes = await fetch(
        `${studioPhone.url}/api/rules/${encodeURIComponent(ruleDraft.id)}/backtest`,
        { method: "POST", headers: phoneHeaders, body: "{}" },
      );
      assert.equal(btRes.status, 200);
      const btRaw = await btRes.text();
      const stateRaw = await (await fetch(`${studioPhone.url}/api/state`, { headers: phoneHeaders })).text();
      for (const rawPhone of [
        "13800138001",
        "13800138002",
        "13800138003",
        "13800138004",
        "13800138005",
        "13800138006",
      ]) {
        assert.equal(btRaw.includes(rawPhone), false, `backtest leaked raw phone ${rawPhone}`);
        assert.equal(stateRaw.includes(rawPhone), false, `/api/state leaked raw phone ${rawPhone}`);
      }
      const btParsed = JSON.parse(btRaw) as {
        data: { report: { currentTableImpact: { sampleDiffs: Array<{ rowId?: unknown }> } } };
      };
      assert.ok(btParsed.data.report.currentTableImpact.sampleDiffs.length > 0);
      for (const diff of btParsed.data.report.currentTableImpact.sampleDiffs) {
        if (diff.rowId !== undefined) {
          assert.equal(diff.rowId, "[REDACTED]");
        }
      }
    } finally {
      await studioCard?.close();
      await studioPhone?.close();
      await wsCard?.close();
      await wsPhone?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("R1 Blocker #8: computeConservation uses memoized SAVEPOINT preview before compile (quarantine-before-dedup: 6 rows with 3 dup rows all quarantined -> 6/3/3/0)", async () => {
    const dir = makeTempDir("dataclinic-r1-b8-conservation-savepoint-");
    const csvPath = path.join(dir, "overlap_quarantine_dedup.csv");
    const manifestPath = path.join(dir, "cases_manifest.json");
    const rulesDir = path.join(dir, "rules");
    fs.mkdirSync(rulesDir, { recursive: true });
    // 6 rows: 3 unique rows + 3 identical duplicate rows ("X", 999)
    fs.writeFileSync(
      csvPath,
      [
        "name,val",
        "A,1",
        "B,2",
        "C,3",
        "X,999",
        "X,999",
        "X,999",
      ].join("\n") + "\n",
      "utf8",
    );

    const ws = await createWorkspace({ sourcePath: csvPath });
    let studio: StudioServerHandle | undefined;
    try {
      const probes = await runDeterministicProbes(ws);
      const dupFinding = probes.findings.find((f) => f.id === "nonai-exact-dup-rows");
      assert.ok(dupFinding, "expected nonai-exact-dup-rows finding");
      const baseCases = toStudioCases(buildGateCaseFiles(ws.profile, probes.findings));
      const dupCase = baseCases.find((c) => c.findingId === "nonai-exact-dup-rows")!;
      assert.equal(dupCase.status, "AUTO_APPROVED");

      // Add a QUARANTINED case targeting all 3 rows where name = 'X' (overlapping all 3 duplicate rows!)
      const quarantineCase: Case = {
        caseId: "case-quarantine-x-rows",
        sourceSha256: ws.profile.sourceHash,
        status: "QUARANTINED",
        findingId: "custom-quarantine-x",
        updatedAt: new Date().toISOString(),
        uiHints: {
          title: "隔离异常 X 记录",
          affectedCount: 3,
          column: "name",
          columns: ["name"],
          options: [
            {
              key: "Q",
              label: "隔离 X 记录",
              ops: [
                {
                  op: "QuarantineRows",
                  findingId: "custom-quarantine-x",
                  conflictKind: "entity_conflict",
                  selector: {
                    type: "sql",
                    query: "SELECT _row_id FROM dataset WHERE name = 'X'",
                  },
                  reason: "X 记录全部隔离",
                },
              ],
            },
          ],
        },
      };

      writeManifest(manifestPath, [dupCase, quarantineCase]);
      studio = await startStudioServer({
        manifestPath,
        rulesDirOrPath: rulesDir,
        sourcePath: csvPath,
        ws,
        findings: probes.findings,
        port: 0,
      });
      const headers = { "X-Studio-Token": studio.sessionToken };
      const stBeforeCompile = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        conservation: { raw: number; clean: number; quarantined: number; deduplicated: number };
      };
      // Quarantine runs BEFORE exact dedup -> all 3 X rows are quarantined, leaving 0 duplicates to deduplicate!
      assert.deepEqual(stBeforeCompile.conservation, {
        raw: 6,
        clean: 3,
        quarantined: 3,
        deduplicated: 0,
      });
    } finally {
      await studio?.close();
      await ws.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("R1 Blocker #10 + Majors #1, #3, #4: error envelope path scrubbing, rule-aligned decide regression ops, tamper-drill early stop, and audited rule archive", async () => {
    const dir = makeTempDir("dataclinic-r1-b10-m134-");
    const runsDir = path.join(dir, "runs");
    const csvPath = path.join(dir, "m134.csv");
    fs.writeFileSync(
      csvPath,
      [
        "id,备注,金额",
        "1,无,100",
        "2,无,200",
        "3,暂无信息,300",
        "4,暂无信息,400",
        "5,正常,500",
      ].join("\n") + "\n",
      "utf8",
    );

    let studio: StudioServerHandle | undefined;
    try {
      studio = await startStudioServer({ runsDir, port: 0 });
      const baseHeaders = {
        "X-Studio-Token": studio.sessionToken,
        "Content-Type": "application/json",
      };
      const openRes = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({ mode: "path", path: csvPath, strategy: "non-ai" }),
      });
      assert.equal(openRes.status, 200);
      const openData = ((await openRes.json()) as { data: { sessionId: string; runId: string } }).data;
      const sessHeaders = { ...baseHeaders, "X-Studio-Session-Id": openData.sessionId };

      // --- Blocker #10: engine error envelopes scrub /Users/ and /Volumes/ paths from message & detail ---
      const syntheticHomePath = ["", "Users", "demo-user", "private", "secret.csv"].join("/");
      const syntheticVolPath = ["", "Volumes", "PrivateDisk", "dump.csv"].join("/");
      const evPathErr = await fetch(
        `${studio.url}/api/cases/${encodeURIComponent(syntheticHomePath)}/evidence`,
        { headers: sessHeaders },
      );
      assert.equal(evPathErr.status, 400);
      const evErrRaw = await evPathErr.text();
      assert.equal(evErrRaw.includes(syntheticHomePath), false, "engine error message must scrub /Users/ path");
      assert.equal(evErrRaw.includes("/Users/"), false, "no /Users/ prefix may leak in engine error");

      const decideVolErr = await fetch(
        `${studio.url}/api/cases/${encodeURIComponent(syntheticVolPath)}/decide`,
        {
          method: "POST",
          headers: sessHeaders,
          body: JSON.stringify({
            to: "APPROVED",
            sourceSha256: "a".repeat(64),
            caseVersion: `sha256:${"b".repeat(64)}`,
          }),
        },
      );
      const decideVolRaw = await decideVolErr.text();
      assert.equal(decideVolRaw.includes(syntheticVolPath), false, "engine error must scrub /Volumes/ path");
      assert.equal(decideVolRaw.includes("/Volumes/"), false, "no /Volumes/ prefix may leak in engine error");

      // --- Major #1: decide regression ops align with current active rules (not stale uiHints.options) ---
      const st0 = (await (await fetch(`${studio.url}/api/state`, { headers: sessHeaders })).json()) as {
        sourceSha256: string;
        cases: StudioCaseSummary[];
      };
      const sentCase = st0.cases.find((c) => c.findingId === "nonai-sentinel-备注");
      assert.ok(sentCase, "expected nonai-sentinel-备注 finding");

      // Seed an enforced sentinel_override rule excluding "无" on 备注 (after manifest was already built without it!)
      const activeSentRule = studio.ruleStore.addDraft({
        id: "rule-m1-exclude-wu",
        type: "sentinel_override",
        column: "备注",
        excludeTokens: ["无"],
        enabled: true,
        stage: "draft",
        rationale: "保留备注中的无",
        sourceCaseId: sentCase.caseId,
        createdAt: "2026-12-06T00:00:00.000Z",
      }).rule;
      studio.ruleStore.transitionStage(activeSentRule.id, "backtested", {
        backtestSummary: { passed: 1, failed: 0, contradictions: 0 },
      });
      studio.ruleStore.transitionStage(activeSentRule.id, "canary", {
        actor: "human-operator",
        confirmed: true,
      });
      studio.ruleStore.transitionStage(activeSentRule.id, "enforced", {
        actor: "human-operator",
        confirmed: true,
      });

      const approveSent = await fetch(
        `${studio.url}/api/cases/${encodeURIComponent(sentCase.caseId)}/decide`,
        {
          method: "POST",
          headers: sessHeaders,
          body: JSON.stringify({
            to: "APPROVED",
            sourceSha256: st0.sourceSha256,
            caseVersion: sentCase.caseVersion,
          }),
        },
      );
      assert.equal(approveSent.status, 200);
      const latestReg = studio.ruleStore.readRegressions().at(-1);
      assert.ok(latestReg, "expected regression entry from decide");
      assert.ok(
        latestReg.preservedTokens?.includes("无"),
        `expected active rule excludeTokens=['无'] reflected in decide regression preservedTokens, got ${JSON.stringify(latestReg)}`,
      );

      // --- Major #4: POST /api/rules/:id/archive records BOTH success and failure into persistent hash-chained audit log ---
      const auditCountBefore = studio.engine.auditEntries.length;
      const archiveOk = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(activeSentRule.id)}/archive`,
        { method: "POST", headers: sessHeaders, body: "{}" },
      );
      assert.equal(archiveOk.status, 200);
      const archiveOkBody = (await archiveOk.json()) as {
        ok: true;
        data: { rule: ClinicRule };
        audit: { seq: number; entryHash: string };
      };
      assert.equal(archiveOkBody.data.rule.stage, "archived");
      assert.equal(archiveOkBody.audit.seq, auditCountBefore + 1);
      assert.equal(studio.engine.auditEntries.length, auditCountBefore + 1);
      assert.equal(studio.engine.auditEntries.at(-1)?.command, "commit_rule");
      assert.equal(studio.engine.auditEntries.at(-1)?.ok, true);

      // Second archive on already-archived rule MUST fail (400 ILLEGAL_TRANSITION) AND append failed entry to audit chain
      const archiveDup = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(activeSentRule.id)}/archive`,
        { method: "POST", headers: sessHeaders, body: "{}" },
      );
      assert.equal(archiveDup.status, 400);
      assert.equal(((await archiveDup.json()) as { error: { code: string } }).error.code, "ILLEGAL_TRANSITION");
      assert.equal(studio.engine.auditEntries.length, auditCountBefore + 2);
      assert.equal(studio.engine.auditEntries.at(-1)?.ok, false);
      assert.equal(studio.engine.auditEntries.at(-1)?.errorCode, "ILLEGAL_TRANSITION");

      // Unknown rule archive MUST fail (400 SCHEMA_INVALID) AND append failed entry to audit chain
      const archiveUnknown = await fetch(
        `${studio.url}/api/rules/nonexistent-rule-id/archive`,
        { method: "POST", headers: sessHeaders, body: "{}" },
      );
      assert.equal(archiveUnknown.status, 400);
      assert.equal(studio.engine.auditEntries.length, auditCountBefore + 3);
      assert.equal(studio.engine.auditEntries.at(-1)?.ok, false);

      // Verify persistent engine_audit.jsonl & exported replay.html both verify cleanly
      const verifyAfterArchive = (await (
        await fetch(`${studio.url}/api/verify`, { headers: sessHeaders })
      ).json()) as { valid: boolean; entryCount: number };
      assert.equal(verifyAfterArchive.valid, true);
      assert.equal(verifyAfterArchive.entryCount, auditCountBefore + 3);

      const replayRes = await fetch(`${studio.url}/api/export-replay`, { headers: sessHeaders });
      assert.equal(replayRes.status, 200);
      const replayHtmlPath = path.join(dir, "replay_after_archive.html");
      fs.writeFileSync(replayHtmlPath, await replayRes.text(), "utf8");
      const verifyExport = verifyExportFile(replayHtmlPath);
      assert.equal(verifyExport.ok, true);

      // --- Major #3: /api/tamper-drill honest dataTamperDetected + early stop on failed baseline ---
      const compileFresh = await fetch(`${studio.url}/api/compile`, {
        method: "POST",
        headers: sessHeaders,
        body: JSON.stringify({ allowPending: true }),
      });
      assert.equal(compileFresh.status, 200);

      const drillOk = await fetch(`${studio.url}/api/tamper-drill`, {
        method: "POST",
        headers: sessHeaders,
        body: "{}",
      });
      assert.equal(drillOk.status, 200);
      const drillOkData = ((await drillOk.json()) as { data: StudioTamperDrillResult }).data;
      assert.equal(drillOkData.intactBefore, true);
      assert.equal(drillOkData.dataTamperDetected, true);
      assert.equal(drillOkData.tamperedDetected, true);
      assert.equal(drillOkData.steps[0].step, "clean_copy_verify");
      assert.equal(drillOkData.steps[0].status, "pass");
      assert.equal(drillOkData.steps[2].step, "verify_data_tamper");
      assert.equal(drillOkData.steps[2].status, "blocked");

      // Corrupt baseline receipt -> tamper-drill MUST stop immediately at Step 1 (no mutation, tamperedDetected: false)
      const receiptPath = path.join(runsDir, openData.runId, "gate_receipt.json");
      const origReceipt = JSON.parse(fs.readFileSync(receiptPath, "utf8")) as Record<string, unknown>;
      const badReceipt = { ...origReceipt, chain_head_hash: "f".repeat(64) };
      fs.writeFileSync(receiptPath, JSON.stringify(badReceipt, null, 2), "utf8");

      const drillFailBaseline = await fetch(`${studio.url}/api/tamper-drill`, {
        method: "POST",
        headers: sessHeaders,
        body: "{}",
      });
      assert.equal(drillFailBaseline.status, 200);
      const drillFailData = ((await drillFailBaseline.json()) as { data: StudioTamperDrillResult }).data;
      assert.equal(drillFailData.intactBefore, false);
      assert.equal(drillFailData.dataTamperDetected, false);
      assert.equal(drillFailData.tamperedDetected, false);
      assert.equal(drillFailData.steps.length, 1);
      assert.equal(drillFailData.steps[0].step, "clean_copy_verify");
      assert.equal(drillFailData.steps[0].status, "fail");
    } finally {
      await studio?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Precision workbench & Cross-Period Offline Recheck end-to-end: clinic_minimal_demo.csv full columnSummaries, raw-vs-clean preview, Stage-2 evidence, active-table NER, AST 5-gate probe, purificationManifest, and 14-row false-positive elimination on clinic_minimal_next_month.csv", async () => {
    const dir = makeTempDir("dataclinic-precision-cross-period-");
    const runsDir = path.join(dir, "runs");
    const demoCsvPath = path.resolve("examples/sample-data/clinic_minimal_demo.csv");
    const nextMonthCsvPath = path.resolve("examples/sample-data/clinic_minimal_next_month.csv");
    const nextMonthShaBefore = sha256File(nextMonthCsvPath);

    let studio: StudioServerHandle | undefined;
    try {
      studio = await startStudioServer({ runsDir, port: 0 });
      const baseHeaders = {
        "X-Studio-Token": studio.sessionToken,
        "Content-Type": "application/json",
      };

      const openRes = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({ mode: "path", path: demoCsvPath, strategy: "non-ai" }),
      });
      assert.equal(openRes.status, 200);
      const openData = ((await openRes.json()) as { data: { sessionId: string; runId: string } }).data;
      const sessHeaders = { ...baseHeaders, "X-Studio-Session-Id": openData.sessionId };

      // 1. /api/state: full 9-col columnSummaries, tablePreview, deliveryReadiness, and trajectory
      const stateRes = await fetch(`${studio.url}/api/state`, { headers: sessHeaders });
      assert.equal(stateRes.status, 200);
      const stateRaw = await stateRes.text();
      const st = JSON.parse(stateRaw) as {
        sourceSha256: string;
        healthIndex: StudioHealthSummary;
        tableLevelCaseIds?: string[];
        columnSummaries?: Array<{
          name: string;
          privacyDisposition: string;
          isSensitive: boolean;
          privacyReasons: string[];
          directCaseIds: string[];
        }>;
        tablePreview?: {
          columns: string[];
          excludedColumns: string[];
          freeTextColumns: string[];
          rawRedactedRows: Array<Record<string, unknown>>;
          cleanColumns: string[];
          cleanPreviewRows: Array<Record<string, unknown>>;
        };
        deliveryReadiness?: {
          gateAvailable: boolean;
          excludedColumns: string[];
          quarantinedRows: number;
          escapeFormulasDefault: boolean;
        };
        cases: StudioCaseSummary[];
      };

      assert.ok(st.healthIndex.potentialAfterAllResolved, "must compute potentialAfterAllResolved trajectory");
      assert.ok(Array.isArray(st.tableLevelCaseIds), "must separate tableLevelCaseIds from per-column counts");
      assert.ok(st.columnSummaries && st.columnSummaries.length === 9, `expected all 9 columns in matrix, got ${st.columnSummaries?.length}`);

      const orderCol = st.columnSummaries.find((c) => c.name === "订单号")!;
      assert.equal(orderCol.privacyDisposition, "safe");
      assert.equal(orderCol.isSensitive, false);
      assert.ok(orderCol.privacyReasons.some((r) => r.includes("白名单") || r.includes("安全放行")));

      const phoneCol = st.columnSummaries.find((c) => c.name === "联系电话")!;
      assert.equal(phoneCol.privacyDisposition, "excluded");

      const handlerCol = st.columnSummaries.find((c) => c.name === "经办人")!;
      assert.equal(handlerCol.privacyDisposition, "excluded");

      const remarkCol = st.columnSummaries.find((c) => c.name === "备注")!;
      assert.equal(remarkCol.privacyDisposition, "excluded");
      assert.ok(remarkCol.privacyReasons.some((r) => r.includes("值规则") || r.includes("EXCLUDE") || r.includes("列规则")));

      const limitCol = st.columnSummaries.find((c) => c.name === "限行说明")!;
      assert.equal(limitCol.privacyDisposition, "free_text_ner");

      assert.ok(st.tablePreview && st.tablePreview.rawRedactedRows.length === 8 && st.tablePreview.cleanPreviewRows.length <= 8);
      assert.equal(st.tablePreview.rawRedactedRows[0]?.["订单号"], "13800138001", "P2-2: 订单号 must stay intact rather than <PHONE>");
      assert.equal(st.tablePreview.rawRedactedRows[0]?.["联系电话"], "[物理剥离]", "P2-2: excluded col must not double-scrub to {{NAME_...}}");
      assert.equal(st.tablePreview.rawRedactedRows[0]?.["经办人"], "[物理剥离]");
      assert.equal(st.tablePreview.rawRedactedRows[0]?.["备注"], "[物理剥离]");
      const previewStr = JSON.stringify(st.tablePreview);
      for (const rawPii of ["13900001001", "13900001002", "13900009999", "示例甲"]) {
        assert.equal(previewStr.includes(rawPii), false, `tablePreview must never leak raw PII: ${rawPii}`);
      }
      assert.ok(st.deliveryReadiness && typeof st.deliveryReadiness.escapeFormulasDefault === "boolean");

      // P1-1: unit-mix quarantine-only case exposes canApprove=false & canQuarantine=true and rejects APPROVED
      const unitCase = st.cases.find((c) => (c.findingId ?? "").includes("unit-mix"));
      assert.ok(unitCase, "expected unit-mix finding on 指标值");
      assert.equal((unitCase as StudioCaseSummary & { canApprove?: boolean }).canApprove, false);
      assert.equal((unitCase as StudioCaseSummary & { canQuarantine?: boolean }).canQuarantine, true);
      const illegalApproveRes = await fetch(`${studio.url}/api/cases/${encodeURIComponent(unitCase.caseId)}/decide`, {
        method: "POST",
        headers: sessHeaders,
        body: JSON.stringify({
          to: "APPROVED",
          sourceSha256: st.sourceSha256,
          caseVersion: unitCase.caseVersion,
        }),
      });
      assert.equal(illegalApproveRes.status, 400);
      const illegalApproveBody = (await illegalApproveRes.json()) as { error?: { code?: string } };
      assert.equal(illegalApproveBody.error?.code, "ILLEGAL_TRANSITION");

      // 2. /api/cases/:caseId/evidence: Stage-2 engineering fields + compact quarantine trialDiffs
      const sentCase = st.cases.find((c) => c.findingId === "nonai-sentinel-限行说明");
      assert.ok(sentCase, "expected sentinel finding on 限行说明");
      const sentEvRes = await fetch(`${studio.url}/api/cases/${encodeURIComponent(sentCase.caseId)}/evidence`, {
        headers: sessHeaders,
      });
      assert.equal(sentEvRes.status, 200);
      const sentEv = ((await sentEvRes.json()) as {
        data: {
          view: {
            rootCause?: string;
            suggestion?: string;
            selectorSql?: string;
            recommendedOps?: Array<{ op: string; summary: string }>;
            conservationImpact?: { approve: { cleanDelta: number }; quarantine: { cleanDelta: number; quarantinedDelta: number } };
          };
        };
      }).data.view;
      assert.ok(sentEv.rootCause && sentEv.suggestion && sentEv.selectorSql);
      assert.ok(Array.isArray(sentEv.recommendedOps) && sentEv.recommendedOps.length > 0);
      assert.ok(sentEv.conservationImpact);

      const quarCase = st.cases.find((c) => c.status === "QUARANTINED");
      if (quarCase) {
        const quarEvRes = await fetch(`${studio.url}/api/cases/${encodeURIComponent(quarCase.caseId)}/evidence`, {
          headers: sessHeaders,
        });
        assert.equal(quarEvRes.status, 200);
        const quarEv = ((await quarEvRes.json()) as {
          data: { view: { trialDiffs?: Array<{ before: string; after: string }>; conflictSamples?: Array<Record<string, unknown>> } };
        }).data.view;
        for (const d of quarEv.trialDiffs ?? []) {
          assert.equal(String(d.before).startsWith("{"), false, "quarantine trialDiffs.before should be compact cell snapshot, not raw JSON prose");
          assert.equal(String(d.before).includes("1390000"), false, "quarantine trialDiffs must not expose raw phone");
        }
        for (const sample of quarEv.conflictSamples ?? []) {
          if (typeof sample["订单号"] === "string") {
            assert.notEqual(sample["订单号"], "<PHONE>", "P2-2: conflictSamples must keep 订单号 intact");
          }
        }
      }

      // 3. /api/privacy/ner-sandbox with { useActiveTableSample: true }
      const nerRes = await fetch(`${studio.url}/api/privacy/ner-sandbox`, {
        method: "POST",
        headers: sessHeaders,
        body: JSON.stringify({ useActiveTableSample: true }),
      });
      assert.equal(nerRes.status, 200);
      const nerData = ((await nerRes.json()) as {
        data: StudioNerSandboxResult & { sourceColumn?: string; detectorCounts?: Record<string, number> };
      }).data;
      assert.ok(nerData.sourceColumn, "active-table NER sample must report sourceColumn");
      assert.ok(nerData.detectorCounts, "must return detectorCounts");
      assert.ok(typeof nerData.redactedText === "string" && nerData.redactedText.length > 0);
      assert.equal(nerData.redactedText.includes("13900009999"), false, "active-table NER output must mask raw phone 13900009999");

      // 4. Compile Gate -> /api/probe-query AST 5-gate + human diagnostics + suggestedSafeSql (raw block & P2-1 metric-mix GROUP BY)
      const compileRes = await fetch(`${studio.url}/api/compile`, {
        method: "POST",
        headers: sessHeaders,
        body: JSON.stringify({ allowPending: true }),
      });
      assert.equal(compileRes.status, 200);

      const blockedProbe = await fetch(`${studio.url}/api/probe-query`, {
        method: "POST",
        headers: sessHeaders,
        body: JSON.stringify({ sql: "SELECT * FROM raw_immutable_snapshot LIMIT 5" }),
      });
      assert.equal(blockedProbe.status, 400);
      const blockedBody = (await blockedProbe.json()) as {
        ok: boolean;
        astGates?: Array<{ id: string; status: string }>;
        error: { humanReason?: string; bareTableRisk?: string; suggestedSafeSql?: string };
      };
      assert.equal(blockedBody.ok, false);
      assert.equal(blockedBody.astGates?.length, 5);
      assert.ok(blockedBody.astGates?.some((g) => g.status === "blocked"));
      assert.ok(blockedBody.error.humanReason && blockedBody.error.bareTableRisk && blockedBody.error.suggestedSafeSql);

      const safeProbe = await fetch(`${studio.url}/api/probe-query`, {
        method: "POST",
        headers: sessHeaders,
        body: JSON.stringify({ sql: blockedBody.error.suggestedSafeSql }),
      });
      assert.equal(safeProbe.status, 200);
      const safeBody = (await safeProbe.json()) as {
        ok: boolean;
        astGates?: Array<{ id: string; status: string }>;
      };
      assert.equal(safeBody.ok, true);
      assert.ok(safeBody.astGates?.every((g) => g.status === "pass"));

      // P2-1: nested detail.detail metric-mix rejection emits real GROUP BY suggestedSafeSql
      const mixProbe = await fetch(`${studio.url}/api/probe-query`, {
        method: "POST",
        headers: sessHeaders,
        body: JSON.stringify({ sql: 'SELECT SUM(TRY_CAST("指标值" AS DOUBLE)) FROM clean_verified_view' }),
      });
      assert.equal(mixProbe.status, 400);
      const mixBody = (await mixProbe.json()) as {
        ok: boolean;
        error: { suggestedSafeSql?: string };
      };
      assert.equal(mixBody.ok, false);
      assert.ok(mixBody.error.suggestedSafeSql?.includes("GROUP BY"), `Expected GROUP BY suggestion, got: ${mixBody.error.suggestedSafeSql}`);
      assert.ok(mixBody.error.suggestedSafeSql?.includes("指标名称"));
      const mixRetry = await fetch(`${studio.url}/api/probe-query`, {
        method: "POST",
        headers: sessHeaders,
        body: JSON.stringify({ sql: mixBody.error.suggestedSafeSql }),
      });
      assert.equal(mixRetry.status, 200);
      const mixRetryBody = (await mixRetry.json()) as { ok: boolean };
      assert.equal(mixRetryBody.ok, true);

      // 5. Reject 限行说明 sentinel -> distill -> backtest -> canary -> enforced (P1-2 immediate reconcile) -> Cross-Period Offline Recheck
      const distillRes = await fetch(`${studio.url}/api/rules/distill`, {
        method: "POST",
        headers: sessHeaders,
        body: JSON.stringify({
          caseId: sentCase.caseId,
          reason: "列 限行说明 中的「无」不是伪空值，保留原值，不要转为空",
          rejectFirst: true,
          autoBacktest: false,
          sourceSha256: st.sourceSha256,
          caseVersion: sentCase.caseVersion,
        }),
      });
      assert.equal(distillRes.status, 200);
      const distilled = ((await distillRes.json()) as {
        data: { ruleId: string; caseVersion: string };
      }).data;

      const btRes = await fetch(`${studio.url}/api/rules/${encodeURIComponent(distilled.ruleId)}/backtest`, {
        method: "POST",
        headers: sessHeaders,
        body: "{}",
      });
      const btText = await btRes.text();
      assert.equal(btRes.status, 200, btText);

      const canaryRes = await fetch(`${studio.url}/api/rules/${encodeURIComponent(distilled.ruleId)}/commit`, {
        method: "POST",
        headers: sessHeaders,
        body: JSON.stringify({
          caseId: sentCase.caseId,
          sourceSha256: st.sourceSha256,
          caseVersion: distilled.caseVersion,
          stage: "canary",
        }),
      });
      const canaryText = await canaryRes.text();
      assert.equal(canaryRes.status, 200, canaryText);
      const canaryVer = (JSON.parse(canaryText) as { data: { caseVersion: string } }).data.caseVersion;

      const enforceRes = await fetch(`${studio.url}/api/rules/${encodeURIComponent(distilled.ruleId)}/commit`, {
        method: "POST",
        headers: sessHeaders,
        body: JSON.stringify({
          caseId: sentCase.caseId,
          sourceSha256: st.sourceSha256,
          caseVersion: canaryVer,
          stage: "enforced",
          confirmCapability: true,
        }),
      });
      const enforceText = await enforceRes.text();
      assert.equal(enforceRes.status, 200, enforceText);

      // P1-2: /api/state immediately reflects reconciled & persisted sentinel case after rule promotion
      const postEnforceStateRes = await fetch(`${studio.url}/api/state`, { headers: sessHeaders });
      assert.equal(postEnforceStateRes.status, 200);
      const postEnforceState = (await postEnforceStateRes.json()) as { cases: StudioCaseSummary[] };
      const reconciledSent = postEnforceState.cases.find(
        (c) => c.findingId === "nonai-sentinel-限行说明" && c.status === "AWAITING_HUMAN",
      );
      assert.ok(reconciledSent, "reconciled sentinel case must remain present for remaining 暂无信息 rows");
      assert.ok(reconciledSent.caseId.includes("-reopened-"), `Expected reopened caseId, got: ${reconciledSent.caseId}`);
      assert.ok(
        typeof reconciledSent.affectedCount === "number" &&
          typeof sentCase.affectedCount === "number" &&
          reconciledSent.affectedCount < sentCase.affectedCount,
        `Expected reconciled affectedCount < ${sentCase.affectedCount}, got ${reconciledSent.affectedCount}`,
      );

      const recheckRes = await fetch(`${studio.url}/api/batch-recheck`, {
        method: "POST",
        headers: sessHeaders,
        body: JSON.stringify({ targetPath: nextMonthCsvPath }),
      });
      assert.equal(recheckRes.status, 200);
      const recheckData = ((await recheckRes.json()) as {
        data: StudioBatchRecheckResult & {
          crossPeriod?: {
            targetFile: string;
            rowCount: number;
            eliminatedFalsePositiveRows: number;
            outboundBytes: number;
            tokensUsed: number;
          };
        };
      }).data;
      assert.ok(recheckData.crossPeriod, "must return crossPeriod summary");
      assert.equal(recheckData.crossPeriod.targetFile, "clinic_minimal_next_month.csv");
      assert.equal(recheckData.crossPeriod.rowCount, 20);
      assert.equal(recheckData.crossPeriod.eliminatedFalsePositiveRows, 14);
      assert.equal(recheckData.crossPeriod.outboundBytes, 0);
      assert.equal(recheckData.crossPeriod.tokensUsed, 0);
      assert.equal(sha256File(nextMonthCsvPath), nextMonthShaBefore, "target CSV must remain untouched byte-for-byte");

      // 6. Recompile fresh gate after rule promotion -> /api/export-delivery + /api/replay (P2-4 evidence & P2-5 live meteringSummary)
      const recompileRes = await fetch(`${studio.url}/api/compile`, {
        method: "POST",
        headers: sessHeaders,
        body: JSON.stringify({ allowPending: true }),
      });
      assert.equal(recompileRes.status, 200);

      const expRes = await fetch(`${studio.url}/api/export-delivery`, {
        method: "POST",
        headers: sessHeaders,
        body: JSON.stringify({ format: "all" }),
      });
      assert.equal(expRes.status, 200);
      const expData = ((await expRes.json()) as {
        data: StudioDeliveryExportResult & {
          purificationManifest?: {
            excludedColumns: string[];
            quarantinedRowCount: number;
            freeTextNerStatus: string;
            escapeFormulas: boolean;
            staticBoundaryNote: string;
          };
        };
      }).data;
      assert.ok(expData.purificationManifest, "export-delivery must return purificationManifest");
      assert.ok(Array.isArray(expData.purificationManifest.excludedColumns));
      assert.equal(typeof expData.purificationManifest.quarantinedRowCount, "number");
      assert.equal(typeof expData.purificationManifest.escapeFormulas, "boolean");
      assert.ok(expData.purificationManifest.freeTextNerStatus.length > 0);
      assert.ok(expData.purificationManifest.staticBoundaryNote.length > 0);

      const replayRes = await fetch(`${studio.url}/api/export-replay`, { headers: sessHeaders });
      assert.equal(replayRes.status, 200);
      const replayHtml = await replayRes.text();
      const jsonMatch = replayHtml.match(/<script id="dataclinic-replay-data" type="application\/json"[^>]*>([\s\S]*?)<\/script>/);
      assert.ok(jsonMatch, "Replay HTML must embed #dataclinic-replay-data JSON");
      const replayJson = JSON.parse(jsonMatch[1]) as {
        cases: Array<{ evidence?: unknown[] }>;
        meteringSummary?: { total_calls?: number };
      };
      assert.ok(replayJson.cases.some((c) => Array.isArray(c.evidence) && c.evidence.length > 0), "P2-4: Replay cases must embed redacted evidence");
      const replayCaseJson = JSON.stringify(replayJson.cases);
      assert.equal(replayCaseJson.includes("13900001001"), false);
      assert.equal(replayCaseJson.includes("示例甲"), false);
      assert.ok(
        replayJson.meteringSummary && typeof replayJson.meteringSummary.total_calls === "number" && replayJson.meteringSummary.total_calls >= 1,
        `P2-5: expected live meteringSummary.total_calls >= 1 from gate_metering.sqlite, got ${JSON.stringify(replayJson.meteringSummary)}`,
      );
    } finally {
      await studio?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports GET/POST /api/settings/llm and /test, enforces local-llm compliance, masks keys, and gates single-agent scan", async () => {
    const dir = makeTempDir("studio-llm-settings-");
    const runsDir = path.join(dir, "runs");
    fs.mkdirSync(runsDir, { recursive: true });
    const csvPath = path.join(dir, "sample.csv");
    fs.writeFileSync(csvPath, "id,amount,status\n1,100,ok\n2,200,暂无信息\n", "utf8");

    let probeCalls: Array<{ endpoint: string; apiKey: string; modelId: string; mode: string }> = [];
    let studio: StudioServerHandle | null = null;
    try {
      studio = await startStudioServer({
        runsDir,
        llmConnectivityProbe: async (input) => {
          probeCalls.push(input);
          return {
            reachable: true,
            status: 200,
            latencyMs: 12,
            discoveredModels: [input.modelId, "deepseek-reasoner"],
            message: "HTTP 200",
          };
        },
      });
      const headers = {
        "Content-Type": "application/json",
        "X-Studio-Token": studio.sessionToken,
      };

      // 1. Initial GET /api/settings/llm & /api/state expose sanitized llmConfig with presets
      const initRes = await fetch(`${studio.url}/api/settings/llm`, {
        headers: { "X-Studio-Token": studio.sessionToken },
      });
      assert.equal(initRes.status, 200);
      const initJson = (await initRes.json()) as {
        ok: boolean;
        data: { mode: string; hasApiKey: boolean; apiKeyMasked: string; presets: Array<{ id: string }> };
      };
      assert.equal(initJson.ok, true);
      assert.equal(initJson.data.mode, "offline");
      assert.equal(initJson.data.hasApiKey, false);
      assert.equal(initJson.data.apiKeyMasked, "");
      assert.ok(initJson.data.presets.length >= 4);

      // 2. Connectivity test in offline mode MUST fail closed before probing
      const offlineTestRes = await fetch(`${studio.url}/api/settings/llm/test`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "offline" }),
      });
      assert.equal(offlineTestRes.status, 422);
      assert.equal(probeCalls.length, 0);

      // 3. local-llm with public endpoint MUST reject both /api/settings/llm and /test
      const badLocalSave = await fetch(`${studio.url}/api/settings/llm`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          mode: "local-llm",
          endpoint: "https://api.deepseek.com/v1",
          modelId: "deepseek-chat",
        }),
      });
      assert.equal(badLocalSave.status, 422);
      const badLocalJson = (await badLocalSave.json()) as { error?: { code?: string; message?: string } };
      assert.equal(badLocalJson.error?.code, "OUTBOUND_BLOCKED");

      const badLocalTest = await fetch(`${studio.url}/api/settings/llm/test`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          mode: "local-llm",
          endpoint: "https://api.deepseek.com/v1",
          modelId: "deepseek-chat",
        }),
      });
      assert.equal(badLocalTest.status, 422);
      assert.equal(probeCalls.length, 0);

      // 4. Saving compliant redacted domestic endpoint + secret key masks key cleanly and never echoes plaintext
      const secretKey = "sk-studio-secret-9876";
      const saveRes = await fetch(`${studio.url}/api/settings/llm`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          mode: "redacted",
          defaultPrivacyMode: "redacted",
          endpoint: "https://api.deepseek.com/v1",
          modelId: "deepseek-chat",
          apiKey: secretKey,
        }),
      });
      assert.equal(saveRes.status, 200);
      const saveText = await saveRes.text();
      assert.equal(saveText.includes(secretKey), false, "Plaintext API key must never be echoed in response");
      const saveJson = JSON.parse(saveText) as {
        ok: boolean;
        data: { mode: string; defaultPrivacyMode: string; endpoint: string; modelId: string; hasApiKey: boolean; apiKeyMasked: string };
      };
      assert.equal(saveJson.data.mode, "redacted");
      assert.equal(saveJson.data.defaultPrivacyMode, "redacted");
      assert.equal(saveJson.data.endpoint, "https://api.deepseek.com/v1");
      assert.equal(saveJson.data.modelId, "deepseek-chat");
      assert.equal(saveJson.data.hasApiKey, true);
      assert.equal(saveJson.data.apiKeyMasked, "sk-***9876");

      const stateText = await (await fetch(`${studio.url}/api/state`)).text();
      assert.equal(stateText.includes(secretKey), false, "Plaintext API key must never appear in /api/state");

      // 5. Saving with blank apiKey preserves stored secret, and /test sends it to probe cleanly
      const blankSaveRes = await fetch(`${studio.url}/api/settings/llm`, {
        method: "POST",
        headers,
        body: JSON.stringify({ apiKey: "", modelId: "deepseek-reasoner" }),
      });
      assert.equal(blankSaveRes.status, 200);
      const blankJson = (await blankSaveRes.json()) as {
        data: { hasApiKey: boolean; apiKeyMasked: string; modelId: string };
      };
      assert.equal(blankJson.data.hasApiKey, true);
      assert.equal(blankJson.data.apiKeyMasked, "sk-***9876");
      assert.equal(blankJson.data.modelId, "deepseek-reasoner");

      const testOkRes = await fetch(`${studio.url}/api/settings/llm/test`, {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      });
      assert.equal(testOkRes.status, 200);
      const testOkText = await testOkRes.text();
      assert.equal(testOkText.includes(secretKey), false);
      const testOkJson = JSON.parse(testOkText) as { data: { reachable: boolean; discoveredModels?: string[] } };
      assert.equal(testOkJson.data.reachable, true);
      assert.equal(probeCalls.length, 1);
      assert.equal(probeCalls[0]?.apiKey, secretKey);
      assert.equal(probeCalls[0]?.endpoint, "https://api.deepseek.com/v1");

      // 6. Attempting single-agent session open under local-llm with public endpoint configured MUST fail closed
      const badOpenRes = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          mode: "path",
          path: csvPath,
          privacyMode: "local-llm",
          strategy: "single",
        }),
      });
      assert.equal(badOpenRes.status, 422);
      const badOpenJson = (await badOpenRes.json()) as { error?: { code?: string } };
      assert.equal(badOpenJson.error?.code, "OUTBOUND_BLOCKED");

      // 7. Clearing key wipes apiKeyMasked cleanly; resetting endpoint restores default
      const clearRes = await fetch(`${studio.url}/api/settings/llm`, {
        method: "POST",
        headers,
        body: JSON.stringify({ clearApiKey: true, resetEndpoint: true, mode: "offline" }),
      });
      assert.equal(clearRes.status, 200);
      const clearJson = (await clearRes.json()) as {
        data: { hasApiKey: boolean; endpointSource: string; mode: string };
      };
      assert.equal(clearJson.data.endpointSource, "env-or-default");
      assert.equal(clearJson.data.mode, "offline");
      if (!process.env.DATACLINIC_API_KEY?.trim()) {
        assert.equal(clearJson.data.hasApiKey, false);
      }
    } finally {
      await studio?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
