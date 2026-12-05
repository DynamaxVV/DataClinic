import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { TableProfile } from "./types.js";

const DEFAULT_ECACHE_SYMLINK = "/Volumes/E/cache";
const DEFAULT_ECACHE_MOUNT = "/Volumes/ECache";

export function resolveCacheRoot(overrideDir?: string): string {
  if (overrideDir) {
    fs.mkdirSync(overrideDir, { recursive: true });
    return overrideDir;
  }
  const envRoot = process.env.CRAFT_CACHE_ROOT;
  if (envRoot) {
    const projectDir = path.join(envRoot, "DataClinic");
    fs.mkdirSync(projectDir, { recursive: true });
    return projectDir;
  }
  if (!fs.existsSync(DEFAULT_ECACHE_MOUNT) || !fs.existsSync(DEFAULT_ECACHE_SYMLINK)) {
    throw new Error(
      "Shared cache is unavailable: run `source /Volumes/E/cache-env.sh` first so /Volumes/ECache and /Volumes/E/cache are mounted.",
    );
  }
  const projectDir = path.join(DEFAULT_ECACHE_SYMLINK, "DataClinic");
  fs.mkdirSync(projectDir, { recursive: true });
  return projectDir;
}

export function computeSnapshotKey(
  absPath: string,
  size: number,
  mtimeMs: number,
  pluginSalt = "none",
): string {
  return createHash("sha256")
    .update(`${absPath}:${size}:${mtimeMs}:${pluginSalt}:v3`)
    .digest("hex")
    .slice(0, 24);
}

export interface SnapshotCachePaths {
  key: string;
  sqlitePath: string;
  profilePath: string;
}

export function getSnapshotCachePaths(
  cacheRoot: string,
  absPath: string,
  pluginSalt = "none",
): SnapshotCachePaths {
  const stat = fs.statSync(absPath);
  const key = computeSnapshotKey(absPath, stat.size, stat.mtimeMs, pluginSalt);
  const dir = path.join(cacheRoot, "snapshots");
  fs.mkdirSync(dir, { recursive: true });
  return {
    key,
    sqlitePath: path.join(dir, `${key}.sqlite`),
    profilePath: path.join(dir, `${key}.profile.json`),
  };
}

export function readCachedSnapshot(paths: SnapshotCachePaths): TableProfile | null {
  if (!fs.existsSync(paths.sqlitePath) || !fs.existsSync(paths.profilePath)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(paths.profilePath, "utf8");
    return JSON.parse(raw) as TableProfile;
  } catch {
    return null;
  }
}

export function writeFileAtomic(targetPath: string, data: string | Buffer): void {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, data);
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fs.existsSync(tmpPath)) {
      fs.rmSync(tmpPath, { force: true });
    }
    throw err;
  }
}

export function safeRemoveFile(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) {
      fs.rmSync(filePath, { force: true });
    }
  } catch {
    // Ignore cleanup errors
  }
}
