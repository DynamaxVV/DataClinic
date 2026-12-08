import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function constantTimeEqual(expected: string, supplied: string | undefined): boolean {
  if (!supplied) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(supplied, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function isLoopbackOrigin(originHeader: string | undefined): boolean {
  if (originHeader === undefined) return true;
  if (!originHeader || originHeader === "null") return false;
  try {
    const parsed = new URL(originHeader);
    return parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export interface OriginPolicy {
  publicOrigins?: readonly string[];
  /** When set, an origin whose host matches the request host is allowed. */
  allowRequestHost?: boolean;
  requestHost?: string;
  /** When set, a request-host match must use this scheme (`http` or `https`). */
  requestProto?: "http" | "https";
}

export interface ApiSecurityOptions {
  publicOrigins?: readonly string[];
  allowRequestHost?: boolean;
}

function headerOne(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function effectivePort(url: URL): string {
  if (url.port) return url.port;
  if (url.protocol === "https:") return "443";
  if (url.protocol === "http:") return "80";
  return "";
}

function isBareHttpOrigin(url: URL): boolean {
  if (url.username || url.password || url.search || url.hash) return false;
  if (url.pathname !== "/" && url.pathname !== "") return false;
  return url.protocol === "http:" || url.protocol === "https:";
}

/** Hostname from `X-Forwarded-Host` (set by the Worker) or the raw Host header. */
export function publicRequestHost(req: IncomingMessage): string | undefined {
  const forwarded = headerOne(req.headers["x-forwarded-host"]);
  const raw = (forwarded ?? headerOne(req.headers.host) ?? "").split(",")[0]?.trim() ?? "";
  if (!raw) return undefined;
  try {
    return new URL(`http://${raw}`).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

export function publicRequestProto(req: IncomingMessage): "http" | "https" | undefined {
  const raw = headerOne(req.headers["x-forwarded-proto"])?.split(",")[0]?.trim().toLowerCase();
  if (raw === "http" || raw === "https") return raw;
  return undefined;
}

export function isAllowedOrigin(originHeader: string | undefined, policy: OriginPolicy = {}): boolean {
  if (isLoopbackOrigin(originHeader)) return true;
  if (!originHeader || originHeader === "null") return false;
  let parsed: URL;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }
  if (!isBareHttpOrigin(parsed)) return false;

  for (const allowed of policy.publicOrigins ?? []) {
    let candidate: URL;
    try {
      candidate = new URL(allowed);
    } catch {
      continue;
    }
    if (!isBareHttpOrigin(candidate)) continue;
    if (
      candidate.protocol === parsed.protocol &&
      candidate.hostname.toLowerCase() === parsed.hostname.toLowerCase() &&
      effectivePort(candidate) === effectivePort(parsed)
    ) {
      return true;
    }
  }

  if (!policy.allowRequestHost || !policy.requestHost) return false;
  if (parsed.hostname.toLowerCase() !== policy.requestHost.toLowerCase()) return false;
  if (policy.requestProto && parsed.protocol !== `${policy.requestProto}:`) return false;
  return true;
}

export function verifyApiSecurity(
  req: IncomingMessage,
  res: ServerResponse,
  sessionToken: string,
  urlObj: URL,
  options: ApiSecurityOptions = {},
): boolean {
  const originHeader = headerOne(req.headers.origin);
  const allowed = isAllowedOrigin(originHeader, {
    publicOrigins: options.publicOrigins,
    allowRequestHost: options.allowRequestHost,
    requestHost: options.allowRequestHost ? publicRequestHost(req) : undefined,
    requestProto: options.allowRequestHost ? publicRequestProto(req) : undefined,
  });
  if (!allowed) {
    res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: { code: "FORBIDDEN", message: "Disallowed Origin" } }));
    return false;
  }

  const headerToken =
    typeof req.headers["x-studio-token"] === "string"
      ? req.headers["x-studio-token"]
      : undefined;
  const queryToken = urlObj.searchParams.get("token") ?? undefined;
  const allowQueryToken =
    req.method === "GET" &&
    (urlObj.pathname === "/api/events" ||
      urlObj.pathname === "/api/export-replay" ||
      urlObj.pathname === "/api/export-delivery/download");

  const valid =
    constantTimeEqual(sessionToken, headerToken) ||
    (allowQueryToken && constantTimeEqual(sessionToken, queryToken));

  if (!valid) {
    res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: { code: "UNAUTHORIZED", message: "Invalid X-Studio-Token" } }));
    return false;
  }

  return true;
}
