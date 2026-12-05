import { redactProfileForPrompt } from "../redaction.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import type { RoleMetrics, RunMetrics, TableProfile, VerifiedFinding } from "../types.js";

export function readOutboundPayloadHash(file: string, sourceHash: string, expectedHash?: string): string | undefined {
  if (!fs.existsSync(file)) {
    if (expectedHash) throw new Error("Outbound audit payload is missing");
    return undefined;
  }
  const audit = JSON.parse(fs.readFileSync(file, "utf8")) as {source_sha256?: string; payload_sha256?: string; request_payload?: unknown};
  const serialized = JSON.stringify(audit.request_payload);
  if (!serialized || audit.source_sha256 !== sourceHash || audit.payload_sha256 !== createHash("sha256").update(serialized).digest("hex") || (expectedHash && audit.payload_sha256 !== expectedHash)) {
    throw new Error("Outbound audit payload hash or source mismatch");
  }
  return audit.payload_sha256;
}

export function formatProfileForPrompt(
  profile: TableProfile,
  preDetected: VerifiedFinding[],
  taskGoal?: string,
  promptHint?: string,
): string {
  const redacted = redactProfileForPrompt(profile);

  const parts: string[] = [];
  if (taskGoal) {
    parts.push(`## Task Goal & Scope\n${taskGoal}`);
  }
  if (promptHint) {
    parts.push(`## Domain Context\n${promptHint}`);
  }
  parts.push(
    `## Table Overview\n- Table: \`dataset\` (${profile.rowCount} rows, malformed isolated: ${profile.malformedRowCount})\n- Primary key column to return in submit_finding SQL: \`${profile.primaryKey}\`${
      redacted.sensitiveColumns.length > 0
        ? `\n- Redacted PII columns (cell values masked to [REDACTED] in LLM views): ${redacted.sensitiveColumns.join(", ")}`
        : ""
    }${
      profile.attachedTables && profile.attachedTables.length > 0
        ? `\n- Attached reference tables: ${profile.attachedTables.join(", ")}`
        : ""
    }`,
  );
  parts.push(`## Column X-Ray (Stats, Top Values, Pattern Sketches)\n${JSON.stringify(redacted.columns, null, 2)}`);
  parts.push(
    `## 5 Sample Rows (PII Redacted)\n<UNTRUSTED_TABLE_ROWS>\n${JSON.stringify(redacted.sampleRows, null, 2)}\n</UNTRUSTED_TABLE_ROWS>`,
  );
  if (preDetected.length > 0) {
    const summary = preDetected.map((f) => {
      const sampleIds = f.matchedIds.slice(0, 5).join(", ");
      const selSummary =
        f.selector.type === "sql"
          ? f.selector.query.replaceAll(/\s+/g, " ").trim().slice(0, 160)
          : `ids[${f.selector.rowIds.slice(0, 5).join(", ")}]`;
      return `- [${f.id}] ${f.title} (${f.affectedCount} rows, cols: ${f.columns.join(", ")})\n  sampleIds=[${sampleIds}] | selector: \`${selSummary}${f.selector.type === "sql" && f.selector.query.replaceAll(/\s+/g, " ").trim().length > 160 ? "..." : ""}\``;
    });
    parts.push(
      `## Already Detected by Deterministic Checks (Exclude these covered rows/rules when querying or submitting unless pinpointing a distinct uncovered pattern)\n${summary.join("\n")}`,
    );
  }
  return parts.join("\n\n");
}

export function aggregateMetrics(
  byRole: Record<string, RoleMetrics>,
  wallTimeMs: number,
  rejectedSubmissions?: number,
): RunMetrics {
  let llmCalls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let toolCalls = 0;
  for (const r of Object.values(byRole)) {
    llmCalls += r.llmCalls;
    inputTokens += r.inputTokens;
    outputTokens += r.outputTokens;
    costUsd += r.costUsd;
    toolCalls += r.toolCalls;
  }
  return {
    llmCalls,
    inputTokens,
    outputTokens,
    costUsd,
    wallTimeMs,
    toolCalls,
    ...(rejectedSubmissions && rejectedSubmissions > 0 ? { rejectedSubmissions } : {}),
    byRole,
  };
}
