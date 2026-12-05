import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import vm from "node:vm";
import { Value } from "typebox/value";
import { writeManifest } from "../src/cases/store.js";
import {
  ReplaySchema,
  caseVersion,
  type Case,
  type Replay,
} from "../src/contracts/index.js";
import { DataClinicEngine } from "../src/engine.js";
import { runDeterministicProbes } from "../src/inspect/probes.js";
import {
  buildReplayPayload,
  renderReplayHtml,
  verifyAuditChain,
} from "../src/replay/index.js";
import { startStudioServer } from "../src/surfaces/studio/index.js";
import { createWorkspace } from "../src/workspace.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function assertZeroExternalUrls(html: string): void {
  assert.doesNotMatch(html, /https?:\/\//i, "HTML must not contain http:// or https:// links");
  assert.doesNotMatch(html, /<link\b[^>]*rel\s*=\s*["']?stylesheet/i, "HTML must not load external stylesheets");
  assert.doesNotMatch(html, /<script\b[^>]*\bsrc\s*=/i, "HTML must not load external scripts");
  assert.doesNotMatch(html, /@import\s+url\(/i, "HTML must not use CSS @import url()");
  assert.doesNotMatch(html, /fonts\.googleapis|cdn\.|unpkg\.com|jsdelivr/i, "HTML must not reference CDNs");
  assert.doesNotMatch(html, /\.innerHTML\b|document\.write\(/i, "HTML scripts must avoid innerHTML/document.write");
}

function extractEmbeddedReplay(html: string): {
  rawJsonText: string;
  payload: Replay;
  verifierScript: string;
} {
  const dataMatch = html.match(
    /<script id="dataclinic-replay-data" type="application\/json">([\s\S]*?)<\/script>/,
  );
  assert.ok(dataMatch, "replay.html must embed #dataclinic-replay-data JSON script");

  const verifierMatch = html.match(
    /<script id="dataclinic-replay-verifier">([\s\S]*?)<\/script>/,
  );
  assert.ok(verifierMatch, "replay.html must embed #dataclinic-replay-verifier script");

  const rawJsonText = dataMatch[1];
  const payload = JSON.parse(rawJsonText) as Replay;
  return { rawJsonText, payload, verifierScript: verifierMatch[1] };
}

async function runExtractedBrowserVerifier(
  verifierScript: string,
  auditChain: unknown,
): Promise<{
  valid: boolean;
  code: string | null;
  firstBrokenSeq: number | null;
  headHash: string;
  entryCount: number;
  reason: string | null;
}> {
  const sandbox: Record<string, unknown> = {
    crypto: globalThis.crypto,
    TextEncoder,
    Uint8Array,
    Array,
    Object,
    JSON,
    Set,
    Number,
    String,
    TypeError,
    Error,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(verifierScript, sandbox, { filename: "dataclinic-replay-verifier.js" });
  const verifier = sandbox.DataClinicReplayVerifier as {
    verifyAuditChain: (chain: unknown) => Promise<{
      valid: boolean;
      code: string | null;
      firstBrokenSeq: number | null;
      headHash: string;
      entryCount: number;
      reason: string | null;
    }>;
  };
  assert.ok(verifier && typeof verifier.verifyAuditChain === "function");
  return verifier.verifyAuditChain(auditChain);
}

interface SseCollector {
  events: Array<{ id?: string; event: string; data: unknown }>;
  waitFor(eventName: string, predicate?: (data: unknown) => boolean, timeoutMs?: number): Promise<{ id?: string; event: string; data: unknown }>;
  close(): void;
}

function connectSse(url: string): Promise<SseCollector> {
  return new Promise((resolve, reject) => {
    const events: Array<{ id?: string; event: string; data: unknown }> = [];
    const waiters: Array<{
      eventName: string;
      predicate?: (data: unknown) => boolean;
      resolve: (ev: { id?: string; event: string; data: unknown }) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }> = [];

    const req = http.get(url, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`SSE failed with status ${res.statusCode}`));
        return;
      }
      res.setEncoding("utf8");
      let buf = "";

      const dispatch = (rawBlock: string) => {
        const lines = rawBlock.split(/\r?\n/);
        let id: string | undefined;
        let event = "message";
        const dataLines: string[] = [];
        for (const line of lines) {
          if (!line || line.startsWith(":")) continue;
          if (line.startsWith("id:")) id = line.slice(3).trim();
          else if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
        }
        if (!dataLines.length) return;
        const dataText = dataLines.join("\n");
        let parsed: unknown = dataText;
        try {
          parsed = JSON.parse(dataText);
        } catch {
          // Keep raw text
        }
        const ev = { id, event, data: parsed };
        events.push(ev);
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          const w = waiters[i];
          if (w.eventName === ev.event && (!w.predicate || w.predicate(ev.data))) {
            clearTimeout(w.timer);
            waiters.splice(i, 1);
            w.resolve(ev);
          }
        }
      };

      res.on("data", (chunk: string) => {
        buf += chunk;
        let idx = buf.indexOf("\n\n");
        while (idx >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          dispatch(block);
          idx = buf.indexOf("\n\n");
        }
      });

      const collector: SseCollector = {
        events,
        waitFor(eventName, predicate, timeoutMs = 4000) {
          const existing = events.find(
            (e) => e.event === eventName && (!predicate || predicate(e.data)),
          );
          if (existing) return Promise.resolve(existing);
          return new Promise((resWait, rejWait) => {
            const timer = setTimeout(() => {
              const pos = waiters.findIndex((w) => w.timer === timer);
              if (pos >= 0) waiters.splice(pos, 1);
              rejWait(new Error(`Timed out waiting for SSE event '${eventName}'`));
            }, timeoutMs);
            waiters.push({ eventName, predicate, resolve: resWait, reject: rejWait, timer });
          });
        },
        close() {
          for (const w of waiters.splice(0)) clearTimeout(w.timer);
          req.destroy();
        },
      };

      resolve(collector);
    });

    req.on("error", reject);
  });
}

