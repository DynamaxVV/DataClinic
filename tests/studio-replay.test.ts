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
import type { LocalNerBackend } from "../src/privacy/index.js";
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
  anchor: { entryCount: string; headHash: string };
  verifierScript: string;
} {
  const dataMatch = html.match(
    /<script id="dataclinic-replay-data" type="application\/json" data-entry-count="([^"]+)" data-head-hash="([^"]+)">([\s\S]*?)<\/script>/,
  );
  assert.ok(dataMatch, "replay.html must embed #dataclinic-replay-data with export anchors");

  const verifierMatch = html.match(
    /<script id="dataclinic-replay-verifier">([\s\S]*?)<\/script>/,
  );
  assert.ok(verifierMatch, "replay.html must embed #dataclinic-replay-verifier script");

  const anchor = { entryCount: dataMatch[1], headHash: dataMatch[2] };
  const rawJsonText = dataMatch[3];
  const payload = JSON.parse(rawJsonText) as Replay;
  return { rawJsonText, payload, anchor, verifierScript: verifierMatch[1] };
}

async function runExtractedBrowserVerifier(
  verifierScript: string,
  auditChain: unknown,
  anchor?: { entryCount?: string | number; headHash?: string },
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
    verifyAuditChain: (
      chain: unknown,
      anchor?: { entryCount?: string | number; headHash?: string },
    ) => Promise<{
      valid: boolean;
      code: string | null;
      firstBrokenSeq: number | null;
      headHash: string;
      entryCount: number;
      reason: string | null;
    }>;
  };
  assert.ok(verifier && typeof verifier.verifyAuditChain === "function");
  return verifier.verifyAuditChain(auditChain, anchor);
}

