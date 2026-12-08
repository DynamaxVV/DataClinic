import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { REPO_ROOT, STUDIO_NEXT_ROOT, ensureRuntimeDirs, parseCliConfig } from "./config.js";
import { ResponseCache } from "./middleware/cache.js";
import { verifyApiSecurity } from "./middleware/security.js";
import { handleApiRequest } from "./routes/api.js";
import { StaticAssetServer } from "./routes/static.js";
import { EngineBridge } from "./services/engine-bridge.js";

async function main(): Promise<void> {
  // Ensure relative paths (e.g., examples/sample-data/...) resolve against the DataClinic repo root
  if (process.cwd() === STUDIO_NEXT_ROOT) {
    process.chdir(REPO_ROOT);
  }
  const config = parseCliConfig(process.argv.slice(2));
  ensureRuntimeDirs(config);
  const sessionToken = randomBytes(32).toString("hex");
  const cache = new ResponseCache(200);
  const bridge = new EngineBridge();
  const staticAssets = new StaticAssetServer(config.webDistDir, config.brandLogoPath);

  console.log("[studio-next] Booting DataClinic core engine bridge...");
  await bridge.start(config, cache);

  const server = createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url ?? "/", `http://${req.headers.host ?? `${config.host}:${config.port}`}`);

      if (
        (req.method === "GET" || req.method === "HEAD") &&
        (urlObj.pathname === "/health" || urlObj.pathname === "/healthz")
      ) {
        const body = JSON.stringify({ ok: true });
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(body),
          "Cache-Control": "no-store",
        });
        res.end(req.method === "HEAD" ? undefined : body);
        return;
      }

      if (urlObj.pathname.startsWith("/api/")) {
        if (
          !verifyApiSecurity(req, res, sessionToken, urlObj, {
            publicOrigins: config.publicOrigins,
            allowRequestHost: config.publicMode,
          })
        ) {
          return;
        }
        await handleApiRequest(req, res, urlObj, bridge, cache, config.runsDir);
        return;
      }

      if (staticAssets.serve(req, res, urlObj.pathname, sessionToken)) {
        return;
      }

      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            ok: false,
            error: {
              code: "INTERNAL_ERROR",
              message: err instanceof Error ? err.message : String(err),
            },
          }),
        );
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : config.port;
  const url = `http://${config.host}:${actualPort}`;
  console.log(`DataClinic Studio Next listening on ${url}`);
  console.log(`[studio-next] Runs directory: ${config.runsDir}`);
  console.log(`[studio-next] Public mode: ${config.publicMode ? "on" : "off"}`);
  if (config.publicOrigins.length > 0) {
    console.log(`[studio-next] Allowed public origins: ${config.publicOrigins.join(", ")}`);
  }

  if (config.openBrowser) {
    execFile("open", [url], () => {});
  }

  const shutdown = async () => {
    console.log("\n[studio-next] Shutting down...");
    server.close();
    await bridge.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

void main().catch((err) => {
  console.error("[studio-next] Fatal startup error:", err);
  process.exit(1);
});
