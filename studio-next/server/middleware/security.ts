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

export function verifyApiSecurity(
  req: IncomingMessage,
  res: ServerResponse,
  sessionToken: string,
  urlObj: URL,
): boolean {
  if (!isLoopbackOrigin(req.headers.origin)) {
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
