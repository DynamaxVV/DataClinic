import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ContractError } from "../contracts/envelope.js";
import type { LocalNerBackend } from "../privacy/index.js";
import {
  LocalKeyQuotaAuthorizer,
  type AccessAuthorizer,
  type BillingSeamMode,
  type LocalKeyEntry,
  type MeteringExporter,
} from "./billing.js";
import { GateAccessGuard } from "./guard.js";
import {
  GateReadOnlyEngine,
  createGateMcpServer,
  type McpToolProfile,
} from "./read-only-server.js";

export interface HttpMcpDatasetSpec {
  id: string;
  duckdbPath: string;
  semanticPath?: string;
  meteringPath?: string;
  receiptPath?: string;
  skipVerify?: boolean;
}

export interface StartGateHttpMcpOptions {
  datasets: readonly HttpMcpDatasetSpec[];
  host?: string;
  port?: number;
  allowRemote?: boolean;
  profile?: McpToolProfile;
  billingMode?: BillingSeamMode;
  maxRows?: number;
  maxOffset?: number;
  maxConcurrentPerCaller?: number;
  maxRequestsPerMinute?: number;
  maxDailyCalls?: number;
  maxDailyRows?: number;
  queryTimeoutMs?: number;
  nerBackend?: LocalNerBackend;
  redactFreeText?: boolean;
  keys?: readonly LocalKeyEntry[];
  authorizer?: AccessAuthorizer;
  exporter?: MeteringExporter;
}

export interface GateHttpMcpServerHandle {
  server: Server;
  host: string;
  port: number;
  url: string;
  datasetIds: string[];
  profile: McpToolProfile;
  billingMode: BillingSeamMode;
  demoToken?: string;
  guard: GateAccessGuard;
  getEngine(datasetId: string): GateReadOnlyEngine | undefined;
  close(): Promise<void>;
}

const VALID_DATASET_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const MAX_MCP_HTTP_BODY_BYTES = 1024 * 1024;

function isLoopbackBindHost(host: string): boolean {
  const normalized = host.replace(/^\[|\]$/g, "").toLowerCase();
  return LOOPBACK_HOSTS.has(normalized);
}

function sendJsonResponse(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(payload);
}

async function readJsonRequestBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_MCP_HTTP_BODY_BYTES) {
      throw new ContractError("SCHEMA_INVALID", "Request body exceeds 1 MiB limit");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return undefined;
  return JSON.parse(raw) as unknown;
}

function extractCalledToolInfo(parsedBody: unknown): {
  toolName: string;
  isBillableTool: boolean;
} {
  const items = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
  let firstTool = "";
  let anyBillable = false;
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (rec.method !== "tools/call") continue;
    const params =
      rec.params && typeof rec.params === "object"
        ? (rec.params as Record<string, unknown>)
        : {};
    const name = typeof params.name === "string" ? params.name : "";
    if (!firstTool && name) firstTool = name;
    if (name === "query_verified_sql" || name === "query_verified_metric") {
      anyBillable = true;
      firstTool = name;
    }
  }
  return {
    toolName: firstTool || "mcp_rpc",
    isBillableTool: anyBillable,
  };
}

function parseBearerToken(headerValue: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!raw) return undefined;
  const m = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return m?.[1]?.trim() || undefined;
}

function firstHeader(headerValue: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  const trimmed = raw?.trim();
  return trimmed || undefined;
}

/**
 * Start a multi-dataset read-only Streamable HTTP MCP gateway (`POST /mcp/:datasetId`).
 * All mounted DuckDB containers are cryptographically verified at startup via `GateReadOnlyEngine.open`.
 */
