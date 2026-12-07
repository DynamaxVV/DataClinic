import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Type } from "typebox";
import { runAgentScan } from "../src/inspect/agent-scan.js";
import type { LocalNerBackend } from "../src/privacy/index.js";
import { createWorkspace } from "../src/workspace.js";

const addressParts = ["青松路18号", "翠竹路12号", "白杨路23号", "银杏路36号"];

function addressNer(parts: string[]): LocalNerBackend {
  return {
    async infer(text) {
      for (const part of parts) {
        const start = text.indexOf(part);
        if (start >= 0) {
          return [{ kind: "ADDRESS", start, end: start + part.length, confidence: 0.99 }];
        }
      }
      return [];
    },
  };
}

function runnerResult(model: string) {
  return {
    finalText: "done",
    turnsUsed: 1,
    metrics: { model, llmCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, toolCalls: 0, wallTimeMs: 0 },
  };
}

test("reference free text uses NER before the residual check", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-ref-ner-"));
  const primary = path.join(dir, "primary.csv");
  const ref = path.join(dir, "ref.csv");
  fs.writeFileSync(primary, "id,金额\nA,10\nB,20\n");
  fs.writeFileSync(ref, `id,项目说明\nA,工程地点${addressParts[0]}\nB,普通工程说明\n`);
  const ws = await createWorkspace({ sourcePath: primary, cacheDir: path.join(dir, "cache"), preferredPk: "id" });
  try {
    await ws.mountReferenceTable("ref_1", ref);
    let ran = false;
    const result = await runAgentScan(
      { ws, tools: [], pluginTools: [], budget: { maxTurnsPerAgent: 1 } },
      {
        modelId: "deepseek-chat",
        endpoint: "http://127.0.0.1:11434/v1",
        nerBackend: addressNer([addressParts[0]]),
        agentRunner: async (options) => {
          ran = true;
          assert.ok(!options.userPrompt.includes(addressParts[0]));
          assert.match(options.userPrompt, /\[REDACTED\]/);
          return runnerResult(options.modelId);
        },
      },
    );
    assert.equal(ran, true);
    assert.equal(result.outboundAudit.allowed, true);
    assert.deepEqual(result.privacyExclusions, []);
  } finally {
    await ws.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("unresolved reference sample hides the column in every table and later agent queries", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-ref-exclusion-"));
  const primary = path.join(dir, "primary.csv");
  const ref1 = path.join(dir, "ref1.csv");
  const ref2 = path.join(dir, "ref2.csv");
  const primaryValue = "主表普通说明";
  const priorRefValue = "参照表普通说明";
  const unresolvedValue = addressParts.join("");
  fs.writeFileSync(primary, `id,项目说明\nA,${primaryValue}\nB,其他说明\n`);
  fs.writeFileSync(ref1, `id,项目说明\nA,${priorRefValue}\n`);
  fs.writeFileSync(ref2, `id,项目说明\nB,${unresolvedValue}\n`);
  const ws = await createWorkspace({ sourcePath: primary, cacheDir: path.join(dir, "cache"), preferredPk: "id" });
  try {
    await ws.mountReferenceTable("ref_1", ref1);
    await ws.mountReferenceTable("ref_2", ref2);
    const result = await runAgentScan(
      { ws, tools: [], pluginTools: [], budget: { maxTurnsPerAgent: 1 } },
      {
        modelId: "deepseek-chat",
        endpoint: "http://127.0.0.1:11434/v1",
        nerBackend: addressNer(addressParts),
        agentRunner: async (options) => {
          for (const secret of [primaryValue, priorRefValue, ...addressParts]) {
            assert.ok(!options.userPrompt.includes(secret), `unexpected column value in prompt: ${secret}`);
          }
          const query = options.tools.find((tool) => tool.name === "query_sql")!;
          for (const sql of [
            'SELECT "项目说明" FROM ref_2',
            'SELECT "项目说明" AS note FROM ref_2',
            'SELECT SUBSTR("项目说明", 1, 2) AS note FROM ref_2',
            'WITH r AS (SELECT "项目说明" AS note FROM ref_2) SELECT note FROM r',
          ]) {
            await assert.rejects(() => query.execute("q", { sql }), /Redaction guard/);
          }
          const wildcard = await query.execute("q-star", { sql: "SELECT * FROM ref_2" });
          const output = JSON.stringify(wildcard);
          for (const part of addressParts) assert.ok(!output.includes(part));
          assert.match(output, /\[REDACTED\]/);
          const safe = await query.execute("q-safe", { sql: "SELECT id FROM ref_2" });
          assert.match(JSON.stringify(safe), /"B"/);
          return runnerResult(options.modelId);
        },
      },
    );
    assert.deepEqual(result.privacyExclusions, [{
      tableAlias: "ref_2", sourceFile: "ref2.csv", column: "项目说明", detectionKinds: ["ADDRESS"],
    }]);
    assert.ok(result.outboundAudit.redactedColumns.includes("项目说明"));
    assert.ok(!JSON.stringify(result.outboundAudit.sanitizedPayload).includes(unresolvedValue));

    let deniedRunnerCalled = false;
    await assert.rejects(
      () => runAgentScan(
        { ws, tools: [], pluginTools: [], budget: { maxTurnsPerAgent: 1 } },
        {
          modelId: "deepseek-chat", endpoint: "http://127.0.0.1:11434/v1", nerBackend: addressNer(addressParts),
          outboundGate: async (input) => ({
            allowed: false, endpoint: input.endpoint, redactedColumns: [], allowedExposedColumns: [],
            reason: "outbound denied", payloadSha256: "", sanitizedPayload: null,
          }),
          agentRunner: async (options) => { deniedRunnerCalled = true; return runnerResult(options.modelId); },
        },
      ),
      (err: unknown) => {
        const e = err as { code?: string; detail?: { category?: string; location?: string } };
        return e.code === "OUTBOUND_BLOCKED" && e.detail?.category === "outbound_privacy" && e.detail?.location === "outbound_payload";
      },
    );
    assert.equal(deniedRunnerCalled, false);
  } finally {
    await ws.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an unresolved reference column with an unscoped plugin remains blocked before model access", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-ref-plugin-"));
  const primary = path.join(dir, "primary.csv");
  const ref = path.join(dir, "ref.csv");
  fs.writeFileSync(primary, "id,金额\nA,10\n");
  fs.writeFileSync(ref, `id,项目说明\nA,${addressParts.join("")}\n`);
  const ws = await createWorkspace({ sourcePath: primary, cacheDir: path.join(dir, "cache"), preferredPk: "id" });
  try {
    await ws.mountReferenceTable("ref_1", ref);
    let runnerCalled = false;
    let pluginCalled = false;
    const plugin = {
      name: "domain_lookup", label: "Domain lookup", description: "Lookup", parameters: Type.Object({}),
      async execute() {
        pluginCalled = true;
        return { content: [{ type: "text" as const, text: "unscoped" }], details: {} };
      },
    };
    await assert.rejects(
      () => runAgentScan(
        { ws, tools: [], pluginTools: [plugin], budget: { maxTurnsPerAgent: 1 } },
        {
          modelId: "deepseek-chat", endpoint: "http://127.0.0.1:11434/v1", nerBackend: addressNer(addressParts),
          agentRunner: async (options) => { runnerCalled = true; return runnerResult(options.modelId); },
        },
      ),
      (err: unknown) => {
        const e = err as { code?: string; detail?: { category?: string; column?: string } };
        return e.code === "OUTBOUND_BLOCKED" && e.detail?.category === "outbound_privacy" && e.detail?.column === "项目说明";
      },
    );
    assert.equal(runnerCalled, false);
    assert.equal(pluginCalled, false);
  } finally {
    await ws.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("reference detector failure stops outbound without leaking the detector error", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-ref-detector-"));
  const primary = path.join(dir, "primary.csv");
  const ref = path.join(dir, "ref.csv");
  fs.writeFileSync(primary, "id,金额\nA,10\n");
  fs.writeFileSync(ref, `id,项目说明\nA,工程地点${addressParts[0]}\n`);
  const ws = await createWorkspace({ sourcePath: primary, cacheDir: path.join(dir, "cache"), preferredPk: "id" });
  try {
    await ws.mountReferenceTable("ref_1", ref);
    let runnerCalled = false;
    await assert.rejects(
      () => runAgentScan(
        { ws, tools: [], pluginTools: [], budget: { maxTurnsPerAgent: 1 } },
        {
          modelId: "deepseek-chat", endpoint: "http://127.0.0.1:11434/v1",
          nerBackend: { async infer() { throw new Error(addressParts[0]); } },
          agentRunner: async (options) => { runnerCalled = true; return runnerResult(options.modelId); },
        },
      ),
      (err: unknown) => {
        const e = err as { code?: string; message?: string; detail?: { category?: string; location?: string } };
        return e.code === "OUTBOUND_BLOCKED" && e.detail?.category === "outbound_privacy" &&
          e.detail?.location === "reference_privacy_detector" && !JSON.stringify(e).includes(addressParts[0]) &&
          !e.message?.includes(addressParts[0]);
      },
    );
    assert.equal(runnerCalled, false);
  } finally {
    await ws.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
