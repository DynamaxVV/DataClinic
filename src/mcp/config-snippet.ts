import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface McpServerEntry {
  command: string;
  args: string[];
}

export interface McpConfigSnippet {
  mcpServers: Record<string, McpServerEntry>;
}

export interface HttpMcpServerEntry {
  type: "streamable-http";
  url: string;
  headers: Record<string, string>;
}

export interface HttpMcpConfigSnippet {
  mcpServers: Record<string, HttpMcpServerEntry>;
}

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

function findRepoRoot(startDir: string): string {
  let cur = startDir;
  for (let i = 0; i < 4; i += 1) {
    if (fs.existsSync(path.join(cur, "package.json"))) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.resolve(startDir, "..", "..");
}

const DEFAULT_REPO_ROOT = findRepoRoot(MODULE_DIR);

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
 * Build a ready-to-paste stdio MCP config snippet. Prefers compiled `dist/src/cli.js`
 * when present so external clients run directly via Node without needing `tsx`.
 */
export function buildReadyMcpConfigSnippet(options: {
  sourceFile: string;
  duckdbPath: string;
  repoRoot?: string;
}): McpConfigSnippet {
  const root = resolveRepoRoot(options.repoRoot);
  const distCliAbs = path.join(root, "dist", "src", "cli.js");
  const dbAbs = path.resolve(options.duckdbPath);
  const serverKey = formatMcpServerKey(options.sourceFile);
  if (fs.existsSync(distCliAbs)) {
    return {
      mcpServers: {
        [serverKey]: {
          command: process.execPath,
          args: [distCliAbs, "mcp", "--db", dbAbs],
        },
      },
    };
  }
  const tsxBin = resolveLocalTsxBin(root);
  const cliAbs = path.join(root, "src", "cli.ts");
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

/**
 * Build a Streamable HTTP MCP client config snippet for remote/team platforms (Dify/n8n/Cursor).
 */
export function buildHttpMcpConfigSnippet(options: {
  datasetId: string;
  url: string;
  bearerTokenPlaceholder?: string;
}): HttpMcpConfigSnippet {
  const safeId = options.datasetId.replace(/[^a-zA-Z0-9_-]+/g, "-") || "dataset";
  const token = options.bearerTokenPlaceholder ?? "<BEARER_TOKEN>";
  return {
    mcpServers: {
      [`dataclinic-${safeId}`]: {
        type: "streamable-http",
        url: options.url,
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    },
  };
}
