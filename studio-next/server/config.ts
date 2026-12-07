import path from "node:path";
import { fileURLToPath } from "node:url";

const serverDir = path.dirname(fileURLToPath(import.meta.url));
export const STUDIO_NEXT_ROOT = path.resolve(serverDir, "..");
export const REPO_ROOT = path.resolve(STUDIO_NEXT_ROOT, "..");

export interface StudioNextConfig {
  host: string;
  port: number;
  runsDir: string;
  inputPath?: string;
  rulesPath?: string;
  sheetName?: string;
  openBrowser: boolean;
  webDistDir: string;
  brandLogoPath: string;
}

export function parseCliConfig(argv: readonly string[]): StudioNextConfig {
  let host = "127.0.0.1";
  let port = Number(process.env.STUDIO_NEXT_PORT ?? 4318);
  let runsDir = path.resolve(REPO_ROOT, "runs");
  let inputPath: string | undefined;
  let rulesPath: string | undefined;
  let sheetName: string | undefined;
  let openBrowser = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--port" && next) {
      port = Number(next);
      i += 1;
    } else if (arg === "--host" && next) {
      host = next;
      i += 1;
    } else if (arg === "--runs-dir" && next) {
      runsDir = path.resolve(next);
      i += 1;
    } else if (arg === "--input" && next) {
      inputPath = path.resolve(next);
      i += 1;
    } else if (arg === "--rules" && next) {
      rulesPath = path.resolve(next);
      i += 1;
    } else if (arg === "--sheet" && next) {
      sheetName = next;
      i += 1;
    } else if (arg === "--open") {
      openBrowser = true;
    }
  }

  return {
    host,
    port: Number.isFinite(port) && port >= 0 ? port : 4318,
    runsDir,
    inputPath,
    rulesPath,
    sheetName,
    openBrowser,
    webDistDir: path.join(STUDIO_NEXT_ROOT, "web", "dist"),
    brandLogoPath: path.join(REPO_ROOT, "docs", "showcase", "media", "logo-512-gallery.png"),
  };
}
