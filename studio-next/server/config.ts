import fs from "node:fs";
import os from "node:os";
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
  /** True when DATACLINIC_PUBLIC is set. Local `npm start` stays false. */
  publicMode: boolean;
  /** Exact browser origins allowed in addition to loopback. */
  publicOrigins: readonly string[];
}

function envString(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

/** Public hosting switch. Unset, `0`, and `false` keep the local loopback defaults. */
export function isPublicMode(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.DATACLINIC_PUBLIC?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

/**
 * Comma-separated origin list. `*` is ignored so a wildcard cannot open every site.
 * Entries that are not absolute http(s) URLs are kept for the caller to skip later.
 */
export function parsePublicOrigins(raw: string | undefined): string[] {
  if (!raw) return [];
  const origins: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed || trimmed === "*") continue;
    origins.push(trimmed);
  }
  return origins;
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const port = Number(raw);
  return Number.isFinite(port) && port >= 0 ? port : fallback;
}

export function parseCliConfig(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): StudioNextConfig {
  const publicMode = isPublicMode(env);
  // PORT is the platform signal (Cloudflare Containers sets it). Listening on
  // loopback would hide the server from the Worker proxy, so a platform PORT
  // binds all interfaces unless HOST is set explicitly.
  const platformPort = envString("PORT", env);
  let host = envString("HOST", env) ?? (publicMode || platformPort ? "0.0.0.0" : "127.0.0.1");
  let port = parsePort(platformPort ?? envString("STUDIO_NEXT_PORT", env), 4318);
  let runsDir = envString("DATACLINIC_RUNS_DIR", env)
    ? path.resolve(envString("DATACLINIC_RUNS_DIR", env)!)
    : publicMode
      ? path.join(os.tmpdir(), "dataclinic-runs")
      : path.resolve(REPO_ROOT, "runs");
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
    publicMode,
    publicOrigins: parsePublicOrigins(envString("DATACLINIC_PUBLIC_ORIGINS", env)),
  };
}

/**
 * Public containers have an ephemeral disk. Point caches at the temp dir when
 * the operator did not choose one. Local mode does not touch these variables.
 */
export function ensureRuntimeDirs(config: StudioNextConfig, env: NodeJS.ProcessEnv = process.env): void {
  fs.mkdirSync(config.runsDir, { recursive: true });
  if (!config.publicMode) return;
  if (!envString("DATACLINIC_CACHE_DIR", env) && !envString("CRAFT_CACHE_ROOT", env)) {
    env.DATACLINIC_CACHE_DIR = path.join(os.tmpdir(), "dataclinic-cache");
  }
  if (!envString("XDG_CACHE_HOME", env)) {
    env.XDG_CACHE_HOME = path.join(os.tmpdir(), "dataclinic-xdg-cache");
  }
  const cacheDir = envString("DATACLINIC_CACHE_DIR", env);
  if (cacheDir) fs.mkdirSync(cacheDir, { recursive: true });
  const xdg = envString("XDG_CACHE_HOME", env);
  if (xdg) fs.mkdirSync(xdg, { recursive: true });
}
