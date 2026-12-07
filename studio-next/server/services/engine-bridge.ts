import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { StudioNextConfig } from "../config.js";
import { REPO_ROOT } from "../config.js";
import type { ResponseCache } from "../middleware/cache.js";

interface UpstreamStudioHandle {
  url: string;
  port: number;
  sessionToken: string;
  close(): Promise<void>;
}

export class EngineBridge {
  private handle: UpstreamStudioHandle | null = null;
  private sseReq: http.ClientRequest | null = null;

  async start(config: StudioNextConfig, cache: ResponseCache): Promise<void> {
    // Dynamically import DataClinic's core Studio engine so studio-next stays 100%
    // decoupled while reusing all DuckDB, Gate, NER, Rules, and MCP capabilities.
    const modPath = new URL("../../../src/surfaces/studio/server.ts", import.meta.url).href;
    const mod = (await import(modPath)) as {
      startStudioServer: (opts: Record<string, unknown>) => Promise<UpstreamStudioHandle>;
    };

    const handle = await mod.startStudioServer({
      host: "127.0.0.1",
      port: 0,
      runsDir: config.runsDir,
      repoRoot: REPO_ROOT,
      ...(config.rulesPath ? { rulesDirOrPath: config.rulesPath } : {}),
    });
    this.handle = handle;

    // Subscribe to upstream SSE so any background engine state change invalidates L1 cache
    this.attachInvalidationStream(cache);

    // Optional CLI auto-open (--input <file>)
    if (config.inputPath) {
      try {
        await this.requestJson("POST", "/api/session/open", {
          mode: "path",
          path: config.inputPath,
          ...(config.sheetName ? { sheet: config.sheetName } : {}),
        });
        cache.invalidateAll();
      } catch (err) {
        console.warn("[studio-next] Failed to auto-open --input:", err instanceof Error ? err.message : err);
      }
    }
  }

  get upstreamPort(): number {
    if (!this.handle) throw new Error("EngineBridge not started");
    return this.handle.port;
  }

  get upstreamToken(): string {
    if (!this.handle) throw new Error("EngineBridge not started");
    return this.handle.sessionToken;
  }

  async requestBuffer(
    method: string,
    pathWithQuery: string,
    reqHeaders: IncomingMessage["headers"] = {},
    body?: Buffer,
  ): Promise<{ statusCode: number; contentType: string; headers: http.IncomingHttpHeaders; body: Buffer }> {
    if (!this.handle) throw new Error("EngineBridge not started");
    const port = this.handle.port;
    const token = this.handle.sessionToken;

    return new Promise((resolve, reject) => {
      const headers: Record<string, string | string[]> = {
        Host: `127.0.0.1:${port}`,
        "X-Studio-Token": token,
      };
      if (reqHeaders["content-type"]) headers["Content-Type"] = String(reqHeaders["content-type"]);
      if (reqHeaders["x-filename"]) headers["X-Filename"] = String(reqHeaders["x-filename"]);
      if (reqHeaders["x-studio-session-id"]) {
        headers["X-Studio-Session-Id"] = String(reqHeaders["x-studio-session-id"]);
      }
      if (reqHeaders["x-studio-run-id"]) {
        headers["X-Studio-Run-Id"] = String(reqHeaders["x-studio-run-id"]);
      }
      if (body) headers["Content-Length"] = String(body.length);

      const upstreamReq = http.request(
        {
          hostname: "127.0.0.1",
          port,
          method,
          path: pathWithQuery,
          headers,
        },
        (upstreamRes) => {
          const chunks: Buffer[] = [];
          upstreamRes.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
          upstreamRes.on("end", () => {
            resolve({
              statusCode: upstreamRes.statusCode ?? 502,
              contentType: String(upstreamRes.headers["content-type"] ?? "application/json; charset=utf-8"),
              headers: upstreamRes.headers,
              body: Buffer.concat(chunks),
            });
          });
        },
      );

      upstreamReq.on("error", reject);
      if (body && body.length > 0) upstreamReq.write(body);
      upstreamReq.end();
    });
  }

  async requestJson(method: string, pathWithQuery: string, payload?: unknown): Promise<unknown> {
    const body = payload !== undefined ? Buffer.from(JSON.stringify(payload), "utf8") : undefined;
    const res = await this.requestBuffer(
      method,
      pathWithQuery,
      body ? { "content-type": "application/json" } : {},
      body,
    );
    return JSON.parse(res.body.toString("utf8"));
  }

  proxySse(req: IncomingMessage, res: ServerResponse): void {
    if (!this.handle) {
      res.writeHead(503);
      res.end();
      return;
    }
    const port = this.handle.port;
    const token = this.handle.sessionToken;
    const targetPath = `/api/events?token=${encodeURIComponent(token)}`;

    const upstreamReq = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method: "GET",
        path: targetPath,
        headers: {
          Host: `127.0.0.1:${port}`,
          Accept: "text/event-stream",
        },
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        upstreamRes.pipe(res);
      },
    );

    upstreamReq.on("error", () => {
      if (!res.writableEnded) res.end();
    });
    req.on("close", () => {
      upstreamReq.destroy();
    });
    upstreamReq.end();
  }

  proxyRawUpload(
    req: IncomingMessage,
    res: ServerResponse,
    pathWithQuery: string,
    onComplete: () => void,
  ): void {
    if (!this.handle) {
      res.writeHead(503);
      res.end();
      return;
    }
    const port = this.handle.port;
    const token = this.handle.sessionToken;
    const headers: Record<string, string> = {
      Host: `127.0.0.1:${port}`,
      "X-Studio-Token": token,
    };
    if (req.headers["content-type"]) headers["Content-Type"] = String(req.headers["content-type"]);
    if (req.headers["content-length"]) headers["Content-Length"] = String(req.headers["content-length"]);
    if (req.headers["x-filename"]) headers["X-Filename"] = String(req.headers["x-filename"]);
    if (req.headers["x-upload-role"]) headers["X-Upload-Role"] = String(req.headers["x-upload-role"]);
    if (req.headers["x-run-id"]) headers["X-Run-Id"] = String(req.headers["x-run-id"]);

    const upstreamReq = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method: req.method ?? "POST",
        path: pathWithQuery,
        headers,
      },
      (upstreamRes) => {
        onComplete();
        res.writeHead(upstreamRes.statusCode ?? 502, {
          "Content-Type": String(upstreamRes.headers["content-type"] ?? "application/json; charset=utf-8"),
          "Cache-Control": "no-store",
        });
        upstreamRes.pipe(res);
      },
    );

    upstreamReq.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: { code: "UPSTREAM_ERROR", message: err.message } }));
      }
    });
    req.pipe(upstreamReq);
  }

  private attachInvalidationStream(cache: ResponseCache): void {
    if (!this.handle) return;
    const port = this.handle.port;
    const token = this.handle.sessionToken;

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method: "GET",
        path: `/api/events?token=${encodeURIComponent(token)}`,
        headers: { Host: `127.0.0.1:${port}`, Accept: "text/event-stream" },
      },
      (res) => {
        res.on("data", (chunk: Buffer) => {
          const text = chunk.toString("utf8");
          if (text.includes("event: ") && !text.includes("event: task_progress")) {
            cache.invalidateAll();
          }
        });
      },
    );
    req.on("error", () => {
      // Ignore during shutdown
    });
    req.end();
    this.sseReq = req;
  }

  async close(): Promise<void> {
    if (this.sseReq) {
      this.sseReq.destroy();
      this.sseReq = null;
    }
    if (this.handle) {
      await this.handle.close();
      this.handle = null;
    }
  }
}
