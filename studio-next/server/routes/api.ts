import fs from "node:fs";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { performance } from "node:perf_hooks";
import type { CaseSummary, GroupCaseItem, StudioState } from "../../shared/types.js";
import { ResponseCache, sendCachedOrBody } from "../middleware/cache.js";
import type { EngineBridge } from "../services/engine-bridge.js";

const CACHEABLE_GET_PREFIXES = [
  "/api/state",
  "/api/runs",
  "/api/sources/recent",
  "/api/demo-presets",
  "/api/cases",
  "/api/rules",
  "/api/verify",
  "/api/outbound",
  "/api/mcp-config",
  "/api/session/raw-rows",
  "/api/settings/llm",
  "/api/settings/gateway",
];

function isCacheableGet(pathname: string): boolean {
  return CACHEABLE_GET_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

async function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function normalizeManifestStatus(raw: unknown): CaseSummary["status"] {
  const s = String(raw ?? "AWAITING_HUMAN").trim();
  const map: Record<string, CaseSummary["status"]> = {
    awaiting_human: "AWAITING_HUMAN",
    pending_review: "AWAITING_HUMAN",
    approved_auto: "AUTO_APPROVED",
    approved_human: "APPROVED",
    approved: "APPROVED",
    quarantined: "QUARANTINED",
    rejected: "REJECTED",
    skipped: "REJECTED",
    rule_drafted: "RULE_DRAFTED",
    compiled: "COMPILED",
    archived: "ARCHIVED",
    detected: "DETECTED",
    trialed: "TRIALED",
    stale: "STALE",
  };
  return map[s.toLowerCase()] ?? (s as CaseSummary["status"]);
}

function readInactiveRunManifestCases(
  runsDir: string,
  runId: string,
  fileName: string,
): GroupCaseItem[] {
  if (!runId || path.basename(runId) !== runId || runId.includes("..")) return [];
  const manifestPath = path.join(runsDir, runId, "cases_manifest.json");
  if (!fs.existsSync(manifestPath)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as unknown;
    const list = Array.isArray(raw)
      ? raw
      : raw && typeof raw === "object" && Array.isArray((raw as { cases?: unknown }).cases)
        ? ((raw as { cases: unknown[] }).cases)
        : [];
    return list
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
      .map((item) => {
        const uiHints =
          item.uiHints && typeof item.uiHints === "object"
            ? (item.uiHints as Record<string, unknown>)
            : {};
        const cols = Array.isArray(uiHints.columns)
          ? uiHints.columns.map((c) => String(c))
          : Array.isArray(item.columns)
            ? item.columns.map((c) => String(c))
            : [];
        const status = normalizeManifestStatus(item.status);
        return {
          caseId: String(item.caseId ?? ""),
          findingId: typeof item.findingId === "string" ? item.findingId : undefined,
          sourceSha256: String(item.sourceSha256 ?? ""),
          status,
          updatedAt: String(item.updatedAt ?? ""),
          uiHints,
          caseVersion: "",
          allowedTransitions: [],
          canApprove: false,
          canQuarantine: false,
          title:
            typeof uiHints.title === "string"
              ? uiHints.title
              : typeof item.title === "string"
                ? item.title
                : String(item.caseId ?? "未命名案卷"),
          affectedCount:
            typeof uiHints.affectedCount === "number"
              ? uiHints.affectedCount
              : typeof item.affectedCount === "number"
                ? item.affectedCount
                : undefined,
          columns: cols,
          issueKind:
            typeof uiHints.kind === "string"
              ? uiHints.kind
              : typeof item.kind === "string"
                ? item.kind
                : undefined,
          severity:
            typeof uiHints.severity === "string"
              ? uiHints.severity
              : typeof item.severity === "string"
                ? item.severity
                : undefined,
          evidenceCount: 0,
          trialDiffs: [],
          runId,
          fileName,
          isActiveTable: false,
        };
      });
  } catch {
    return [];
  }
}

export async function handleApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  urlObj: URL,
  bridge: EngineBridge,
  cache: ResponseCache,
  runsDir = "",
): Promise<void> {
  const method = req.method ?? "GET";
  const pathname = urlObj.pathname;
  const pathWithQuery = `${pathname}${urlObj.search}`;

  // Built-in performance telemetry endpoint
  if (method === "GET" && pathname === "/api/v2/metrics") {
    const payload = JSON.stringify({ ok: true, data: cache.getMetrics() });
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(payload);
    return;
  }

  // Unified multi-table group cases endpoint (aggregates cases across all tables in tableGroup)
  if (method === "GET" && pathname === "/api/v2/group-cases") {
    const cachedState = cache.get("/api/state");
    let stateObj: StudioState | null = null;
    if (cachedState) {
      const parsed = JSON.parse(cachedState.body.toString("utf8")) as { data?: StudioState };
      stateObj = parsed.data ?? null;
    } else {
      const upstream = await bridge.requestBuffer("GET", "/api/state", req.headers);
      if (upstream.statusCode >= 200 && upstream.statusCode < 300) {
        cache.set("/api/state", upstream.statusCode, upstream.contentType, upstream.body);
        const parsed = JSON.parse(upstream.body.toString("utf8")) as { data?: StudioState };
        stateObj = parsed.data ?? null;
      }
    }

    const activeRunId = stateObj?.runId ?? null;
    const activeFileName = stateObj?.sourceFile ?? "";
    const activeCases: GroupCaseItem[] = (stateObj?.cases ?? []).map((c) => ({
      ...c,
      runId: activeRunId ?? "",
      fileName: activeFileName,
      isActiveTable: true,
    }));

    const tg = stateObj?.tableGroup;
    let allCases: GroupCaseItem[] = activeCases;
    if (tg && Array.isArray(tg.tables) && tg.tables.length > 1 && runsDir) {
      allCases = [];
      for (const tbl of tg.tables) {
        if (tbl.runId === activeRunId) {
          allCases.push(
            ...activeCases.map((c) => ({
              ...c,
              fileName: tbl.fileName || activeFileName,
            })),
          );
        } else {
          allCases.push(...readInactiveRunManifestCases(runsDir, tbl.runId, tbl.fileName));
        }
      }
    }

    const totalPendingCount = allCases.filter(
      (c) =>
        c.status === "AWAITING_HUMAN" ||
        c.status === "RULE_DRAFTED" ||
        c.status === "DETECTED" ||
        c.status === "TRIALED",
    ).length;

    const payload = JSON.stringify({
      ok: true,
      data: {
        groupId: tg?.groupId ?? null,
        activeRunId,
        totalPendingCount,
        cases: allCases,
      },
    });
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(payload);
    return;
  }

  // SSE stream passthrough
  if (method === "GET" && pathname === "/api/events") {
    bridge.proxySse(req, res);
    return;
  }

  // Streaming binary upload passthrough
  if (method === "POST" && pathname === "/api/sources/upload") {
    bridge.proxyRawUpload(req, res, pathWithQuery, () => cache.invalidateAll());
    return;
  }

  // Binary / HTML file downloads (bypass L1 JSON cache)
  if (
    method === "GET" &&
    (pathname === "/api/export-delivery/download" || pathname === "/api/export-replay")
  ) {
    const upstreamParams = new URLSearchParams(urlObj.search);
    upstreamParams.delete("token");
    const requestedSessionId = upstreamParams.get("sessionId");
    const forwardHeaders: IncomingMessage["headers"] = { ...req.headers };
    if (requestedSessionId && !forwardHeaders["x-studio-session-id"]) {
      forwardHeaders["x-studio-session-id"] = requestedSessionId;
    }
    const qs = upstreamParams.toString();
    const upstreamPath = qs ? `${pathname}?${qs}` : pathname;
    const upstream = await bridge.requestBuffer("GET", upstreamPath, forwardHeaders);
    const outHeaders: Record<string, string | number> = {
      "Content-Type": upstream.contentType,
      "Content-Length": upstream.body.length,
      "Cache-Control": "no-store",
    };
    if (upstream.headers["content-disposition"]) {
      outHeaders["Content-Disposition"] = String(upstream.headers["content-disposition"]);
    }
    res.writeHead(upstream.statusCode, outHeaders);
    res.end(upstream.body);
    return;
  }

  // High-speed L1 cached GET endpoints (ETag + 304 + pre-gzipped buffers)
  if (method === "GET" && isCacheableGet(pathname)) {
    const start = performance.now();
    const cached = cache.get(pathWithQuery);
    if (cached) {
      const elapsed = performance.now() - start;
      cache.recordHit(elapsed);
      sendCachedOrBody(req, res, cached, "hit", elapsed);
      return;
    }

    const upstream = await bridge.requestBuffer("GET", pathWithQuery, req.headers);
    const elapsed = performance.now() - start;
    cache.recordMiss(elapsed);

    if (upstream.statusCode >= 200 && upstream.statusCode < 300) {
      const entry = cache.set(pathWithQuery, upstream.statusCode, upstream.contentType, upstream.body);
      sendCachedOrBody(req, res, entry, "miss", elapsed);
      return;
    }

    res.writeHead(upstream.statusCode, {
      "Content-Type": upstream.contentType,
      "Content-Length": upstream.body.length,
      "Cache-Control": "no-store",
      "Server-Timing": `gateway;dur=${elapsed.toFixed(2)};desc="Engine-Error"`,
    });
    res.end(upstream.body);
    return;
  }

  // Mutating or uncached requests: forward directly and invalidate cache on write
  const start = performance.now();
  const body = method === "GET" || method === "HEAD" ? undefined : await readRequestBody(req);
  const upstream = await bridge.requestBuffer(method, pathWithQuery, req.headers, body);
  const elapsed = performance.now() - start;

  if (method !== "GET" && method !== "HEAD" && pathname !== "/api/probe-query") {
    cache.invalidateAll();
  }

  res.writeHead(upstream.statusCode, {
    "Content-Type": upstream.contentType,
    "Content-Length": upstream.body.length,
    "Cache-Control": "no-store",
    "Server-Timing": `gateway;dur=${elapsed.toFixed(2)};desc="Engine-Mutate"`,
  });
  res.end(upstream.body);
}
