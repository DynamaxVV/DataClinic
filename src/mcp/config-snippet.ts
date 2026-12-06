import path from "node:path";
import { fileURLToPath } from "node:url";

export interface McpServerEntry {
  command: string;
  args: string[];
}

export interface McpConfigSnippet {
  mcpServers: Record<string, McpServerEntry>;
}

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(MODULE_DIR, "..", "..");

export function resolveRepoRoot(overrideRoot?: string): string {
  return overrideRoot ? path.resolve(overrideRoot) : DEFAULT_REPO_ROOT;
}

export function resolveLocalTsxBin(repoRoot?: string): string {
  const root = resolveRepoRoot(repoRoot);
  const binName = process.platform === "win32" ? "tsx.cmd" : "tsx";
  return path.join(root, "node_modules", ".bin", binName);
}

export function formatMcpServerKey(sourceFile: string): string {
  const baseName =
    path
      .basename(sourceFile, path.extname(sourceFile))
      .replace(/[^a-zA-Z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "dataset";
  return `dataclinic-${baseName}`;
}

/**
 * Build a ready-to-paste stdio MCP config snippet using the repository's local
 * `node_modules/.bin/tsx` binary so clients launched from any CWD (e.g. `$HOME`)
 * do not fail with `ERR_MODULE_NOT_FOUND` on `tsx/esm`.
 */
export function buildReadyMcpConfigSnippet(options: {
  sourceFile: string;
  duckdbPath: string;
  repoRoot?: string;
}): McpConfigSnippet {
  const root = resolveRepoRoot(options.repoRoot);
  const tsxBin = resolveLocalTsxBin(root);
  const cliAbs = path.join(root, "src", "cli.ts");
  const dbAbs = path.resolve(options.duckdbPath);
  const serverKey = formatMcpServerKey(options.sourceFile);
  return {
    mcpServers: {
      [serverKey]: {
        command: tsxBin,
        args: [cliAbs, "mcp", "--db", dbAbs],
      },
    },
  };
}

/**
 * Build a sanitized placeholder MCP config snippet safe for screenshots,
 * unauthenticated previews, or external sharing (zero host paths).
 */
export function buildSanitizedMcpConfigSnippet(sourceFile: string): McpConfigSnippet {
  const serverKey = formatMcpServerKey(sourceFile);
  return {
    mcpServers: {
      [serverKey]: {
        command: "<DATACLINIC_ROOT>/node_modules/.bin/tsx",
        args: [
          "<DATACLINIC_ROOT>/src/cli.ts",
          "mcp",
          "--db",
          "<GATE_DB>/verified_gate.duckdb",
        ],
      },
    },
  };
}