describe("Offline replay builder & single-file replay.html", () => {
  it("redacts PII via src/privacy/, escapes XSS payloads, passes ReplaySchema, and detects single-char chain tampering via WebCrypto", async () => {
    const engine = new DataClinicEngine({
      handlers: {
        decide: () => ({
          caseVersion: "sha256:" + "a".repeat(64),
          status: "APPROVED",
        }),
        distill: () => ({ ruleId: "rule-demo-1" }),
        backtest: () => ({ passed: 2, failed: 0, contradictions: 0 }),
      },
    });

    const sourceSha = "b".repeat(64);
    await engine.execute(
      {
        type: "decide",
        caseId: "case-1",
        sourceSha256: sourceSha,
        caseVersion: "sha256:" + "1".repeat(64),
        to: "APPROVED",
      },
      "human-operator",
    );
    await engine.execute(
      { type: "distill", caseId: "case-1", reason: "保留业务值" },
      "human-operator",
    );
    await engine.execute(
      { type: "backtest", ruleId: "rule-demo-1" },
      "human-operator",
    );

    const rawPhone = "13812345678";
    const rawIdCard = "11010519491231002X";
    const rawEmail = "zhangsan@example.org";
    const rawName = "张三";
    const xssPayload = "</script><script>alert('xss')</script><!--comment-->";

    const cases: Case[] = [
      {
        caseId: "case-1",
        sourceSha256: sourceSha,
        status: "APPROVED",
        findingId: "nonai-sentinel-备注",
        updatedAt: "2026-12-04T10:00:00.000Z",
        evidence: [
          {
            姓名: rawName,
            联系电话: rawPhone,
            身份证号: rawIdCard,
            邮箱: rawEmail,
            备注: `联系本人 ${rawPhone} 并核对 ${xssPayload}`,
          },
        ],
        uiHints: {
          title: `案卷标题 ${xssPayload}`,
        },
      },
    ];

    const built = await buildReplayPayload({
      cases,
      auditEntries: engine.auditEntries,
      conservation: { raw: 100, clean: 94, quarantined: 4, deduplicated: 2 },
      excludedColumns: ["联系电话", "身份证号"],
      meteringSummary: { total_queries: 3, tokens_saved: 4200 },
    });

    assert.equal(Value.Check(ReplaySchema, built.payload), true);
    assert.equal(built.chainVerification.valid, true);
    assert.equal(built.chainVerification.entryCount, 3);
    assert.ok(built.privacyAudit.length >= 4, "expected privacy audit entries for detected PII");

    const html = renderReplayHtml(built.payload, {
      sourceFile: `demo-${xssPayload}.csv`,
      healthScore: 86.5,
      healthGrade: "B",
    });

    // 1. Strictly zero external links / CDN / fonts
    assertZeroExternalUrls(html);

    // 2. Zero plaintext PII anywhere in payload JSON or rendered HTML
    const serializedPayload = JSON.stringify(built.payload);
    for (const secret of [rawPhone, rawIdCard, rawEmail, rawName]) {
      assert.equal(serializedPayload.includes(secret), false, `payload leaked plaintext PII: ${secret}`);
      assert.equal(html.includes(secret), false, `replay.html leaked plaintext PII: ${secret}`);
    }

    // KnownValues propagation: phone in 联系电话 and repeated in 备注 get the exact same HMAC placeholder
    const evRow = built.payload.cases[0].evidence?.[0] as Record<string, string>;
    assert.match(evRow["联系电话"], /^\{\{PHONE_[a-z2-7]{8}\}\}$/);
    assert.match(evRow["身份证号"], /^\{\{ID_CARD_[a-z2-7]{8}\}\}$/);
    assert.match(evRow["邮箱"], /^\{\{EMAIL_[a-z2-7]{8}\}\}$/);
    assert.match(evRow["姓名"], /^\{\{NAME_[a-z2-7]{8}\}\}$/);
    assert.ok(
      evRow["备注"].includes(evRow["联系电话"]),
      "known phone value in free-text note must map to the identical HMAC pseudonym",
    );

    // 3. XSS breakout prevention: raw `</script>` must NOT appear inside embedded JSON
    const extracted = extractEmbeddedReplay(html);
    assert.equal(extracted.rawJsonText.includes("</script>"), false);
    assert.equal(extracted.rawJsonText.includes("<!--"), false);
    assert.equal(Value.Check(ReplaySchema, extracted.payload), true);
    assert.ok(
      ((extracted.payload.cases[0].evidence?.[0] as Record<string, string>)["备注"]).includes(xssPayload),
      "JSON.parse must cleanly recover escaped non-PII text",
    );

    // 4. Execute the exact embedded browser WebCrypto verifier in Node globalThis.crypto.subtle
    const validRun = await runExtractedBrowserVerifier(
      extracted.verifierScript,
      extracted.payload.auditChain,
    );
    assert.equal(validRun.valid, true);
    assert.equal(validRun.code, null);
    assert.equal(validRun.firstBrokenSeq, null);
    assert.equal(validRun.entryCount, 3);
    assert.equal(validRun.headHash, engine.auditEntries[2].entryHash);

    // 5a. Single-char tamper on entry #2 command -> CHAIN_BROKEN at seq 2
    const tamperedCommand = structuredClone(extracted.payload.auditChain);
    tamperedCommand.entries[1].command = "distilX";
    const badRun1 = await runExtractedBrowserVerifier(extracted.verifierScript, tamperedCommand);
    assert.equal(badRun1.valid, false);
    assert.equal(badRun1.code, "CHAIN_BROKEN");
    assert.equal(badRun1.firstBrokenSeq, 2);

    // 5b. Single-char tamper on entry #3 previousHash -> CHAIN_BROKEN at seq 3
    const tamperedPrev = structuredClone(extracted.payload.auditChain);
    const prev = tamperedPrev.entries[2].previousHash;
    tamperedPrev.entries[2].previousHash = (prev[0] === "a" ? "b" : "a") + prev.slice(1);
    const badRun2 = await runExtractedBrowserVerifier(extracted.verifierScript, tamperedPrev);
    assert.equal(badRun2.valid, false);
    assert.equal(badRun2.code, "CHAIN_BROKEN");
    assert.equal(badRun2.firstBrokenSeq, 3);

    // 5c. Tamper seq number at position #2 -> CHAIN_BROKEN at seq 2
    const tamperedSeq = structuredClone(extracted.payload.auditChain);
    tamperedSeq.entries[1].seq = 9;
    const badRun3 = await runExtractedBrowserVerifier(extracted.verifierScript, tamperedSeq);
    assert.equal(badRun3.valid, false);
    assert.equal(badRun3.code, "CHAIN_BROKEN");
    assert.equal(badRun3.firstBrokenSeq, 2);
  });

  it("fails closed with OUTBOUND_BLOCKED if the privacy detector fails", async () => {
    const sourceSha = "c".repeat(64);
    await assert.rejects(
      () =>
        buildReplayPayload(
          {
            cases: [
              {
                caseId: "c1",
                sourceSha256: sourceSha,
                status: "AWAITING_HUMAN",
                updatedAt: "2026-12-04T10:00:00.000Z",
                evidence: [{ 备注: "正常文本" }],
              },
            ],
            auditEntries: [],
            conservation: { raw: 1, clean: 1, quarantined: 0, deduplicated: 0 },
          },
          {
            chain: {
              async detect() {
                throw new Error("detector crashed");
              },
            },
          },
        ),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal((err as { code?: string }).code, "OUTBOUND_BLOCKED");
        return true;
      },
    );
  });
});

