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

export type McpClientFormatId =
  | "cherry-studio"
  | "claude-cursor-windsurf"
  | "codex"
  | "vscode";

export interface McpClientConfigFormat {
  id: McpClientFormatId;
  label: string;
  fileName: string;
  language: "json" | "toml";
  hint: string;
  content: string;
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
 * Render the same ready stdio server for clients that use different config schemas.
 * Cherry Studio's import UI is especially sensitive to `command` and `args` being
 * copied as separate fields, so every format states that boundary explicitly.
 */
export function buildReadyMcpClientFormats(options: {
  sourceFile: string;
  duckdbPath: string;
  repoRoot?: string;
}): McpClientConfigFormat[] {
  const snippet = buildReadyMcpConfigSnippet(options);
  const [serverKey, server] = Object.entries(snippet.mcpServers)[0] ?? [];
  if (!serverKey || !server) return [];

  return [
    {
      id: "cherry-studio",
      label: "Cherry Studio",
      fileName: "mcp.cherry-studio.json",
      language: "json",
      hint: "若手动添加，command 只填命令，args 的四项分别填入；不要把整段 JSON 粘贴到参数框。",
      content: JSON.stringify(
        {
          mcpServers: {
            [serverKey]: {
              name: serverKey,
              type: "stdio",
              isActive: true,
              command: server.command,
              args: server.args,
            },
          },
        },
        null,
        2,
      ),
    },
    {
      id: "claude-cursor-windsurf",
      label: "Claude / Cursor / Windsurf",
      fileName: "mcp.claude-cursor.json",
      language: "json",
      hint: "粘贴到客户端的 mcpServers JSON 配置；命令、参数和数据库均使用绝对路径。",
      content: JSON.stringify(snippet, null, 2),
    },
    {
      id: "codex",
      label: "Codex",
      fileName: "mcp.codex.toml",
      language: "toml",
      hint: "写入 Codex 的 config.toml；stdio 服务由 Codex 独立拉起和关闭。",
      content: [
        `[mcp_servers.${serverKey}]`,
        `command = ${JSON.stringify(server.command)}`,
        `args = ${JSON.stringify(server.args, null, 2)}`,
        "",
      ].join("\n"),
    },
    {
      id: "vscode",
      label: "VS Code",
      fileName: "mcp.vscode.json",
      language: "json",
      hint: "写入工作区 .vscode/mcp.json；这份配置使用 VS Code 的 servers 结构。",
      content: JSON.stringify(
        {
          servers: {
            [serverKey]: {
              type: "stdio",
              command: server.command,
              args: server.args,
            },
          },
        },
        null,
        2,
      ),
    },
  ];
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
