import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { resolveCacheRoot } from "../../src/cache.js";
import { buildHttpMcpConfigSnippet } from "../../src/mcp/config-snippet.js";
import { GateMeteringLedger } from "../../src/mcp/metering.js";
import { startGateHttpMcpServer } from "../../src/mcp/http-server.js";
import { runCompile } from "../../src/surfaces/cli.js";

function parseEnvelope(result: unknown) {
  const first = (result as { content?: Array<{ type?: string; text?: string }> }).content?.[0]?.text;
  assert.ok(typeof first === "string", "Expected JSON text envelope from MCP tool");
  return JSON.parse(first) as {
    ok: boolean;
    data?: Record<string, unknown>;
    error?: { code: string; message: string };
  };
}

async function connectHttpMcpClient(url: string, bearerToken: string): Promise<Client> {
  const client = new Client({ name: "dataclinic-commerce-demo", version: "0.4.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${bearerToken}`,
      },
    },
  });
  await client.connect(transport);
  return client;
}

async function main(): Promise<void> {
  const outIdx = process.argv.indexOf("--out");
  const hasExplicitOut = outIdx >= 0 && Boolean(process.argv[outIdx + 1]);
  const outBase = hasExplicitOut
    ? path.resolve(process.argv[outIdx + 1])
    : path.join(resolveCacheRoot(), `demo-http-mcp-commerce-${Date.now()}`);
  fs.mkdirSync(outBase, { recursive: true });
  try {
  const plainCsv = path.join(outBase, "orders_plain.csv");
  const plainRows = ["id,region,category,amount,contact_phone"];
  for (let i = 1; i <= 12; i += 1) {
    const region = i % 2 === 0 ? "华东" : "华北";
    const cat = i % 3 === 0 ? "硬件" : "服务";
    plainRows.push(`${i},${region},${cat},${i * 100},13800138${String(i).padStart(3, "0")}`);
  }
  fs.writeFileSync(plainCsv, `${plainRows.join("\n")}\n`, "utf8");

  const plainGateDir = path.join(outBase, "gate-orders");
  const metricGateDir = path.join(outBase, "gate-metrics");
  const sharedLedger = path.join(outBase, "commerce_metering.sqlite");

  await runCompile([plainCsv, "--mode", "offline", "--out", plainGateDir], true);
  await runCompile(
    [path.resolve("examples/sample-data/clinic_minimal_demo.csv"), "--mode", "offline", "--out", metricGateDir],
    true,
  );

  const buyerAlphaToken = "dc-demo-alpha-token";
  const buyerBetaToken = "dc-demo-beta-token";

  const httpHandle = await startGateHttpMcpServer({
    host: "127.0.0.1",
    port: 0,
    profile: "commerce",
    maxRows: 50,
    maxOffset: 100,
    maxConcurrentPerCaller: 2,
    maxRequestsPerMinute: 60,
    maxDailyCalls: 50,
    maxDailyRows: 100,
    datasets: [
      {
        id: "orders_plain",
        duckdbPath: path.join(plainGateDir, "verified_gate.duckdb"),
        meteringPath: sharedLedger,
      },
      {
        id: "clinic_metrics",
        duckdbPath: path.join(metricGateDir, "verified_gate.duckdb"),
        meteringPath: sharedLedger,
      },
    ],
    keys: [
      {
        token: buyerAlphaToken,
        callerId: "buyer-alpha",
        allowedDatasets: ["*"],
        quota: { maxDailyCalls: 10, maxDailyRows: 6 },
      },
      {
        token: buyerBetaToken,
        callerId: "buyer-beta",
        allowedDatasets: ["*"],
      },
    ],
  });

  try {
    const health = (await (await fetch(`${httpHandle.url}/healthz`)).json()) as {
      ok: boolean;
      datasets: Array<{ id: string; has_structured_semantic: boolean }>;
    };
    assert.equal(health.ok, true);

    const alphaPlain = await connectHttpMcpClient(`${httpHandle.url}/mcp/orders_plain`, buyerAlphaToken);
    const betaMetrics = await connectHttpMcpClient(`${httpHandle.url}/mcp/clinic_metrics`, buyerBetaToken);

    try {
      const plainTools = (await alphaPlain.listTools()).tools.map((t) => t.name);
      const metricTools = (await betaMetrics.listTools()).tools.map((t) => t.name);
      assert.deepEqual(plainTools, ["inspect_data_contract", "query_verified_sql"]);
      assert.deepEqual(metricTools, [
        "inspect_data_contract",
        "query_verified_metric",
        "query_verified_sql",
      ]);

      // 1. Free inspection contract
      const contractEnv = parseEnvelope(
        await betaMetrics.callTool({ name: "inspect_data_contract", arguments: {} }),
      );
      assert.equal(contractEnv.ok, true);
      const catalog = contractEnv.data?.semantic_catalog as {
        metrics: Array<{ name: string; dimensions: Array<string | string[]> }>;
      };
      const firstMetric = catalog.metrics[0];
      assert.ok(firstMetric, "Expected auto-generated semantic metric on clinic_minimal_demo");
      const dimCol = Array.isArray(firstMetric.dimensions[0])
        ? firstMetric.dimensions[0][0]
        : firstMetric.dimensions[0];

      // 2. Billable structured metric query (zero SQL required)
      const metricEnv = parseEnvelope(
        await betaMetrics.callTool({
          name: "query_verified_metric",
          arguments: {
            metric: firstMetric.name,
            filters: { [dimCol]: "营收(万元)" },
          },
        }),
      );
      assert.equal(metricEnv.ok, true);
      const metricReceipt = metricEnv.data?.metering_receipt as { provenance: string; billable: boolean };
      assert.equal(metricReceipt.provenance, "metric");
      assert.equal(metricReceipt.billable, true);

      // 3. Hostile read_csv and deep OFFSET > 100 are blocked without billable charge
      const readFileAttack = parseEnvelope(
        await alphaPlain.callTool({
          name: "query_verified_sql",
          arguments: { sql: "SELECT * FROM read_csv('/etc/passwd')" },
        }),
      );
      assert.equal(readFileAttack.ok, false);
      assert.equal(readFileAttack.error?.code, "QUERY_REJECTED");

      const scrapeOffsetAttack = parseEnvelope(
        await alphaPlain.callTool({
          name: "query_verified_sql",
          arguments: { sql: "SELECT id, region, amount FROM clean_verified_view ORDER BY id LIMIT 5 OFFSET 200" },
        }),
      );
      assert.equal(scrapeOffsetAttack.ok, false);
      assert.equal(scrapeOffsetAttack.error?.code, "QUERY_REJECTED");

      // 4. Daily row budget circuit breaker on buyer-alpha (limit = 6 rows)
      const q1 = parseEnvelope(
        await alphaPlain.callTool({
          name: "query_verified_sql",
          arguments: { sql: "SELECT id, region, amount FROM clean_verified_view ORDER BY id LIMIT 4" },
        }),
      );
      assert.equal(q1.ok, true);

      const q2 = parseEnvelope(
        await alphaPlain.callTool({
          name: "query_verified_sql",
          arguments: { sql: "SELECT id, region, amount FROM clean_verified_view ORDER BY id LIMIT 4 OFFSET 4" },
        }),
      );
      assert.equal(q2.ok, true);
      assert.equal(
        (q2.data?.rows as unknown[]).length,
        2,
        "Second query must be capped at the remaining 2 rows of the 6-row daily budget",
      );
      assert.equal(q2.data?.truncated, true);

      const q3 = parseEnvelope(
        await alphaPlain.callTool({
          name: "query_verified_sql",
          arguments: { sql: "SELECT id, region, amount FROM clean_verified_view ORDER BY id LIMIT 2 OFFSET 8" },
        }),
      );
      assert.equal(q3.ok, false);
      assert.equal(q3.error?.code, "QUERY_REJECTED");
      assert.match(q3.error?.message ?? "", /row budget exceeded/i);

      const ledger = new GateMeteringLedger(sharedLedger);
      try {
        const summary = ledger.getSummary(20);
        const snippet = buildHttpMcpConfigSnippet({
          datasetId: "clinic_metrics",
          url: `${httpHandle.url}/mcp/clinic_metrics`,
        });
        console.log(
          JSON.stringify(
            {
              demo: "http-mcp-commerce",
              serverUrl: httpHandle.url,
              datasets: health.datasets,
              plainTools,
              metricTools,
              metricQueryResult: metricEnv.data?.rows,
              attackBlocked: {
                readCsv: readFileAttack.error?.code,
                deepOffset: scrapeOffsetAttack.error?.code,
                dailyRowCircuitBreaker: q3.error?.message,
              },
              meteringByCaller: summary.byCaller,
              meteringByDataset: summary.byDataset,
              sampleHttpClientSnippet: snippet,
            },
            null,
            2,
          ),
        );
      } finally {
        ledger.close();
      }
    } finally {
      await alphaPlain.close().catch(() => {});
      await betaMetrics.close().catch(() => {});
    }
  } finally {
    await httpHandle.close();
  }
  } finally {
    if (!hasExplicitOut) {
      fs.rmSync(outBase, { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
});