describe("Local Studio HTTP + SSE server end-to-end", () => {
  it("runs cases, optimistic locking, SSE broadcasts, reject->distill->backtest->commit flywheel, and verified replay export", async () => {
    const dir = makeTempDir("dataclinic-studio-test-");
    const csvPath = path.join(dir, "sample.csv");
    const manifestPath = path.join(dir, "cases_manifest.json");
    const rulesDir = path.join(dir, "rules");
    const auditPath = path.join(dir, "engine_audit.jsonl");
    const runbooksDir = path.join(dir, "runbooks");
    fs.mkdirSync(runbooksDir, { recursive: true });

    // Real synthetic table with sentinel '无' in 备注 + integer .0 drift + PII columns
    fs.writeFileSync(
      csvPath,
      [
        "编号,姓名,联系电话,数量,备注",
        "P001,张三,13812345678,10.0,无",
        "P002,李四,13912345678,20,正常营业",
        "P003,王五,13712345678,30.0,无",
        "P004,赵六,13612345678,40,全天开放",
      ].join("\n") + "\n",
      "utf8",
    );

    fs.writeFileSync(
      path.join(runbooksDir, "sentinel-policy.md"),
      "# 备注列业务口径\n\n列 备注 中的「无」表示现场核验无特殊限制，属于有效业务含义，不应自动转为 NULL。\n",
      "utf8",
    );

    const ws = await createWorkspace({
      sourcePath: csvPath,
      preferredPk: "编号",
      cacheDir: path.join(dir, "cache"),
    });
    let studio: Awaited<ReturnType<typeof startStudioServer>> | undefined;
    let sse: SseCollector | undefined;
    try {
      const sourceSha = sha256File(csvPath);
      const probeRes = await runDeterministicProbes(ws);
      const sentinelFinding = probeRes.findings.find((f) => f.id === "nonai-sentinel-备注");
      const dotZeroFinding = probeRes.findings.find((f) => f.id === "nonai-float-drift-数量");
      assert.ok(
        sentinelFinding,
        `expected nonai-sentinel-备注 finding; got: ${probeRes.findings.map((f) => f.id).join(", ")}`,
      );
      assert.ok(
        dotZeroFinding,
        `expected nonai-float-drift-数量 finding; got: ${probeRes.findings.map((f) => f.id).join(", ")}`,
      );

      const initialCases: Case[] = [
        {
          caseId: "case-dotzero",
          sourceSha256: sourceSha,
          status: "AWAITING_HUMAN",
          findingId: dotZeroFinding.id,
          updatedAt: "2026-12-04T11:00:00.000Z",
          evidence: [
            { 编号: "P001", 姓名: "张三", 联系电话: "13812345678", 数量: "10.0" },
          ],
          uiHints: {
            title: dotZeroFinding.title,
            columns: dotZeroFinding.columns,
            affectedCount: dotZeroFinding.affectedCount,
            trialDiffs: [{ rowId: "P001", column: "数量", before: "10.0", after: "10" }],
          },
        },
        {
          caseId: "case-sentinel",
          sourceSha256: sourceSha,
          status: "AWAITING_HUMAN",
          findingId: sentinelFinding.id,
          updatedAt: "2026-12-04T11:00:00.000Z",
          evidence: [
            { 编号: "P001", 备注: "无", 联系电话: "13812345678" },
          ],
          uiHints: {
            title: sentinelFinding.title,
            columns: sentinelFinding.columns,
            affectedCount: sentinelFinding.affectedCount,
          },
        },
      ];
      writeManifest(manifestPath, initialCases);

      // Non-loopback bind must be rejected by default
      await assert.rejects(
        () =>
          startStudioServer({
            manifestPath,
            rulesDirOrPath: rulesDir,
            sourcePath: csvPath,
            host: "0.0.0.0",
          }),
        (err: unknown) => (err as { code?: string }).code === "CAPABILITY_REQUIRED",
      );

      studio = await startStudioServer({
        manifestPath,
        rulesDirOrPath: rulesDir,
        auditPath,
        sourcePath: csvPath,
        ws,
        findings: probeRes.findings,
        healthIndex: {
          score: 76.4,
          grade: "B",
          dimensions: [
            { label: "格式", score: 68 },
            { label: "拓扑", score: 92 },
          ],
        },
        excludedColumns: ["姓名", "联系电话"],
        meteringSummary: { total_calls: 2, rows_returned: 4 },
        runbooksDir,
        port: 0,
      });

      sse = await connectSse(`${studio.url}/api/events`);
      assert.equal(studio.host, "127.0.0.1");
      assert.ok(studio.port > 0);
      await sse.waitFor("connected");

      // 1. Index HTML is zero-external-link and supports theme toggle & responsive styles
      const homeRes = await fetch(`${studio.url}/`);
      assert.equal(homeRes.status, 200);
      const homeHtml = await homeRes.text();
      assertZeroExternalUrls(homeHtml);
      assert.match(homeHtml, /id="theme-toggle"/);
      assert.match(homeHtml, /id="export-replay"/);
      assert.match(homeHtml, /@media\s*\(max-width:/);

      // 2. List cases and inspect evidence + BM25 runbook excerpts
      const casesRes = await fetch(`${studio.url}/api/cases`);
      assert.equal(casesRes.status, 200);
      const casesBody = (await casesRes.json()) as {
        ok: boolean;
        sourceSha256: string;
        cases: Array<{
          caseId: string;
          caseVersion: string;
          status: string;
          columnProfile?: { name: string };
          runbookExcerpts?: Array<{ file: string; text: string }>;
        }>;
      };
      assert.equal(casesBody.ok, true);
      assert.equal(casesBody.sourceSha256, sourceSha);
      assert.equal(casesBody.cases.length, 2);

      const dotZeroCase = casesBody.cases.find((c) => c.caseId === "case-dotzero")!;
      const sentinelCase = casesBody.cases.find((c) => c.caseId === "case-sentinel")!;
      assert.equal(sentinelCase.columnProfile?.name, "备注");
      assert.ok(
        sentinelCase.runbookExcerpts?.some((r) => r.file === "sentinel-policy.md"),
        "expected read-only BM25 runbook excerpt attached to sentinel case",
      );

      // 3. Decide case-dotzero (APPROVED) with valid caseVersion -> 200 + SSE case_updated
      const staleVersion = dotZeroCase.caseVersion;
      const approveRes = await fetch(`${studio.url}/api/cases/case-dotzero/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          to: "APPROVED",
          sourceSha256: sourceSha,
          caseVersion: staleVersion,
        }),
      });
      assert.equal(approveRes.status, 200);
      const approveEnv = (await approveRes.json()) as {
        ok: boolean;
        data: { status: string; caseVersion: string };
      };
      assert.equal(approveEnv.ok, true);
      assert.equal(approveEnv.data.status, "APPROVED");
      assert.notEqual(approveEnv.data.caseVersion, staleVersion);

      const updatedSse = await sse.waitFor(
        "case_updated",
        (d) => (d as { payload?: { caseId?: string; status?: string } }).payload?.caseId === "case-dotzero",
      );
      assert.equal(
        (updatedSse.data as { payload: { status: string } }).payload.status,
        "APPROVED",
      );

      // 4. Optimistic lock enforcement: reusing staleVersion must fail with 409 STALE_CASE_VERSION
      const staleRes = await fetch(`${studio.url}/api/cases/case-dotzero/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          to: "QUARANTINED",
          sourceSha256: sourceSha,
          caseVersion: staleVersion,
        }),
      });
      assert.equal(staleRes.status, 409);
      const staleEnv = (await staleRes.json()) as {
        ok: false;
        error: { code: string };
        audit: { seq: number };
      };
      assert.equal(staleEnv.ok, false);
      assert.equal(staleEnv.error.code, "STALE_CASE_VERSION");
      assert.ok(staleEnv.audit.seq >= 2, "rejected optimistic-lock attempt must be audited");

      // 5. Reject case-sentinel with 1-sentence reason -> offline distill -> real-time backtest
      const distillRes = await fetch(`${studio.url}/api/rules/distill`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          caseId: "case-sentinel",
          reason: "列 备注 中的 '无' 是有效业务含义，不是缺失值，保留",
          rejectFirst: true,
          sourceSha256: sourceSha,
          caseVersion: sentinelCase.caseVersion,
          autoBacktest: true,
        }),
      });
      assert.equal(distillRes.status, 200);
      const distillBody = (await distillRes.json()) as {
        ok: true;
        data: {
          ruleId: string;
          rule: { id: string; type: string; stage: string; excludeTokens?: string[] };
          backtest: {
            currentTableImpact: { eliminatedFalsePositiveRows: number };
            summary: { contradictions: number };
          };
          caseStatus: string;
          caseVersion: string;
        };
      };
      assert.equal(distillBody.ok, true);
      assert.equal(distillBody.data.caseStatus, "RULE_DRAFTED");
      assert.equal(distillBody.data.rule.type, "sentinel_override");
      assert.equal(distillBody.data.rule.stage, "backtested");
      assert.deepEqual(distillBody.data.rule.excludeTokens, ["无"]);
      assert.equal(distillBody.data.backtest.currentTableImpact.eliminatedFalsePositiveRows, 2);
      assert.equal(distillBody.data.backtest.summary.contradictions, 0);

      await sse.waitFor(
        "rule_distilled",
        (d) => (d as { payload?: { ruleId?: string } }).payload?.ruleId === distillBody.data.ruleId,
      );
      await sse.waitFor(
        "rule_backtested",
        (d) => (d as { payload?: { ruleId?: string } }).payload?.ruleId === distillBody.data.ruleId,
      );

      // 6. Commit rule to canary (0 contradictions -> no capability needed; case transitions RULE_DRAFTED -> ARCHIVED)
      const canaryRes = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(distillBody.data.ruleId)}/commit`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            caseId: "case-sentinel",
            sourceSha256: sourceSha,
            caseVersion: distillBody.data.caseVersion,
            stage: "canary",
          }),
        },
      );
      assert.equal(canaryRes.status, 200);
      const canaryBody = (await canaryRes.json()) as {
        ok: true;
        data: { stage: string; caseStatus: string; caseVersion: string };
      };
      assert.equal(canaryBody.data.stage, "canary");
      assert.equal(canaryBody.data.caseStatus, "ARCHIVED");

      // 7. Promoting canary -> enforced without capability must fail with 403 CAPABILITY_REQUIRED
      const unauthEnforceRes = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(distillBody.data.ruleId)}/commit`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            caseId: "case-sentinel",
            sourceSha256: sourceSha,
            caseVersion: canaryBody.data.caseVersion,
            stage: "enforced",
          }),
        },
      );
      assert.equal(unauthEnforceRes.status, 403);
      const unauthEnv = (await unauthEnforceRes.json()) as {
        ok: false;
        error: { code: string };
      };
      assert.equal(unauthEnv.error.code, "CAPABILITY_REQUIRED");

      // 8. Issue one-time capability token and promote canary -> enforced
      const capRes = await fetch(`${studio.url}/api/capabilities/issue`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          purpose: "enforce_rule",
          caseId: "case-sentinel",
          sourceSha256: sourceSha,
          caseVersion: canaryBody.data.caseVersion,
        }),
      });
      assert.equal(capRes.status, 200);
      const capToken = ((await capRes.json()) as { data: { capabilityToken: string } }).data
        .capabilityToken;
      assert.ok(capToken.startsWith("DC1."));

      const enforceRes = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(distillBody.data.ruleId)}/commit`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            caseId: "case-sentinel",
            sourceSha256: sourceSha,
            caseVersion: canaryBody.data.caseVersion,
            stage: "enforced",
            capabilityToken: capToken,
          }),
        },
      );
      assert.equal(enforceRes.status, 200);
      const enforceBody = (await enforceRes.json()) as { ok: true; data: { stage: string } };
      assert.equal(enforceBody.data.stage, "enforced");

      // Replaying a consumed one-time capability token must be rejected with 403 CAPABILITY_REQUIRED
      const replayCapRes = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(distillBody.data.ruleId)}/commit`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            caseId: "case-sentinel",
            sourceSha256: sourceSha,
            caseVersion: canaryBody.data.caseVersion,
            stage: "enforced",
            capabilityToken: capToken,
          }),
        },
      );
      assert.equal(replayCapRes.status, 403);
      assert.equal(
        ((await replayCapRes.json()) as { error: { code: string } }).error.code,
        "CAPABILITY_REQUIRED",
      );

      // Verify /api/cases/:caseId/evidence, /api/rules, /api/state, and SSE ?since=0 catch-up
      const evRes = await fetch(`${studio.url}/api/cases/case-sentinel/evidence`);
      assert.equal(evRes.status, 200);
      const evBody = (await evRes.json()) as { ok: boolean; data: { case: { caseId: string } } };
      assert.equal(evBody.ok, true);
      assert.equal(evBody.data.case.caseId, "case-sentinel");

      const stateRes = await fetch(`${studio.url}/api/state`);
      assert.equal(stateRes.status, 200);
      const stateBody = (await stateRes.json()) as { rules: Array<{ id: string; stage: string }> };
      assert.equal(stateBody.rules.find((r) => r.id === distillBody.data.ruleId)?.stage, "enforced");

      const catchUpSse = await connectSse(`${studio.url}/api/events?since=0`);
      try {
        await catchUpSse.waitFor("rule_committed");
      } finally {
        catchUpSse.close();
      }

      // Verify persisted clinic.rules.json contains enforced rule
      const storedRule = studio.ruleStore.getRule(distillBody.data.ruleId);
      assert.equal(storedRule?.stage, "enforced");

      // 9. Export single-file replay.html via /api/export-replay
      const exportRes = await fetch(`${studio.url}/api/export-replay`);
      assert.equal(exportRes.status, 200);
      assert.match(exportRes.headers.get("content-type") ?? "", /text\/html/);
      const replayHtml = await exportRes.text();

      assertZeroExternalUrls(replayHtml);
      assert.equal(replayHtml.includes("13812345678"), false, "replay.html must redact phone numbers");
      assert.equal(replayHtml.includes("张三"), false, "replay.html must redact names");

      const extracted = extractEmbeddedReplay(replayHtml);
      assert.equal(Value.Check(ReplaySchema, extracted.payload), true);
      assert.ok(
        extracted.payload.auditChain.entries.some((e) => e.errorCode === "STALE_CASE_VERSION"),
        "exported audit chain must preserve rejected STALE_CASE_VERSION attempt",
      );
      assert.ok(
        extracted.payload.auditChain.entries.some((e) => e.errorCode === "CAPABILITY_REQUIRED"),
        "exported audit chain must preserve rejected CAPABILITY_REQUIRED attempt",
      );
      assert.ok(
        extracted.payload.auditChain.entries.some((e) => Boolean(e.jti)),
        "exported audit chain must record consumed capability jti",
      );

      // Verify live exported audit chain passes both Node verifier and extracted browser WebCrypto script
      assert.equal(verifyAuditChain(extracted.payload.auditChain).valid, true);
      const liveBrowserCheck = await runExtractedBrowserVerifier(
        extracted.verifierScript,
        extracted.payload.auditChain,
      );
      assert.equal(liveBrowserCheck.valid, true);
      assert.equal(liveBrowserCheck.entryCount, studio.engine.auditEntries.length);

      // Single-char tamper on exported replay.html audit chain -> CHAIN_BROKEN
      const tamperedLive = structuredClone(extracted.payload.auditChain);
      tamperedLive.entries[2].ok = !tamperedLive.entries[2].ok;
      const tamperedCheck = await runExtractedBrowserVerifier(
        extracted.verifierScript,
        tamperedLive,
      );
      assert.equal(tamperedCheck.valid, false);
      assert.equal(tamperedCheck.code, "CHAIN_BROKEN");
      assert.equal(tamperedCheck.firstBrokenSeq, 3);
    } finally {
      sse?.close();
      await studio?.close();
      await ws.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("detects live source file modification and returns 409 SOURCE_HASH_DRIFT while marking cases STALE", async () => {
    const dir = makeTempDir("dataclinic-studio-drift-");
    const csvPath = path.join(dir, "drift.csv");
    const manifestPath = path.join(dir, "cases_manifest.json");
    const rulesDir = path.join(dir, "rules");

    fs.writeFileSync(csvPath, "id,val\n1,a\n2,b\n", "utf8");
    const originalSha = sha256File(csvPath);
    const initialCase: Case = {
      caseId: "case-drift-1",
      sourceSha256: originalSha,
      status: "AWAITING_HUMAN",
      updatedAt: "2026-12-04T12:00:00.000Z",
    };
    writeManifest(manifestPath, [initialCase]);

    const studio = await startStudioServer({
      manifestPath,
      rulesDirOrPath: rulesDir,
      sourcePath: csvPath,
      port: 0,
    });

    try {
      const v1 = caseVersion(initialCase);
      // Modify source file on disk after scan
      fs.appendFileSync(csvPath, "3,c\n", "utf8");

      const res = await fetch(`${studio.url}/api/cases/case-drift-1/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          to: "APPROVED",
          sourceSha256: originalSha,
          caseVersion: v1,
        }),
      });
      assert.equal(res.status, 409);
      const env = (await res.json()) as { ok: false; error: { code: string } };
      assert.equal(env.ok, false);
      assert.equal(env.error.code, "SOURCE_HASH_DRIFT");

      // Manifest must reflect STALE transition
      const updated = studio.caseStore.read().find((c) => c.caseId === "case-drift-1");
      assert.equal(updated?.status, "STALE");
    } finally {
      await studio.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
