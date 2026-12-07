import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import vm from "node:vm";
import { deflateRawSync } from "node:zlib";
import { DuckDBInstance } from "@duckdb/node-api";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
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
import { RuleStore } from "../src/rules/index.js";
import {
  buildReplayPayload,
  renderReplayHtml,
  verifyAuditChain,
} from "../src/replay/index.js";
import { createNonAiStrategy } from "../src/strategies/non-ai.js";
import { renderStudioHtml, startStudioServer } from "../src/surfaces/studio/index.js";
import { verifyExportFile } from "../src/verify/index.js";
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
  anchor: { entryCount: string; headHash: string; payloadSha256?: string };
  verifierScript: string;
} {
  const dataMatch = html.match(
    /<script id="dataclinic-replay-data" type="application\/json" data-entry-count="([^"]+)" data-head-hash="([^"]+)"(?: data-payload-sha256="([^"]+)")?>([\s\S]*?)<\/script>/,
  );
  assert.ok(dataMatch, "replay.html must embed #dataclinic-replay-data with export anchors");

  const verifierMatch = html.match(
    /<script id="dataclinic-replay-verifier">([\s\S]*?)<\/script>/,
  );
  assert.ok(verifierMatch, "replay.html must embed #dataclinic-replay-verifier script");

  const anchor = {
    entryCount: dataMatch[1],
    headHash: dataMatch[2],
    ...(dataMatch[3] !== undefined ? { payloadSha256: dataMatch[3] } : {}),
  };
  const rawJsonText = dataMatch[4];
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
          ruleId: distillBody.data.ruleId,
          stage: "enforced",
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

  it("replay.html pure-JS SHA-256 fallback matches Node crypto on ASCII/Chinese/emoji when crypto.subtle is unavailable", async () => {
    const { engine, sourceSha } = await makeSampleEngineChain();
    const cases: Case[] = [
      {
        caseId: "case-fallback-1",
        sourceSha256: sourceSha,
        status: "APPROVED",
        findingId: "nonai-sentinel-备注",
        updatedAt: "2026-12-04T10:00:00.000Z",
        evidence: [{ 备注: "正常营业，无异常🚀" }],
        uiHints: { title: "离线纯JS验真测试" },
      },
    ];
    const built = await buildReplayPayload({
      cases,
      auditEntries: engine.auditEntries,
      conservation: { raw: 10, clean: 10, quarantined: 0, deduplicated: 0 },
    });
    const html = renderReplayHtml(built.payload, { sourceFile: "fallback.csv" });
    assertZeroExternalUrls(html);

    // Ensure verifyExportFile keeps passing on the generated single-file replay.html
    const dir = makeTempDir("dataclinic-replay-fallback-");
    try {
      const replayPath = path.join(dir, "replay.html");
      fs.writeFileSync(replayPath, html, "utf8");
      const exportedCheck = verifyExportFile(replayPath);
      assert.equal(exportedCheck.ok, true);
      assert.equal(exportedCheck.entryCount, 3);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    const extracted = extractEmbeddedReplay(html);

    // Run verifier inside a sandbox where `crypto.subtle` is explicitly undefined
    const sandbox: Record<string, unknown> = {
      crypto: { subtle: undefined },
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
    vm.runInNewContext(extracted.verifierScript, sandbox, { filename: "replay-fallback.js" });
    const verifier = sandbox.DataClinicReplayVerifier as {
      sha256Hex: (text: string) => Promise<string>;
      verifyAuditChain: (
        chain: unknown,
        anchor?: { entryCount?: string | number; headHash?: string },
      ) => Promise<{
        valid: boolean;
        code: string | null;
        firstBrokenSeq: number | null;
        headHash: string;
        entryCount: number;
      }>;
    };

    const testVectors = [
      "",
      "abc",
      "a".repeat(55),
      "a".repeat(56),
      "a".repeat(64),
      "a".repeat(128),
      "“数诊”DataClinic：本地可信数据闸门！100% 离线验真。",
      "🛡️📊🚀👨‍👩‍👧‍👦 surrogate-pair emoji + 中文混排",
    ];
    for (const vec of testVectors) {
      const expected = createHash("sha256").update(vec, "utf8").digest("hex");
      const actual = await verifier.sha256Hex(vec);
      assert.equal(actual, expected, `pure-JS sha256 mismatch on vector: ${vec.slice(0, 24)}`);
    }

    const intact = await verifier.verifyAuditChain(extracted.payload.auditChain, extracted.anchor);
    assert.equal(intact.valid, true);
    assert.equal(intact.code, null);
    assert.equal(intact.entryCount, 3);

    const tampered = structuredClone(extracted.payload.auditChain);
    tampered.entries[1].command = "distilX";
    const broken = await verifier.verifyAuditChain(tampered, extracted.anchor);
    assert.equal(broken.valid, false);
    assert.equal(broken.code, "CHAIN_BROKEN");
    assert.equal(broken.firstBrokenSeq, 2);

    // No-TextEncoder fallback must replace lone UTF-16 surrogates with U+FFFD (EF BF BD)
    const noTeSandbox: Record<string, unknown> = {
      crypto: undefined,
      TextEncoder: undefined,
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
    noTeSandbox.globalThis = noTeSandbox;
    vm.runInNewContext(extracted.verifierScript, noTeSandbox, { filename: "replay-no-te.js" });
    const noTeVerifier = noTeSandbox.DataClinicReplayVerifier as {
      sha256Hex: (text: string) => Promise<string>;
    };
    const loneSurrogateStr = "A\ud800B\udfffC\ud83d\ude80";
    const expectedReplacementHash = createHash("sha256")
      .update(new TextEncoder().encode(loneSurrogateStr))
      .digest("hex");
    assert.equal(await noTeVerifier.sha256Hex(loneSurrogateStr), expectedReplacementHash);
  });

  it("Step-3 trust delivery (/api/outbound, /api/verify, /api/probe-query), P1-P99 histogram & presenter defaults", async () => {
    const dir = makeTempDir("dataclinic-studio-step3-");
    const csvPath = path.join(dir, "metrics.csv");
    const manifestPath = path.join(dir, "cases_manifest.json");
    const rulesDir = path.join(dir, "rules");

    const rows = ["编号,联系电话,金额,备注"];
    for (let i = 1; i <= 24; i += 1) {
      const amt = i === 24 ? "1.66e12" : i % 5 === 0 ? `${i * 10}.0` : `${i * 10}`;
      const note = i % 6 === 0 ? "无" : "正常";
      rows.push(`R${String(i).padStart(3, "0")},1381234${String(1000 + i)},${amt},${note}`);
    }
    fs.writeFileSync(csvPath, rows.join("\n") + "\n", "utf8");

    const ws = await createWorkspace({
      sourcePath: csvPath,
      preferredPk: "编号",
      cacheDir: path.join(dir, "cache"),
    });
    let studio: Awaited<ReturnType<typeof startStudioServer>> | undefined;

    try {
      const sourceSha = sha256File(csvPath);
      const probeRes = await runDeterministicProbes(ws);
      const sciFinding = probeRes.findings.find((f) => f.id === "nonai-sci-notation-金额");
      const sentinelFinding = probeRes.findings.find((f) => f.id === "nonai-sentinel-备注");
      assert.ok(sciFinding, "expected scientific notation finding on 金额");
      assert.ok(sentinelFinding, "expected sentinel finding on 备注");

      const cases: Case[] = [
        {
          caseId: "case-amount-sci",
          sourceSha256: sourceSha,
          status: "AWAITING_HUMAN",
          findingId: sciFinding.id,
          updatedAt: "2026-12-04T12:00:00.000Z",
          evidence: [{ 编号: "R024", 金额: "1.66e12" }],
          uiHints: {
            title: sciFinding.title,
            columns: ["金额"],
            affectedCount: sciFinding.affectedCount,
            routingGate: "hold_for_human",
          },
        },
        {
          caseId: "case-note-sentinel",
          sourceSha256: sourceSha,
          status: "AWAITING_HUMAN",
          findingId: sentinelFinding.id,
          updatedAt: "2026-12-04T12:00:00.000Z",
          evidence: [{ 编号: "R006", 备注: "无" }],
          uiHints: {
            title: sentinelFinding.title,
            columns: ["备注"],
            affectedCount: sentinelFinding.affectedCount,
          },
        },
        {
          caseId: "case-phone-pii",
          sourceSha256: sourceSha,
          status: "AWAITING_HUMAN",
          updatedAt: "2026-12-04T12:00:00.000Z",
          evidence: [{ 编号: "R001", 联系电话: "13812341001" }],
          uiHints: {
            title: "敏感列脱敏确认",
            columns: ["联系电话"],
            affectedCount: 24,
          },
        },
      ];
      writeManifest(manifestPath, cases);

      studio = await startStudioServer({
        manifestPath,
        rulesDirOrPath: rulesDir,
        sourcePath: csvPath,
        ws,
        findings: probeRes.findings,
        outDir: dir,
        privacyMode: "offline",
        excludedColumns: ["联系电话"],
        port: 0,
      });

      const token = studio.sessionToken;
      const headers = {
        "Content-Type": "application/json",
        "X-Studio-Token": token,
      };

      // B1 token enforcement on all new endpoints
      assert.equal((await fetch(`${studio.url}/api/outbound`)).status, 403);
      assert.equal((await fetch(`${studio.url}/api/verify`)).status, 403);
      assert.equal(
        (
          await fetch(`${studio.url}/api/probe-query`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sql: "SELECT 1" }),
          })
        ).status,
        403,
      );

      // HTML checks: light default, presenter toggle, anti-bias labels, Step-3 controls, zero external URLs
      const homeHtml = await (await fetch(`${studio.url}/`)).text();
      assertZeroExternalUrls(homeHtml);
      assert.ok(homeHtml.includes('data-theme="light"'));
      assert.ok(homeHtml.includes('id="presenter-toggle"'));
      assert.ok(homeHtml.includes("待人工裁决"));
    assert.ok(homeHtml.includes("已处理（自动通过 / 已裁决）"));
      assert.ok(homeHtml.includes("查看出域 JSON"));
      assert.ok(homeHtml.includes("复制当前格式配置"));
      assert.ok(homeHtml.includes("一键验真"));
      assert.equal(homeHtml.includes("/Users/"), false);

      // /api/state returns sanitized mcpSnippet with placeholders (no local home path)
      const stateBody = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        sourceFile: string;
        mcpSnippet: { mcpServers: Record<string, { args: string[] }> };
        probePresets: Array<{ id: string; sql: string }>;
      };
      assert.equal(stateBody.sourceFile, "metrics.csv");
      const mcpJsonStr = JSON.stringify(stateBody.mcpSnippet);
      assert.ok(mcpJsonStr.includes("<DATACLINIC_ROOT>"));
      assert.ok(mcpJsonStr.includes("<GATE_DB>"));
      assert.equal(mcpJsonStr.includes("/Users/"), false);
      assert.ok(stateBody.probePresets.length >= 2);

      // Numeric column summary: P1-P99 clipping separates 1.66e12 into outlierHighCount >= 1
      const numEv = (await (
        await fetch(`${studio.url}/api/cases/case-amount-sci/evidence`, { headers })
      ).json()) as {
        ok: boolean;
        data: {
          columnSummary?: {
            qualityBar: { validPct: number; anomalyPct: number; missingOrSentinelPct: number; totalRows: number };
            distribution: {
              kind: string;
              p1: number;
              p99: number;
              max: number;
              outlierHighCount: number;
              bins: Array<{ beforeCount: number; afterCount: number }>;
            };
          };
        };
      };
      assert.equal(numEv.ok, true);
      assert.ok(numEv.data.columnSummary);
      const qb = numEv.data.columnSummary.qualityBar;
      assert.equal(qb.totalRows, 24);
      assert.ok(Math.abs(qb.validPct + qb.anomalyPct + qb.missingOrSentinelPct - 100) < 0.2);
      assert.equal(numEv.data.columnSummary.distribution.kind, "numeric");
      assert.equal(numEv.data.columnSummary.distribution.bins.length, 10);
      assert.ok(numEv.data.columnSummary.distribution.p99 < 1000, "P99 must clip 1.66e12 outlier");
      assert.ok(numEv.data.columnSummary.distribution.outlierHighCount >= 1);

      // Categorical column summary flags sentinel "无"
      const catEv = (await (
        await fetch(`${studio.url}/api/cases/case-note-sentinel/evidence`, { headers })
      ).json()) as {
        data: {
          columnSummary?: {
            distribution: { kind: string; topValues: Array<{ value: string; isSentinel: boolean }> };
          };
        };
      };
      assert.equal(catEv.data.columnSummary?.distribution.kind, "categorical");
      assert.ok(
        catEv.data.columnSummary?.distribution.topValues.some((t) => t.value === "无" && t.isSentinel),
      );

      // Sensitive PII column scrubs topValues to [REDACTED]
      const piiEv = (await (
        await fetch(`${studio.url}/api/cases/case-phone-pii/evidence`, { headers })
      ).json()) as {
        data: {
          columnSummary?: {
            isSensitive: boolean;
            distribution: { kind: string; topValues: Array<{ value: string }> };
          };
        };
      };
      assert.equal(piiEv.data.columnSummary?.isSensitive, true);
      assert.equal(piiEv.data.columnSummary?.distribution.kind, "categorical");
      for (const tv of piiEv.data.columnSummary?.distribution.topValues ?? []) {
        assert.equal(tv.value, "[REDACTED]");
      }

      // /api/outbound in pure offline mode -> 0 files, 0 bytes
      const outEmpty = (await (await fetch(`${studio.url}/api/outbound`, { headers })).json()) as {
        ok: boolean;
        mode: string;
        totalBytes: number;
        files: unknown[];
      };
      assert.equal(outEmpty.ok, true);
      assert.equal(outEmpty.mode, "offline");
      assert.equal(outEmpty.totalBytes, 0);
      assert.equal(outEmpty.files.length, 0);

      // Write a distill_outbound_payload.json and verify /api/outbound returns metadata & scrubbed preview
      fs.writeFileSync(
        path.join(dir, "distill_outbound_payload.json"),
        JSON.stringify({
          purpose: "rule_distill",
          model: "auto/deepseek-v4.1-flash",
          zero_raw_rows_asserted: true,
          redacted_columns: ["联系电话"],
          request_payload: { note: "测试脱敏载荷", path_hint: `${os.homedir()}/secret.csv` },
        }),
        "utf8",
      );
      const outPopulated = (await (await fetch(`${studio.url}/api/outbound`, { headers })).json()) as {
        ok: boolean;
        totalBytes: number;
        files: Array<{
          exists: boolean;
          filename: string;
          sha256: string;
          bytes: number;
          purpose: string;
          model: string | null;
          zeroRawRowsAsserted: boolean;
          redactedColumns: string[];
          previewJson: string;
        }>;
      };
      assert.equal(outPopulated.ok, true);
      assert.equal(outPopulated.files.length, 1);
      assert.equal(outPopulated.files[0].filename, "distill_outbound_payload.json");
      assert.equal(outPopulated.files[0].zeroRawRowsAsserted, true);
      assert.deepEqual(outPopulated.files[0].redactedColumns, ["联系电话"]);
      assert.equal(outPopulated.files[0].previewJson.includes(os.homedir()), false);

      // Compile gate via /api/compile
      const compileRes = await fetch(`${studio.url}/api/compile`, {
        method: "POST",
        headers,
        body: JSON.stringify({ allowPending: true }),
      });
      assert.equal(compileRes.status, 200);

      // /api/verify checks audit chain + all 6 DuckDB read-only checks
      const verifyBody = (await (await fetch(`${studio.url}/api/verify`, { headers })).json()) as {
        ok: boolean;
        valid: boolean;
        entryCount: number;
        nodes: Array<{ seq: number; command: string; shortHash: string }>;
        gate: { available: boolean; ok: boolean; checks: Array<{ name: string; passed: boolean }> };
      };
      assert.equal(verifyBody.ok, true);
      assert.equal(verifyBody.valid, true);
      assert.ok(verifyBody.nodes.length >= 1);
      assert.equal(verifyBody.gate.available, true);
      assert.equal(verifyBody.gate.ok, true);
      assert.equal(verifyBody.gate.checks.length, 6);
      assert.ok(verifyBody.gate.checks.every((ch) => ch.passed));

      // /api/probe-query blocks raw_immutable_snapshot with 400 QUERY_REJECTED
      const blockedProbe = await fetch(`${studio.url}/api/probe-query`, {
        method: "POST",
        headers,
        body: JSON.stringify({ sql: "SELECT * FROM raw_immutable_snapshot LIMIT 5" }),
      });
      assert.equal(blockedProbe.status, 400);
      const blockedJson = (await blockedProbe.json()) as {
        ok: boolean;
        error: { code: string; stage: string; message: string };
      };
      assert.equal(blockedJson.ok, false);
      assert.equal(blockedJson.error.code, "QUERY_REJECTED");

      // /api/probe-query allows clean_verified_view and returns metering receipt without PII column
      const allowedProbe = await fetch(`${studio.url}/api/probe-query`, {
        method: "POST",
        headers,
        body: JSON.stringify({ sql: "SELECT * FROM clean_verified_view LIMIT 5" }),
      });
      assert.equal(allowedProbe.status, 200);
      const allowedJson = (await allowedProbe.json()) as {
        ok: boolean;
        columns: string[];
        rows: unknown[];
        metering_receipt: { latency_ms: number; estimated_raw_tokens_saved: number };
        data_gate_meta: { clean_row_count: number; quarantined_conflict_rows: number };
      };
      assert.equal(allowedJson.ok, true);
      assert.equal(allowedJson.rows.length, 5);
      assert.equal(allowedJson.columns.includes("联系电话"), false);
      assert.equal(typeof allowedJson.metering_receipt.latency_ms, "number");
      assert.equal(typeof allowedJson.data_gate_meta.clean_row_count, "number");

      // Re-compiling after probe-query MUST succeed (proving DuckDB lock was released in finally)
      const recompileRes = await fetch(`${studio.url}/api/compile`, {
        method: "POST",
        headers,
        body: JSON.stringify({ allowPending: true }),
      });
      assert.equal(recompileRes.status, 200);
    } finally {
      await studio?.close();
      await ws.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Review hardening: outbound symlink/non-JSON/PII/multi-OS paths, GET Origin, PK PII masking, dedup 2->1, honest verify & artifact lock concurrency", async () => {
    const dir = makeTempDir("dataclinic-studio-hardening-");
    const csvPath = path.join(dir, "hardening.csv");
    const manifestPath = path.join(dir, "cases_manifest.json");
    const rulesDir = path.join(dir, "rules");

    // Table with PII primary key (`姓名`), `extraSensitiveColumns` (`内部备注`),
    // non-numeric `1-2` in `金额`, exact duplicate rows (`李四` repeated twice with 金额=100), and sentinel `无`
    const csvLines = [
      "姓名,金额,备注,内部备注",
      "张三,10,正常,机密A",
      "李四,100,正常,机密B",
      "李四,100,正常,机密B",
      "王五,20,无,机密C",
      "赵六,30,正常,机密D",
      "孙七,40,正常,机密E",
      "周八,1-2,无,机密F",
      "吴九,60,正常,机密G",
    ];
    fs.writeFileSync(csvPath, csvLines.join("\n") + "\n", "utf8");

    const ws = await createWorkspace({
      sourcePath: csvPath,
      preferredPk: "姓名",
      cacheDir: path.join(dir, "cache"),
    });
    let studio: Awaited<ReturnType<typeof startStudioServer>> | undefined;

    try {
      const sourceSha = sha256File(csvPath);
      const probeRes = await runDeterministicProbes(ws);
      const dupFinding = probeRes.findings.find((f) => f.id === "nonai-exact-dup-rows");
      const sentinelFinding = probeRes.findings.find((f) => f.id === "nonai-sentinel-备注");
      assert.ok(dupFinding, "expected exact duplicate row finding");
      assert.ok(sentinelFinding, "expected sentinel finding on 备注");

      const cases: Case[] = [
        {
          caseId: "case-dup-amount",
          sourceSha256: sourceSha,
          status: "AWAITING_HUMAN",
          findingId: dupFinding.id,
          updatedAt: "2026-12-04T12:00:00.000Z",
          evidence: [{ 姓名: "李四", 金额: "100" }],
          uiHints: {
            title: dupFinding.title,
            column: "金额",
            columns: ["金额"],
            affectedCount: dupFinding.affectedCount,
            options: [
              {
                key: "A",
                label: "精确去重",
                ops: [
                  {
                    op: "DeduplicateExactRows",
                    findingId: dupFinding.id,
                    columns: ["姓名", "金额", "备注", "内部备注"],
                    reason: "去重",
                  },
                ],
              },
            ],
          },
        },
        {
          caseId: "case-sentinel-mut-excl",
          sourceSha256: sourceSha,
          status: "AWAITING_HUMAN",
          findingId: sentinelFinding.id,
          updatedAt: "2026-12-04T12:00:00.000Z",
          evidence: [{ 备注: "无" }],
          uiHints: {
            title: sentinelFinding.title,
            columns: ["备注"],
            affectedCount: sentinelFinding.affectedCount,
          },
        },
        {
          caseId: "case-pk-name",
          sourceSha256: sourceSha,
          status: "AWAITING_HUMAN",
          updatedAt: "2026-12-04T12:00:00.000Z",
          uiHints: { title: "主键姓名敏感核查", columns: ["姓名"] },
        },
        {
          caseId: "case-extra-sensitive",
          sourceSha256: sourceSha,
          status: "AWAITING_HUMAN",
          updatedAt: "2026-12-04T12:00:00.000Z",
          uiHints: { title: "额外敏感列核查", columns: ["内部备注"] },
        },
      ];
      writeManifest(manifestPath, cases);

      studio = await startStudioServer({
        manifestPath,
        rulesDirOrPath: rulesDir,
        sourcePath: csvPath,
        ws,
        findings: probeRes.findings,
        outDir: dir,
        privacyMode: "offline",
        extraSensitiveColumns: ["内部备注"],
        port: 0,
      });

      const token = studio.sessionToken;
      const headers = {
        "Content-Type": "application/json",
        "X-Studio-Token": token,
      };

      // Minor #2: Cross-origin GET /api/* with Origin header MUST be rejected with 403
      const badGetOrigin = await rawHttpRequest({
        hostname: "127.0.0.1",
        port: studio.port,
        path: "/api/state",
        method: "GET",
        headers: {
          Host: `127.0.0.1:${studio.port}`,
          Origin: "http://evil.example",
          "X-Studio-Token": token,
        },
      });
      assert.equal(badGetOrigin.statusCode, 403);

      // Blocking #2: PK column named `姓名` and `extraSensitiveColumns` MUST be masked to [REDACTED]
      for (const cid of ["case-pk-name", "case-extra-sensitive"]) {
        const res = (await (await fetch(`${studio.url}/api/cases/${cid}/evidence`, { headers })).json()) as {
          data: { columnSummary?: { isSensitive: boolean; distribution: { kind: string; topValues: Array<{ value: string }> } } };
        };
        assert.equal(res.data.columnSummary?.isSensitive, true, `${cid} must be marked sensitive`);
        assert.equal(res.data.columnSummary?.distribution.kind, "categorical");
        for (const tv of res.data.columnSummary?.distribution.topValues ?? []) {
          assert.equal(tv.value, "[REDACTED]");
        }
      }

      // Blocking #3 & #6: Strict numeric SQL rejects `1-2` (totalNumeric === 7, not 8),
      // DeduplicateExactRows keeps 1 copy of 100 (sum before = 7, sum after = 6, NEVER 5!),
      // and undecided case reports afterMode === "trial_preview"
      const dupEv = (await (await fetch(`${studio.url}/api/cases/case-dup-amount/evidence`, { headers })).json()) as {
        data: {
          columnSummary?: {
            distribution: {
              kind: string;
              totalNumeric: number;
              hasAfterDelta: boolean;
              afterMode: string;
              bins: Array<{ beforeCount: number; afterCount: number }>;
            };
          };
        };
      };
      const numDist = dupEv.data.columnSummary?.distribution;
      assert.ok(numDist && numDist.kind === "numeric");
      assert.equal(numDist.totalNumeric, 7, "strict numeric SQL must exclude '1-2'");
      assert.equal(numDist.afterMode, "trial_preview");
      assert.equal(numDist.hasAfterDelta, true);
      const sumBefore = numDist.bins.reduce((s, b) => s + b.beforeCount, 0);
      const sumAfter = numDist.bins.reduce((s, b) => s + b.afterCount, 0);
      assert.equal(sumBefore, 7);
      assert.equal(sumAfter, 6, "DeduplicateExactRows must keep 1 copy (2->1), not drop both (2->0)");

      // Blocking #6: Mutually exclusive qualityBar — pure sentinel finding has anomalyPct === 0
      const sentEv = (await (await fetch(`${studio.url}/api/cases/case-sentinel-mut-excl/evidence`, { headers })).json()) as {
        data: {
          columnSummary?: {
            qualityBar: { validPct: number; anomalyPct: number; missingOrSentinelPct: number; totalRows: number };
          };
        };
      };
      const sqb = sentEv.data.columnSummary?.qualityBar;
      assert.ok(sqb);
      assert.equal(sqb.anomalyPct, 0, "sentinel rows must not be double-counted as red anomalies");
      assert.equal(sqb.missingOrSentinelPct, 25);
      assert.equal(sqb.validPct, 75);

      // Blocking #1: /api/outbound rejects symlinks, rejects non-JSON fail-closed, scrubs PII & multi-OS paths
      const externalSecret = path.join(os.tmpdir(), `dc-secret-${Date.now()}.json`);
      fs.writeFileSync(externalSecret, JSON.stringify({ secret: "DO_NOT_READ_SYMLINK" }), "utf8");
      try {
        fs.symlinkSync(externalSecret, path.join(dir, "outbound_payload.json"));
        fs.writeFileSync(path.join(dir, "distill_outbound_payload.json"), "RAW_NON_JSON_SECRET_13812345678", "utf8");

        const badOut = (await (await fetch(`${studio.url}/api/outbound`, { headers })).json()) as {
          files: Array<{ filename: string; valid: boolean; previewJson: string | null }>;
        };
        const symEntry = badOut.files.find((f) => f.filename === "outbound_payload.json");
        const nonJsonEntry = badOut.files.find((f) => f.filename === "distill_outbound_payload.json");
        assert.equal(symEntry?.valid, false);
        assert.equal(symEntry?.previewJson, null);
        assert.equal(nonJsonEntry?.valid, false);
        assert.equal(nonJsonEntry?.previewJson, null);
        assert.equal(JSON.stringify(badOut).includes("DO_NOT_READ_SYMLINK"), false);
        assert.equal(JSON.stringify(badOut).includes("RAW_NON_JSON_SECRET"), false);
      } finally {
        fs.rmSync(path.join(dir, "outbound_payload.json"), { force: true });
        fs.rmSync(externalSecret, { force: true });
      }

      // Valid JSON with PII + multi-OS paths -> all scrubbed by PrivacyChain + scrubLocalPaths
      fs.writeFileSync(
        path.join(dir, "distill_outbound_payload.json"),
        JSON.stringify({
          purpose: "rule_distill from /Users/alice/work/a.csv",
          model: "deepseek /Volumes/E/models/m",
          zero_raw_rows_asserted: true,
          redacted_columns: ["姓名"],
          request_payload: {
            姓名: "张三",
            note: "联系 zhangsan@example.org 路径 /home/bob/data.csv /tmp/foo.csv /var/run/x C:\\Users\\alice\\data.csv",
          },
        }),
        "utf8",
      );
      const scrubbedOut = (await (await fetch(`${studio.url}/api/outbound`, { headers })).json()) as {
        files: Array<{ valid: boolean; purpose: string; model: string; previewJson: string }>;
      };
      assert.equal(scrubbedOut.files.length, 1);
      assert.equal(scrubbedOut.files[0].valid, true);
      const outBlob = JSON.stringify(scrubbedOut.files[0]);
      for (const forbidden of [
        "张三",
        "zhangsan@example.org",
        "/Users/alice",
        "/home/bob",
        "/Volumes/E",
        "/tmp/foo",
        "/var/run",
        "C:\\\\Users\\\\alice",
      ]) {
        assert.equal(outBlob.includes(forbidden), false, `outbound response leaked: ${forbidden}`);
      }

      // Compile first so verified_gate.duckdb + gate_receipt.json exist
      const c0 = await fetch(`${studio.url}/api/compile`, {
        method: "POST",
        headers,
        body: JSON.stringify({ allowPending: true }),
      });
      assert.equal(c0.status, 200);

      // Blocking #5: Overlapping concurrent compile + verify + probe-query serialized via shared artifact lock
      const [rCompile, rVerify, rProbe1, rProbe2] = await Promise.all([
        fetch(`${studio.url}/api/compile`, {
          method: "POST",
          headers,
          body: JSON.stringify({ allowPending: true }),
        }),
        fetch(`${studio.url}/api/verify`, { headers }),
        fetch(`${studio.url}/api/probe-query`, {
          method: "POST",
          headers,
          body: JSON.stringify({ sql: "SELECT * FROM clean_verified_view LIMIT 3" }),
        }),
        fetch(`${studio.url}/api/probe-query`, {
          method: "POST",
          headers,
          body: JSON.stringify({ sql: "SELECT * FROM raw_immutable_snapshot LIMIT 1" }),
        }),
      ]);
      assert.equal(rCompile.status, 200);
      assert.equal(rVerify.status, 200);
      assert.equal(rProbe1.status, 200);
      assert.equal(rProbe2.status, 400);
      const vConc = (await rVerify.json()) as { gate: { ok: boolean; allChecksPassed: boolean } };
      assert.equal(vConc.gate.ok, true);
      assert.equal(vConc.gate.allChecksPassed, true);

      // Blocking #4: Missing gate_receipt.json -> receipt check is "missing" and allChecksPassed === false
      fs.rmSync(path.join(dir, "gate_receipt.json"), { force: true });
      const vNoReceipt = (await (await fetch(`${studio.url}/api/verify`, { headers })).json()) as {
        gate: {
          ok: boolean;
          status: string;
          allChecksPassed: boolean;
          checks: Array<{ name: string; status: string; passed: boolean }>;
        };
      };
      assert.equal(vNoReceipt.gate.ok, true);
      assert.equal(vNoReceipt.gate.status, "partial");
      assert.equal(vNoReceipt.gate.allChecksPassed, false);
      const receiptCheck = vNoReceipt.gate.checks.find((ch) => ch.name === "gate_receipt.json anchors");
      assert.equal(receiptCheck?.status, "missing");
      assert.equal(receiptCheck?.passed, false);

      // Blocking #4: Corrupt DuckDB -> gate.ok === false, status === "failed", ZERO fabricated "pass" checks
      fs.writeFileSync(path.join(dir, "verified_gate.duckdb"), "corrupt-bytes", "utf8");
      const vCorrupt = (await (await fetch(`${studio.url}/api/verify`, { headers })).json()) as {
        gate: {
          ok: boolean;
          status: string;
          allChecksPassed: boolean;
          checks: Array<{ status: string; passed: boolean }>;
        };
      };
      assert.equal(vCorrupt.gate.ok, false);
      assert.equal(vCorrupt.gate.status, "failed");
      assert.equal(vCorrupt.gate.allChecksPassed, false);
      assert.equal(
        vCorrupt.gate.checks.some((ch) => ch.status === "pass" || ch.passed),
        false,
        "failed verification must never fabricate passed checks",
      );
    } finally {
      await studio?.close();
      await ws.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Round 2 review fixes: outbound no-NER & purpose/redacted_columns, extraSensitive > allow_expose + summary mask, quarantine-before-dedup + MapDictionaryValue, afterMode compile gate, 暂无% prefix", async () => {
    const dir = makeTempDir("dataclinic-studio-r2-");
    const csvPath = path.join(dir, "r2.csv");
    const manifestPath = path.join(dir, "cases_manifest.json");
    const rulesDir = path.join(dir, "rules");

    // 8 rows:
    // - PK `姓名` (PII)
    // - `内部备注` (extraSensitiveColumns, tested against an enforced allow_expose rule)
    // - `金额`: rows 2 & 3 are identical (`李四,100,正常,密B`), row 1 is `10`, row 4 is `20`, row 5 is `30`, row 6 is `40`, row 7 is `50`, row 8 is `一百` (for numeric MapDictionaryValue)
    // - `备注`: row 4 has `暂无座位` (tests 暂无% prefix rule in qualityBar)
    const csvLines = [
      "姓名,金额,备注,内部备注",
      "张三,10,正常,密A",
      "李四,100,正常,密B",
      "李四,100,正常,密B",
      "王五,20,暂无座位,密C",
      "赵六,30,暂无座位,密D",
      "孙七,40,正常,密E",
      "周八,50,正常,密F",
      "吴九,一百,正常,密G",
    ];
    fs.writeFileSync(csvPath, csvLines.join("\n") + "\n", "utf8");

    const ws = await createWorkspace({
      sourcePath: csvPath,
      preferredPk: "姓名",
      cacheDir: path.join(dir, "cache"),
    });
    let studio: Awaited<ReturnType<typeof startStudioServer>> | undefined;

    try {
      const sourceSha = sha256File(csvPath);
      const probeRes = await runDeterministicProbes(ws);
      const sentinelFinding = probeRes.findings.find((f) => f.id === "nonai-sentinel-备注");
      assert.ok(sentinelFinding, "expected sentinel finding matching 暂无座位");

      // Pre-seed an enforced `allow_expose` rule on `内部备注` via RuleStore to verify extraSensitiveColumns STILL wins
      const seedStore = new RuleStore(rulesDir);
      seedStore.addDraft({
        id: "rule-allow-internal",
        type: "column_privacy_policy",
        column: "内部备注",
        decision: "allow_expose",
        enabled: true,
        stage: "draft",
        rationale: "尝试放开",
        sourceCaseId: "seed",
        createdAt: "2026-12-04T12:00:00.000Z",
      });
      seedStore.transitionStage("rule-allow-internal", "backtested", {
        backtestSummary: { passed: 1, failed: 0, contradictions: 0 },
      });
      seedStore.transitionStage("rule-allow-internal", "canary", {
        actor: "human-operator",
        confirmed: true,
      });
      seedStore.transitionStage("rule-allow-internal", "enforced", {
        actor: "human-operator",
        confirmed: true,
      });

      const cases: Case[] = [
        {
          // Approved case BEFORE compile with empty `approvedOps: []` -> must fall through to options,
          // apply quarantine (row 2) BEFORE dedup (rows 2 & 3 identical -> row 3 survives: 7 -> 6, NOT 5!),
          // AND report afterMode === "trial_preview" until POST /api/compile succeeds!
          caseId: "case-q-before-dedup",
          sourceSha256: sourceSha,
          status: "APPROVED",
          updatedAt: "2026-12-04T12:00:00.000Z",
          uiHints: {
            title: "先隔离再精确去重",
            column: "金额",
            columns: ["金额"],
            approvedOps: [],
            selectedOptionKey: "A",
            options: [
              {
                key: "A",
                label: "隔离行2并精确去重",
                ops: [
                  {
                    op: "QuarantineRows",
                    findingId: "q-row-2",
                    conflictKind: "entity_topology",
                    selector: { type: "sql", query: "SELECT _row_id FROM dataset WHERE _row_id = 2" },
                    reason: "隔离首条重复行",
                  },
                  {
                    op: "DeduplicateExactRows",
                    findingId: "nonai-exact-dup-rows",
                    columns: ["姓名", "金额", "备注", "内部备注"],
                    reason: "去重",
                  },
                ],
              },
            ],
          },
        },
        {
          // Numeric MapDictionaryValue: maps "一百" -> "100" so numeric count grows 7 -> 8
          caseId: "case-map-dict-num",
          sourceSha256: sourceSha,
          status: "AWAITING_HUMAN",
          updatedAt: "2026-12-04T12:00:00.000Z",
          uiHints: {
            title: "中文数字映射",
            column: "金额",
            columns: ["金额"],
            options: [
              {
                key: "A",
                label: "映射 一百 -> 100",
                ops: [
                  {
                    op: "MapDictionaryValue",
                    findingId: "map-hundred",
                    column: "金额",
                    mapping: { 一百: "100" },
                    reason: "归一化中文数字",
                  },
                ],
              },
            ],
          },
        },
        {
          caseId: "case-zanwu-prefix",
          sourceSha256: sourceSha,
          status: "AWAITING_HUMAN",
          findingId: sentinelFinding.id,
          updatedAt: "2026-12-04T12:00:00.000Z",
          uiHints: {
            title: sentinelFinding.title,
            column: "备注",
            columns: ["备注"],
            affectedCount: sentinelFinding.affectedCount,
          },
        },
        {
          caseId: "case-summary-pk",
          sourceSha256: sourceSha,
          status: "AWAITING_HUMAN",
          updatedAt: "2026-12-04T12:00:00.000Z",
          uiHints: { title: "主键姓名", column: "姓名", columns: ["姓名"] },
        },
        {
          caseId: "case-summary-extra",
          sourceSha256: sourceSha,
          status: "AWAITING_HUMAN",
          updatedAt: "2026-12-04T12:00:00.000Z",
          uiHints: { title: "额外敏感列", column: "内部备注", columns: ["内部备注"] },
        },
      ];
      writeManifest(manifestPath, cases);

      studio = await startStudioServer({
        manifestPath,
        rulesDirOrPath: rulesDir,
        sourcePath: csvPath,
        ws,
        findings: probeRes.findings,
        outDir: dir,
        privacyMode: "offline",
        extraSensitiveColumns: ["内部备注"],
        // Deliberately NO nerBackend to test no-NER fail-closed outbound preview
        port: 0,
      });

      const headers = {
        "Content-Type": "application/json",
        "X-Studio-Token": studio.sessionToken,
      };

      // Fix #1: /api/outbound closed purpose allowlist, redacted_columns scrubbing, and no-NER free-text redaction
      fs.writeFileSync(
        path.join(dir, "distill_outbound_payload.json"),
        JSON.stringify({
          purpose: "evil_free_text 王小明 /Users/alice/x",
          model: "auto/deepseek-v4.1-flash",
          zero_raw_rows_asserted: true,
          redacted_columns: ["姓名", "/Users/alice/secret.csv", "13812345678", "联系人王小明住西湖区"],
          request_payload: {
            human_rationale: "请核对客户王小明住在浙江省杭州市西湖区文三路90号",
            table_schema_summary: [{ name: "金额", inferredType: "int" }],
          },
        }),
        "utf8",
      );
      const outRes = (await (await fetch(`${studio.url}/api/outbound`, { headers })).json()) as {
        files: Array<{
          valid: boolean;
          purpose: string;
          redactedColumns: string[];
          previewJson: string;
        }>;
      };
      assert.equal(outRes.files.length, 1);
      assert.equal(outRes.files[0].valid, true);
      assert.equal(outRes.files[0].purpose, "unknown", "arbitrary purpose must collapse to 'unknown'");
      assert.ok(outRes.files[0].redactedColumns.includes("姓名"));
      const outText = JSON.stringify(outRes.files[0]);
      for (const secret of ["王小明", "西湖区", "文三路", "/Users/alice", "13812345678"]) {
        assert.equal(outText.includes(secret), false, `no-NER outbound response leaked: ${secret}`);
      }
      assert.ok(outRes.files[0].previewJson?.includes("structured_summary_only_no_ner"));

      // Fix #2: extraSensitiveColumns wins over enforced allow_expose AND /api/cases summary masks BOTH PK & extraSensitiveColumns
      const summaryCasesRes = (await (await fetch(`${studio.url}/api/cases`, { headers })).json()) as {
        cases: Array<{ caseId: string; columnProfile?: { name: string; topValues: Array<{ value: string }>; patternSketch: Array<{ examples: string[] }> } }>;
      };
      const summaryRaw = JSON.stringify(summaryCasesRes);
      for (const leak of ["张三", "李四", "密A", "密B"]) {
        assert.equal(summaryRaw.includes(leak), false, `/api/cases summary leaked PII/extraSensitive value: ${leak}`);
      }
      for (const cid of ["case-summary-pk", "case-summary-extra"]) {
        const sc = summaryCasesRes.cases.find((c) => c.caseId === cid);
        assert.ok(sc?.columnProfile);
        for (const tv of sc.columnProfile.topValues) {
          assert.equal(tv.value, "[REDACTED]");
        }
        const ev = (await (await fetch(`${studio.url}/api/cases/${cid}/evidence`, { headers })).json()) as {
          data: { columnSummary?: { isSensitive: boolean; distribution: { kind: string; topValues: Array<{ value: string }> } } };
        };
        assert.equal(ev.data.columnSummary?.isSensitive, true);
        for (const tv of ev.data.columnSummary?.distribution.topValues ?? []) {
          assert.equal(tv.value, "[REDACTED]");
        }
      }

      // Fix #3 & #4: Quarantine-before-dedup (rows 2 & 3 -> row 2 quarantined, row 3 survives -> 7 -> 6, NOT 5!),
      // empty approvedOps falls through to options, and APPROVED before compile is still `trial_preview`!
      const qdEvBeforeCompile = (await (
        await fetch(`${studio.url}/api/cases/case-q-before-dedup/evidence`, { headers })
      ).json()) as {
        data: {
          columnSummary?: {
            distribution: {
              kind: string;
              afterMode: string;
              hasAfterDelta: boolean;
              bins: Array<{ beforeCount: number; afterCount: number }>;
            };
          };
        };
      };
      const qdDist = qdEvBeforeCompile.data.columnSummary?.distribution;
      assert.ok(qdDist && qdDist.kind === "numeric");
      assert.equal(qdDist.afterMode, "trial_preview", "APPROVED before compile must remain trial_preview");
      assert.equal(qdDist.hasAfterDelta, true);
      assert.equal(qdDist.bins.reduce((s, b) => s + b.beforeCount, 0), 7);
      assert.equal(
        qdDist.bins.reduce((s, b) => s + b.afterCount, 0),
        6,
        "quarantine before dedup must keep the non-quarantined twin row (2->1, total 7->6)",
      );

      // Fix #3: Numeric MapDictionaryValue ("一百" -> "100") increases numeric count from 7 -> 8
      const mapEv = (await (
        await fetch(`${studio.url}/api/cases/case-map-dict-num/evidence`, { headers })
      ).json()) as {
        data: {
          columnSummary?: {
            distribution: {
              kind: string;
              hasAfterDelta: boolean;
              bins: Array<{ beforeCount: number; afterCount: number }>;
            };
          };
        };
      };
      const mapDist = mapEv.data.columnSummary?.distribution;
      assert.ok(mapDist && mapDist.kind === "numeric");
      assert.equal(mapDist.hasAfterDelta, true);
      assert.equal(mapDist.bins.reduce((s, b) => s + b.beforeCount, 0), 7);
      assert.equal(mapDist.bins.reduce((s, b) => s + b.afterCount, 0), 8);

      // Fix #5: `暂无座位` matches `暂无%` prefix rule -> gray missingOrSentinel, NOT red anomaly
      const zwEv = (await (
        await fetch(`${studio.url}/api/cases/case-zanwu-prefix/evidence`, { headers })
      ).json()) as {
        data: {
          columnSummary?: {
            qualityBar: { validPct: number; anomalyPct: number; missingOrSentinelPct: number; totalRows: number };
            distribution: { kind: string; topValues: Array<{ value: string; isSentinel: boolean }> };
          };
        };
      };
      assert.equal(zwEv.data.columnSummary?.qualityBar.anomalyPct, 0);
      assert.equal(zwEv.data.columnSummary?.qualityBar.missingOrSentinelPct, 25);
      assert.equal(zwEv.data.columnSummary?.qualityBar.validPct, 75);
      assert.ok(
        zwEv.data.columnSummary?.distribution.topValues.some((t) => t.value === "暂无座位" && t.isSentinel),
      );

      // Fix #4: When uiHints.options diverges from compiled baseline ops, afterMode stays `trial_preview` even after compile!
      const compileableCases: Case[] = [
        {
          caseId: "case-compiled-check",
          sourceSha256: sourceSha,
          status: "APPROVED",
          findingId: sentinelFinding.id,
          updatedAt: "2026-12-04T12:00:00.000Z",
          uiHints: {
            title: "编译后状态校验",
            column: "金额",
            columns: ["金额"],
            options: [
              {
                key: "A",
                label: "映射 一百 -> 100",
                ops: [
                  {
                    op: "MapDictionaryValue",
                    findingId: sentinelFinding.id,
                    column: "金额",
                    mapping: { 一百: "100" },
                    reason: "测试",
                  },
                ],
              },
            ],
          },
        },
      ];
      writeManifest(manifestPath, compileableCases);
      const beforeComp = (await (
        await fetch(`${studio.url}/api/cases/case-compiled-check/evidence`, { headers })
      ).json()) as { data: { columnSummary?: { distribution: { afterMode: string } } } };
      assert.equal(beforeComp.data.columnSummary?.distribution.afterMode, "trial_preview");

      const compResp = await fetch(`${studio.url}/api/compile`, { method: "POST", headers, body: "{}" });
      assert.equal(compResp.status, 200);

      // Divergent display ops must remain `trial_preview` rather than falsely claiming `applied`
      const afterCompDivergent = (await (
        await fetch(`${studio.url}/api/cases/case-compiled-check/evidence`, { headers })
      ).json()) as { data: { columnSummary?: { distribution: { afterMode: string } } } };
      assert.equal(afterCompDivergent.data.columnSummary?.distribution.afterMode, "trial_preview");

      // When displayed ops match the actually compiled ops (CUSTOM MapDictionaryValue on numeric 金额), afterMode becomes `applied`
      const customAlignedOps = [
        {
          op: "MapDictionaryValue" as const,
          findingId: sentinelFinding.id,
          column: "金额",
          mapping: { 一百: "100" },
          reason: "测试",
        },
      ];
      const alignedCases: Case[] = [
        {
          caseId: "case-compiled-aligned",
          sourceSha256: sourceSha,
          status: "APPROVED",
          findingId: sentinelFinding.id,
          updatedAt: "2026-12-04T12:00:00.000Z",
          uiHints: {
            title: "编译算子对齐校验",
            column: "金额",
            columns: ["金额"],
            selectedOptionKey: "CUSTOM",
            approvedOps: customAlignedOps,
            options: [{ key: "CUSTOM", label: "映射 一百 -> 100", ops: customAlignedOps }],
          },
        },
      ];
      writeManifest(manifestPath, alignedCases);
      const compResp2 = await fetch(`${studio.url}/api/compile`, { method: "POST", headers, body: "{}" });
      assert.equal(compResp2.status, 200);
      const afterCompAligned = (await (
        await fetch(`${studio.url}/api/cases/case-compiled-aligned/evidence`, { headers })
      ).json()) as { data: { columnSummary?: { distribution: { afterMode: string } } } };
      assert.equal(afterCompAligned.data.columnSummary?.distribution.afterMode, "applied");

      // Round 3 Fix #1: No-NER outbound must never leak Chinese model name, unknown English redacted_columns, or arbitrary preview strings/keys
      fs.writeFileSync(
        path.join(dir, "outbound_payload.json"),
        JSON.stringify({
          purpose: "agent_scan",
          model: "王小明",
          redacted_columns: ["JohnSmith", "备注"],
          customSecretKey: "JohnSmith",
          zero_raw_rows_asserted: true,
        }),
        "utf8",
      );
      const obNoNer = (await (await fetch(`${studio.url}/api/outbound`, { headers })).json()) as {
        files: Array<{ filename: string; model: string | null; redactedColumns: string[]; previewJson: string | null }>;
      };
      const obEntry = obNoNer.files.find((f) => f.filename === "outbound_payload.json")!;
      assert.ok(obEntry && !String(obEntry.model ?? "").includes("王小明"));
      assert.ok(!obEntry.redactedColumns.includes("JohnSmith"));
      assert.ok(!String(obEntry.previewJson ?? "").includes("JohnSmith"));
      assert.ok(!String(obEntry.previewJson ?? "").includes("customSecretKey"));

      // Round 3 Fix #5: Exact sentinel_override exclusion of "暂无座位" exempts it even with LIKE '暂无%' active
      const exemptRuleStore = new RuleStore(rulesDir);
      const exDraft = exemptRuleStore.addDraft({
        id: "rule-exempt-zanwu-seat",
        type: "sentinel_override",
        column: "备注",
        excludeTokens: ["暂无座位"],
        rationale: "暂无座位为有效状态",
        sourceCaseId: "case-zanwu",
        stage: "draft",
        enabled: true,
        createdAt: "2026-12-04T12:00:00.000Z",
      }).rule;
      exemptRuleStore.transitionStage(exDraft.id, "backtested", {
        backtestSummary: { passed: 1, failed: 0, contradictions: 0 },
      });
      exemptRuleStore.transitionStage(exDraft.id, "canary", { actor: "human-operator", confirmed: true });
      exemptRuleStore.transitionStage(exDraft.id, "enforced", { actor: "human-operator", confirmed: true });
      writeManifest(manifestPath, [
        {
          caseId: "case-zanwu-exempt",
          sourceSha256: sourceSha,
          status: "AWAITING_HUMAN",
          findingId: "nonai-sentinel-备注",
          updatedAt: "2026-12-04T12:00:00.000Z",
          uiHints: { title: "备注豁免测试", column: "备注", columns: ["备注"] },
        },
      ]);
      const zwExemptEv = (await (
        await fetch(`${studio.url}/api/cases/case-zanwu-exempt/evidence`, { headers })
      ).json()) as { data: { columnSummary?: { qualityBar: { missingOrSentinelPct: number } } } };
      assert.equal(zwExemptEv.data.columnSummary?.qualityBar.missingOrSentinelPct, 0);
    } finally {
      await studio?.close();
      await ws.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Round 3 Fix #2: /api/cases/:id/evidence masks sensitive columnProfile even when ws is absent", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-studio-nowspii-"));
    let studio: Awaited<ReturnType<typeof startStudioServer>> | undefined;
    try {
      const sourceSha = "a".repeat(64);
      const manifestPath = path.join(dir, "cases_manifest.json");
      writeManifest(manifestPath, [
        {
          caseId: "case-no-ws-pii",
          sourceSha256: sourceSha,
          status: "AWAITING_HUMAN",
          findingId: "nonai-sentinel-姓名",
          updatedAt: "2026-12-04T12:00:00.000Z",
          uiHints: { title: "敏感列回退遮蔽", column: "姓名", columns: ["姓名"] },
        },
      ]);
      const mockProfile = {
        tableName: "people",
        sourcePath: "people.csv",
        sourceHash: sourceSha,
        rowCount: 2,
        malformedRowCount: 0,
        primaryKey: "姓名",
        sampleRows: [{ 姓名: "张建国" }, { 姓名: "李明华" }],
        columns: [
          {
            name: "姓名",
            inferredType: "text" as const,
            nullCount: 0,
            emptyCount: 0,
            distinctCount: 2,
            uniqueRatio: 1,
            topValues: [
              { value: "张建国", count: 1 },
              { value: "李明华", count: 1 },
            ],
            patternSketch: [{ pattern: "汉字3", count: 2, ratio: 1, examples: ["张建国", "李明华"] }],
          },
        ],
      };
      studio = await startStudioServer({
        manifestPath,
        rulesDirOrPath: dir,
        sourceSha256: sourceSha,
        profile: mockProfile,
      });
      const headers = { "X-Studio-Token": studio.sessionToken };
      const ev = (await (
        await fetch(`${studio.url}/api/cases/case-no-ws-pii/evidence`, { headers })
      ).json()) as { data: { view: { columnProfile?: { topValues: Array<{ value: string }>; patternSketch: Array<{ examples: string[] }> } } } };
      assert.ok(ev.data.view.columnProfile, "columnProfile should be returned on view");
      const serialized = JSON.stringify(ev.data.view.columnProfile);
      assert.ok(!serialized.includes("张建国") && !serialized.includes("李明华"));
      assert.ok(ev.data.view.columnProfile.topValues.every((tv) => tv.value === "[REDACTED]"));
    } finally {
      await studio?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Round 3 Fix #3: DeduplicateExactRows partitions on raw values before column transforms", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-studio-rawdedup-"));
    const csvPath = path.join(dir, "rawdedup.csv");
    fs.writeFileSync(
      csvPath,
      [
        "编号,金额",
        "A,10",
        "A,10.0",
        "B,20",
        "C,30",
        "D,40",
        "E,50",
      ].join("\n") + "\n",
      "utf8",
    );
    const ws = await createWorkspace({ sourcePath: csvPath, cacheDir: path.join(dir, "cache") });
    let studio: Awaited<ReturnType<typeof startStudioServer>> | undefined;
    try {
      const sourceSha = ws.profile.sourceHash;
      const manifestPath = path.join(dir, "cases_manifest.json");
      writeManifest(manifestPath, [
        {
          caseId: "case-raw-dedup-order",
          sourceSha256: sourceSha,
          status: "AWAITING_HUMAN",
          findingId: "nonai-float-drift-金额",
          updatedAt: "2026-12-04T12:00:00.000Z",
          uiHints: {
            title: "先原始去重再剥离 .0",
            column: "金额",
            columns: ["金额"],
            options: [
              {
                key: "A",
                label: "去重并去 .0",
                ops: [
                  {
                    op: "NormalizeColumnFormat",
                    findingId: "nonai-float-drift-金额",
                    column: "金额",
                    rule: "strip_dot_zero",
                    reason: "去 .0",
                  },
                  {
                    op: "DeduplicateExactRows",
                    findingId: "nonai-exact-dup-rows",
                    columns: ["编号", "金额"],
                    reason: "精确去重",
                  },
                ],
              },
            ],
          },
        },
      ]);
      studio = await startStudioServer({
        manifestPath,
        rulesDirOrPath: dir,
        sourcePath: csvPath,
        ws,
        outDir: dir,
        port: 0,
      });
      const headers = { "X-Studio-Token": studio.sessionToken };
      const ev = (await (
        await fetch(`${studio.url}/api/cases/case-raw-dedup-order/evidence`, { headers })
      ).json()) as {
        data: {
          columnSummary?: {
            distribution: { kind: string; bins: Array<{ beforeCount: number; afterCount: number }> };
          };
        };
      };
      const dist = ev.data.columnSummary?.distribution;
      assert.ok(dist && dist.kind === "numeric");
      // Raw rows ("A","10") and ("A","10.0") are distinct before strip_dot_zero, so all 6 rows remain!
      assert.equal(dist.bins.reduce((s, b) => s + b.beforeCount, 0), 6);
      assert.equal(dist.bins.reduce((s, b) => s + b.afterCount, 0), 6);
    } finally {
      await studio?.close();
      await ws.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not misclassify decimal coordinate columns with zero/0.0 sentinels as integer float-drift", async () => {
    const dir = makeTempDir("dc-coord-sentinel-");
    const csvPath = path.join(dir, "coords.csv");
    fs.writeFileSync(
      csvPath,
      [
        "编号,泊位数,高德经度坐标",
        "P01,10,0",
        "P02,10,0",
        "P03,10,0",
        "P04,10,0",
        "P05,10,0",
        "P06,10,0",
        "P07,20.0,0.0",
        "P08,20.0,0.0",
        "P09,20.0,120.196860",
        "P10,20.0,120.178768",
      ].join("\n") + "\n",
      "utf8",
    );
    const ws = await createWorkspace({
      sourcePath: csvPath,
      preferredPk: "编号",
      cacheDir: path.join(dir, "cache"),
    });
    try {
      const probeRes = await runDeterministicProbes(ws);
      assert.equal(
        probeRes.findings.some((f) => f.id === "nonai-float-drift-高德经度坐标"),
        false,
        "coordinate column with genuine decimals must not trigger float-drift auto_recommend",
      );
      const coordZero = probeRes.findings.find((f) => f.id === "nonai-zero-sentinel-高德经度坐标");
      assert.ok(coordZero, "expected nonai-zero-sentinel on 高德经度坐标");
      assert.equal(coordZero.affectedCount, 8);
      assert.equal(coordZero.routingGate, "hold_for_human");

      const berthsDrift = probeRes.findings.find((f) => f.id === "nonai-float-drift-泊位数");
      assert.ok(berthsDrift, "integer column with .0 suffix and zero real decimals must still trigger float-drift");
      assert.equal(berthsDrift.affectedCount, 4);
      assert.equal(berthsDrift.routingGate, "auto_recommend");

      const nonAiRes = await createNonAiStrategy().run({
        ws,
        tools: [],
        pluginTools: [],
        budget: { maxTurnsPerAgent: 1 },
      });
      assert.equal(
        nonAiRes.findings.some((f) => f.id === "nonai-float-drift-高德经度坐标"),
        false,
      );
      const nonAiCoordZero = nonAiRes.findings.find((f) => f.id === "nonai-zero-sentinel-高德经度坐标");
      assert.ok(nonAiCoordZero);
      assert.equal(nonAiCoordZero.affectedCount, 8);
    } finally {
      await ws.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prioritizes _row_id, lead identifier, and focus finding columns in Studio conflictSamples", () => {
    const html = renderStudioHtml({ sessionToken: "tok" });
    const match = html.match(/function selectConflictSampleColumns\([\s\S]*?\n  \}/);
    assert.ok(match, "selectConflictSampleColumns helper must exist in Studio script");
    const sandbox: Record<string, unknown> = { Array, Set, Object };
    vm.runInNewContext(`${match[0]}\nthis.selectConflictSampleColumns = selectConflictSampleColumns;`, sandbox);
    const selectFn = sandbox.selectConflictSampleColumns as (
      sampleRow: Record<string, unknown>,
      focusColumns?: readonly string[],
      maxCols?: number,
    ) => string[];

    const sampleRow = {
      _row_id: 106,
      唯一主键: "219214",
      建筑类型: "暂无",
      配建类型: "暂无",
      停车场名称: "K1地块",
      开放时间: "00:00-24:00",
      所属区域: "拱墅区",
      高德经度坐标: "0.0",
    };
    const selected = selectFn(sampleRow, ["高德经度坐标"], 6);
    assert.deepEqual(Array.from(selected), [
      "_row_id",
      "唯一主键",
      "高德经度坐标",
      "建筑类型",
      "配建类型",
      "停车场名称",
    ]);
  });

  it("Workbench launcher mode: zero-arg start, upload/path/run open, settings live-switch, and ready-to-paste vs sanitized MCP config", async () => {
    const dir = makeTempDir("dataclinic-workbench-test-");
    const runsDir = path.join(dir, "runs");
    const localCsvPath = path.join(dir, "local_table.csv");
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(
      localCsvPath,
      [
        "编号,姓名,联系电话,数量,备注",
        "L001,张三,13812345678,10.0,无",
        "L002,李四,13912345678,20,正常",
        "L003,王五,13712345678,30.0,无",
      ].join("\n") + "\n",
      "utf8",
    );
    const localCsvBefore = fs.readFileSync(localCsvPath, "utf8");

    const uploadedCsvContent = [
      "编号,金额,说明",
      "U001,100.0,正常",
      "U002,200,暂无",
      "U003,300.0,正常",
    ].join("\n") + "\n";

    let studio: Awaited<ReturnType<typeof startStudioServer>> | undefined;
    let sse: SseCollector | undefined;

    try {
      studio = await startStudioServer({
        runsDir,
        maxUploadBytes: 1024,
        port: 0,
      });

      const token = studio.sessionToken;
      const headers = {
        "Content-Type": "application/json",
        "X-Studio-Token": token,
      };

      // Security checks on all new Workbench endpoints: missing token -> 403, cross-origin -> 403
      assert.equal((await fetch(`${studio.url}/api/runs`)).status, 403);
      assert.equal((await fetch(`${studio.url}/api/mcp-config`)).status, 403);
      assert.equal(
        (await fetch(`${studio.url}/api/sources/upload`, { method: "POST", body: "a,b\n1,2\n" })).status,
        403,
      );
      assert.equal(
        (
          await fetch(`${studio.url}/api/session/open`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ mode: "run", runId: "x" }),
          })
        ).status,
        403,
      );
      const badOriginUpload = await rawHttpRequest({
        hostname: "127.0.0.1",
        port: studio.port,
        path: "/api/sources/upload",
        method: "POST",
        headers: {
          Host: `127.0.0.1:${studio.port}`,
          Origin: "http://evil.example",
          "X-Studio-Token": token,
          "X-Filename": "ok.csv",
          "Content-Type": "application/octet-stream",
        },
        body: "a,b\n1,2\n",
      });
      assert.equal(badOriginUpload.statusCode, 403);

      // Launcher HTML: zero external URLs, zero /Users/ leaks, launcher UI controls present
      const homeHtml = await (await fetch(`${studio.url}/`)).text();
      assertZeroExternalUrls(homeHtml);
      assert.equal(homeHtml.includes("/Users/"), false, "Studio HTML must not contain /Users/");
      assert.ok(homeHtml.includes("拖入或选择表格文件"));
      assert.ok(homeHtml.includes("开始体检并编译闸门"));
      assert.ok(homeHtml.includes("打开数据"));
      assert.ok(homeHtml.includes("选择数据来源"));
      assert.ok(homeHtml.includes("复制脱敏模板"));
      assert.ok(homeHtml.includes("提炼模式"));

      // Launcher mode GET /api/state returns hasSession: false with safe empty defaults
      const initStateRes = await fetch(`${studio.url}/api/state`, { headers });
      assert.equal(initStateRes.status, 200);
      const initStateText = await initStateRes.text();
      assert.equal(initStateText.includes("/Users/"), false);
      const initState = JSON.parse(initStateText) as {
        hasSession: boolean;
        runId: string | null;
        sourceFormat: string | null;
        sheetName: string | null;
        availableSheets: string[];
        distillMode: string;
        modelId: string;
        gateAvailable: boolean;
        cases: unknown[];
        rules: unknown[];
        mcpSnippet: Record<string, unknown>;
      };
      assert.equal(initState.hasSession, false);
      assert.equal(initState.runId, null);
      assert.equal(initState.gateAvailable, false);
      assert.deepEqual(initState.cases, []);
      assert.deepEqual(initState.rules, []);
      assert.deepEqual(initState.availableSheets, []);
      assert.equal(initState.distillMode, "offline");
      assert.equal(studio.getActiveSession(), null);

      // Before compiling any gate: /api/mcp-config?format=ready -> 409; sanitized -> 200
      const mcpBeforeRes = await fetch(`${studio.url}/api/mcp-config?format=ready`, { headers });
      assert.equal(mcpBeforeRes.status, 409);
      const mcpSanitizedBefore = (await (
        await fetch(`${studio.url}/api/mcp-config?format=sanitized`, { headers })
      ).json()) as { ok: boolean; data: { format: string; snippet: Record<string, unknown> } };
      assert.equal(mcpSanitizedBefore.ok, true);
      assert.equal(mcpSanitizedBefore.data.format, "sanitized");
      assert.ok(JSON.stringify(mcpSanitizedBefore.data.snippet).includes("<DATACLINIC_ROOT>"));
      assert.ok(JSON.stringify(mcpSanitizedBefore.data.snippet).includes("<GATE_DB>"));

      // Connect SSE to verify session_changed broadcasts
      sse = await connectSse(`${studio.url}/api/events?token=${encodeURIComponent(token)}`);
      await sse.waitFor("connected");

      // Upload validation: path traversal rejected (400), unsupported .exe rejected (400), oversized -> 413
      const baseUrl = studio.url;
      for (const badName of ["../evil.csv", "nested/evil.csv", "..\\evil.csv", "malware.exe"]) {
        const badRes = await fetch(`${baseUrl}/api/sources/upload`, {
          method: "POST",
          headers: {
            "Content-Type": "application/octet-stream",
            "X-Studio-Token": token,
            "X-Filename": encodeURIComponent(badName),
          },
          body: uploadedCsvContent,
        });
        assert.equal(badRes.status, 400, `Expected 400 for bad upload filename: ${badName}`);
      }

      const oversizedRes = await fetch(`${studio.url}/api/sources/upload`, {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Studio-Token": token,
          "X-Filename": encodeURIComponent("too_large.csv"),
        },
        body: "a,b\n" + "1,2\n".repeat(400),
      });
      assert.equal(oversizedRes.status, 413, "Oversized upload must return HTTP 413");

      // Valid CSV upload -> 200 with safe metadata (zero host paths)
      const uploadRes = await fetch(`${studio.url}/api/sources/upload`, {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Studio-Token": token,
          "X-Filename": encodeURIComponent("uploaded_sales.csv"),
        },
        body: uploadedCsvContent,
      });
      assert.equal(uploadRes.status, 200);
      const uploadText = await uploadRes.text();
      assert.equal(uploadText.includes("/Users/"), false);
      assert.equal(uploadText.includes(runsDir), false);
      const uploadJson = JSON.parse(uploadText) as {
        ok: true;
        data: { runId: string; filename: string; format: string; sheets: string[]; sizeBytes: number };
      };
      assert.equal(uploadJson.ok, true);
      assert.equal(uploadJson.data.filename, "uploaded_sales.csv");
      assert.equal(uploadJson.data.format, "csv");
      assert.ok(uploadJson.data.runId.startsWith("studio-"));
      assert.equal(uploadJson.data.sizeBytes, Buffer.byteLength(uploadedCsvContent, "utf8"));
      const uploadedRunId = uploadJson.data.runId;

      // Reject strategy: "single" under privacyMode: "offline" -> 400
      const offlineSingleRes = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          mode: "upload",
          runId: uploadedRunId,
          privacyMode: "offline",
          strategy: "single",
        }),
      });
      assert.equal(offlineSingleRes.status, 400);
      const offlineSingleBody = (await offlineSingleRes.json()) as {
        ok: false;
        error: { code: string; message: string };
      };
      assert.equal(offlineSingleBody.ok, false);
      assert.ok(
        offlineSingleBody.error.code === "PRIVACY_MODE_VIOLATION" ||
          offlineSingleBody.error.message.includes("PRIVACY_MODE_VIOLATION"),
      );

      // Reject ../ traversal on runId -> 400
      const traversalOpenRes = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "run", runId: "../outside" }),
      });
      assert.equal(traversalOpenRes.status, 400);

      // Open uploaded CSV -> diagnoses + compiles initial verified_gate.duckdb + emits session_changed
      const openUploadRes = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          mode: "upload",
          runId: uploadedRunId,
          privacyMode: "offline",
          strategy: "non-ai",
        }),
      });
      assert.equal(openUploadRes.status, 200);
      const openUploadBody = (await openUploadRes.json()) as {
        ok: true;
        data: { runId: string; sourceFile: string; pendingCount: number; healthIndex: { data_health_index: number } };
      };
      assert.equal(openUploadBody.ok, true);
      assert.equal(openUploadBody.data.runId, uploadedRunId);
      assert.equal(openUploadBody.data.sourceFile, "uploaded_sales.csv");
      await sse.waitFor(
        "session_changed",
        (d) => (d as { payload?: { runId?: string } }).payload?.runId === uploadedRunId,
      );

      // GET /api/state stays sanitized (<DATACLINIC_ROOT>, <GATE_DB>, ZERO /Users/), while /api/mcp-config?format=ready returns real tsx + real .duckdb path
      const activeStateText = await (await fetch(`${studio.url}/api/state`, { headers })).text();
      assert.equal(activeStateText.includes("/Users/"), false, "/api/state must never leak /Users/");
      const activeState = JSON.parse(activeStateText) as {
        hasSession: boolean;
        runId: string | null;
        sourceFile: string;
        gateAvailable: boolean;
        distillMode: string;
        mcpSnippet: { mcpServers: Record<string, { command: string; args: string[] }> };
      };
      assert.equal(activeState.hasSession, true);
      assert.equal(activeState.runId, uploadedRunId);
      assert.equal(activeState.sourceFile, "uploaded_sales.csv");
      assert.equal(activeState.gateAvailable, true);
      assert.ok(JSON.stringify(activeState.mcpSnippet).includes("<DATACLINIC_ROOT>"));
      assert.ok(JSON.stringify(activeState.mcpSnippet).includes("<GATE_DB>"));

      const readyMcpRes = await fetch(`${studio.url}/api/mcp-config?format=ready`, { headers });
      assert.equal(readyMcpRes.status, 200);
      const readyMcpBody = (await readyMcpRes.json()) as {
        ok: true;
        data: {
          format: string;
          snippet: { mcpServers: Record<string, { command: string; args: string[] }> };
          formats: Array<{ id: string; label: string; content: string }>;
        };
      };
      assert.equal(readyMcpBody.ok, true);
      assert.equal(readyMcpBody.data.format, "ready");
      assert.equal(JSON.stringify(readyMcpBody.data.snippet).includes("<DATACLINIC_ROOT>"), false);
      assert.equal(JSON.stringify(readyMcpBody.data.snippet).includes("<GATE_DB>"), false);
      assert.deepEqual(
        readyMcpBody.data.formats.map((format) => format.id),
        ["cherry-studio", "claude-cursor-windsurf", "codex", "vscode"],
      );
      assert.ok(readyMcpBody.data.formats.every((format) => format.content.includes(path.resolve("."))));
      const serverEntry = Object.values(readyMcpBody.data.snippet.mcpServers)[0];
      assert.ok(serverEntry, "ready MCP snippet must contain a server entry");
      assert.ok(
        (serverEntry.command === process.execPath &&
          /[\\/]dist[\\/]src[\\/]cli\.js$/.test(serverEntry.args[0] ?? "")) ||
          /node_modules[/\\]\.bin[/\\]tsx(?:\.cmd)?$/.test(serverEntry.command),
      );
      assert.equal(serverEntry.args[serverEntry.args.length - 1], path.join(runsDir, uploadedRunId, "verified_gate.duckdb"));

      // Live-switch distillMode via POST /api/session/settings and confirm GET /api/state reflects it
      const settingsRes = await fetch(`${studio.url}/api/session/settings`, {
        method: "POST",
        headers,
        body: JSON.stringify({ distillMode: "redacted" }),
      });
      assert.equal(settingsRes.status, 200);
      const afterSettingsState = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        distillMode: string;
      };
      assert.equal(afterSettingsState.distillMode, "redacted");

      // Inspect local path (valid file vs directory rejection)
      const inspectDirRes = await fetch(`${studio.url}/api/sources/inspect-path`, {
        method: "POST",
        headers,
        body: JSON.stringify({ path: dir }),
      });
      assert.equal(inspectDirRes.status, 400);

      const inspectPathRes = await fetch(`${studio.url}/api/sources/inspect-path`, {
        method: "POST",
        headers,
        body: JSON.stringify({ path: localCsvPath }),
      });
      assert.equal(inspectPathRes.status, 200);
      const inspectPathText = await inspectPathRes.text();
      assert.equal(inspectPathText.includes("/Users/"), false);
      const inspectPathBody = JSON.parse(inspectPathText) as {
        ok: true;
        data: { filename: string; format: string; sizeBytes: number };
      };
      assert.equal(inspectPathBody.data.filename, "local_table.csv");
      assert.equal(inspectPathBody.data.format, "csv");

      // Open local path directly (read-only, without copying into runsDir/<runId>/source)
      const openPathRes = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          mode: "path",
          path: localCsvPath,
          privacyMode: "offline",
          strategy: "non-ai",
        }),
      });
      assert.equal(openPathRes.status, 200);
      const openPathBody = (await openPathRes.json()) as {
        ok: true;
        data: { sessionId: string; runId: string; sourceFile: string };
      };
      const pathRunId = openPathBody.data.runId;
      assert.ok(openPathBody.data.sessionId);
      assert.equal(openPathBody.data.sourceFile, "local_table.csv");
      assert.equal(fs.readFileSync(localCsvPath, "utf8"), localCsvBefore, "Original local file must stay read-only");
      assert.equal(
        fs.existsSync(path.join(runsDir, pathRunId, "source")),
        false,
        "mode:'path' must not copy source file into runsDir/<runId>/source",
      );

      // POST /api/compile rewrites ready-to-paste mcp_config.snippet.json on disk using node_modules/.bin/tsx
      const compileRes = await fetch(`${studio.url}/api/compile`, {
        method: "POST",
        headers: { ...headers, "X-Studio-Session-Id": openPathBody.data.sessionId },
        body: JSON.stringify({ allowPending: true }),
      });
      assert.equal(compileRes.status, 200);
      const onDiskMcpPath = path.join(runsDir, pathRunId, "mcp_config.snippet.json");
      assert.ok(fs.existsSync(onDiskMcpPath), "POST /api/compile must write mcp_config.snippet.json");
      const onDiskMcp = JSON.parse(fs.readFileSync(onDiskMcpPath, "utf8")) as {
        mcpServers: Record<string, { command: string; args: string[] }>;
      };
      const onDiskEntry = Object.values(onDiskMcp.mcpServers)[0];
      const usesDistCli =
        onDiskEntry.command === process.execPath &&
        /[\\/]dist[\\/]src[\\/]cli\.js$/.test(onDiskEntry.args[0] ?? "");
      assert.ok(
        usesDistCli || /node_modules[/\\]\.bin[/\\]tsx(?:\.cmd)?$/.test(onDiskEntry.command),
        `Unexpected MCP snippet command: ${onDiskEntry.command} ${JSON.stringify(onDiskEntry.args)}`,
      );
      assert.equal(onDiskEntry.args[onDiskEntry.args.length - 1], path.join(runsDir, pathRunId, "verified_gate.duckdb"));

      // GET /api/runs lists both recent runs with zero host absolute paths
      const runsRes = await fetch(`${studio.url}/api/runs`, { headers });
      assert.equal(runsRes.status, 200);
      const runsText = await runsRes.text();
      assert.equal(runsText.includes("/Users/"), false);
      assert.equal(runsText.includes(runsDir), false);
      const runsBody = JSON.parse(runsText) as {
        ok: true;
        data: { runs: Array<{ runId: string; sourceFile: string; hasGate: boolean }> };
      };
      assert.ok(runsBody.data.runs.some((r) => r.runId === uploadedRunId && r.hasGate));
      assert.ok(runsBody.data.runs.some((r) => r.runId === pathRunId && r.hasGate));

      // Resume earlier run via mode: "run" -> switches live session back cleanly
      const reopenRunRes = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "run", runId: uploadedRunId }),
      });
      assert.equal(reopenRunRes.status, 200);
      const resumedState = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        hasSession: boolean;
        runId: string;
        sourceFile: string;
      };
      assert.equal(resumedState.hasSession, true);
      assert.equal(resumedState.runId, uploadedRunId);
      assert.equal(resumedState.sourceFile, "uploaded_sales.csv");
    } finally {
      sse?.close();
      await studio?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("R1 fixes #2/#3/#4/#5/#6/#7/#9: isolated sheet switching, missing-source 409 fail-closed, per-run persistent audit chains, symlink escape blocks, epoch-locked concurrency, and ownsInitialWorkspace", async () => {
    const dir = makeTempDir("dataclinic-r1-hardening-");
    const runsDir = path.join(dir, "runs");
    const externalDir = path.join(dir, "external");
    fs.mkdirSync(runsDir, { recursive: true });
    fs.mkdirSync(externalDir, { recursive: true });

    const csvA = path.join(dir, "run_a.csv");
    const csvB = path.join(dir, "run_b.csv");
    const secretCsv = path.join(externalDir, "secret.csv");
    fs.writeFileSync(
      csvA,
      ["编号,金额,备注", "A1,10.0,无", "A2,20,正常", "A3,1.66e12,无"].join("\n") + "\n",
      "utf8",
    );
    fs.writeFileSync(
      csvB,
      ["编号,数量,说明", "B1,5.0,暂无", "B2,1.23e10,正常"].join("\n") + "\n",
      "utf8",
    );
    fs.writeFileSync(secretCsv, "id,secret\n1,TOP_SECRET_OUTSIDE_RUNS\n", "utf8");

    let studio: Awaited<ReturnType<typeof startStudioServer>> | undefined;
    let studio2: Awaited<ReturnType<typeof startStudioServer>> | undefined;
    let initialWsClosed = false;

    try {
      // #9: ownsInitialWorkspace closes the initial workspace cleanly when switching sessions
      const initDir = path.join(dir, "init");
      fs.mkdirSync(initDir, { recursive: true });
      const initManifest = path.join(initDir, "cases_manifest.json");
      const rawInitWs = await createWorkspace({ sourcePath: csvA, cacheDir: path.join(dir, "cache") });
      const wrappedInitWs = {
        ...rawInitWs,
        async close() {
          initialWsClosed = true;
          await rawInitWs.close();
        },
      };
      writeManifest(initManifest, [
        {
          caseId: "init-case",
          sourceSha256: rawInitWs.profile.sourceHash,
          status: "AWAITING_HUMAN",
          updatedAt: "2026-12-05T00:00:00.000Z",
        },
      ]);

      studio = await startStudioServer({
        manifestPath: initManifest,
        rulesDirOrPath: initDir,
        runsDir,
        sourcePath: csvA,
        ws: wrappedInitWs,
        ownsInitialWorkspace: true,
        outDir: initDir,
        port: 0,
      });

      const headers = {
        "Content-Type": "application/json",
        "X-Studio-Token": studio.sessionToken,
      };

      // #2: Open csvA with explicit sheet "Sheet1" -> approves a case -> switches to "Sheet2" in a NEW isolated runDir
      const openS1 = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "path", path: csvA, sheet: "Sheet1" }),
      });
      assert.equal(openS1.status, 200);
      assert.equal(initialWsClosed, true, "#9: switching away must close owned initial workspace");
      const openS1Data = ((await openS1.json()) as { data: { runId: string; sheetName: string | null } }).data;
      const runS1 = openS1Data.runId;
      assert.equal(openS1Data.sheetName, "Sheet1");

      // Record availableSheets on Sheet1 report.json so we can verify invalid sheet rejection too
      const s1State = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        sessionId: string;
        sourceSha256: string;
        cases: Array<{ caseId: string; status: string; caseVersion: string }>;
        auditSummary: { entryCount: number };
      };
      const pendingS1 = s1State.cases.find((c) => c.status === "AWAITING_HUMAN");
      assert.ok(pendingS1, "expected an AWAITING_HUMAN case in Sheet1");

      const approveS1 = await fetch(`${studio.url}/api/cases/${encodeURIComponent(pendingS1.caseId)}/decide`, {
        method: "POST",
        headers: { ...headers, "X-Studio-Session-Id": s1State.sessionId },
        body: JSON.stringify({
          to: "APPROVED",
          sourceSha256: s1State.sourceSha256,
          caseVersion: pendingS1.caseVersion,
        }),
      });
      assert.equal(approveS1.status, 200);
      const s1ManifestBeforeSwitch = fs.readFileSync(path.join(runsDir, runS1, "cases_manifest.json"), "utf8");
      const s1AuditCount = studio.engine.auditEntries.length;
      assert.ok(s1AuditCount >= 2, "Run S1 should have compile + decide entries in its isolated audit chain");

      // Switch to Sheet2 -> must allocate a brand-new runDir and leave Sheet1's manifest untouched
      const switchS2 = await fetch(`${studio.url}/api/session/settings`, {
        method: "POST",
        headers: { ...headers, "X-Studio-Session-Id": s1State.sessionId },
        body: JSON.stringify({ sheet: "Sheet2" }),
      });
      assert.equal(switchS2.status, 200);
      const switchS2Data = ((await switchS2.json()) as { data: { sessionId: string; runId: string; sheetName: string } }).data;
      const runS2 = switchS2Data.runId;
      assert.notEqual(runS2, runS1, "#2: switching sheet must allocate a separate run directory");
      assert.equal(switchS2Data.sheetName, "Sheet2");
      assert.equal(
        fs.readFileSync(path.join(runsDir, runS1, "cases_manifest.json"), "utf8"),
        s1ManifestBeforeSwitch,
        "#2: Sheet1 manifest must remain 100% untouched after switching to Sheet2",
      );

      // Switch back to Sheet1 -> restores original runS1 with APPROVED decision preserved!
      const switchBackS1 = await fetch(`${studio.url}/api/session/settings`, {
        method: "POST",
        headers: { ...headers, "X-Studio-Session-Id": switchS2Data.sessionId },
        body: JSON.stringify({ sheet: "Sheet1" }),
      });
      assert.equal(switchBackS1.status, 200);
      const switchBackData = ((await switchBackS1.json()) as { data: { runId: string; sheetName: string } }).data;
      assert.equal(switchBackData.runId, runS1, "#2: switching back to Sheet1 must restore existing run");
      const restoredS1State = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        cases: Array<{ caseId: string; status: string }>;
      };
      assert.equal(
        restoredS1State.cases.find((c) => c.caseId === pendingS1.caseId)?.status,
        "APPROVED",
        "#2: prior human decision on Sheet1 must survive round-trip sheet switch",
      );

      // #5: Open Run B (csvB) -> isolated audit chain has ONLY Run B's compile entry (no bleed from Run A/S1)
      const openB = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "path", path: csvB }),
      });
      assert.equal(openB.status, 200);
      const openBData = ((await openB.json()) as { data: { sessionId: string; runId: string } }).data;
      const runB = openBData.runId;

      const replayB = (await (
        await fetch(`${studio.url}/api/export-replay?format=json`, {
          headers: { ...headers, "X-Studio-Session-Id": openBData.sessionId },
        })
      ).json()) as { auditChain: { entries: Array<{ seq: number; command: string }> } };
      assert.equal(
        replayB.auditChain.entries.length,
        1,
        "#5: Run B replay must contain only Run B's own audit chain (no bleed from Run S1)",
      );
      assert.equal(replayB.auditChain.entries[0].command, "compile");

      // #4: Concurrent session switch + stale decision serialized with zero cross-session corruption
      const stateB = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        sessionId: string;
        sourceSha256: string;
        cases: Array<{ caseId: string; status: string; caseVersion: string; canApprove?: boolean }>;
      };
      const pendingB = stateB.cases.find((c) => c.status === "AWAITING_HUMAN");
      assert.ok(pendingB);
      const [concOpen, concDecide] = await Promise.all([
        fetch(`${studio.url}/api/session/open`, {
          method: "POST",
          headers,
          body: JSON.stringify({ mode: "run", runId: runS1 }),
        }),
        fetch(`${studio.url}/api/cases/${encodeURIComponent(pendingB.caseId)}/decide`, {
          method: "POST",
          headers: { ...headers, "X-Studio-Session-Id": stateB.sessionId },
          body: JSON.stringify({
            to: pendingB.canApprove === false ? "QUARANTINED" : "APPROVED",
            sourceSha256: stateB.sourceSha256,
            caseVersion: pendingB.caseVersion,
          }),
        }),
      ]);
      assert.equal(concOpen.status, 200);
      assert.ok(
        concDecide.status === 200 || concDecide.status === 409,
        `#4: concurrent decide during session switch must either commit before switch or reject 409, got ${concDecide.status}`,
      );
      // Verify active session (runS1) manifest was NEVER corrupted by Run B's decision
      assert.equal(
        fs.readFileSync(path.join(runsDir, runS1, "cases_manifest.json"), "utf8"),
        s1ManifestBeforeSwitch,
      );

      // #6: Symlink escape on upload/open (both parent dir `source/` symlink and leaf file symlink MUST be rejected)
      const up1 = await fetch(`${studio.url}/api/sources/upload`, {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Studio-Token": studio.sessionToken,
          "X-Filename": "legit.csv",
        },
        body: "id,val\n1,ok\n",
      });
      assert.equal(up1.status, 200);
      const upRunId = ((await up1.json()) as { data: { runId: string } }).data.runId;
      const upSourceDir = path.join(runsDir, upRunId, "source");

      // Case A: replace `source/` dir with symlink to externalDir
      fs.rmSync(upSourceDir, { recursive: true, force: true });
      fs.symlinkSync(externalDir, upSourceDir);
      const symDirOpen = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "upload", runId: upRunId }),
      });
      assert.equal(symDirOpen.status, 400, "#6: symlinked parent source/ dir must be rejected");

      // Case B: real `source/` dir containing symlinked leaf CSV pointing outside runsDir
      fs.unlinkSync(upSourceDir);
      fs.mkdirSync(upSourceDir);
      fs.symlinkSync(secretCsv, path.join(upSourceDir, "escape.csv"));
      const symLeafOpen = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "upload", runId: upRunId }),
      });
      assert.equal(symLeafOpen.status, 400, "#6: symlinked leaf uploaded file must be rejected");

      // #5 + #3: Restart a fresh Studio server on the same runsDir:
      // 1) Reopen Run S1 -> verifies audit chain persisted on disk across restart
      // 2) Delete csvB -> reopen Run B -> verifies sourceDrift: true and 409 SOURCE_HASH_DRIFT on decide, distill, compile!
      await studio.close();
      studio = undefined;

      studio2 = await startStudioServer({ runsDir, port: 0 });
      const headers2 = {
        "Content-Type": "application/json",
        "X-Studio-Token": studio2.sessionToken,
      };

      const reopenS1AfterRestart = await fetch(`${studio2.url}/api/session/open`, {
        method: "POST",
        headers: headers2,
        body: JSON.stringify({ mode: "run", runId: runS1 }),
      });
      assert.equal(reopenS1AfterRestart.status, 200);
      const verifyS1AfterRestart = (await (
        await fetch(`${studio2.url}/api/verify`, { headers: headers2 })
      ).json()) as { valid: boolean; entryCount: number };
      assert.equal(verifyS1AfterRestart.valid, true);
      assert.equal(
        verifyS1AfterRestart.entryCount,
        s1AuditCount,
        "#5: reopening Run S1 after server restart must restore its exact persisted audit chain",
      );

      // Delete csvB from disk, then restore Run B -> MUST fail closed!
      fs.unlinkSync(csvB);
      const reopenMissingB = await fetch(`${studio2.url}/api/session/open`, {
        method: "POST",
        headers: headers2,
        body: JSON.stringify({ mode: "run", runId: runB }),
      });
      assert.equal(reopenMissingB.status, 200);

      const missingBState = (await (
        await fetch(`${studio2.url}/api/state`, { headers: headers2 })
      ).json()) as {
        sessionId: string;
        sourceDrift: boolean;
        sourceSha256: string;
        cases: Array<{ caseId: string; status: string; caseVersion: string }>;
      };
      assert.equal(missingBState.sourceDrift, true, "#3: restored run with deleted source must report sourceDrift=true");
      const headers2B = { ...headers2, "X-Studio-Session-Id": missingBState.sessionId };

      const targetCaseB = missingBState.cases[0];
      assert.ok(targetCaseB);

      const decideMissing = await fetch(
        `${studio2.url}/api/cases/${encodeURIComponent(targetCaseB.caseId)}/decide`,
        {
          method: "POST",
          headers: headers2B,
          body: JSON.stringify({
            to: "APPROVED",
            sourceSha256: missingBState.sourceSha256,
            caseVersion: targetCaseB.caseVersion,
          }),
        },
      );
      assert.equal(decideMissing.status, 409, "#3: decide on missing-source restored run must fail with 409");
      assert.equal(
        ((await decideMissing.json()) as { error: { code: string } }).error.code,
        "SOURCE_HASH_DRIFT",
      );

      const distillMissing = await fetch(`${studio2.url}/api/rules/distill`, {
        method: "POST",
        headers: headers2B,
        body: JSON.stringify({
          caseId: targetCaseB.caseId,
          reason: "测试缺源文件熔断",
          rejectFirst: true,
          sourceSha256: missingBState.sourceSha256,
          caseVersion: targetCaseB.caseVersion,
        }),
      });
      assert.equal(distillMissing.status, 409, "#3: distill on missing-source restored run must fail with 409");
      assert.equal(
        ((await distillMissing.json()) as { error: { code: string } }).error.code,
        "SOURCE_HASH_DRIFT",
      );

      const compileMissing = await fetch(`${studio2.url}/api/compile`, {
        method: "POST",
        headers: headers2B,
        body: "{}",
      });
      assert.equal(compileMissing.status, 409, "#3: compile on missing-source restored run must fail with 409");
      assert.equal(
        ((await compileMissing.json()) as { error: { code: string } }).error.code,
        "SOURCE_HASH_DRIFT",
      );

      // Failed sheet switch when source file is missing must return 409 and leave Run B's manifest untouched
      const bManifestBeforeFailedSwitch = fs.readFileSync(path.join(runsDir, runB, "cases_manifest.json"), "utf8");
      const failedSheetSwitch = await fetch(`${studio2.url}/api/session/settings`, {
        method: "POST",
        headers: headers2B,
        body: JSON.stringify({ sheet: "NonExistentSheet" }),
      });
      assert.equal(failedSheetSwitch.status, 409);
      assert.equal(
        ((await failedSheetSwitch.json()) as { error: { code: string } }).error.code,
        "SOURCE_HASH_DRIFT",
      );
      assert.equal(
        fs.readFileSync(path.join(runsDir, runB, "cases_manifest.json"), "utf8"),
        bManifestBeforeFailedSwitch,
      );
    } finally {
      await studio?.close();
      await studio2?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("R1 fix #8: Workbench UI clears conflicting upload/path selection state cleanly in both directions", () => {
    const html = renderStudioHtml({ sessionToken: "tok" });
    const m1 = html.match(/function applyLauncherPathInput\([\s\S]*?\n  \}/);
    const m2 = html.match(/function applyLauncherUploadStart\([\s\S]*?\n  \}/);
    const m3 = html.match(/function resolveLauncherOpenMode\([\s\S]*?\n  \}/);
    assert.ok(m1 && m2 && m3, "Workbench launcher source-sync helpers must exist in Studio script");

    const sandbox: Record<string, unknown> = { Boolean, String };
    vm.runInNewContext(
      `${m1[0]}\n${m2[0]}\n${m3[0]}\nthis.applyLauncherPathInput = applyLauncherPathInput;\nthis.applyLauncherUploadStart = applyLauncherUploadStart;\nthis.resolveLauncherOpenMode = resolveLauncherOpenMode;`,
      sandbox,
    );
    const applyPath = sandbox.applyLauncherPathInput as (st: Record<string, unknown>, p: string) => boolean;
    const applyUpload = sandbox.applyLauncherUploadStart as (st: Record<string, unknown>) => void;
    const resolveMode = sandbox.resolveLauncherOpenMode as (st: Record<string, unknown>) => string | null;

    const st: Record<string, unknown> = {
      sourceMode: "upload",
      runId: "studio-upload-1",
      localPath: "",
      filename: "uploaded.xlsx",
      format: "xlsx",
      sizeBytes: 1234,
      sheets: ["Sheet1", "Sheet2"],
      selectedSheet: "Sheet1",
      error: "old err",
    };
    assert.equal(resolveMode(st), "upload");

    // Typing into local path input after an upload MUST clear upload metadata & switch active mode to "path"
    const hadSel = applyPath(st, "data/other.csv");
    assert.equal(hadSel, true);
    assert.equal(st.sourceMode, null);
    assert.equal(st.runId, null);
    assert.equal(st.filename, null);
    assert.deepEqual(Array.from(st.sheets as string[]), []);
    assert.equal(st.selectedSheet, "");
    assert.equal(st.localPath, "data/other.csv");
    assert.equal(resolveMode(st), "path");

    // Picking/dropping a new upload MUST clear localPath & prior path metadata
    applyUpload(st);
    assert.equal(st.localPath, "");
    assert.equal(st.sourceMode, null);
    assert.equal(st.runId, null);
    assert.equal(resolveMode(st), null);
  });

  it("A+B integration: multi-sheet XLSX upload/switch/restore, TSV/Parquet, disguised PDF reject+cleanup, and cross-CWD ready MCP spawn", async () => {
    const dir = makeTempDir("dc-ab-integration-");
    const runsDir = path.join(dir, "runs");
    fs.mkdirSync(runsDir, { recursive: true });

    // Minimal ZIP builder for real multi-sheet XLSX fixture
    const crc32 = (buf: Buffer): number => {
      let crc = 0xffffffff;
      for (const b of buf) {
        crc ^= b;
        for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
      }
      return (crc ^ 0xffffffff) >>> 0;
    };
    const buildZip = (entries: Array<{ name: string; data: string }>): Buffer => {
      const locals: Buffer[] = [];
      const centrals: Buffer[] = [];
      let offset = 0;
      for (const e of entries) {
        const nameBuf = Buffer.from(e.name, "utf8");
        const rawBuf = Buffer.from(e.data, "utf8");
        const comp = deflateRawSync(rawBuf);
        const crc = crc32(rawBuf);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0x0800, 6);
        local.writeUInt16LE(8, 8);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(comp.length, 18);
        local.writeUInt32LE(rawBuf.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        const cd = Buffer.alloc(46);
        cd.writeUInt32LE(0x02014b50, 0);
        cd.writeUInt16LE(20, 4);
        cd.writeUInt16LE(20, 6);
        cd.writeUInt16LE(0x0800, 8);
        cd.writeUInt16LE(8, 10);
        cd.writeUInt32LE(crc, 16);
        cd.writeUInt32LE(comp.length, 20);
        cd.writeUInt32LE(rawBuf.length, 24);
        cd.writeUInt16LE(nameBuf.length, 28);
        cd.writeUInt32LE(offset, 42);
        locals.push(local, nameBuf, comp);
        centrals.push(cd, nameBuf);
        offset += local.length + nameBuf.length + comp.length;
      }
      const cdBuf = Buffer.concat(centrals);
      const end = Buffer.alloc(22);
      end.writeUInt32LE(0x06054b50, 0);
      end.writeUInt16LE(entries.length, 8);
      end.writeUInt16LE(entries.length, 10);
      end.writeUInt32LE(cdBuf.length, 12);
      end.writeUInt32LE(offset, 16);
      return Buffer.concat([...locals, cdBuf, end]);
    };

    const xlsxBuf = buildZip([
      {
        name: "[Content_Types].xml",
        data: `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>`,
      },
      {
        name: "_rels/.rels",
        data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
      },
      {
        name: "xl/workbook.xml",
        data: `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Orders" sheetId="1" r:id="rId1"/><sheet name="Summary" sheetId="2" r:id="rId2"/></sheets></workbook>`,
      },
      {
        name: "xl/_rels/workbook.xml.rels",
        data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`,
      },
      {
        name: "xl/worksheets/sheet1.xml",
        data: `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
          <row r="1"><c r="A1" t="inlineStr"><is><t>批次号</t></is></c><c r="B1" t="inlineStr"><is><t>备注</t></is></c><c r="C1" t="inlineStr"><is><t>金额</t></is></c></row>
          <row r="2"><c r="A2" t="inlineStr"><is><t>1.23E+10</t></is></c><c r="B2" t="inlineStr"><is><t>暂无</t></is></c><c r="C2"><v>100</v></c></row>
          <row r="3"><c r="A3" t="inlineStr"><is><t>1.24E+10</t></is></c><c r="B3" t="inlineStr"><is><t>暂无</t></is></c><c r="C3"><v>200</v></c></row>
          <row r="4"><c r="A4" t="inlineStr"><is><t>100003</t></is></c><c r="B4" t="inlineStr"><is><t>正常</t></is></c><c r="C4"><v>300</v></c></row>
        </sheetData></worksheet>`,
      },
      {
        name: "xl/worksheets/sheet2.xml",
        data: `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
          <row r="1"><c r="A1" t="inlineStr"><is><t>区域</t></is></c><c r="B1" t="inlineStr"><is><t>泊位数</t></is></c></row>
          <row r="2"><c r="A2" t="inlineStr"><is><t>拱墅</t></is></c><c r="B2"><v>120</v></c></row>
          <row r="3"><c r="A3" t="inlineStr"><is><t>西湖</t></is></c><c r="B3"><v>80</v></c></row>
        </sheetData></worksheet>`,
      },
    ]);

    const parquetPath = path.join(dir, "metrics.parquet");
    const duckInst = await DuckDBInstance.create(":memory:");
    const duckConn = await duckInst.connect();
    try {
      const escapedPq = parquetPath.replaceAll("'", "''");
      await duckConn.run(
        `COPY (SELECT 'A1' AS code, 10 AS total UNION ALL SELECT 'A2' AS code, 25 AS total) TO '${escapedPq}' (FORMAT PARQUET)`,
      );
    } finally {
      duckConn.closeSync();
      duckInst.closeSync();
    }

    const studio = await startStudioServer({ runsDir, host: "127.0.0.1", port: 0 });
    const headers = {
      "X-Studio-Token": studio.sessionToken,
      "Content-Type": "application/json",
      Origin: studio.url,
    };

    try {
      // 1. Disguised PDF uploaded as .csv must be rejected with 400 and leave zero temp dir behind
      const beforeRuns = fs.readdirSync(runsDir);
      const badPdfRes = await fetch(`${studio.url}/api/sources/upload`, {
        method: "POST",
        headers: {
          "X-Studio-Token": studio.sessionToken,
          "X-Filename": encodeURIComponent("fake.csv"),
          "Content-Type": "application/octet-stream",
          Origin: studio.url,
        },
        body: Buffer.from("%PDF-1.7\n%disguised\n", "utf8"),
      });
      assert.equal(badPdfRes.status, 400, "disguised PDF uploaded as .csv must be rejected");
      assert.deepEqual(fs.readdirSync(runsDir), beforeRuns, "rejected upload must leave no stray run directory");

      // 2. Upload real 2-sheet XLSX -> discovers both sheets
      const upXlsxRes = await fetch(`${studio.url}/api/sources/upload`, {
        method: "POST",
        headers: {
          "X-Studio-Token": studio.sessionToken,
          "X-Filename": encodeURIComponent("workbook.xlsx"),
          "Content-Type": "application/octet-stream",
          Origin: studio.url,
        },
        body: new Uint8Array(xlsxBuf),
      });
      assert.equal(upXlsxRes.status, 200);
      const upXlsx = (await upXlsxRes.json()) as {
        ok: boolean;
        data: { runId: string; format: string; sheets: string[]; defaultSheet: string };
      };
      assert.equal(upXlsx.ok, true);
      assert.equal(upXlsx.data.format, "xlsx");
      assert.deepEqual(upXlsx.data.sheets, ["Orders", "Summary"]);
      assert.equal(upXlsx.data.defaultSheet, "Orders");

      // 3. Open Sheet 1 ("Orders") and make a human decision on one case
      const openS1Res = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "upload", runId: upXlsx.data.runId, sheet: "Orders" }),
      });
      assert.equal(openS1Res.status, 200);
      const s1State = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        runId: string;
        sourceFormat: string;
        sheetName: string;
        availableSheets: string[];
        sourceSha256: string;
        cases: Array<{ caseId: string; status: string; caseVersion: string; allowedTransitions: string[] }>;
      };
      assert.equal(s1State.sourceFormat, "xlsx");
      assert.equal(s1State.sheetName, "Orders");
      assert.deepEqual(s1State.availableSheets, ["Orders", "Summary"]);
      const sheet1RunId = s1State.runId;
      const targetCase =
        s1State.cases.find((c) => c.allowedTransitions.includes("QUARANTINED")) ??
        s1State.cases.find((c) => c.allowedTransitions.includes("APPROVED")) ??
        s1State.cases.find((c) => c.allowedTransitions.includes("REJECTED")) ??
        s1State.cases[0];
      assert.ok(targetCase, "Sheet 1 must produce at least one case");
      const targetTo = targetCase.allowedTransitions.includes("QUARANTINED")
        ? "QUARANTINED"
        : targetCase.allowedTransitions.includes("APPROVED")
          ? "APPROVED"
          : "REJECTED";
      const decS1 = await fetch(`${studio.url}/api/cases/${encodeURIComponent(targetCase.caseId)}/decide`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          to: targetTo,
          reason: targetTo === "REJECTED" ? "集成测试保留原值" : undefined,
          sourceSha256: s1State.sourceSha256,
          caseVersion: targetCase.caseVersion,
        }),
      });
      const decS1Text = await decS1.text();
      assert.equal(decS1.status, 200, `decide failed (${decS1.status}): ${decS1Text}`);

      // 4. Switch to Sheet 2 ("Summary") -> isolated runId, verified gate, then switch back to Sheet 1 -> decision preserved!
      const swS2Res = await fetch(`${studio.url}/api/session/settings`, {
        method: "POST",
        headers,
        body: JSON.stringify({ sheet: "Summary" }),
      });
      assert.equal(swS2Res.status, 200);
      const s2State = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        sessionId: string;
        runId: string;
        sheetName: string;
        conservation: { raw: number; clean: number };
      };
      assert.equal(s2State.sheetName, "Summary");
      assert.notEqual(s2State.runId, sheet1RunId, "Sheet 2 must live in an isolated run directory");
      assert.equal(s2State.conservation.raw, 2);

      const verifyS2 = (await (await fetch(`${studio.url}/api/verify`, { headers })).json()) as {
        ok: boolean;
        valid: boolean;
        gate: { available: boolean; ok: boolean; allChecksPassed: boolean; checks: Array<{ passed: boolean }> };
      };
      assert.equal(verifyS2.ok, true);
      assert.equal(verifyS2.valid, true);
      assert.equal(verifyS2.gate.available, true);
      assert.equal(verifyS2.gate.ok, true);
      assert.equal(verifyS2.gate.allChecksPassed, true);
      assert.ok(verifyS2.gate.checks.length >= 6 && verifyS2.gate.checks.every((c) => c.passed));

      // Switch back to Sheet 1 -> restores original runId AND preserved human decision
      const swBackRes = await fetch(`${studio.url}/api/session/settings`, {
        method: "POST",
        headers: { ...headers, "X-Studio-Session-Id": s2State.sessionId },
        body: JSON.stringify({ sheet: "Orders" }),
      });
      assert.equal(swBackRes.status, 200);
      const restoredS1 = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        runId: string;
        sheetName: string;
        cases: Array<{ caseId: string; status: string }>;
      };
      assert.equal(restoredS1.runId, sheet1RunId);
      assert.equal(restoredS1.sheetName, "Orders");
      const restoredCase = restoredS1.cases.find((c) => c.caseId === targetCase.caseId);
      assert.equal(restoredCase?.status, targetTo, "switching back to Sheet 1 must preserve earlier human decision");

      // 5. Upload real TSV and verify columns are split cleanly (not collapsed into one tab column)
      const upTsvRes = await fetch(`${studio.url}/api/sources/upload`, {
        method: "POST",
        headers: {
          "X-Studio-Token": studio.sessionToken,
          "X-Filename": encodeURIComponent("sample.tsv"),
          "Content-Type": "application/octet-stream",
          Origin: studio.url,
        },
        body: Buffer.from("id\tvalue\n1\talpha\n2\tbeta\n", "utf8"),
      });
      assert.equal(upTsvRes.status, 200);
      const upTsv = (await upTsvRes.json()) as { data: { runId: string; format: string } };
      assert.equal(upTsv.data.format, "tsv");
      const openTsvRes = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "upload", runId: upTsv.data.runId }),
      });
      assert.equal(openTsvRes.status, 200);
      const tsvSessionId = ((await openTsvRes.json()) as { data: { sessionId: string } }).data.sessionId;
      const tsvProbe = (await (
        await fetch(`${studio.url}/api/probe-query`, {
          method: "POST",
          headers: { ...headers, "X-Studio-Session-Id": tsvSessionId },
          body: JSON.stringify({ sql: 'SELECT "id", "value" FROM clean_verified_view ORDER BY "id"' }),
        })
      ).json()) as { ok: boolean; rows: Array<Record<string, unknown>> };
      assert.equal(tsvProbe.ok, true);
      assert.equal(tsvProbe.rows.length, 2);
      assert.equal(tsvProbe.rows[0]?.value, "alpha");

      // 6. Open real Parquet via path mode and verify ready-to-paste MCP config spawns cleanly from os.tmpdir()!
      const openPqRes = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "path", path: parquetPath }),
      });
      assert.equal(openPqRes.status, 200);
      const pqState = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        sourceFormat: string;
        conservation: { raw: number; clean: number };
      };
      assert.equal(pqState.sourceFormat, "parquet");
      assert.equal(pqState.conservation.raw, 2);

      const mcpCfgRes = await fetch(`${studio.url}/api/mcp-config?format=ready`, { headers });
      assert.equal(mcpCfgRes.status, 200);
      const mcpCfg = (await mcpCfgRes.json()) as {
        ok: boolean;
        data: { snippet: { mcpServers: Record<string, { command: string; args: string[] }> } };
      };
      const entry = Object.values(mcpCfg.data.snippet.mcpServers)[0];
      assert.ok(
        entry &&
          ((entry.command === process.execPath &&
            /[\\/]dist[\\/]src[\\/]cli\.js$/.test(entry.args[0] ?? "")) ||
            entry.command.endsWith(path.join("node_modules", ".bin", process.platform === "win32" ? "tsx.cmd" : "tsx"))),
      );

      // Spawn the exact ready-to-paste MCP command from os.tmpdir() (different CWD!) and query clean_verified_view
      const transport = new StdioClientTransport({
        command: entry.command,
        args: entry.args,
        cwd: os.tmpdir(),
        stderr: "pipe",
      });
      const mcpClient = new Client({ name: "dc-cross-cwd-test", version: "0.4.0" });
      try {
        await mcpClient.connect(transport);
        const toolRes = await mcpClient.callTool({
          name: "query_verified_sql",
          arguments: { sql: 'SELECT COUNT(*) AS cnt FROM clean_verified_view' },
        });
        const text = (toolRes.content as Array<{ type: string; text?: string }>)
          .map((c) => c.text ?? "")
          .join("\n");
        const parsed = JSON.parse(text) as { ok?: boolean; data?: { rows?: Array<{ cnt: number | string }> }; rows?: Array<{ cnt: number | string }> };
        const rows = parsed.data?.rows ?? parsed.rows ?? [];
        assert.equal(Number(rows[0]?.cnt), 2, "ready-to-paste MCP spawned from os.tmpdir() must return exact Parquet row count");
      } finally {
        await mcpClient.close();
      }
    } finally {
      await studio.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("R2 hardening: blocks same-source cross-run decisions, preserves upload approvals on re-open, rejects symlinked source on run restore, and detects drift on 0-case tables", async () => {
    const dir = makeTempDir("dc-r2-hardening-");
    const runsDir = path.join(dir, "runs");
    fs.mkdirSync(runsDir, { recursive: true });

    const sharedCsv = path.join(dir, "shared.csv");
    fs.writeFileSync(
      sharedCsv,
      ["批次号,金额", "1.23E+10,100", "1.24E+10,200", "100003,300"].join("\n") + "\n",
      "utf8",
    );
    const cleanCsv = path.join(dir, "clean_zero_cases.csv");
    fs.writeFileSync(
      cleanCsv,
      ["编号,名称,数值", "C1,甲,10", "C2,乙,20", "C3,丙,30"].join("\n") + "\n",
      "utf8",
    );
    const outsideDir = path.join(dir, "outside");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "secret.csv"), "id,val\n1,stolen\n", "utf8");

    const studio = await startStudioServer({ runsDir, host: "127.0.0.1", port: 0 });
    const headers = {
      "X-Studio-Token": studio.sessionToken,
      "Content-Type": "application/json",
      Origin: studio.url,
    };

    try {
      // 1. Same-source cross-run decision isolation: Run 1 and Run 2 share identical sourceSha256 & caseId
      const open1 = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "path", path: sharedCsv }),
      });
      assert.equal(open1.status, 200);
      const st1 = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        sessionId: string;
        runId: string;
        sourceSha256: string;
        cases: Array<{ caseId: string; status: string; caseVersion: string }>;
      };
      assert.ok(st1.sessionId);
      const case1 = st1.cases.find((c) => c.status === "AWAITING_HUMAN");
      assert.ok(case1);

      const open2 = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "path", path: sharedCsv }),
      });
      assert.equal(open2.status, 200);
      const st2 = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        sessionId: string;
        runId: string;
        auditSummary: { entryCount: number };
        cases: Array<{ caseId: string; status: string; caseVersion: string }>;
      };
      assert.notEqual(st2.runId, st1.runId);
      assert.notEqual(st2.sessionId, st1.sessionId);
      const run2AuditBefore = st2.auditSummary.entryCount;

      // Stale decide targeting Run 1's sessionId/runId MUST be rejected with 409 without mutating Run 2 or its audit chain
      const staleCrossRun = await fetch(`${studio.url}/api/cases/${encodeURIComponent(case1.caseId)}/decide`, {
        method: "POST",
        headers: {
          ...headers,
          "X-Studio-Session-Id": st1.sessionId,
          "X-Studio-Run-Id": st1.runId,
        },
        body: JSON.stringify({
          to: "APPROVED",
          sourceSha256: st1.sourceSha256,
          caseVersion: case1.caseVersion,
        }),
      });
      assert.equal(staleCrossRun.status, 409, "stale decision from Run 1 must not mutate same-source Run 2");
      const st2After = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        auditSummary: { entryCount: number };
        cases: Array<{ caseId: string; status: string }>;
      };
      assert.equal(st2After.cases.find((c) => c.caseId === case1.caseId)?.status, "AWAITING_HUMAN");
      assert.equal(st2After.auditSummary.entryCount, run2AuditBefore, "rejected cross-run request must not bleed into Run 2 audit chain");

      // 2. Re-opening an already-initialized upload run MUST preserve approved human cases
      const upRes = await fetch(`${studio.url}/api/sources/upload`, {
        method: "POST",
        headers: {
          "X-Studio-Token": studio.sessionToken,
          "X-Filename": encodeURIComponent("uploaded_once.csv"),
          "Content-Type": "application/octet-stream",
          Origin: studio.url,
        },
        body: fs.readFileSync(sharedCsv),
      });
      assert.equal(upRes.status, 200);
      const upRunId = ((await upRes.json()) as { data: { runId: string } }).data.runId;

      const openUp1 = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "upload", runId: upRunId }),
      });
      assert.equal(openUp1.status, 200);
      const stUp = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        sessionId: string;
        sourceSha256: string;
        cases: Array<{ caseId: string; status: string; caseVersion: string; canApprove?: boolean }>;
      };
      const upCase = stUp.cases.find((c) => c.status === "AWAITING_HUMAN");
      assert.ok(upCase);
      const targetStatus = upCase.canApprove === false ? "QUARANTINED" : "APPROVED";
      const decUp = await fetch(`${studio.url}/api/cases/${encodeURIComponent(upCase.caseId)}/decide`, {
        method: "POST",
        headers: { ...headers, "X-Studio-Session-Id": stUp.sessionId },
        body: JSON.stringify({
          to: targetStatus,
          sourceSha256: stUp.sourceSha256,
          caseVersion: upCase.caseVersion,
        }),
      });
      assert.equal(decUp.status, 200);

      // Re-open the SAME upload runId via mode:"upload" -> MUST restore existing decision status, NOT wipe it!
      const openUpAgain = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "upload", runId: upRunId }),
      });
      assert.equal(openUpAgain.status, 200);
      const stUpAfterReopen = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        cases: Array<{ caseId: string; status: string }>;
      };
      assert.equal(
        stUpAfterReopen.cases.find((c) => c.caseId === upCase.caseId)?.status,
        targetStatus,
        "re-opening an initialized upload run must preserve earlier human decisions",
      );

      // 3. Restoring a historical run via mode:"run" MUST reject symlinked runDir/source escaping runsDir
      const upSourceDir = path.join(runsDir, upRunId, "source");
      fs.rmSync(upSourceDir, { recursive: true, force: true });
      fs.symlinkSync(outsideDir, upSourceDir);
      const restoreSymlinked = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "run", runId: upRunId }),
      });
      assert.equal(
        restoreSymlinked.status,
        400,
        "mode:'run' restore must reject symlinked source directory inside runsDir",
      );

      // 4. Zero-case clean table: modifying source on disk triggers sourceDrift=true and 409 on compile
      const openClean = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "path", path: cleanCsv }),
      });
      assert.equal(openClean.status, 200);
      const stClean = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        sessionId: string;
        runId: string;
        cases: unknown[];
        sourceDrift: boolean;
      };
      assert.equal(stClean.cases.length, 0, "clean fixture should have 0 cases");
      assert.equal(stClean.sourceDrift, false);

      fs.appendFileSync(cleanCsv, "C4,丁,40\n", "utf8");
      const stCleanDrifted = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        sourceDrift: boolean;
      };
      assert.equal(stCleanDrifted.sourceDrift, true, "0-case table must detect source modification drift");
      const casesCleanDrifted = (await (await fetch(`${studio.url}/api/cases`, { headers })).json()) as {
        sourceDrift: boolean;
        cases: unknown[];
      };
      assert.equal(casesCleanDrifted.cases.length, 0);
      assert.equal(casesCleanDrifted.sourceDrift, true, "GET /api/cases must also report sourceDrift=true on 0-case table");
      const compileCleanDrifted = await fetch(`${studio.url}/api/compile`, {
        method: "POST",
        headers: { ...headers, "X-Studio-Session-Id": stClean.sessionId },
        body: "{}",
      });
      assert.equal(compileCleanDrifted.status, 409, "compile on drifted 0-case table must fail closed with 409");
      assert.equal(
        ((await compileCleanDrifted.json()) as { error: { code: string } }).error.code,
        "SOURCE_HASH_DRIFT",
      );

      // Restoring the 0-case run after source modification must ALSO preserve pinned hash and report drift
      const reopenClean = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "run", runId: stClean.runId }),
      });
      assert.equal(reopenClean.status, 200);
      const stCleanRestored = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        sourceDrift: boolean;
      };
      assert.equal(stCleanRestored.sourceDrift, true, "restored 0-case run must still report sourceDrift=true");
    } finally {
      await studio.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("R3 hardening: CLI 0-case drift, strict session/evidence identity, isolated sheet RuleStore, scan-config match, runsDir dir-symlink block, backtest drift 409, and UI sheet rollback", async () => {
    const dir = makeTempDir("dc-r3-hardening-");
    const runsDir = path.join(dir, "runs");
    const outsideDir = path.join(dir, "outside");
    fs.mkdirSync(runsDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const sharedCsv = path.join(dir, "shared_r3.csv");
    fs.writeFileSync(
      sharedCsv,
      ["批次号,金额,备注", "1.23E+10,100,无", "1.24E+10,200,无", "100003,300,正常", "100004,400,暂无"].join("\n") + "\n",
      "utf8",
    );
    const cleanCsv = path.join(dir, "clean_r3.csv");
    fs.writeFileSync(
      cleanCsv,
      ["编号,名称,数值", "C1,甲,10", "C2,乙,20"].join("\n") + "\n",
      "utf8",
    );
    const outsideCsv = path.join(outsideDir, "secret.csv");
    fs.writeFileSync(outsideCsv, "id,val\n1,secret\n", "utf8");

    // Minimal 2-sheet XLSX where BOTH sheets generate cases
    const crc32 = (buf: Buffer): number => {
      let crc = 0xffffffff;
      for (const b of buf) {
        crc ^= b;
        for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
      }
      return (crc ^ 0xffffffff) >>> 0;
    };
    const buildZip = (entries: Array<{ name: string; data: string }>): Buffer => {
      const locals: Buffer[] = [];
      const centrals: Buffer[] = [];
      let offset = 0;
      for (const e of entries) {
        const nameBuf = Buffer.from(e.name, "utf8");
        const rawBuf = Buffer.from(e.data, "utf8");
        const comp = deflateRawSync(rawBuf);
        const crc = crc32(rawBuf);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0x0800, 6);
        local.writeUInt16LE(8, 8);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(comp.length, 18);
        local.writeUInt32LE(rawBuf.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        const cd = Buffer.alloc(46);
        cd.writeUInt32LE(0x02014b50, 0);
        cd.writeUInt16LE(20, 4);
        cd.writeUInt16LE(20, 6);
        cd.writeUInt16LE(0x0800, 8);
        cd.writeUInt16LE(8, 10);
        cd.writeUInt32LE(crc, 16);
        cd.writeUInt32LE(comp.length, 20);
        cd.writeUInt32LE(rawBuf.length, 24);
        cd.writeUInt16LE(nameBuf.length, 28);
        cd.writeUInt32LE(offset, 42);
        locals.push(local, nameBuf, comp);
        centrals.push(cd, nameBuf);
        offset += local.length + nameBuf.length + comp.length;
      }
      const cdBuf = Buffer.concat(centrals);
      const end = Buffer.alloc(22);
      end.writeUInt32LE(0x06054b50, 0);
      end.writeUInt16LE(entries.length, 8);
      end.writeUInt16LE(entries.length, 10);
      end.writeUInt32LE(cdBuf.length, 12);
      end.writeUInt32LE(offset, 16);
      return Buffer.concat([...locals, cdBuf, end]);
    };
    const twoSheetXlsxPath = path.join(dir, "two_sheets.xlsx");
    fs.writeFileSync(
      twoSheetXlsxPath,
      buildZip([
        {
          name: "[Content_Types].xml",
          data: `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>`,
        },
        {
          name: "_rels/.rels",
          data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
        },
        {
          name: "xl/workbook.xml",
          data: `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S1" sheetId="1" r:id="rId1"/><sheet name="S2" sheetId="2" r:id="rId2"/></sheets></workbook>`,
        },
        {
          name: "xl/_rels/workbook.xml.rels",
          data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`,
        },
        {
          name: "xl/worksheets/sheet1.xml",
          data: `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
            <row r="1"><c r="A1" t="inlineStr"><is><t>编号</t></is></c><c r="B1" t="inlineStr"><is><t>金额</t></is></c><c r="C1" t="inlineStr"><is><t>备注</t></is></c></row>
            <row r="2"><c r="A2" t="inlineStr"><is><t>A1</t></is></c><c r="B2" t="inlineStr"><is><t>10.0</t></is></c><c r="C2" t="inlineStr"><is><t>无</t></is></c></row>
            <row r="3"><c r="A3" t="inlineStr"><is><t>A2</t></is></c><c r="B3" t="inlineStr"><is><t>20</t></is></c><c r="C3" t="inlineStr"><is><t>正常</t></is></c></row>
            <row r="4"><c r="A4" t="inlineStr"><is><t>A3</t></is></c><c r="B4" t="inlineStr"><is><t>1.66e12</t></is></c><c r="C4" t="inlineStr"><is><t>无</t></is></c></row>
          </sheetData></worksheet>`,
        },
        {
          name: "xl/worksheets/sheet2.xml",
          data: `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
            <row r="1"><c r="A1" t="inlineStr"><is><t>编号</t></is></c><c r="B1" t="inlineStr"><is><t>数量</t></is></c><c r="C1" t="inlineStr"><is><t>说明</t></is></c></row>
            <row r="2"><c r="A2" t="inlineStr"><is><t>B1</t></is></c><c r="B2" t="inlineStr"><is><t>5.0</t></is></c><c r="C2" t="inlineStr"><is><t>暂无</t></is></c></row>
            <row r="3"><c r="A3" t="inlineStr"><is><t>B2</t></is></c><c r="B3" t="inlineStr"><is><t>1.23e10</t></is></c><c r="C3" t="inlineStr"><is><t>正常</t></is></c></row>
            <row r="4"><c r="A4" t="inlineStr"><is><t>B3</t></is></c><c r="B4" t="inlineStr"><is><t>15</t></is></c><c r="C4" t="inlineStr"><is><t>正常</t></is></c></row>
          </sheetData></worksheet>`,
        },
      ]),
    );

    const studio = await startStudioServer({ runsDir, host: "127.0.0.1", port: 0 });
    const headers = {
      "X-Studio-Token": studio.sessionToken,
      "Content-Type": "application/json",
      Origin: studio.url,
    };

    try {
      // R3 #6: Directory symlink inside runsDir MUST be rejected by BOTH inspect-path AND mode:"path"
      const nestedDir = path.join(runsDir, "nested");
      fs.mkdirSync(nestedDir, { recursive: true });
      fs.symlinkSync(outsideDir, path.join(nestedDir, "escape-dir"));
      const symlinkedPathInsideRuns = path.join(nestedDir, "escape-dir", "secret.csv");
      const inspectSymlinkDir = await fetch(`${studio.url}/api/sources/inspect-path`, {
        method: "POST",
        headers,
        body: JSON.stringify({ path: symlinkedPathInsideRuns }),
      });
      assert.equal(inspectSymlinkDir.status, 400, "inspect-path must reject directory symlink inside runsDir");
      const openSymlinkDir = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "path", path: symlinkedPathInsideRuns }),
      });
      assert.equal(openSymlinkDir.status, 400, "mode:'path' must reject directory symlink inside runsDir");

      // R3 #2 & #3: Cross-session strict identity (anonymous request after switch, conflicting header vs body, stale evidence)
      const open1 = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "path", path: sharedCsv }),
      });
      assert.equal(open1.status, 200);
      const st1 = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        sessionId: string;
        runId: string;
        sourceSha256: string;
        cases: Array<{ caseId: string; status: string; caseVersion: string }>;
      };
      const c1 = st1.cases.find((c) => c.status === "AWAITING_HUMAN");
      assert.ok(c1);

      const open2 = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "path", path: sharedCsv }),
      });
      assert.equal(open2.status, 200);
      const st2 = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        sessionId: string;
        runId: string;
        sourceSha256: string;
        auditSummary: { entryCount: number };
        cases: Array<{ caseId: string; status: string; caseVersion: string }>;
      };
      const auditCountBefore = st2.auditSummary.entryCount;

      // 2a: Anonymous decide (no sessionId/runId) after a session switch MUST be rejected 409
      const anonDecide = await fetch(`${studio.url}/api/cases/${encodeURIComponent(c1.caseId)}/decide`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          to: "APPROVED",
          sourceSha256: st1.sourceSha256,
          caseVersion: c1.caseVersion,
        }),
      });
      assert.equal(anonDecide.status, 409, "anonymous decide after session switch must fail closed with 409");

      // 2b: Conflicting header (old sessionId) vs body (new sessionId) MUST be rejected 409 (body must NOT override header)
      const conflictDecide = await fetch(`${studio.url}/api/cases/${encodeURIComponent(c1.caseId)}/decide`, {
        method: "POST",
        headers: { ...headers, "X-Studio-Session-Id": st1.sessionId },
        body: JSON.stringify({
          sessionId: st2.sessionId,
          to: "APPROVED",
          sourceSha256: st1.sourceSha256,
          caseVersion: c1.caseVersion,
        }),
      });
      assert.equal(conflictDecide.status, 409, "mismatched header sessionId must not be overridden by body.sessionId");

      // 3: Stale GET /api/cases/:id/evidence (old sessionId OR missing sessionId) MUST fail 409 without appending to Run 2's audit chain
      const staleEvidence = await fetch(`${studio.url}/api/cases/nonexistent-case/evidence`, {
        headers: { ...headers, "X-Studio-Session-Id": st1.sessionId },
      });
      assert.equal(staleEvidence.status, 409, "stale evidence request must be rejected with 409");
      const anonEvidence = await fetch(`${studio.url}/api/cases/nonexistent-case/evidence`, { headers });
      assert.equal(anonEvidence.status, 409, "anonymous evidence request after switch must be rejected with 409");

      // R4 #1: Anonymous probe-query & GET/POST export-replay after session switch MUST fail closed with 409
      const anonProbe = await fetch(`${studio.url}/api/probe-query`, {
        method: "POST",
        headers,
        body: JSON.stringify({ sql: "SELECT * FROM clean_verified_view LIMIT 1" }),
      });
      assert.equal(anonProbe.status, 409, "anonymous probe-query after switch must return 409");
      const anonExportGet = await fetch(`${studio.url}/api/export-replay?format=json`, { headers });
      assert.equal(anonExportGet.status, 409, "anonymous GET export-replay after switch must return 409");
      const staleExportPost = await fetch(`${studio.url}/api/export-replay?format=json`, {
        method: "POST",
        headers,
        body: JSON.stringify({ sessionId: st1.sessionId }),
      });
      assert.equal(staleExportPost.status, 409, "POST export-replay with stale body.sessionId must return 409");

      const st2After = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        auditSummary: { entryCount: number };
        cases: Array<{ caseId: string; status: string }>;
      };
      assert.equal(
        st2After.auditSummary.entryCount,
        auditCountBefore,
        "rejected stale/anonymous requests must not write to Run 2's engine_audit.jsonl",
      );
      assert.equal(st2After.cases.find((c) => c.caseId === c1.caseId)?.status, "AWAITING_HUMAN");

      // R3 #4: Sheet switch MUST NOT share Sheet 1's clinic.rules.json / golden_regression.jsonl
      const openXlsxS1 = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "path", path: twoSheetXlsxPath, sheet: "S1" }),
      });
      assert.equal(openXlsxS1.status, 200);
      const s1State = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        sessionId: string;
        runId: string;
        sourceSha256: string;
        cases: Array<{ caseId: string; status: string; caseVersion: string }>;
      };
      const s1Case = s1State.cases.find((c) => c.status === "AWAITING_HUMAN");
      assert.ok(s1Case, "S1 must produce an AWAITING_HUMAN case");
      const distillS1 = await fetch(`${studio.url}/api/rules/distill`, {
        method: "POST",
        headers: { ...headers, "X-Studio-Session-Id": s1State.sessionId },
        body: JSON.stringify({
          caseId: s1Case.caseId,
          reason: "该列不能为0且不能为负",
          rejectFirst: true,
          sourceSha256: s1State.sourceSha256,
          caseVersion: s1Case.caseVersion,
        }),
      });
      assert.equal(distillS1.status, 200);
      const s1RulesPath = path.join(runsDir, s1State.runId, "clinic.rules.json");
      const s1RegPath = path.join(runsDir, s1State.runId, "golden_regression.jsonl");
      assert.ok(fs.existsSync(s1RulesPath));
      const s1RulesBefore = fs.readFileSync(s1RulesPath, "utf8");
      const s1RegBefore = fs.existsSync(s1RegPath) ? fs.readFileSync(s1RegPath, "utf8") : "";

      const swS2 = await fetch(`${studio.url}/api/session/settings`, {
        method: "POST",
        headers: { ...headers, "X-Studio-Session-Id": s1State.sessionId },
        body: JSON.stringify({ sheet: "S2" }),
      });
      assert.equal(swS2.status, 200);
      const s2State = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        sessionId: string;
        runId: string;
        sourceSha256: string;
        cases: Array<{ caseId: string; status: string; caseVersion: string }>;
      };
      assert.notEqual(s2State.runId, s1State.runId);
      const s2Case = s2State.cases.find((c) => c.status === "AWAITING_HUMAN");
      assert.ok(s2Case, "S2 must produce an AWAITING_HUMAN case");
      const distillS2 = await fetch(`${studio.url}/api/rules/distill`, {
        method: "POST",
        headers: { ...headers, "X-Studio-Session-Id": s2State.sessionId },
        body: JSON.stringify({
          caseId: s2Case.caseId,
          reason: "该列不能为0且不能为负",
          rejectFirst: true,
          sourceSha256: s2State.sourceSha256,
          caseVersion: s2Case.caseVersion,
        }),
      });
      assert.equal(distillS2.status, 200);
      assert.equal(
        fs.readFileSync(s1RulesPath, "utf8"),
        s1RulesBefore,
        "distilling rule on Sheet 2 must never mutate Sheet 1's clinic.rules.json",
      );
      assert.equal(
        fs.existsSync(s1RegPath) ? fs.readFileSync(s1RegPath, "utf8") : "",
        s1RegBefore,
        "deciding/distilling on Sheet 2 must never append to Sheet 1's golden_regression.jsonl",
      );
      assert.ok(
        fs.existsSync(path.join(runsDir, s2State.runId, "clinic.rules.json")),
        "Sheet 2 must write its own isolated clinic.rules.json",
      );

      // R3 #5: Re-opening upload run & sheet lookup must match BOTH strategyId AND privacyMode
      const upCfgRes = await fetch(`${studio.url}/api/sources/upload`, {
        method: "POST",
        headers: {
          "X-Studio-Token": studio.sessionToken,
          "X-Filename": encodeURIComponent("cfg_check.csv"),
          "Content-Type": "application/octet-stream",
          Origin: studio.url,
        },
        body: fs.readFileSync(sharedCsv),
      });
      assert.equal(upCfgRes.status, 200);
      const upCfgRunId = ((await upCfgRes.json()) as { data: { runId: string } }).data.runId;
      const openUpCfg = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "upload", runId: upCfgRunId, privacyMode: "redacted", strategy: "non-ai" }),
      });
      assert.equal(openUpCfg.status, 200);
      // Simulate saved report produced by single-agent under redacted mode
      const upCfgReportPath = path.join(runsDir, upCfgRunId, "report.json");
      const upCfgReport = JSON.parse(fs.readFileSync(upCfgReportPath, "utf8")) as Record<string, unknown>;
      upCfgReport.strategyId = "single:mock-model";
      fs.writeFileSync(upCfgReportPath, JSON.stringify(upCfgReport, null, 2), "utf8");

      const reopenDifferentStrategy = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "upload", runId: upCfgRunId, privacyMode: "redacted", strategy: "non-ai" }),
      });
      assert.equal(reopenDifferentStrategy.status, 200);
      const reopenedRunId = ((await reopenDifferentStrategy.json()) as { data: { runId: string } }).data.runId;
      assert.notEqual(
        reopenedRunId,
        upCfgRunId,
        "re-opening upload with non-ai/redacted must not reuse a run whose saved report used single/redacted",
      );

      // Also check findExistingRunForSheet skips mismatched strategyId on sheet switch
      const s2ReportPath = path.join(runsDir, s2State.runId, "report.json");
      const s2Report = JSON.parse(fs.readFileSync(s2ReportPath, "utf8")) as Record<string, unknown>;
      s2Report.strategyId = "single:mock-model";
      fs.writeFileSync(s2ReportPath, JSON.stringify(s2Report, null, 2), "utf8");

      const openBackS1 = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "run", runId: s1State.runId }),
      });
      assert.equal(openBackS1.status, 200);
      const backS1SessionId = ((await openBackS1.json()) as { data: { sessionId: string } }).data.sessionId;
      const swS2Fresh = await fetch(`${studio.url}/api/session/settings`, {
        method: "POST",
        headers: { ...headers, "X-Studio-Session-Id": backS1SessionId },
        body: JSON.stringify({ sheet: "S2" }),
      });
      assert.equal(swS2Fresh.status, 200);
      const swS2FreshRunId = ((await swS2Fresh.json()) as { data: { runId: string } }).data.runId;
      assert.notEqual(
        swS2FreshRunId,
        s2State.runId,
        "sheet switch (non-ai) must not reuse a historical sheet run created by single-agent strategy",
      );

      // R4 #2: Restoring a historical run whose gate_summary.json points to ANOTHER run's rulesPath inside runsDir must stay isolated
      const s2SummaryPath = path.join(runsDir, swS2FreshRunId, "gate_summary.json");
      const s2Summary = JSON.parse(fs.readFileSync(s2SummaryPath, "utf8")) as Record<string, unknown>;
      s2Summary.rulesPath = s1RulesPath;
      fs.writeFileSync(s2SummaryPath, JSON.stringify(s2Summary, null, 2), "utf8");
      const reopenCrossRules = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "run", runId: swS2FreshRunId }),
      });
      assert.equal(reopenCrossRules.status, 200);
      const crossRulesState = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        rules: unknown[];
      };
      assert.equal(
        crossRulesState.rules.length,
        0,
        "restoring a run inside runsDir must ignore a legacy cross-run rulesPath pointing to another run directory",
      );

      // R4 #3: Switching away from a single-agent sheet S1 -> S2 -> back to S1 preserves S1's original single-agent run context
      const s1ReportPath = path.join(runsDir, s1State.runId, "report.json");
      const s1ReportOrig = fs.readFileSync(s1ReportPath, "utf8");
      const s1RepObj = JSON.parse(s1ReportOrig) as Record<string, unknown>;
      s1RepObj.strategyId = "single:mock-model";
      fs.writeFileSync(s1ReportPath, JSON.stringify(s1RepObj, null, 2), "utf8");
      const openSingleS1 = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "run", runId: s1State.runId }),
      });
      assert.equal(openSingleS1.status, 200);
      const singleS1SessionId = ((await openSingleS1.json()) as { data: { sessionId: string } }).data.sessionId;
      const singleToS2 = await fetch(`${studio.url}/api/session/settings`, {
        method: "POST",
        headers: { ...headers, "X-Studio-Session-Id": singleS1SessionId },
        body: JSON.stringify({ sheet: "S2" }),
      });
      assert.equal(singleToS2.status, 200);
      const singleS2SessionId = ((await singleToS2.json()) as { data: { sessionId: string } }).data.sessionId;
      const backToSingleS1 = await fetch(`${studio.url}/api/session/settings`, {
        method: "POST",
        headers: { ...headers, "X-Studio-Session-Id": singleS2SessionId },
        body: JSON.stringify({ sheet: "S1" }),
      });
      assert.equal(backToSingleS1.status, 200);
      const backToSingleS1RunId = ((await backToSingleS1.json()) as { data: { runId: string } }).data.runId;
      assert.equal(
        backToSingleS1RunId,
        s1State.runId,
        "switching S1 (single) -> S2 -> S1 must restore the original S1 run and review context",
      );

      // R4 #4: Re-opening an upload run after the uploaded file bytes changed must NOT reuse the stale run
      const upHashRes = await fetch(`${studio.url}/api/sources/upload`, {
        method: "POST",
        headers: {
          "X-Studio-Token": studio.sessionToken,
          "X-Filename": encodeURIComponent("hash_reopen.csv"),
          "Content-Type": "application/octet-stream",
          Origin: studio.url,
        },
        body: fs.readFileSync(sharedCsv),
      });
      assert.equal(upHashRes.status, 200);
      const upHashRunId = ((await upHashRes.json()) as { data: { runId: string } }).data.runId;
      const openUpHash1 = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "upload", runId: upHashRunId }),
      });
      assert.equal(openUpHash1.status, 200);
      // Modify uploaded copy bytes -> same-config re-open must allocate a fresh run instead of returning stale run
      fs.appendFileSync(path.join(runsDir, upHashRunId, "source", "hash_reopen.csv"), "100005,500,正常\n", "utf8");
      const openUpHash2 = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "upload", runId: upHashRunId }),
      });
      assert.equal(openUpHash2.status, 200);
      const upHashRunId2 = ((await openUpHash2.json()) as { data: { runId: string } }).data.runId;
      assert.notEqual(
        upHashRunId2,
        upHashRunId,
        "upload re-open must check live source hash and allocate a new run if uploaded bytes changed",
      );

      // R3 #7: Source drift MUST block POST /api/rules/:id/backtest with 409 and keep rule in `draft`
      const driftRuleCsv = path.join(dir, "drift_rule.csv");
      fs.writeFileSync(
        driftRuleCsv,
        ["编号,金额,备注", "D1,10.0,无", "D2,20,正常", "D3,1.66e12,无"].join("\n") + "\n",
        "utf8",
      );
      const openDriftRule = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "path", path: driftRuleCsv }),
      });
      assert.equal(openDriftRule.status, 200);
      const driftRuleState = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        sessionId: string;
        sourceSha256: string;
        cases: Array<{ caseId: string; status: string; caseVersion: string }>;
      };
      const driftRuleCase = driftRuleState.cases.find((c) => c.status === "AWAITING_HUMAN");
      assert.ok(driftRuleCase);
      const draftRes = await fetch(`${studio.url}/api/rules/distill`, {
        method: "POST",
        headers: { ...headers, "X-Studio-Session-Id": driftRuleState.sessionId },
        body: JSON.stringify({
          caseId: driftRuleCase.caseId,
          reason: "该列不能为0且不能为负",
          rejectFirst: true,
          autoBacktest: false,
          sourceSha256: driftRuleState.sourceSha256,
          caseVersion: driftRuleCase.caseVersion,
        }),
      });
      assert.equal(draftRes.status, 200);
      const draftRuleId = ((await draftRes.json()) as { data: { ruleId: string; rule: { stage: string } } }).data
        .ruleId;

      // Modify source CSV on disk -> backtest MUST reject 409 SOURCE_HASH_DRIFT and keep stage === "draft"
      fs.appendFileSync(driftRuleCsv, "D4,新增\n", "utf8");
      const btDrifted = await fetch(`${studio.url}/api/rules/${encodeURIComponent(draftRuleId)}/backtest`, {
        method: "POST",
        headers: { ...headers, "X-Studio-Session-Id": driftRuleState.sessionId },
        body: "{}",
      });
      assert.equal(btDrifted.status, 409, "backtest on drifted source must fail closed with 409");
      assert.equal(
        ((await btDrifted.json()) as { error: { code: string } }).error.code,
        "SOURCE_HASH_DRIFT",
      );
      const rulesAfterDriftBt = (await (await fetch(`${studio.url}/api/rules`, { headers })).json()) as {
        rules: Array<{ id: string; stage: string }>;
      };
      assert.equal(
        rulesAfterDriftBt.rules.find((r) => r.id === draftRuleId)?.stage,
        "draft",
        "drifted backtest must not transition rule from draft to backtested",
      );

      // R3 #1 & #9: CLI `studio --run` restoring a 0-case run after source file modification detects drift on /api/state, /api/cases, and blocks /api/compile (409)
      const openCleanCli = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "path", path: cleanCsv }),
      });
      assert.equal(openCleanCli.status, 200);
      const cleanRunId = ((await openCleanCli.json()) as { data: { runId: string } }).data.runId;
      const cleanRunDir = path.join(runsDir, cleanRunId);
      // Modify 0-case CSV BEFORE starting CLI `studio --run`
      fs.appendFileSync(cleanCsv, "C3,丙,30\n", "utf8");

      const cliChild = spawn(
        process.execPath,
        ["--no-warnings", "--import", "tsx/esm", "src/cli.ts", "studio", "--run", cleanRunDir, "--port", "0"],
        { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
      );
      try {
        const cliUrl = await new Promise<string>((resolve, reject) => {
          let stdoutBuf = "";
          let stderrBuf = "";
          const timer = setTimeout(() => {
            reject(new Error(`CLI studio --run timed out. stdout=${stdoutBuf} stderr=${stderrBuf}`));
          }, 15_000);
          cliChild.stdout.on("data", (chunk: Buffer) => {
            stdoutBuf += chunk.toString("utf8");
            const m = stdoutBuf.match(/listening on (http:\/\/[^\s)]+)/);
            if (m) {
              clearTimeout(timer);
              resolve(m[1]);
            }
          });
          cliChild.stderr.on("data", (chunk: Buffer) => {
            stderrBuf += chunk.toString("utf8");
          });
          cliChild.on("exit", (code) => {
            clearTimeout(timer);
            reject(new Error(`CLI studio --run exited early (${code}). stderr=${stderrBuf}`));
          });
        });

        const cliHome = await (await fetch(`${cliUrl}/`)).text();
        const cfgMatch = cliHome.match(/id="dataclinic-studio-config"[^>]*>([\s\S]*?)<\/script>/);
        assert.ok(cfgMatch, "CLI studio HTML must embed session config");
        const cliToken = (JSON.parse(cfgMatch[1]) as { sessionToken: string }).sessionToken;
        const cliHeaders = {
          "Content-Type": "application/json",
          "X-Studio-Token": cliToken,
        };
        const cliState = (await (await fetch(`${cliUrl}/api/state`, { headers: cliHeaders })).json()) as {
          sourceDrift: boolean;
          cases: unknown[];
        };
        assert.equal(cliState.cases.length, 0);
        assert.equal(cliState.sourceDrift, true, "CLI studio --run must detect sourceDrift on modified 0-case run");

        const cliCases = (await (await fetch(`${cliUrl}/api/cases`, { headers: cliHeaders })).json()) as {
          sourceDrift: boolean;
          cases: unknown[];
        };
        assert.equal(cliCases.cases.length, 0);
        assert.equal(cliCases.sourceDrift, true, "CLI studio --run /api/cases must report sourceDrift=true");

        const cliCompile = await fetch(`${cliUrl}/api/compile`, {
          method: "POST",
          headers: cliHeaders,
          body: "{}",
        });
        assert.equal(cliCompile.status, 409, "CLI studio --run must refuse compile on drifted 0-case run");
        assert.equal(
          ((await cliCompile.json()) as { error: { code: string } }).error.code,
          "SOURCE_HASH_DRIFT",
        );
      } finally {
        cliChild.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 2000);
          cliChild.once("exit", () => {
            clearTimeout(t);
            resolve();
          });
        });
      }

      // R3 #8: UI switchActiveSheet rolls back <select> value on both error response and network throw
      const html = renderStudioHtml({ sessionToken: "tok" });
      const swFnMatch = html.match(/async function switchActiveSheet\([\s\S]*?\n  \}/);
      assert.ok(swFnMatch, "switchActiveSheet must exist in Studio script");
      const mockSel = { value: "S2", disabled: false };
      let mockBehavior: "error-body" | "throw" = "error-body";
      const sandbox: Record<string, unknown> = {
        state: { sheetName: "S1" },
        activeDraft: null,
        selectedCaseId: null,
        document: { getElementById: (id: string) => (id === "active-sheet-select" ? mockSel : null) },
        showToast: () => {},
        loadState: async () => {},
        apiJson: async () => {
          if (mockBehavior === "throw") throw new Error("network down");
          return { status: 409, body: { ok: false, error: { message: "SOURCE_HASH_DRIFT" } } };
        },
      };
      vm.runInNewContext(`${swFnMatch[0]}\nthis.switchActiveSheet = switchActiveSheet;`, sandbox);
      const switchActiveSheet = sandbox.switchActiveSheet as (name: string) => Promise<void>;

      await switchActiveSheet("S2");
      assert.equal(mockSel.value, "S1", "switchActiveSheet must roll back dropdown on server error");
      assert.equal(mockSel.disabled, false);

      mockSel.value = "S2";
      mockBehavior = "throw";
      await switchActiveSheet("S2");
      assert.equal(mockSel.value, "S1", "switchActiveSheet must roll back dropdown on request throw");
      assert.equal(mockSel.disabled, false);
    } finally {
      await studio.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Dogfooding fixes: atomic rejectFirst distill, zero-sentinel unquoted exclusion (N->0 backtest + contradiction), includeCanary state/compile clarity, and sheetName in /api/runs", async () => {
    const dir = makeTempDir("dc-dogfood-fixes-");
    const runsDir = path.join(dir, "runs");
    fs.mkdirSync(runsDir, { recursive: true });

    // Table with real decimals + 4 zero rows -> triggers nonai-zero-sentinel-出境人数
    const zeroCsv = path.join(dir, "tourism_zero.csv");
    fs.writeFileSync(
      zeroCsv,
      [
        "月份,出境人数",
        "2026-01,12.5",
        "2026-02,18.4",
        "2026-03,0",
        "2026-04,0",
        "2026-05,21.7",
        "2026-06,0",
        "2026-07,15.3",
        "2026-08,0",
        "2026-09,29.1",
        "2026-10,33.6",
      ].join("\n") + "\n",
      "utf8",
    );

    // 2-sheet XLSX to verify GET /api/runs exposes distinct sheetName & sourceFormat
    const crc32 = (buf: Buffer): number => {
      let crc = 0xffffffff;
      for (const b of buf) {
        crc ^= b;
        for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
      }
      return (crc ^ 0xffffffff) >>> 0;
    };
    const buildZip = (entries: Array<{ name: string; data: string }>): Buffer => {
      const locals: Buffer[] = [];
      const centrals: Buffer[] = [];
      let offset = 0;
      for (const e of entries) {
        const nameBuf = Buffer.from(e.name, "utf8");
        const rawBuf = Buffer.from(e.data, "utf8");
        const comp = deflateRawSync(rawBuf);
        const crc = crc32(rawBuf);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0x0800, 6);
        local.writeUInt16LE(8, 8);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(comp.length, 18);
        local.writeUInt32LE(rawBuf.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        const cd = Buffer.alloc(46);
        cd.writeUInt32LE(0x02014b50, 0);
        cd.writeUInt16LE(20, 4);
        cd.writeUInt16LE(20, 6);
        cd.writeUInt16LE(0x0800, 8);
        cd.writeUInt16LE(8, 10);
        cd.writeUInt32LE(crc, 16);
        cd.writeUInt32LE(comp.length, 20);
        cd.writeUInt32LE(rawBuf.length, 24);
        cd.writeUInt16LE(nameBuf.length, 28);
        cd.writeUInt32LE(offset, 42);
        locals.push(local, nameBuf, comp);
        centrals.push(cd, nameBuf);
        offset += local.length + nameBuf.length + comp.length;
      }
      const cdBuf = Buffer.concat(centrals);
      const end = Buffer.alloc(22);
      end.writeUInt32LE(0x06054b50, 0);
      end.writeUInt16LE(entries.length, 8);
      end.writeUInt16LE(entries.length, 10);
      end.writeUInt32LE(cdBuf.length, 12);
      end.writeUInt32LE(offset, 16);
      return Buffer.concat([...locals, cdBuf, end]);
    };
    const wbPath = path.join(dir, "multi_recent.xlsx");
    fs.writeFileSync(
      wbPath,
      buildZip([
        {
          name: "[Content_Types].xml",
          data: `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>`,
        },
        {
          name: "_rels/.rels",
          data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
        },
        {
          name: "xl/workbook.xml",
          data: `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="旅游指标" sheetId="1" r:id="rId1"/><sheet name="企业趋势" sheetId="2" r:id="rId2"/></sheets></workbook>`,
        },
        {
          name: "xl/_rels/workbook.xml.rels",
          data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`,
        },
        {
          name: "xl/worksheets/sheet1.xml",
          data: `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
            <row r="1"><c r="A1" t="inlineStr"><is><t>月份</t></is></c><c r="B1" t="inlineStr"><is><t>数值</t></is></c></row>
            <row r="2"><c r="A2" t="inlineStr"><is><t>2026-01</t></is></c><c r="B2"><v>10</v></c></row>
          </sheetData></worksheet>`,
        },
        {
          name: "xl/worksheets/sheet2.xml",
          data: `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
            <row r="1"><c r="A1" t="inlineStr"><is><t>月份</t></is></c><c r="B1" t="inlineStr"><is><t>户数</t></is></c></row>
            <row r="2"><c r="A2" t="inlineStr"><is><t>2026-01</t></is></c><c r="B2"><v>50</v></c></row>
          </sheetData></worksheet>`,
        },
      ]),
    );

    const studio = await startStudioServer({ runsDir, host: "127.0.0.1", port: 0 });
    const headers = {
      "X-Studio-Token": studio.sessionToken,
      "Content-Type": "application/json",
      Origin: studio.url,
    };

    try {
      const openRes = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "path", path: zeroCsv }),
      });
      assert.equal(openRes.status, 200);
      const st = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        sessionId: string;
        runId: string;
        includeCanary: boolean;
        sourceSha256: string;
        cases: Array<{ caseId: string; findingId?: string; status: string; caseVersion: string }>;
      };
      assert.equal(st.includeCanary, false, "GET /api/state must expose includeCanary=false by default");
      const zeroCase = st.cases.find((c) => c.findingId === "nonai-zero-sentinel-出境人数");
      assert.ok(zeroCase && zeroCase.status === "AWAITING_HUMAN", "expected AWAITING_HUMAN zero-sentinel case");

      // 1. Atomic rejectFirst: invalid/unparseable rationale returns 400 and MUST NOT mutate case to REJECTED!
      const badDistill = await fetch(`${studio.url}/api/rules/distill`, {
        method: "POST",
        headers: { ...headers, "X-Studio-Session-Id": st.sessionId },
        body: JSON.stringify({
          caseId: zeroCase.caseId,
          reason: "这个看着有点怪",
          rejectFirst: true,
          sourceSha256: st.sourceSha256,
          caseVersion: zeroCase.caseVersion,
        }),
      });
      assert.equal(badDistill.status, 400);
      const stAfterBad = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        cases: Array<{ caseId: string; status: string; caseVersion: string }>;
      };
      const sameCaseAfterBad = stAfterBad.cases.find((c) => c.caseId === zeroCase.caseId);
      assert.equal(
        sameCaseAfterBad?.status,
        "AWAITING_HUMAN",
        "failed rejectFirst distill must NOT half-commit the case to REJECTED",
      );
      assert.equal(sameCaseAfterBad?.caseVersion, zeroCase.caseVersion);
      const regPath = path.join(runsDir, st.runId, "golden_regression.jsonl");
      assert.equal(fs.existsSync(regPath), false, "failed rejectFirst distill must not append regression entry");

      // 2. Unquoted Chinese rationale for zero-sentinel ("零值代表当月无出境记录，属于真实业务值，保留") distills cleanly AND eliminates 4 -> 0 false positives!
      const goodDistill = await fetch(`${studio.url}/api/rules/distill`, {
        method: "POST",
        headers: { ...headers, "X-Studio-Session-Id": st.sessionId },
        body: JSON.stringify({
          caseId: zeroCase.caseId,
          reason: "零值代表当月无出境记录，属于真实业务值，保留",
          rejectFirst: true,
          sourceSha256: st.sourceSha256,
          caseVersion: zeroCase.caseVersion,
        }),
      });
      assert.equal(goodDistill.status, 200);
      const goodBody = (await goodDistill.json()) as {
        data: {
          ruleId: string;
          caseVersion: string;
          rule: { type: string; column: string; excludeTokens?: string[]; stage: string };
          backtest: {
            currentTableImpact: {
              beforeAffectedRows: number;
              afterAffectedRows: number;
              eliminatedFalsePositiveRows: number;
              removedFindingIds: string[];
            };
            summary: { contradictions: number };
          };
        };
      };
      assert.equal(goodBody.data.rule.type, "sentinel_override");
      assert.equal(goodBody.data.rule.column, "出境人数");
      assert.deepEqual(goodBody.data.rule.excludeTokens, ["0"]);
      assert.equal(goodBody.data.backtest.currentTableImpact.beforeAffectedRows, 4);
      assert.equal(goodBody.data.backtest.currentTableImpact.afterAffectedRows, 0);
      assert.equal(goodBody.data.backtest.currentTableImpact.eliminatedFalsePositiveRows, 4);
      assert.ok(
        goodBody.data.backtest.currentTableImpact.removedFindingIds.includes("nonai-zero-sentinel-出境人数"),
        "sentinel_override excludeTokens:['0'] must suppress nonai-zero-sentinel in probes & backtest",
      );
      assert.equal(goodBody.data.backtest.summary.contradictions, 0);

      // 3. Commit canary -> promote enforced -> recompile -> gate_summary / DuckDB anchors non-empty rules_sha256
      const commitCanary = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(goodBody.data.ruleId)}/commit`,
        {
          method: "POST",
          headers: { ...headers, "X-Studio-Session-Id": st.sessionId },
          body: JSON.stringify({
            caseId: zeroCase.caseId,
            sourceSha256: st.sourceSha256,
            caseVersion: goodBody.data.caseVersion,
            stage: "canary",
          }),
        },
      );
      assert.equal(commitCanary.status, 200);
      const stAfterCanary = (await (await fetch(`${studio.url}/api/state`, { headers })).json()) as {
        cases: Array<{ caseId: string; caseVersion: string }>;
        rules: Array<{ id: string; stage: string }>;
      };
      const archivedCaseVer = stAfterCanary.cases.find((c) => c.caseId === zeroCase.caseId)!.caseVersion;
      const promoteEnforced = await fetch(
        `${studio.url}/api/rules/${encodeURIComponent(goodBody.data.ruleId)}/commit`,
        {
          method: "POST",
          headers: { ...headers, "X-Studio-Session-Id": st.sessionId },
          body: JSON.stringify({
            caseId: zeroCase.caseId,
            sourceSha256: st.sourceSha256,
            caseVersion: archivedCaseVer,
            stage: "enforced",
            confirmCapability: true,
          }),
        },
      );
      assert.equal(promoteEnforced.status, 200);

      const compileAfterEnforce = await fetch(`${studio.url}/api/compile`, {
        method: "POST",
        headers: { ...headers, "X-Studio-Session-Id": st.sessionId },
        body: "{}",
      });
      assert.equal(compileAfterEnforce.status, 200);
      const summaryAfter = JSON.parse(
        fs.readFileSync(path.join(runsDir, st.runId, "gate_summary.json"), "utf8"),
      ) as { meta: { rules_sha256: string } };
      const emptyRulesHash = createHash("sha256").update("[]").digest("hex");
      assert.notEqual(
        summaryAfter.meta.rules_sha256,
        emptyRulesHash,
        "enforced sentinel_override rule must be anchored in compiled gate rules_sha256",
      );

      // 4. Open both sheets of 2-sheet XLSX -> GET /api/runs must include sheetName & sourceFormat for each run
      const openWb1 = await fetch(`${studio.url}/api/session/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "path", path: wbPath, sheet: "旅游指标" }),
      });
      assert.equal(openWb1.status, 200);
      const wb1Data = ((await openWb1.json()) as { data: { sessionId: string; runId: string } }).data;
      const swWb2 = await fetch(`${studio.url}/api/session/settings`, {
        method: "POST",
        headers: { ...headers, "X-Studio-Session-Id": wb1Data.sessionId },
        body: JSON.stringify({ sheet: "企业趋势" }),
      });
      assert.equal(swWb2.status, 200);
      const wb2RunId = ((await swWb2.json()) as { data: { runId: string } }).data.runId;

      const runsResp = (await (await fetch(`${studio.url}/api/runs`, { headers })).json()) as {
        ok: boolean;
        data: { runs: Array<{ runId: string; sourceFile: string; sourceFormat: string | null; sheetName: string | null }> };
      };
      assert.equal(runsResp.ok, true);
      const r1 = runsResp.data.runs.find((r) => r.runId === wb1Data.runId);
      const r2 = runsResp.data.runs.find((r) => r.runId === wb2RunId);
      assert.equal(r1?.sheetName, "旅游指标");
      assert.equal(r1?.sourceFormat, "xlsx");
      assert.equal(r2?.sheetName, "企业趋势");
      assert.equal(r2?.sourceFormat, "xlsx");
    } finally {
      await studio.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
