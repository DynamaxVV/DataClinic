import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { DuckDBInstance } from "@duckdb/node-api";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { resolveCacheRoot } from "../src/cache.js";
import { ContractError } from "../src/contracts/index.js";
import { assertCompliantLlmConfig, resolveApiKey, resolveBaseUrl } from "../src/llm.js";
import { hashCallerKey, type AccessAuthorizer, type MeteringExportEvent } from "../src/mcp/billing.js";
import { buildHttpMcpConfigSnippet, buildReadyMcpConfigSnippet } from "../src/mcp/config-snippet.js";
import { GateAccessGuard } from "../src/mcp/guard.js";
import { startGateHttpMcpServer } from "../src/mcp/http-server.js";
import { GateMeteringLedger } from "../src/mcp/metering.js";
import { GateReadOnlyEngine, createGateMcpServer } from "../src/mcp/read-only-server.js";
import { lockQueryConnection, runQueryGate } from "../src/query-gate/index.js";
import { runCompile } from "../src/surfaces/cli.js";
import { renderStudioHtml, startStudioServer, type StudioServerHandle } from "../src/surfaces/studio/index.js";

const testRoot = path.join(
  resolveCacheRoot(),
  `mcp-commerce-http-${process.pid}-${Date.now()}`,
);
fs.mkdirSync(testRoot, { recursive: true });

