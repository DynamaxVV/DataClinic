import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { PerfMetrics } from "../../shared/types.js";

export interface CachedResponseEntry {
  key: string;
  statusCode: number;
  contentType: string;
  body: Buffer;
  gzipBody: Buffer | null;
  etag: string;
  storedAt: number;
}

export class ResponseCache {
  private readonly entries = new Map<string, CachedResponseEntry>();
  private readonly maxEntries: number;
  private hits = 0;
  private misses = 0;
  private totalLatencyMs = 0;
  private sampleCount = 0;
  private lastServerTimingMs = 0;

  constructor(maxEntries = 160) {
    this.maxEntries = maxEntries;
  }

  get(key: string): CachedResponseEntry | undefined {
    const found = this.entries.get(key);
    if (!found) return undefined;
    // LRU touch
    this.entries.delete(key);
    this.entries.set(key, found);
    return found;
  }

  set(key: string, statusCode: number, contentType: string, body: Buffer): CachedResponseEntry {
    const etag = `W/"${createHash("sha256").update(body).digest("hex").slice(0, 20)}"`;
    const gzipBody = body.length >= 1024 ? gzipSync(body, { level: 6 }) : null;
    const entry: CachedResponseEntry = {
      key,
      statusCode,
      contentType,
      body,
      gzipBody,
      etag,
      storedAt: Date.now(),
    };
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, entry);
    return entry;
  }

  invalidateAll(): void {
    this.entries.clear();
  }

  invalidatePrefix(prefix: string): void {
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
  }

  recordHit(latencyMs: number): void {
    this.hits += 1;
    this.recordLatency(latencyMs);
  }

  recordMiss(latencyMs: number): void {
    this.misses += 1;
    this.recordLatency(latencyMs);
  }

  private recordLatency(latencyMs: number): void {
    this.lastServerTimingMs = Number(latencyMs.toFixed(2));
    this.totalLatencyMs += latencyMs;
    this.sampleCount += 1;
  }

  getMetrics(): PerfMetrics {
    const total = this.hits + this.misses;
    return {
      cacheHits: this.hits,
      cacheMisses: this.misses,
      hitRatio: total > 0 ? Number(((this.hits / total) * 100).toFixed(1)) : 0,
      avgLatencyMs:
        this.sampleCount > 0 ? Number((this.totalLatencyMs / this.sampleCount).toFixed(2)) : 0,
      lastServerTimingMs: this.lastServerTimingMs,
    };
  }
}

export function sendCachedOrBody(
  req: IncomingMessage,
  res: ServerResponse,
  entry: CachedResponseEntry,
  source: "hit" | "miss",
  elapsedMs: number,
): void {
  const ifNoneMatch = req.headers["if-none-match"];
  const serverTiming = `gateway;dur=${elapsedMs.toFixed(2)};desc="${source === "hit" ? "L1-Cache-Hit" : "Engine-Compute"}"`;

  if (ifNoneMatch && ifNoneMatch === entry.etag) {
    res.writeHead(304, {
      ETag: entry.etag,
      "Cache-Control": "no-cache",
      "X-Studio-Cache": "HIT-304",
      "Server-Timing": serverTiming,
    });
    res.end();
    return;
  }

  const acceptEncoding = String(req.headers["accept-encoding"] ?? "");
  const useGzip = Boolean(entry.gzipBody && acceptEncoding.includes("gzip"));
  const payload = useGzip ? entry.gzipBody! : entry.body;

  const headers: Record<string, string | number> = {
    "Content-Type": entry.contentType,
    "Content-Length": payload.length,
    ETag: entry.etag,
    "Cache-Control": "no-cache",
    "X-Studio-Cache": source === "hit" ? "HIT" : "MISS",
    "Server-Timing": serverTiming,
    "X-Content-Type-Options": "nosniff",
  };
  if (useGzip) {
    headers["Content-Encoding"] = "gzip";
    headers.Vary = "Accept-Encoding";
  }

  res.writeHead(entry.statusCode, headers);
  res.end(payload);
}
