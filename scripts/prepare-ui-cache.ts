import fs from "node:fs";
import path from "node:path";
import { resolveCacheRoot } from "../src/cache.js";

function ensureUiCacheSymlink(): void {
  const cacheRoot = resolveCacheRoot();
  const observableCacheDir = path.join(cacheRoot, "observable-cache");
  const stagingDir = path.join(cacheRoot, "ui-staging");
  fs.mkdirSync(observableCacheDir, { recursive: true });
  fs.mkdirSync(stagingDir, { recursive: true });

  const uiDir = path.resolve("ui");
  fs.mkdirSync(uiDir, { recursive: true });

  const linkPath = path.join(uiDir, ".observablehq");
  const desiredTarget = path.resolve(observableCacheDir);

  let stat: fs.Stats | null = null;
  try {
    stat = fs.lstatSync(linkPath);
  } catch {
    stat = null;
  }

  if (!stat) {
    fs.symlinkSync(desiredTarget, linkPath, "dir");
    return;
  }

  if (stat.isSymbolicLink()) {
    const rawTarget = fs.readlinkSync(linkPath);
    const resolvedTarget = path.resolve(path.dirname(linkPath), rawTarget);
    if (resolvedTarget === desiredTarget && fs.existsSync(linkPath)) {
      return;
    }
    fs.unlinkSync(linkPath);
    fs.symlinkSync(desiredTarget, linkPath, "dir");
    return;
  }

  if (stat.isDirectory()) {
    const entries = fs.readdirSync(linkPath);
    if (entries.length === 0) {
      fs.rmdirSync(linkPath);
      fs.symlinkSync(desiredTarget, linkPath, "dir");
      return;
    }
    throw new Error(
      `Refusing to overwrite non-empty local directory at ${linkPath}; move or remove it so cache stays on ${desiredTarget}`,
    );
  }

  throw new Error(`Unexpected file at ${linkPath}; expected symlink to ${desiredTarget}`);
}

ensureUiCacheSymlink();
