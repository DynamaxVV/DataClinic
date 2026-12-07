import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ContractError } from "../src/contracts/index.js";
import type { AgentScanOptions } from "../src/inspect/agent-scan.js";
import {
  startStudioServer,
  type StudioServerHandle,
  type StudioServerOptions,
} from "../src/surfaces/studio/index.js";

type Runner = NonNullable<AgentScanOptions["agentRunner"]>;
type ScanNotice = {
  aiStatus: string;
  location: string;
  sourceFile?: string;
  column?: string;
  detectionKinds: string[];
};
type GroupTable = { runId: string; fileName: string; scanFallback?: ScanNotice; privacyExclusions: Array<{ column: string; sourceFile: string }> };
type State = { runId: string; scanFallback: ScanNotice | null; privacyExclusions: Array<{ column: string; sourceFile: string }>; tableGroup: { tables: GroupTable[] } | null };

const runnerResult = (model: string) => ({
  finalText: "done",
  turnsUsed: 1,
  metrics: { model, llmCalls: 1, inputTokens: 0, outputTokens: 0, costUsd: 0, toolCalls: 0, wallTimeMs: 0 },
});

function start(runsDir: string, agentRunner: Runner, nerBackend?: StudioServerOptions["nerBackend"]) {
  return startStudioServer({
    runsDir, agentRunner, nerBackend, disableAutoNer: true,
    llmEndpoint: "http://127.0.0.1:11434/v1", llmApiKey: "test-only", modelId: "deepseek-chat",
  });
}