function rawHttpRequest(options: {
  hostname: string;
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: options.hostname,
        port: options.port,
        path: options.path,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

interface SseCollector {
  events: Array<{ id?: string; event: string; data: unknown }>;
  waitFor(
    eventName: string,
    predicate?: (data: unknown) => boolean,
    timeoutMs?: number,
  ): Promise<{ id?: string; event: string; data: unknown }>;
  close(): void;
}

function connectSse(url: string, headers?: Record<string, string>): Promise<SseCollector> {
  return new Promise((resolve, reject) => {
    const events: Array<{ id?: string; event: string; data: unknown }> = [];
    const waiters: Array<{
      eventName: string;
      predicate?: (data: unknown) => boolean;
      resolve: (ev: { id?: string; event: string; data: unknown }) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }> = [];

    const req = http.get(url, { headers }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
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

async function makeSampleEngineChain() {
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
  return { engine, sourceSha };
}

describe("Offline replay builder & single-file replay.html", () => {
  it("redacts PII, escapes XSS, verifies anchors, detects single-char tamper AND tail truncation via WebCrypto", async () => {
    const { engine, sourceSha } = await makeSampleEngineChain();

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
    assert.equal(built.nerEnabled, false);
    assert.ok(built.privacyWarnings.length > 0, "must warn transparently when local NER is not enabled");
    assert.ok(built.privacyAudit.length >= 4);

    const html = renderReplayHtml(built.payload, {
      sourceFile: `demo-${xssPayload}.csv`,
      healthScore: 86.5,
      healthGrade: "B",
    });

    assertZeroExternalUrls(html);

    const serializedPayload = JSON.stringify(built.payload);
    for (const secret of [rawPhone, rawIdCard, rawEmail, rawName]) {
      assert.equal(serializedPayload.includes(secret), false, `payload leaked plaintext PII: ${secret}`);
      assert.equal(html.includes(secret), false, `replay.html leaked plaintext PII: ${secret}`);
    }

    const evRow = built.payload.cases[0].evidence?.[0] as Record<string, string>;
    assert.match(evRow["联系电话"], /^\{\{PHONE_[a-z2-7]{8}\}\}$/);
    assert.match(evRow["身份证号"], /^\{\{ID_CARD_[a-z2-7]{8}\}\}$/);
    assert.match(evRow["邮箱"], /^\{\{EMAIL_[a-z2-7]{8}\}\}$/);
    assert.match(evRow["姓名"], /^\{\{NAME_[a-z2-7]{8}\}\}$/);
    assert.ok(evRow["备注"].includes(evRow["联系电话"]));

    const extracted = extractEmbeddedReplay(html);
    assert.equal(extracted.rawJsonText.includes("</script>"), false);
    assert.equal(extracted.rawJsonText.includes("<!--"), false);
    assert.equal(Value.Check(ReplaySchema, extracted.payload), true);
    assert.equal(extracted.anchor.entryCount, "3");
    assert.equal(extracted.anchor.headHash, engine.auditEntries[2].entryHash);

    // Valid chain + valid export anchors pass
    const validRun = await runExtractedBrowserVerifier(
      extracted.verifierScript,
      extracted.payload.auditChain,
      extracted.anchor,
    );
    assert.equal(validRun.valid, true);
    assert.equal(validRun.code, null);
    assert.equal(validRun.firstBrokenSeq, null);
    assert.equal(validRun.entryCount, 3);
    assert.equal(validRun.headHash, engine.auditEntries[2].entryHash);

    // M3: Deleting the last entry (tail truncation) MUST be flagged CHAIN_BROKEN at seq 3
    const truncated = structuredClone(extracted.payload.auditChain);
    truncated.entries.pop();
    const truncRun = await runExtractedBrowserVerifier(
      extracted.verifierScript,
      truncated,
      extracted.anchor,
    );
    assert.equal(truncRun.valid, false);
    assert.equal(truncRun.code, "CHAIN_BROKEN");
    assert.equal(truncRun.firstBrokenSeq, 3);

    // Single-char tamper on entry #2 command -> CHAIN_BROKEN at seq 2
    const tamperedCommand = structuredClone(extracted.payload.auditChain);
    tamperedCommand.entries[1].command = "distilX";
    const badRun1 = await runExtractedBrowserVerifier(
      extracted.verifierScript,
      tamperedCommand,
      extracted.anchor,
    );
    assert.equal(badRun1.valid, false);
    assert.equal(badRun1.code, "CHAIN_BROKEN");
    assert.equal(badRun1.firstBrokenSeq, 2);

    // Single-char tamper on entry #3 previousHash -> CHAIN_BROKEN at seq 3
    const tamperedPrev = structuredClone(extracted.payload.auditChain);
    const prev = tamperedPrev.entries[2].previousHash;
    tamperedPrev.entries[2].previousHash = (prev[0] === "a" ? "b" : "a") + prev.slice(1);
    const badRun2 = await runExtractedBrowserVerifier(
      extracted.verifierScript,
      tamperedPrev,
      extracted.anchor,
    );
    assert.equal(badRun2.valid, false);
    assert.equal(badRun2.code, "CHAIN_BROKEN");
    assert.equal(badRun2.firstBrokenSeq, 3);
  });

  it("M3 & M4: rejects empty audit chains with CHAIN_BROKEN, enforces requireNer, and scans title/reason free-text via NER", async () => {
    const { engine, sourceSha } = await makeSampleEngineChain();
    const baseCase: Case = {
      caseId: "c1",
      sourceSha256: sourceSha,
      status: "AWAITING_HUMAN",
      updatedAt: "2026-12-04T10:00:00.000Z",
      evidence: [{ reason: "请核对客户王小明提交的说明" }],
      uiHints: { title: "联系人王小明复核单" },
    };

    // Empty audit chain must fail closed
    await assert.rejects(
      () =>
        buildReplayPayload({
          cases: [baseCase],
          auditEntries: [],
          conservation: { raw: 1, clean: 1, quarantined: 0, deduplicated: 0 },
        }),
      (err: unknown) => (err as { code?: string }).code === "CHAIN_BROKEN",
    );

    // requireNer=true without NER backend must fail closed with OUTBOUND_BLOCKED
    await assert.rejects(
      () =>
        buildReplayPayload(
          {
            cases: [baseCase],
            auditEntries: engine.auditEntries,
            conservation: { raw: 1, clean: 1, quarantined: 0, deduplicated: 0 },
          },
          { requireNer: true },
        ),
      (err: unknown) => (err as { code?: string }).code === "OUTBOUND_BLOCKED",
    );

    // Injected local NER backend scans extended free-text keys (`reason`, `title`) and redacts person name
    const fakeNer: LocalNerBackend = {
      async infer(text: string) {
        const idx = text.indexOf("王小明");
        if (idx === -1) return [];
        return [{ kind: "NAME", start: idx, end: idx + 3, confidence: 0.96 }];
      },
    };
    const withNer = await buildReplayPayload(
      {
        cases: [baseCase],
        auditEntries: engine.auditEntries,
        conservation: { raw: 1, clean: 1, quarantined: 0, deduplicated: 0 },
      },
      { nerBackend: fakeNer, requireNer: true },
    );
    assert.equal(withNer.nerEnabled, true);
    assert.deepEqual(withNer.privacyWarnings, []);
    const serialized = JSON.stringify(withNer.payload);
    assert.equal(serialized.includes("王小明"), false, "NER must redact unlabelled name in title & reason");
    assert.match(
      String((withNer.payload.cases[0].evidence?.[0] as Record<string, string>).reason),
      /\{\{NAME_[a-z2-7]{8}\}\}/,
    );
    assert.match(
      String(withNer.payload.cases[0].uiHints?.title),
      /\{\{NAME_[a-z2-7]{8}\}\}/,
    );

    // Detector crash must fail closed with OUTBOUND_BLOCKED
    await assert.rejects(
      () =>
        buildReplayPayload(
          {
            cases: [baseCase],
            auditEntries: engine.auditEntries,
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
      (err: unknown) => (err as { code?: string }).code === "OUTBOUND_BLOCKED",
    );
  });
});

describe("Local Studio HTTP + SSE server end-to-end", () => {
  it("enforces B1 Host/Origin/X-Studio-Token, redacted summaries, optimistic lock, SSE, flywheel, and verified replay export", async () => {
    const dir = makeTempDir("dataclinic-studio-test-");
    const csvPath = path.join(dir, "sample.csv");
    const manifestPath = path.join(dir, "cases_manifest.json");
    const rulesDir = path.join(dir, "rules");
    const auditPath = path.join(dir, "engine_audit.jsonl");
    const runbooksDir = path.join(dir, "runbooks");
    fs.mkdirSync(runbooksDir, { recursive: true });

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
      assert.ok(sentinelFinding);
      assert.ok(dotZeroFinding);

      const initialCases: Case[] = [
        {
          caseId: "case-dotzero",
          sourceSha256: sourceSha,
          status: "AWAITING_HUMAN",
          findingId: dotZeroFinding.id,
          updatedAt: "2026-12-04T11:00:00.000Z",
          evidence: [{ 编号: "P001", 姓名: "张三", 联系电话: "13812345678", 数量: "10.0" }],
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
          evidence: [{ 编号: "P001", 备注: "无", 联系电话: "13812345678" }],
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

      const token = studio.sessionToken;
      assert.match(token, /^[a-f0-9]{64}$/);
      const authHeaders = {
        "Content-Type": "application/json",
        "X-Studio-Token": token,
      };

      // B1: DNS Rebinding (forged Host header) rejected with 403
      const rebindRes = await rawHttpRequest({
        hostname: "127.0.0.1",
        port: studio.port,
        path: "/",
        headers: { Host: `evil.example:${studio.port}` },
      });
      assert.equal(rebindRes.statusCode, 403);
      assert.equal(rebindRes.headers["cross-origin-resource-policy"], "same-origin");

      // B1: Missing or wrong X-Studio-Token rejected with 403 on /api/*
      const noTokenRes = await fetch(`${studio.url}/api/state`);
      assert.equal(noTokenRes.status, 403);
      assert.equal(noTokenRes.headers.get("cross-origin-resource-policy"), "same-origin");

      const wrongTokenRes = await fetch(`${studio.url}/api/cases`, {
        headers: { "X-Studio-Token": "0".repeat(64) },
      });
      assert.equal(wrongTokenRes.status, 403);

      // B1: Cross-origin POST rejected with 403 even with valid token
      const crossOriginRes = await rawHttpRequest({
        hostname: "127.0.0.1",
        port: studio.port,
        path: "/api/cases/case-dotzero/decide",
        method: "POST",
        headers: {
          Host: `127.0.0.1:${studio.port}`,
          Origin: "http://evil.example",
          "X-Studio-Token": token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ to: "APPROVED" }),
      });
      assert.equal(crossOriginRes.statusCode, 403);

      // m5 & m6: Malformed %ZZ path encoding, malformed JSON, and >1 MiB body all return 400 (never 500)
      const badPctRes = await fetch(`${studio.url}/api/cases/%ZZ/evidence`, {
        headers: { "X-Studio-Token": token },
      });
      assert.equal(badPctRes.status, 400);

      const badJsonRes = await fetch(`${studio.url}/api/cases/case-dotzero/decide`, {
        method: "POST",
        headers: authHeaders,
        body: "{not-json",
      });
      assert.equal(badJsonRes.status, 400);

      const hugeBodyRes = await fetch(`${studio.url}/api/cases/case-dotzero/decide`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ pad: "x".repeat(1024 * 1024 + 64) }),
      });
      assert.equal(hugeBodyRes.status, 400);

      // Connect SSE with session token
      sse = await connectSse(`${studio.url}/api/events?token=${encodeURIComponent(token)}`);
      await sse.waitFor("connected");

      // Index HTML has zero external URLs, CORP header, and injects sessionToken cleanly
      const homeRes = await fetch(`${studio.url}/`);
      assert.equal(homeRes.status, 200);
      assert.equal(homeRes.headers.get("cross-origin-resource-policy"), "same-origin");
      const homeHtml = await homeRes.text();
      assertZeroExternalUrls(homeHtml);
      assert.ok(homeHtml.includes(token));

      // B1: /api/cases and /api/state return redacted summaries (NO raw `evidence`, NO raw PII)
      const casesRes = await fetch(`${studio.url}/api/cases`, {
        headers: { "X-Studio-Token": token },
      });
      assert.equal(casesRes.status, 200);
      const casesRawText = await casesRes.text();
      assert.equal(casesRawText.includes("13812345678"), false, "/api/cases must not expose raw phone");
      assert.equal(casesRawText.includes("张三"), false, "/api/cases must not expose raw name");
      const casesBody = JSON.parse(casesRawText) as {
        ok: boolean;
        sourceSha256: string;
        cases: Array<{
          caseId: string;
          caseVersion: string;
          status: string;
          evidence?: unknown;
          evidenceCount: number;
          columnProfile?: { name: string };
          runbookExcerpts?: Array<{ file: string }>;
        }>;
      };
      assert.equal(casesBody.ok, true);
      for (const item of casesBody.cases) {
        assert.equal(item.evidence, undefined, "/api/cases must omit raw evidence array");
        assert.equal(item.evidenceCount, 1);
      }

      const dotZeroCase = casesBody.cases.find((c) => c.caseId === "case-dotzero")!;
      const sentinelCase = casesBody.cases.find((c) => c.caseId === "case-sentinel")!;
      assert.equal(sentinelCase.columnProfile?.name, "备注");
      assert.ok(sentinelCase.runbookExcerpts?.some((r) => r.file === "sentinel-policy.md"));

      // On-demand /api/cases/:caseId/evidence returns full evidence with valid token
      const evDetailRes = await fetch(`${studio.url}/api/cases/case-dotzero/evidence`, {
        headers: { "X-Studio-Token": token },
      });
      assert.equal(evDetailRes.status, 200);
      const evDetailBody = (await evDetailRes.json()) as {
        ok: boolean;
        data: { evidence: Array<Record<string, unknown>> };
      };
      assert.equal(evDetailBody.ok, true);
      assert.equal(evDetailBody.data.evidence[0]["编号"], "P001");

      // M2: Distilling a non-REJECTED case with rejectFirst=false must fail (ILLEGAL_TRANSITION) and write ZERO orphan draft
      const illegalDistillRes = await fetch(`${studio.url}/api/rules/distill`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          caseId: "case-sentinel",
          reason: "列 备注 中的 '无' 是有效业务含义，保留",
          rejectFirst: false,
          sourceSha256: sourceSha,
          caseVersion: sentinelCase.caseVersion,
        }),
      });
      assert.equal(illegalDistillRes.status, 400);
      assert.equal(
        ((await illegalDistillRes.json()) as { error: { code: string } }).error.code,
        "ILLEGAL_TRANSITION",
      );
      assert.equal(studio.ruleStore.read().rules.length, 0, "failed distill must not leave orphan draft");

      // Approve case-dotzero with valid caseVersion -> 200 + SSE case_updated
      const staleVersion = dotZeroCase.caseVersion;
      const approveRes = await fetch(`${studio.url}/api/cases/case-dotzero/decide`, {
        method: "POST",
        headers: authHeaders,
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
      assert.equal(approveEnv.data.status, "APPROVED");
      await sse.waitFor(
        "case_updated",
        (d) => (d as { payload?: { caseId?: string } }).payload?.caseId === "case-dotzero",
      );

      // Reusing staleVersion -> 409 STALE_CASE_VERSION (audited)
      const staleRes = await fetch(`${studio.url}/api/cases/case-dotzero/decide`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          to: "QUARANTINED",
          sourceSha256: sourceSha,
          caseVersion: staleVersion,
        }),
      });
      assert.equal(staleRes.status, 409);
      assert.equal(
        ((await staleRes.json()) as { error: { code: string } }).error.code,
        "STALE_CASE_VERSION",
      );

      // Reject case-sentinel -> offline distill -> real-time backtest
      const distillRes = await fetch(`${studio.url}/api/rules/distill`, {
        method: "POST",
        headers: authHeaders,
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
          backtest: { currentTableImpact: { eliminatedFalsePositiveRows: number }; summary: { contradictions: number } };
          caseStatus: string;
          caseVersion: string;
        };
      };
      assert.equal(distillBody.data.caseStatus, "RULE_DRAFTED");
      assert.equal(distillBody.data.rule.type, "sentinel_override");
      assert.equal(distillBody.data.rule.stage, "backtested");
      assert.deepEqual(distillBody.data.rule.excludeTokens, ["无"]);
      assert.equal(distillBody.data.backtest.currentTableImpact.eliminatedFalsePositiveRows, 2);

      // Commit canary -> promote enforced via one-time capability token (and block replay)
      const canaryRes = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(distillBody.data.ruleId)}/commit`,
        {
          method: "POST",
          headers: authHeaders,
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

      const capRes = await fetch(`${studio.url}/api/capabilities/issue`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          purpose: "enforce_rule",
          caseId: "case-sentinel",
          sourceSha256: sourceSha,
          caseVersion: canaryBody.data.caseVersion,
        }),
      });
      const capToken = ((await capRes.json()) as { data: { capabilityToken: string } }).data
        .capabilityToken;

      const enforceRes = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(distillBody.data.ruleId)}/commit`,
        {
          method: "POST",
          headers: authHeaders,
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

      // Export replay.html via /api/export-replay and verify WebCrypto + tail truncation
      const exportRes = await fetch(`${studio.url}/api/export-replay`, {
        headers: { "X-Studio-Token": token },
      });
      assert.equal(exportRes.status, 200);
      const replayHtml = await exportRes.text();
      assertZeroExternalUrls(replayHtml);
      assert.equal(replayHtml.includes("13812345678"), false);
      assert.equal(replayHtml.includes("张三"), false);

      const extracted = extractEmbeddedReplay(replayHtml);
      assert.equal(Value.Check(ReplaySchema, extracted.payload), true);
      assert.equal(verifyAuditChain(extracted.payload.auditChain).valid, true);

      const liveCheck = await runExtractedBrowserVerifier(
        extracted.verifierScript,
        extracted.payload.auditChain,
        extracted.anchor,
      );
      assert.equal(liveCheck.valid, true);

      const liveTruncated = structuredClone(extracted.payload.auditChain);
      liveTruncated.entries.pop();
      const liveTruncCheck = await runExtractedBrowserVerifier(
        extracted.verifierScript,
        liveTruncated,
        extracted.anchor,
      );
      assert.equal(liveTruncCheck.valid, false);
      assert.equal(liveTruncCheck.code, "CHAIN_BROKEN");
      assert.equal(liveTruncCheck.firstBrokenSeq, studio.engine.auditEntries.length);
    } finally {
      sse?.close();
      await studio?.close();
      await ws.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("M1: binds IPv6 loopback ::1 cleanly without URL parse crash", async () => {
    const dir = makeTempDir("dataclinic-studio-ipv6-");
    const csvPath = path.join(dir, "v6.csv");
    const manifestPath = path.join(dir, "cases_manifest.json");
    const rulesDir = path.join(dir, "rules");
    fs.writeFileSync(csvPath, "id,val\n1,ok\n", "utf8");
    const sha = sha256File(csvPath);
    writeManifest(manifestPath, [
      { caseId: "c-v6", sourceSha256: sha, status: "AWAITING_HUMAN", updatedAt: "2026-12-04T12:00:00.000Z" },
    ]);

    const studio = await startStudioServer({
      manifestPath,
      rulesDirOrPath: rulesDir,
      sourcePath: csvPath,
      host: "::1",
      port: 0,
    });
    try {
      assert.match(studio.url, /^http:\/\/\[::1\]:\d+$/);
      const res = await fetch(`${studio.url}/api/cases`, {
        headers: { "X-Studio-Token": studio.sessionToken },
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok: boolean; cases: Array<{ caseId: string }> };
      assert.equal(body.ok, true);
      assert.equal(body.cases[0].caseId, "c-v6");
    } finally {
      await studio.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("M2 & M5: concurrent distill has zero cross-talk and missing ws fails closed on backtest", async () => {
    const dir = makeTempDir("dataclinic-studio-conc-");
    const csvPath = path.join(dir, "conc.csv");
    const manifestPath = path.join(dir, "cases_manifest.json");
    const rulesDir = path.join(dir, "rules");
    fs.writeFileSync(
      csvPath,
      "编号,金额,备注\nA1,0,无\nA2,100,正常\nA3,0,暂无\n",
      "utf8",
    );

    const ws = await createWorkspace({
      sourcePath: csvPath,
      preferredPk: "编号",
      cacheDir: path.join(dir, "cache"),
    });
    const profile = ws.profile;
    await ws.close(); // Deliberately start Studio WITHOUT `ws` to test M5 fail-closed backtest

    const sha = sha256File(csvPath);
    const caseA: Case = {
      caseId: "case-amount",
      sourceSha256: sha,
      status: "REJECTED",
      findingId: "nonai-zero-sentinel-金额",
      updatedAt: "2026-12-04T12:00:00.000Z",
      uiHints: { column: "金额", columns: ["金额"] },
    };
    const caseB: Case = {
      caseId: "case-note",
      sourceSha256: sha,
      status: "REJECTED",
      findingId: "nonai-sentinel-备注",
      updatedAt: "2026-12-04T12:00:00.000Z",
      uiHints: { column: "备注", columns: ["备注"] },
    };
    writeManifest(manifestPath, [caseA, caseB]);

    const studio = await startStudioServer({
      manifestPath,
      rulesDirOrPath: rulesDir,
      sourcePath: csvPath,
      profile,
      port: 0,
    });

    try {
      const headers = {
        "Content-Type": "application/json",
        "X-Studio-Token": studio.sessionToken,
      };

      // Concurrent distill for two distinct REJECTED cases (no shared columnHint cross-talk)
      const [resA, resB] = await Promise.all([
        fetch(`${studio.url}/api/rules/distill`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            caseId: "case-amount",
            reason: "该列不能为0且不能为负",
            sourceSha256: sha,
            caseVersion: caseVersion(caseA),
            autoBacktest: false,
          }),
        }),
        fetch(`${studio.url}/api/rules/distill`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            caseId: "case-note",
            reason: "列中 '无' 是有效值，不是缺失，保留",
            sourceSha256: sha,
            caseVersion: caseVersion(caseB),
            autoBacktest: false,
          }),
        }),
      ]);
      assert.equal(resA.status, 200);
      assert.equal(resB.status, 200);

      const bodyA = (await resA.json()) as {
        data: { ruleId: string; rule: { type: string; column: string; stage: string } };
      };
      const bodyB = (await resB.json()) as {
        data: { ruleId: string; rule: { type: string; column: string; stage: string } };
      };
      assert.equal(bodyA.data.rule.type, "numeric_guard");
      assert.equal(bodyA.data.rule.column, "金额");
      assert.equal(bodyA.data.rule.stage, "draft");

      assert.equal(bodyB.data.rule.type, "sentinel_override");
      assert.equal(bodyB.data.rule.column, "备注");
      assert.equal(bodyB.data.rule.stage, "draft");

      // M5: Backtest without Workspace MUST fail closed and keep rule in `draft`
      const btRes = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(bodyA.data.ruleId)}/backtest`,
        { method: "POST", headers },
      );
      assert.equal(btRes.status, 400);
      const btBody = (await btRes.json()) as { ok: false; error: { code: string } };
      assert.equal(btBody.ok, false);
      assert.equal(btBody.error.code, "ILLEGAL_TRANSITION");
      assert.equal(studio.ruleStore.getRule(bodyA.data.ruleId)?.stage, "draft");
    } finally {
      await studio.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("m1: detects both modified and deleted source files with 409 SOURCE_HASH_DRIFT", async () => {
    const dir = makeTempDir("dataclinic-studio-drift-");
    const csvPath = path.join(dir, "drift.csv");
    const manifestPath = path.join(dir, "cases_manifest.json");
    const rulesDir = path.join(dir, "rules");

    fs.writeFileSync(csvPath, "id,val\n1,a\n2,b\n", "utf8");
    const originalSha = sha256File(csvPath);
    const case1: Case = {
      caseId: "case-drift-1",
      sourceSha256: originalSha,
      status: "AWAITING_HUMAN",
      updatedAt: "2026-12-04T12:00:00.000Z",
    };
    const case2: Case = {
      caseId: "case-drift-2",
      sourceSha256: originalSha,
      status: "AWAITING_HUMAN",
      updatedAt: "2026-12-04T12:00:00.000Z",
    };
    writeManifest(manifestPath, [case1, case2]);

    const studio = await startStudioServer({
      manifestPath,
      rulesDirOrPath: rulesDir,
      sourcePath: csvPath,
      port: 0,
    });

    try {
      const headers = {
        "Content-Type": "application/json",
        "X-Studio-Token": studio.sessionToken,
      };

      // Case 1: Delete source file completely -> must NOT fall back to old hash; returns 409 SOURCE_HASH_DRIFT
      fs.unlinkSync(csvPath);
      const deletedRes = await fetch(`${studio.url}/api/cases/case-drift-1/decide`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          to: "APPROVED",
          sourceSha256: originalSha,
          caseVersion: caseVersion(case1),
        }),
      });
      assert.equal(deletedRes.status, 409);
      assert.equal(
        ((await deletedRes.json()) as { error: { code: string } }).error.code,
        "SOURCE_HASH_DRIFT",
      );

      // Recreate with different bytes -> returns 409 SOURCE_HASH_DRIFT and persists STALE in manifest
      fs.writeFileSync(csvPath, "id,val\n1,a\n2,b\n3,c\n", "utf8");
      const modifiedRes = await fetch(`${studio.url}/api/cases/case-drift-2/decide`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          to: "APPROVED",
          sourceSha256: originalSha,
          caseVersion: caseVersion(case2),
        }),
      });
      assert.equal(modifiedRes.status, 409);
      assert.equal(
        ((await modifiedRes.json()) as { error: { code: string } }).error.code,
        "SOURCE_HASH_DRIFT",
      );
      const updated = studio.caseStore.read().find((c) => c.caseId === "case-drift-2");
      assert.equal(updated?.status, "STALE");
    } finally {
      await studio.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