after(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

function parseMcpEnvelope(res: unknown) {
  const txt = (res as { content?: Array<{ type?: string; text?: string }> }).content?.[0]?.text;
  assert.ok(typeof txt === "string", "Expected text JSON envelope");
  return JSON.parse(txt) as {
    ok: boolean;
    data?: Record<string, unknown>;
    error?: { code: string; message: string; detail?: Record<string, unknown> };
  };
}

function assertZeroExternalAndUnsafeDom(html: string, label: string): void {
  assert.doesNotMatch(html, /https?:\/\//i, `${label} must not contain http:// or https://`);
  assert.doesNotMatch(
    html,
    /\.(?:innerHTML|outerHTML)\b|insertAdjacentHTML\s*\(|document\.write\(|\beval\s*\(|\bnew\s+Function\b/i,
    `${label} must not use unsafe DOM sinks`,
  );
  assert.equal(html.includes("/Users/"), false, `${label} must not leak /Users/ paths`);
}

describe("Packaging, Hardened Sandbox, 2+1 MCP Tools & Streamable HTTP Commerce Gateway", () => {
  it("runs compiled dist/src/cli.js from an external CWD and emits node-backed MCP config snippet", () => {
    const distCli = path.resolve("dist/src/cli.js");
    assert.equal(
      fs.existsSync(distCli),
      true,
      "Expected compiled dist/src/cli.js (run `npm run build` before `npm test`)",
    );

    const outDir = path.join(testRoot, "compiled-cli-out");
    const sampleCsv = path.resolve("examples/sample-data/clinic_minimal_demo.csv");
    const res = spawnSync(
      process.execPath,
      [distCli, "diagnose", sampleCsv, "--mode", "offline", "--out", outDir],
      { cwd: testRoot, encoding: "utf8" },
    );
    assert.equal(res.status, 0, `Compiled CLI failed: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout) as { ok: boolean; data?: { findings?: unknown[] } };
    assert.equal(parsed.ok, true);
    assert.ok(Array.isArray(parsed.data?.findings) && parsed.data!.findings.length > 0);
    assert.equal(fs.existsSync(path.join(outDir, "report.json")), true);

    const snippet = buildReadyMcpConfigSnippet({
      sourceFile: "clinic_minimal_demo.csv",
      duckdbPath: path.join(testRoot, "verified_gate.duckdb"),
    });
    const entry = Object.values(snippet.mcpServers)[0]!;
    assert.equal(entry.command, process.execPath);
    assert.equal(entry.args[0], distCli);
    assert.equal(entry.args[1], "mcp");

    const httpSnippet = buildHttpMcpConfigSnippet({
      datasetId: "ds_1",
      url: "http://127.0.0.1:4320/mcp/ds_1",
    });
    assert.equal(httpSnippet.mcpServers["dataclinic-ds_1"]?.type, "streamable-http");
    assert.equal(httpSnippet.mcpServers["dataclinic-ds_1"]?.headers.Authorization, "Bearer <BEARER_TOKEN>");
  });

  it("removes hardcoded personal LLM gateway defaults and keeps explicit env overrides", () => {
    const prevUrl = process.env.DATACLINIC_BASE_URL;
    const prevKey = process.env.DATACLINIC_API_KEY;
    delete process.env.DATACLINIC_BASE_URL;
    delete process.env.DATACLINIC_API_KEY;
    try {
      assert.equal(resolveBaseUrl(), "");
      assert.equal(resolveApiKey(), "");
      assert.throws(
        () => assertCompliantLlmConfig("", "deepseek-chat", "redacted"),
        /LLM endpoint is not configured/,
      );
    } finally {
      if (prevUrl === undefined) delete process.env.DATACLINIC_BASE_URL;
      else process.env.DATACLINIC_BASE_URL = prevUrl;
      if (prevKey === undefined) delete process.env.DATACLINIC_API_KEY;
      else process.env.DATACLINIC_API_KEY = prevKey;
    }
  });

  it("locks DuckDB extension autoload/install settings and enforces AST maxOffset bounds", async () => {
    const inst = await DuckDBInstance.create(":memory:");
    const conn = await inst.connect();
    try {
      await conn.run("CREATE TABLE clean_verified_view AS SELECT range AS id, range * 10 AS v FROM range(250)");
      await lockQueryConnection(conn);

      const settingsReader = await conn.runAndReadAll(
        "SELECT name, value FROM duckdb_settings() WHERE name IN ('autoinstall_known_extensions', 'autoload_known_extensions', 'allow_community_extensions', 'allow_unsigned_extensions', 'enable_external_access', 'lock_configuration')",
      );
      const map = Object.fromEntries(
        (settingsReader.getRowObjectsJson() as Array<{ name: string; value: string }>).map((r) => [
          r.name,
          r.value,
        ]),
      );
      assert.equal(map.autoinstall_known_extensions, "false");
      assert.equal(map.autoload_known_extensions, "false");
      assert.equal(map.allow_community_extensions, "false");
      assert.equal(map.allow_unsigned_extensions, "false");
      assert.equal(map.enable_external_access, "false");
      assert.equal(map.lock_configuration, "true");

      const okOffset = await runQueryGate(
        conn,
        "SELECT id, v FROM clean_verified_view ORDER BY id LIMIT 5 OFFSET 10",
        { maxOffset: 100 },
      );
      assert.equal(okOffset.rows.length, 5);

      for (const badSql of [
        "SELECT id, v FROM clean_verified_view ORDER BY id LIMIT 5 OFFSET 200",
        "SELECT id, v FROM clean_verified_view ORDER BY id LIMIT 5 OFFSET (60 + 60)",
        "SELECT * FROM (SELECT id, v FROM clean_verified_view ORDER BY id LIMIT 10 OFFSET 150) sub",
      ]) {
        await assert.rejects(
          () => runQueryGate(conn, badSql, { maxOffset: 100 }),
          (err: unknown) => err instanceof ContractError && err.code === "QUERY_REJECTED",
          `Expected maxOffset rejection for: ${badSql}`,
        );
      }
    } finally {
      conn.closeSync();
      inst.closeSync();
    }

    // Pre-locked connection leaving autoinstall_known_extensions = true must be rejected
    const looseInst = await DuckDBInstance.create(":memory:");
    const looseConn = await looseInst.connect();
    try {
      await looseConn.run("CREATE TABLE clean_verified_view(id INTEGER)");
      await looseConn.run("SET memory_limit = '512MB'");
      await looseConn.run("SET threads = 2");
      await looseConn.run("SET max_temp_directory_size = '0B'");
      await looseConn.run("SET enable_external_access = false");
      await looseConn.run("SET lock_configuration = true");
      await assert.rejects(
        () => runQueryGate(looseConn, "SELECT COUNT(*) FROM clean_verified_view"),
        (err: unknown) =>
          err instanceof ContractError &&
          err.code === "QUERY_REJECTED" &&
          (err.detail as { stage?: string } | undefined)?.stage === "engine",
      );
    } finally {
      looseConn.closeSync();
      looseInst.closeSync();
    }
  });

  it("exposes dynamic 2+1 MCP tools by profile/semantic config and removes get_case_evidence stub", async () => {
    const plainCsv = path.join(testRoot, "plain.csv");
    fs.writeFileSync(plainCsv, "id,city,amount\n1,杭州,100\n2,宁波,200\n", "utf8");
    const plainGateDir = path.join(testRoot, "gate-plain");
    await runCompile([plainCsv, "--mode", "offline", "--out", plainGateDir], true);

    const semGateDir = path.join(testRoot, "gate-sem");
    const semCsv = path.join(testRoot, "sem.csv");
    fs.copyFileSync(path.resolve("golden/cases/GC-005-metric-mix/input.csv"), semCsv);
    await runCompile([semCsv, "--mode", "offline", "--out", semGateDir], true);
    fs.writeFileSync(
      path.join(semGateDir, "clinic.semantic.yaml"),
      [
        "metrics:",
        "  households:",
        "    column: value",
        "    dimensions:",
        "      - metric",
        "    filters:",
        "      metric: households",
        "templates:",
        "  by_metric:",
        "    sql: \"SELECT SUM(CAST(NULLIF(TRIM(value), '') AS DOUBLE)) AS value FROM clean_verified_view WHERE metric = $kind\"",
        "    parameters:",
        "      - kind",
      ].join("\n") + "\n",
      "utf8",
    );

    const plainGate = await GateReadOnlyEngine.open({
      duckdbPath: path.join(plainGateDir, "verified_gate.duckdb"),
      meteringPath: path.join(plainGateDir, "meter.sqlite"),
    });
    const semGate = await GateReadOnlyEngine.open({
      duckdbPath: path.join(semGateDir, "verified_gate.duckdb"),
      meteringPath: path.join(semGateDir, "meter.sqlite"),
    });

    try {
      // 1. Commerce profile on plain table -> strictly 2 tools
      {
        const srv = createGateMcpServer(plainGate, { profile: "commerce" });
        const cli = new Client({ name: "t-plain", version: "1" });
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await srv.connect(st);
        await cli.connect(ct);
        try {
          const tools = (await cli.listTools()).tools.map((t) => t.name);
          assert.deepEqual(tools, ["inspect_data_contract", "query_verified_sql"]);

          const disabledCall = parseMcpEnvelope(
            await cli.callTool({ name: "get_metering_summary", arguments: {} }),
          );
          assert.equal(disabledCall.ok, false);
          assert.equal(disabledCall.error?.code, "CAPABILITY_REQUIRED");

          const evidenceCall = parseMcpEnvelope(
            await cli.callTool({ name: "get_case_evidence", arguments: { caseId: "c1" } }),
          );
          assert.equal(evidenceCall.ok, false);
          assert.equal(evidenceCall.error?.code, "CAPABILITY_REQUIRED");
        } finally {
          await cli.close();
          await srv.close();
        }
      }

      // 2. Commerce profile on semantic table -> 2+1 tools & structured queries work
      {
        const srv = createGateMcpServer(semGate, { profile: "commerce", datasetId: "sem-ds" });
        const cli = new Client({ name: "t-sem", version: "1" });
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await srv.connect(st);
        await cli.connect(ct);
        try {
          const tools = (await cli.listTools()).tools.map((t) => t.name);
          assert.deepEqual(tools, [
            "inspect_data_contract",
            "query_verified_metric",
            "query_verified_sql",
          ]);

          const contract = parseMcpEnvelope(
            await cli.callTool({ name: "inspect_data_contract", arguments: {} }),
          );
          assert.equal(contract.ok, true);
          assert.equal(contract.data?.dataset_id, "sem-ds");
          assert.equal((contract.data?.semantic_catalog as { has_semantic_config: boolean }).has_semantic_config, true);

          const metricRes = parseMcpEnvelope(
            await cli.callTool({
              name: "query_verified_metric",
              arguments: { metric: "households", filters: {} },
            }),
          );
          assert.equal(metricRes.ok, true);
          assert.equal((metricRes.data?.rows as Array<{ value: number }>)[0]?.value, 300);

          const tmplRes = parseMcpEnvelope(
            await cli.callTool({
              name: "query_verified_metric",
              arguments: { template: "by_metric", parameters: { kind: "growth_percent" } },
            }),
          );
          assert.equal(tmplRes.ok, true);
          assert.equal((tmplRes.data?.rows as Array<{ value: number }>)[0]?.value, 15);

          const badCombo = parseMcpEnvelope(
            await cli.callTool({
              name: "query_verified_metric",
              arguments: { metric: "households", template: "by_metric" },
            }),
          );
          assert.equal(badCombo.ok, false);
          assert.equal(badCombo.error?.code, "SCHEMA_INVALID");
        } finally {
          await cli.close();
          await srv.close();
        }
      }

      // 3. Local profile includes inspect_data_contract + query_verified_metric without get_case_evidence
      {
        const srv = createGateMcpServer(semGate, { profile: "local" });
        const cli = new Client({ name: "t-local", version: "1" });
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await srv.connect(st);
        await cli.connect(ct);
        try {
          const tools = (await cli.listTools()).tools.map((t) => t.name);
          assert.equal(tools.includes("get_case_evidence"), false);
          assert.equal(tools.includes("inspect_data_contract"), true);
          assert.equal(tools.includes("query_verified_metric"), true);
          assert.equal(tools.includes("get_metering_summary"), true);
        } finally {
          await cli.close();
          await srv.close();
        }
      }
    } finally {
      await plainGate.close();
      await semGate.close();
    }
  });

  it("enforces GateAccessGuard concurrency, RPM (including rejected calls), persistent daily quotas, and free inspection exemption", async () => {
    const dbDir = path.join(testRoot, "guard-db");
    const csvPath = path.join(testRoot, "guard.csv");
    const lines = ["id,val"];
    for (let i = 1; i <= 10; i += 1) lines.push(`${i},${i * 10}`);
    fs.writeFileSync(csvPath, `${lines.join("\n")}\n`, "utf8");
    await runCompile([csvPath, "--mode", "offline", "--out", dbDir], true);

    const dbPath = path.join(dbDir, "verified_gate.duckdb");
    const ledgerPath = path.join(dbDir, "guard_meter.sqlite");
    const guard = new GateAccessGuard({
      maxConcurrentPerCaller: 1,
      maxRequestsPerMinute: 4,
      maxDailyCalls: 2,
      maxDailyRows: 3,
    });

    const gate1 = await GateReadOnlyEngine.open({ duckdbPath: dbPath, meteringPath: ledgerPath });
    try {
      // Concurrency slot limit check
      const releaseHeld = guard.acquireSlot({ callerId: "buyer-conc" });
      assert.throws(
        () => guard.acquireSlot({ callerId: "buyer-conc" }),
        (err: unknown) => err instanceof ContractError && err.code === "QUERY_REJECTED",
      );
      releaseHeld();

      // RPM counts rejected SQL queries too
      for (let i = 0; i < 4; i += 1) {
        await assert.rejects(
          () =>
            gate1.queryVerifiedSql("DELETE FROM clean_verified_view", undefined, {
              callerId: "buyer-rpm",
              guard,
            }),
          (err: unknown) => err instanceof ContractError && err.code === "QUERY_REJECTED",
        );
      }
      await assert.rejects(
        () =>
          gate1.queryVerifiedSql("SELECT 1", undefined, {
            callerId: "buyer-rpm",
            guard,
          }),
        /Rate limit exceeded/,
      );

      // Daily row budget check (limit = 3 rows)
      const qOk = await gate1.queryVerifiedSql(
        "SELECT id, val FROM clean_verified_view ORDER BY id LIMIT 3",
        undefined,
        { callerId: "buyer-daily", guard },
      );
      assert.equal(qOk.returned_rows, 3);
    } finally {
      await gate1.close();
    }

    // Reopen ledger & gate: persistent daily usage must still trip on next billable query, while inspectDataContract stays free
    const gate2 = await GateReadOnlyEngine.open({ duckdbPath: dbPath, meteringPath: ledgerPath });
    try {
      await assert.rejects(
        () =>
          gate2.queryVerifiedSql(
            "SELECT id, val FROM clean_verified_view ORDER BY id LIMIT 1",
            undefined,
            { callerId: "buyer-daily", guard },
          ),
        /Daily returned-row budget exceeded/,
      );

      const freeContract = await gate2.inspectDataContract({
        callerId: "buyer-daily",
        guard,
        profile: "commerce",
      });
      assert.equal(freeContract.metering_receipt.billable, false);
      assert.equal(
        (freeContract.access_policy.caller_quota as { remaining_daily_rows: number }).remaining_daily_rows,
        0,
      );
    } finally {
      await gate2.close();
    }
  });

  it("routes multi-dataset Streamable HTTP MCP with Bearer 401/403, 402/exporter seams, tamper fail-closed, and non-loopback guard", async () => {
    const ds1Dir = path.join(testRoot, "http-ds1");
    const ds2Dir = path.join(testRoot, "http-ds2");
    const csv1 = path.join(testRoot, "http1.csv");
    const csv2 = path.join(testRoot, "http2.csv");
    fs.writeFileSync(csv1, "id,city,amount\n1,杭州,100\n2,宁波,200\n", "utf8");
    fs.writeFileSync(csv2, "id,metric,value\n1,households,300\n2,growth_percent,15\n", "utf8");
    await runCompile([csv1, "--mode", "offline", "--out", ds1Dir], true);
    await runCompile([csv2, "--mode", "offline", "--out", ds2Dir], true);

    const db1 = path.join(ds1Dir, "verified_gate.duckdb");
    const db2 = path.join(ds2Dir, "verified_gate.duckdb");

    // Non-loopback host without allowRemote must fail closed; allowRemote without keys must fail closed
    await assert.rejects(
      () =>
        startGateHttpMcpServer({
          datasets: [{ id: "ds1", duckdbPath: db1 }],
          host: "0.0.0.0",
          port: 0,
        }),
      (err: unknown) => err instanceof ContractError && err.code === "CAPABILITY_REQUIRED",
    );
    await assert.rejects(
      () =>
        startGateHttpMcpServer({
          datasets: [{ id: "ds1", duckdbPath: db1 }],
          host: "0.0.0.0",
          port: 0,
          allowRemote: true,
        }),
      (err: unknown) => err instanceof ContractError && err.code === "CAPABILITY_REQUIRED",
    );

    // Tampered DuckDB must fail verification on HTTP server startup
    const tamperedCopy = path.join(testRoot, "tampered.duckdb");
    fs.copyFileSync(db1, tamperedCopy);
    const tInst = await DuckDBInstance.create(tamperedCopy);
    const tConn = await tInst.connect();
    await tConn.run("DELETE FROM clean_verified_view WHERE id = '1'").catch(async () => {
      await tConn.run("UPDATE raw_immutable_snapshot SET amount = '999' WHERE id = '1'");
    });
    tConn.closeSync();
    (tInst as unknown as { closeSync?: () => void }).closeSync?.();
    await assert.rejects(
      () =>
        startGateHttpMcpServer({
          datasets: [{ id: "bad", duckdbPath: tamperedCopy }],
          port: 0,
        }),
      (err: unknown) => err instanceof ContractError && err.code === "CHAIN_BROKEN",
    );

    // Real multi-dataset Streamable HTTP server with LocalKeyQuotaAuthorizer
    const exportedEvents: MeteringExportEvent[] = [];
    const tokenDs1Only = "token-ds1-only";
    const tokenAll = "token-all-access";
    const handle = await startGateHttpMcpServer({
      host: "127.0.0.1",
      port: 0,
      profile: "commerce",
      datasets: [
        { id: "ds1", duckdbPath: db1, meteringPath: path.join(testRoot, "http-meter.sqlite") },
        { id: "ds2", duckdbPath: db2, meteringPath: path.join(testRoot, "http-meter.sqlite") },
      ],
      keys: [
        { token: tokenDs1Only, callerId: "caller-ds1", allowedDatasets: ["ds1"] },
        { token: tokenAll, callerId: hashCallerKey(tokenAll), allowedDatasets: ["*"] },
      ],
      exporter: {
        onMetered(ev) {
          exportedEvents.push(ev);
          if (exportedEvents.length === 1) {
            throw new Error("Simulated exporter glitch must not break query delivery");
          }
        },
      },
    });

    try {
      const healthRes = await fetch(`${handle.url}/healthz`);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as { ok: boolean; datasets: Array<{ id: string }> };
      assert.deepEqual(healthJson.datasets.map((d) => d.id), ["ds1", "ds2"]);

      // Missing bearer -> 401
      const unauth = await fetch(`${handle.url}/mcp/ds1`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(unauth.status, 401);
      assert.match(unauth.headers.get("www-authenticate") ?? "", /Bearer/);

      // Key restricted to ds1 calling ds2 -> 403
      const forbidden = await fetch(`${handle.url}/mcp/ds2`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          Authorization: `Bearer ${tokenDs1Only}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(forbidden.status, 403);

      // Official MCP StreamableHTTPClientTransport against ds1 & ds2
      const client1 = new Client({ name: "http-c1", version: "1" });
      const client2 = new Client({ name: "http-c2", version: "1" });
      await client1.connect(
        new StreamableHTTPClientTransport(new URL(`${handle.url}/mcp/ds1`), {
          requestInit: { headers: { Authorization: `Bearer ${tokenDs1Only}` } },
        }),
      );
      await client2.connect(
        new StreamableHTTPClientTransport(new URL(`${handle.url}/mcp/ds2`), {
          requestInit: { headers: { Authorization: `Bearer ${tokenAll}` } },
        }),
      );

      try {
        const res1 = parseMcpEnvelope(
          await client1.callTool({
            name: "query_verified_sql",
            arguments: { sql: "SELECT COUNT(*) AS n FROM clean_verified_view" },
          }),
        );
        assert.equal(res1.ok, true);
        assert.equal(Number((res1.data?.rows as Array<{ n: number }>)[0]?.n), 2);

        const res2 = parseMcpEnvelope(
          await client2.callTool({
            name: "inspect_data_contract",
            arguments: {},
          }),
        );
        assert.equal(res2.ok, true);
        assert.equal(res2.data?.dataset_id, "ds2");
        assert.ok(exportedEvents.length >= 2);
      } finally {
        await client1.close();
        await client2.close();
      }
    } finally {
      await handle.close();
    }

    // Custom HTTP 402 authorizer seam test
    const custom402Authorizer: AccessAuthorizer = {
      authorize(ctx) {
        if (!ctx.isBillableTool) return { allowed: true, callerId: "free-inspector" };
        if (ctx.paymentProof === "proof-ok") {
          return { allowed: true, callerId: "paid-buyer", paymentRef: "pay_001" };
        }
        return {
          allowed: false,
          httpStatus: 402,
          code: "CAPABILITY_REQUIRED",
          message: "Payment proof required for billable query",
          challenge: { scheme: "custom-http-402", datasetId: ctx.datasetId, priceUnits: 1 },
        };
      },
    };

    const payHandle = await startGateHttpMcpServer({
      host: "127.0.0.1",
      port: 0,
      profile: "commerce",
      billingMode: "custom-http-402",
      datasets: [{ id: "ds1", duckdbPath: db1 }],
      authorizer: custom402Authorizer,
    });
    try {
      const challengeRes = await fetch(`${payHandle.url}/mcp/ds1`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "query_verified_sql", arguments: { sql: "SELECT 1" } },
        }),
      });
      assert.equal(challengeRes.status, 402);
      assert.equal(challengeRes.headers.get("x-payment-required"), "true");
      const challengeBody = (await challengeRes.json()) as { challenge?: { scheme: string } };
      assert.equal(challengeBody.challenge?.scheme, "custom-http-402");

      const paidRes = await fetch(`${payHandle.url}/mcp/ds1`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "X-Payment-Proof": "proof-ok",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "query_verified_sql", arguments: { sql: "SELECT 42 AS v" } },
        }),
      });
      assert.equal(paidRes.status, 200);
      const paidJson = (await paidRes.json()) as { result: { content: Array<{ text: string }> } };
      const env = JSON.parse(paidJson.result.content[0]!.text) as {
        ok: boolean;
        data: { metering_receipt: { payment_ref?: string } };
      };
      assert.equal(env.ok, true);
      assert.equal(env.data.metering_receipt.payment_ref, "pay_001");
    } finally {
      await payHandle.close();
    }
  });

  it("supports Studio GET/POST /api/settings/gateway with masked secrets, neutral presets, and clean settings modal HTML", async () => {
    const runsDir = path.join(testRoot, "studio-gw-runs");
    fs.mkdirSync(runsDir, { recursive: true });
    let studio: StudioServerHandle | null = null;
    try {
      studio = await startStudioServer({ runsDir });
      const html = renderStudioHtml({ sessionToken: studio.sessionToken });
      assertZeroExternalAndUnsafeDom(html, "studio-gateway-modal");
      assert.ok(html.includes('id="settings-tab-gateway"'));
      assert.ok(html.includes('id="settings-pane-gateway"'));
      assert.ok(html.includes('id="gw-save-btn"'));

      const llmRes = await fetch(`${studio.url}/api/settings/llm`, {
        headers: { "X-Studio-Token": studio.sessionToken },
      });
      const llmBody = (await llmRes.json()) as {
        data: { presets: Array<{ id: string }> };
      };
      assert.equal(llmBody.data.presets.some((p) => p.id === "magpie-gateway"), false);

      const getRes = await fetch(`${studio.url}/api/settings/gateway`, {
        headers: { "X-Studio-Token": studio.sessionToken },
      });
      assert.equal(getRes.status, 200);

      const badUrlRes = await fetch(`${studio.url}/api/settings/gateway`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Studio-Token": studio.sessionToken,
        },
        body: JSON.stringify({
          billingVerifyEndpoint: "http://example.com/verify",
        }),
      });
      assert.equal(badUrlRes.status, 422);

      const billSecret = "gw-bill-secret-9988";
      const metSecret = "gw-meter-secret-7766";
      const saveRes = await fetch(`${studio.url}/api/settings/gateway`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Studio-Token": studio.sessionToken,
        },
        body: JSON.stringify({
          profile: "commerce",
          billingMode: "custom-http-402",
          maxRows: 30,
          maxOffset: 60,
          maxConcurrentPerCaller: 3,
          maxRequestsPerMinute: 45,
          maxDailyCalls: 150,
          maxDailyRows: 400,
          billingVerifyEndpoint: "https://pay.example.com/a402/verify",
          billingSecret: billSecret,
          meteringPushEndpoint: "http://127.0.0.1:9900/push",
          meteringSecret: metSecret,
        }),
      });
      assert.equal(saveRes.status, 200);
      const saveText = await saveRes.text();
      assert.equal(saveText.includes(billSecret), false);
      assert.equal(saveText.includes(metSecret), false);
      const saved = JSON.parse(saveText) as {
        ok: boolean;
        data: {
          maxRows: number;
          maxOffset: number;
          hasBillingSecret: boolean;
          billingSecretMasked: string;
          hasMeteringSecret: boolean;
          meteringSecretMasked: string;
          cliCommandPreview: string;
        };
      };
      assert.equal(saved.ok, true);
      assert.equal(saved.data.maxRows, 30);
      assert.equal(saved.data.maxOffset, 60);
      assert.equal(saved.data.hasBillingSecret, true);
      assert.equal(saved.data.billingSecretMasked, "gw-***9988");
      assert.equal(saved.data.hasMeteringSecret, true);
      assert.equal(saved.data.meteringSecretMasked, "gw-***7766");
      assert.match(saved.data.cliCommandPreview, /--max-rows 30 --max-offset 60/);

      const stateText = await (
        await fetch(`${studio.url}/api/state`, {
          headers: { "X-Studio-Token": studio.sessionToken },
        })
      ).text();
      assert.equal(stateText.includes(billSecret), false);
      assert.equal(stateText.includes(metSecret), false);
      const stateJson = JSON.parse(stateText) as { gatewayConfig?: { billingSecretMasked: string } };
      assert.equal(stateJson.gatewayConfig?.billingSecretMasked, "gw-***9988");
    } finally {
      await studio?.close();
    }
  });
});