export async function startGateHttpMcpServer(
  options: StartGateHttpMcpOptions,
): Promise<GateHttpMcpServerHandle> {
  if (!options.datasets || options.datasets.length === 0) {
    throw new ContractError("SCHEMA_INVALID", "At least one dataset must be configured for mcp-http");
  }
  const host = options.host?.trim() || "127.0.0.1";
  const requestedPort = options.port ?? 4320;
  const allowRemote = Boolean(options.allowRemote);
  if (!allowRemote && !isLoopbackBindHost(host)) {
    throw new ContractError(
      "CAPABILITY_REQUIRED",
      `Refusing to bind HTTP MCP server to non-loopback host '${host}' without allowRemote=true`,
    );
  }
  const hasExplicitKeys = Boolean(options.keys && options.keys.length > 0);
  if (allowRemote && !options.authorizer && !hasExplicitKeys) {
    throw new ContractError(
      "CAPABILITY_REQUIRED",
      "Remote HTTP MCP server requires explicit API keys or a custom authorizer",
    );
  }

  let demoToken: string | undefined;
  let authorizer: AccessAuthorizer;
  if (options.authorizer) {
    authorizer = options.authorizer;
  } else if (hasExplicitKeys) {
    authorizer = new LocalKeyQuotaAuthorizer(options.keys!);
  } else {
    demoToken = randomBytes(24).toString("hex");
    authorizer = new LocalKeyQuotaAuthorizer([
      {
        token: demoToken,
        callerId: "local-demo",
        allowedDatasets: ["*"],
      },
    ]);
  }

  const profile: McpToolProfile = options.profile ?? "commerce";
  const billingMode: BillingSeamMode = options.billingMode ?? "local-key";
  const maxOffset = options.maxOffset ?? 100;
  const guard = new GateAccessGuard({
    maxConcurrentPerCaller: options.maxConcurrentPerCaller ?? 2,
    maxRequestsPerMinute: options.maxRequestsPerMinute ?? 60,
    maxDailyCalls: options.maxDailyCalls ?? 200,
    maxDailyRows: options.maxDailyRows ?? 500,
  });

  const engines = new Map<string, GateReadOnlyEngine>();
  try {
    for (const spec of options.datasets) {
      if (!VALID_DATASET_ID_RE.test(spec.id)) {
        throw new ContractError(
          "SCHEMA_INVALID",
          `Invalid dataset id '${spec.id}': use 1-64 alphanumeric, hyphen, or underscore characters`,
        );
      }
      if (engines.has(spec.id)) {
        throw new ContractError("SCHEMA_INVALID", `Duplicate dataset id '${spec.id}'`);
      }
      const engine = await GateReadOnlyEngine.open({
        duckdbPath: spec.duckdbPath,
        semanticPath: spec.semanticPath,
        meteringPath: spec.meteringPath,
        receiptPath: spec.receiptPath,
        maxRows: options.maxRows,
        queryTimeoutMs: options.queryTimeoutMs,
        nerBackend: options.nerBackend,
        redactFreeText: options.redactFreeText,
        skipVerify: spec.skipVerify,
      });
      engines.set(spec.id, engine);
    }
  } catch (err) {
    for (const engine of engines.values()) {
      await engine.close().catch(() => {});
    }
    throw err;
  }

  const server = createServer(async (req, res) => {
    try {
      const method = (req.method ?? "GET").toUpperCase();
      const parsedUrl = new URL(req.url ?? "/", "http://localhost");
      const pathname = parsedUrl.pathname;

      if (method === "GET" && pathname === "/healthz") {
        if (allowRemote) {
          sendJsonResponse(res, 200, { ok: true });
          return;
        }
        sendJsonResponse(res, 200, {
          ok: true,
          profile,
          billingMode,
          datasets: [...engines.entries()].map(([id, eng]) => ({
            id,
            source_file: eng.meta.source_file,
            source_sha256: eng.meta.source_sha256,
            clean_row_count: eng.meta.clean_row_count,
            quarantined_conflict_rows: eng.meta.quarantined_conflict_rows,
            data_health_index: eng.meta.data_health_index,
            health_grade: eng.meta.health_grade,
            has_structured_semantic: eng.hasStructuredSemantic(),
          })),
        });
        return;
      }

      const mcpMatch = /^\/mcp\/([A-Za-z0-9_-]{1,64})$/.exec(pathname);
      if (!mcpMatch) {
        sendJsonResponse(res, 404, {
          ok: false,
          error: { code: "SCHEMA_INVALID", message: `Unknown route '${pathname}'` },
        });
        return;
      }

      const datasetId = mcpMatch[1];
      const engine = engines.get(datasetId);
      if (!engine) {
        sendJsonResponse(res, 404, {
          ok: false,
          error: { code: "SCHEMA_INVALID", message: `Unknown dataset '${datasetId}'` },
        });
        return;
      }

      if (method === "GET" || method === "DELETE") {
        // Stateless Streamable HTTP does not expose a persistent standalone SSE stream.
        sendJsonResponse(
          res,
          405,
          {
            jsonrpc: "2.0",
            error: { code: -32000, message: "Method not allowed in stateless HTTP MCP mode" },
            id: null,
          },
          { Allow: "POST" },
        );
        return;
      }

      if (method !== "POST") {
        sendJsonResponse(
          res,
          405,
          {
            jsonrpc: "2.0",
            error: { code: -32000, message: "Method not allowed" },
            id: null,
          },
          { Allow: "POST" },
        );
        return;
      }

      let parsedBody: unknown;
      try {
        parsedBody = await readJsonRequestBody(req);
      } catch (err) {
        if (err instanceof ContractError) {
          sendJsonResponse(res, 413, {
            ok: false,
            error: { code: err.code, message: err.message },
          });
          return;
        }
        sendJsonResponse(res, 400, {
          jsonrpc: "2.0",
          error: { code: -32700, message: "Parse error: invalid JSON body" },
          id: null,
        });
        return;
      }

      const { toolName, isBillableTool } = extractCalledToolInfo(parsedBody);
      const authResult = await authorizer.authorize({
        datasetId,
        toolName,
        isBillableTool,
        bearerToken: parseBearerToken(req.headers.authorization),
        paymentProof: firstHeader(req.headers["x-payment-proof"]),
        requestId: firstHeader(req.headers["x-request-id"]),
      });

      if (!authResult.allowed) {
        const extraHeaders: Record<string, string> = {};
        if (authResult.httpStatus === 401) {
          extraHeaders["WWW-Authenticate"] = 'Bearer realm="dataclinic-mcp"';
        } else if (authResult.httpStatus === 402) {
          extraHeaders["X-Payment-Required"] = "true";
        }
        sendJsonResponse(
          res,
          authResult.httpStatus,
          {
            ok: false,
            error: { code: authResult.code, message: authResult.message },
            ...(authResult.challenge ? { challenge: authResult.challenge } : {}),
          },
          extraHeaders,
        );
        return;
      }

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      const mcpServer = createGateMcpServer(engine, {
        profile,
        datasetId,
        maxOffset,
        guard,
        exporter: options.exporter,
        callerContext: {
          datasetId,
          callerId: authResult.callerId,
          quotaOverride: authResult.quotaOverride,
          paymentRef: authResult.paymentRef,
          billingMode,
          maxOffset,
          profile,
        },
      });

      let cleaned = false;
      const cleanupRequest = () => {
        if (cleaned) return;
        cleaned = true;
        void transport.close().catch(() => {});
        void mcpServer.close().catch(() => {});
      };
      res.on("close", cleanupRequest);

      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (err) {
      if (!res.headersSent) {
        const statusCode =
          err instanceof ContractError && err.code === "QUERY_REJECTED"
            ? Number((err.detail as { httpStatus?: number } | undefined)?.httpStatus ?? 400)
            : 500;
        sendJsonResponse(res, statusCode, {
          ok: false,
          error: {
            code: err instanceof ContractError ? err.code : "SCHEMA_INVALID",
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(requestedPort, host);
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const url = `http://${formattedHost}:${actualPort}`;
  const datasetIds = [...engines.keys()];

  return {
    server,
    host,
    port: actualPort,
    url,
    datasetIds,
    profile,
    billingMode,
    ...(demoToken !== undefined ? { demoToken } : {}),
    guard,
    getEngine(datasetId: string) {
      return engines.get(datasetId);
    },
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      for (const engine of engines.values()) {
        await engine.close().catch(() => {});
      }
    },
  };
}
