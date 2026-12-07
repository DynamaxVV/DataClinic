import fs from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import type { IncomingMessage, ServerResponse } from "node:http";

interface StaticAsset {
  raw: Buffer;
  gzip: Buffer | null;
  contentType: string;
  immutable: boolean;
}

const MIME_MAP: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

export class StaticAssetServer {
  private readonly assets = new Map<string, StaticAsset>();
  private indexTemplate: string | null = null;
  private readonly distDir: string;
  private readonly brandLogoPath: string;

  constructor(distDir: string, brandLogoPath: string) {
    this.distDir = distDir;
    this.brandLogoPath = brandLogoPath;
    this.preload();
  }

  private preload(): void {
    if (fs.existsSync(this.brandLogoPath)) {
      const logoBuf = fs.readFileSync(this.brandLogoPath);
      this.assets.set("/assets-brand/logo.png", {
        raw: logoBuf,
        gzip: null,
        contentType: "image/png",
        immutable: true,
      });
    }

    if (!fs.existsSync(this.distDir)) return;

    const walk = (dir: string, urlPrefix: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const urlPath = `${urlPrefix}/${entry.name}`;
        if (entry.isDirectory()) {
          walk(full, urlPath);
        } else if (entry.isFile()) {
          const buf = fs.readFileSync(full);
          const ext = path.extname(entry.name).toLowerCase();
          const contentType = MIME_MAP[ext] ?? "application/octet-stream";
          if (urlPath === "/index.html") {
            this.indexTemplate = buf.toString("utf8");
          } else {
            const compressible =
              ext === ".js" || ext === ".css" || ext === ".svg" || ext === ".json";
            this.assets.set(urlPath, {
              raw: buf,
              gzip: compressible && buf.length >= 512 ? gzipSync(buf, { level: 6 }) : null,
              contentType,
              immutable: urlPath.startsWith("/assets/"),
            });
          }
        }
      }
    };

    walk(this.distDir, "");
  }

  serve(req: IncomingMessage, res: ServerResponse, pathname: string, sessionToken: string): boolean {
    const asset = this.assets.get(pathname);
    if (asset) {
      const acceptEncoding = String(req.headers["accept-encoding"] ?? "");
      const useGzip = Boolean(asset.gzip && acceptEncoding.includes("gzip"));
      const body = useGzip ? asset.gzip! : asset.raw;
      const headers: Record<string, string | number> = {
        "Content-Type": asset.contentType,
        "Content-Length": body.length,
        "Cache-Control": asset.immutable
          ? "public, max-age=31536000, immutable"
          : "public, max-age=300",
        "X-Content-Type-Options": "nosniff",
      };
      if (useGzip) {
        headers["Content-Encoding"] = "gzip";
        headers.Vary = "Accept-Encoding";
      }
      res.writeHead(200, headers);
      res.end(body);
      return true;
    }

    // SPA fallback for index.html
    if (pathname === "/" || !pathname.includes(".")) {
      if (!this.indexTemplate) {
        res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Frontend bundle not built yet. Run `npm run build` inside studio-next/.");
        return true;
      }
      const injected = this.indexTemplate.replace(
        "</head>",
        `<script>window.__STUDIO_TOKEN__=${JSON.stringify(sessionToken)};</script></head>`,
      );
      const htmlBuf = Buffer.from(injected, "utf8");
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": htmlBuf.length,
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(htmlBuf);
      return true;
    }

    return false;
  }
}