async function post(studio: StudioServerHandle, url: string, body: unknown) {
  const response = await fetch(studio.url + url, {
    method: "POST",
    headers: { "X-Studio-Token": studio.sessionToken, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}

async function state(studio: StudioServerHandle): Promise<State> {
  return await fetch(studio.url + "/api/state", { headers: { "X-Studio-Token": studio.sessionToken } }).then((r) => r.json()) as State;
}

for (const blockedIndex of [0, 1]) {
  test(`multi-table scan continues when table ${blockedIndex + 1} encounters a privacy block and restores its notice`, { timeout: 60000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-privacy-group-"));
    const runsDir = path.join(dir, "runs");
    const sources = [path.join(dir, "first.csv"), path.join(dir, "second.csv")];
    const content = ["id,金额\nA,10\nB,20\n", "id,金额\nA,30\nB,40\n"];
    sources.forEach((file, index) => fs.writeFileSync(file, content[index]));
    let calls = 0;
    let studio: StudioServerHandle | undefined;
    const runner: Runner = async (opts) => {
      const index = calls++;
      if (index === blockedIndex) {
        throw new ContractError("OUTBOUND_BLOCKED", "Outbound privacy checks could not safely isolate a reference column for AI diagnosis", {
          category: "outbound_privacy", phase: "agent_prompt", location: "reference_top_values",
          tableRole: "reference", tableAlias: "ref_1", sourceFile: path.basename(sources[1 - index]),
          column: "备注", detectionKinds: ["NAME"],
        });
      }
      return runnerResult(opts.modelId);
    };
    try {
      studio = await start(runsDir, runner);
      const result = await post(studio, "/api/session/open", { mode: "path", paths: sources, privacyMode: "redacted", strategy: "single" });
      assert.equal(result.body.ok, true, JSON.stringify(result.body));
      assert.equal(calls, 2, "the next table still reaches its own diagnostic");
      const initial = await state(studio);
      const tables = initial.tableGroup?.tables;
      assert.ok(tables);
      assert.equal(tables.length, 2);
      assert.equal(tables[blockedIndex].scanFallback?.aiStatus, "skipped");
      assert.equal(tables[blockedIndex].scanFallback?.sourceFile, path.basename(sources[1 - blockedIndex]));
      assert.equal(tables[1 - blockedIndex].scanFallback, undefined);
      const report = JSON.parse(fs.readFileSync(path.join(runsDir, tables[blockedIndex].runId, "report.json"), "utf8"));
      assert.equal(report.strategyId, "non-ai");
      assert.equal(report.requestedStrategy, "single");
      assert.equal(report.scanFallback.aiStatus, "skipped");
      assert.match(fs.readFileSync(path.join(runsDir, tables[blockedIndex].runId, "report.md"), "utf8"), /AI 诊断已跳过/);
      const progress = await fetch(studio.url + "/api/progress", { headers: { "X-Studio-Token": studio.sessionToken } }).then((r) => r.json()) as any;
      assert.equal(progress.data.status, "done");
      assert.ok(progress.data.logs.some((line: { message: string }) => line.message.includes(path.basename(sources[blockedIndex])) && line.message.includes("AI 已跳过")));
      const selected = await post(studio, "/api/session/switch-table", { runId: tables[blockedIndex].runId });
      assert.equal(selected.body.ok, true);
      assert.equal((await state(studio)).scanFallback?.aiStatus, "skipped");
      await studio.close();
      studio = await start(runsDir, async (opts) => runnerResult(opts.modelId));
      const restored = await post(studio, "/api/session/open", { mode: "run", runId: tables[0].runId });
      assert.equal(restored.body.ok, true, JSON.stringify(restored.body));
      const afterRestore = await state(studio);
      assert.equal(afterRestore.tableGroup?.tables[blockedIndex].scanFallback?.aiStatus, "skipped");
      sources.forEach((file, index) => assert.equal(fs.readFileSync(file, "utf8"), content[index]));
    } finally {
      await studio?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("only identified privacy checks fall back, with no invented field for an outbound payload", { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-privacy-classify-"));
  const source = path.join(dir, "source.csv");
  fs.writeFileSync(source, "id,amount\nA,10\nB,20\n");
  const scenarios = [
    { location: "outbound_payload", message: "Outbound privacy checks failed", detail: { payloadSha256: "a".repeat(64) }, fallback: true },
    { location: "reference_privacy_detector", message: "Reference privacy detection failed; AI diagnosis cannot proceed safely", detail: { tableRole: "reference", tableAlias: "ref_1", sourceFile: "reference.csv", column: "描述" }, fallback: true },
    { location: "column_top_values", message: "Outbound privacy checks failed: residual PII detected in column '备注' topValues", detail: { tableRole: "primary", column: "备注", detectionKinds: ["NAME"] }, fallback: true },
    { location: "column_top_values", message: "invalid model configuration", detail: { detectionKinds: ["NAME"] }, fallback: false },
    { location: "other", message: "Outbound privacy checks failed: residual PII detected", detail: { detectionKinds: ["NAME"] }, fallback: false },
  ];
  try {
    for (const [index, scenario] of scenarios.entries()) {
      const runsDir = path.join(dir, `runs-${index}`);
      const studio = await start(runsDir, async () => {
        throw new ContractError("OUTBOUND_BLOCKED", scenario.message, {
          category: "outbound_privacy", phase: "agent_prompt", location: scenario.location, ...scenario.detail,
        });
      });
      try {
        const result = await post(studio, "/api/session/open", { mode: "path", path: source, privacyMode: "redacted", strategy: "single" });
        assert.equal(result.body.ok, scenario.fallback, JSON.stringify(result.body));
        if (scenario.fallback) {
          const current = await state(studio);
          assert.equal(current.scanFallback?.location, scenario.location);
          if (scenario.location === "outbound_payload") {
            assert.equal(current.scanFallback?.column, undefined);
            assert.deepEqual(current.scanFallback?.detectionKinds, []);
          }
          if (scenario.location === "reference_privacy_detector") {
            const md = fs.readFileSync(path.join(runsDir, current.runId, "report.md"), "utf8");
            assert.match(md, /隐私检测未完成/);
            assert.doesNotMatch(md, /残余/);
          }
        } else {
          assert.equal(result.body.error.code, "OUTBOUND_BLOCKED");
        }
      } finally {
        await studio.close();
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("reference field exclusions reach Studio state and history without exposing values to the model", { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-privacy-exclusion-"));
  const runsDir = path.join(dir, "runs");
  const primary = path.join(dir, "primary.csv");
  const reference = path.join(dir, "reference.csv");
  const parts = ["青松路18号", "翠竹路12号", "白杨路23号", "银杏路36号"];
  fs.writeFileSync(primary, "id,项目说明\nA,主表普通说明\nB,其他说明\n");
  fs.writeFileSync(reference, `id,项目说明\nA,${parts.join("")}\nB,普通说明\n`);
  let calls = 0;
  let studio: StudioServerHandle | undefined;
  const nerBackend = { async infer(text: string) {
    for (const part of parts) {
      const index = text.indexOf(part);
      if (index >= 0) return [{ kind: "ADDRESS" as const, start: index, end: index + part.length, confidence: 0.99 }];
    }
    return [];
  } };
  try {
    studio = await start(runsDir, async (opts) => {
      calls += 1;
      for (const value of ["主表普通说明", ...parts]) assert.ok(!opts.userPrompt.includes(value));
      const query = opts.tools.find((tool) => tool.name === "query_sql")!;
      await assert.rejects(() => query.execute("q", { sql: 'SELECT "项目说明" FROM ref_1' }), /Redaction guard/);
      return runnerResult(opts.modelId);
    }, nerBackend);
    const opened = await post(studio, "/api/session/open", { mode: "path", path: primary, referencePaths: [reference], privacyMode: "redacted", strategy: "single" });
    assert.equal(opened.body.ok, true, JSON.stringify(opened.body));
    assert.equal(calls, 1);
    const current = await state(studio);
    assert.equal(current.scanFallback, null);
    assert.deepEqual(current.privacyExclusions, [{ tableAlias: "ref_1", sourceFile: "reference.csv", column: "项目说明", detectionKinds: ["ADDRESS"] }]);
    const report = JSON.parse(fs.readFileSync(path.join(runsDir, current.runId, "report.json"), "utf8"));
    assert.match(report.strategyId, /^single:/);
    assert.deepEqual(report.privacyExclusions, current.privacyExclusions);
    for (const part of parts) assert.ok(!JSON.stringify(report.privacyExclusions).includes(part));
    assert.match(fs.readFileSync(path.join(runsDir, current.runId, "report.md"), "utf8"), /同名字段也会保守屏蔽/);
    await studio.close();
    studio = await start(runsDir, async (opts) => runnerResult(opts.modelId), nerBackend);
    assert.equal((await post(studio, "/api/session/open", { mode: "run", runId: current.runId })).body.ok, true);
    assert.deepEqual((await state(studio)).privacyExclusions, current.privacyExclusions);
  } finally {
    await studio?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
