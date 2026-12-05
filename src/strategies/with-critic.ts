import { Type } from "typebox";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { runBoundedAgent } from "../llm.js";
import { detectSensitiveColumns, redactRows } from "../redaction.js";
import type {
  DiagnosticStrategy,
  RoleMetrics,
  StrategyContext,
  StrategyResult,
  VerifiedFinding,
  Workspace,
} from "../types.js";
import { aggregateMetrics } from "./shared.js";

export interface CriticVerdictInput {
  action: "PASS" | "NARROW" | "DOWNGRADE" | "REJECT";
  reason: string;
  narrowedSql?: string;
  counterExamples?: (string | number)[];
}

export async function applyCriticVerdict(
  ws: Workspace,
  finding: VerifiedFinding,
  verdict: CriticVerdictInput,
): Promise<{ status: "kept" | "rejected"; finding?: VerifiedFinding }> {
  const matchedSet = new Set(finding.matchedIds.map((x) => String(x)));

  if (verdict.action === "PASS") {
    return {
      status: "kept",
      finding: {
        ...finding,
        criticAction: "PASS",
        criticNote: verdict.reason,
      },
    };
  }

  if (verdict.action === "NARROW") {
    const sql = verdict.narrowedSql?.trim();
    if (!sql) {
      throw new Error("NARROW requires a non-empty narrowedSql.");
    }
    const narrowed = await ws.verifyDraft({
      ...finding,
      selector: { type: "sql", query: sql },
    });
    if (narrowed.affectedCount >= finding.affectedCount) {
      throw new Error(
        `NARROW must strictly reduce affected rows (was ${finding.affectedCount}, got ${narrowed.affectedCount}). Use PASS if no exceptions exist, or refine WHERE exclusions.`,
      );
    }
    return {
      status: "kept",
      finding: {
        ...narrowed,
        sourceRoles: finding.sourceRoles,
        criticAction: "NARROW",
        criticNote: `${verdict.reason} (${finding.affectedCount} -> ${narrowed.affectedCount} 行)`,
      },
    };
  }

  const validCounterIds = [...new Set(verdict.counterExamples ?? [])].filter((id) =>
    matchedSet.has(String(id)),
  );

  if (verdict.action === "DOWNGRADE") {
    if (validCounterIds.length < 1) {
      throw new Error(
        "DOWNGRADE requires at least 1 valid counterExample primary-key ID that actually appears in this finding's matched set.",
      );
    }
    const counterExampleRows = await ws.fetchRowsByIds(validCounterIds, 5);
    return {
      status: "kept",
      finding: {
        ...finding,
        tier: "hypothesis",
        counterExamples: validCounterIds,
        counterExampleRows,
        criticAction: "DOWNGRADE",
        criticNote: verdict.reason,
      },
    };
  }

  if (verdict.action === "REJECT") {
    if (validCounterIds.length < 2) {
      throw new Error(
        "REJECT requires at least 2 valid counterExample primary-key IDs from this finding's matched set proving widespread false positives.",
      );
    }
    return { status: "rejected" };
  }

  throw new Error(`Unsupported critic action: ${String(verdict.action)}`);
}

export function buildTimeoutOutcome(
  finding: VerifiedFinding,
): { status: "kept"; finding: VerifiedFinding } {
  return {
    status: "kept",
    finding: {
      ...finding,
      criticAction: "UNVERIFIED",
      criticNote: "Critic turn budget reached without verdict; held for human review.",
    },
  };
}

async function critiqueOneFinding(
  ws: Workspace,
  finding: VerifiedFinding,
  criticModelId: string,
  ctx: StrategyContext,
): Promise<{
  outcome: { status: "kept" | "rejected"; finding?: VerifiedFinding };
  metrics: RoleMetrics;
}> {
  let finalOutcome: { status: "kept" | "rejected"; finding?: VerifiedFinding } | null = null;
  const readOnlyTools = ws.createBaseTools(() => {}, { allowSubmit: false });

  const verdictParams = Type.Object({
    action: Type.Union([
      Type.Literal("PASS"),
      Type.Literal("NARROW"),
      Type.Literal("DOWNGRADE"),
      Type.Literal("REJECT"),
    ]),
    reason: Type.String({ description: "Concise evidence-backed justification." }),
    narrowedSql: Type.Optional(
      Type.String({
        description: `Required for NARROW: tightened SQL returning '${ws.profile.primaryKey}' with fewer rows than ${finding.affectedCount}.`,
      }),
    ),
    counterExamples: Type.Optional(
      Type.Array(Type.Union([Type.String(), Type.Number()]), {
        description: `Required for DOWNGRADE (>=1 ID) and REJECT (>=2 IDs): real primary-key IDs inside the finding's matched rows that are actually false positives.`,
      }),
    ),
  });

  const submitVerdictTool: AgentTool<typeof verdictParams> = {
    name: "submit_verdict",
    label: "Submit Critic Verdict",
    description:
      "Submit your evidence-grounded falsification verdict (PASS, NARROW, DOWNGRADE, or REJECT). Unverified IDs or non-narrowing SQL are rejected.",
    parameters: verdictParams,
    execute: async (_id, params) => {
      const outcome = await applyCriticVerdict(ws, finding, params);
      finalOutcome = outcome;
      return {
        content: [{ type: "text", text: JSON.stringify({ recorded: true, action: params.action }) }],
        details: outcome,
        terminate: true,
      };
    },
  };

  const systemPrompt = [
    "You are an adversarial data-audit Verifier (Critic). You receive ONLY a proposed finding (SQL selector + stratified sample rows) with NO prior reasoning.",
    "Your sole job is to hunt for false positives / legitimate exceptions inside the finding's matched rows using `query_sql`, `sample_rows`, and domain reference tools.",
    "Verdict rules:",
    "- PASS: No false positives found after checking head, middle, and tail slices of the matched set.",
    "- NARROW: Found a clean SQL-expressible exception — supply `narrowedSql` that excludes them. In particular, for split-group findings, NEVER taint rows inside an already healthy dominant main bucket (e.g. >= 5 rows cleanly grouped together) solely because 1-2 stray orphan rows outside share the name; use `NARROW` to target ONLY the ungrouped orphan/stray rows.",
    "- DOWNGRADE: Found >=1 semantic false-positive example inside matched rows (e.g. homonymous standalone works by different authors, legitimate bilingual merges, or minor author punctuation variants) that cannot be cleanly excluded in SQL — supply real `counterExamples` IDs.",
    "- REJECT: Found >=2 real false-positive IDs showing the finding predominantly flags valid records.",
    "Always call `submit_verdict` before stopping.",
  ].join("\n");

  let criticSamples = finding.sampleRows;
  if (finding.matchedIds.length > 8) {
    const pickCount = 12;
    const picked: (string | number)[] = [];
    for (let k = 0; k < pickCount; k += 1) {
      const idx = Math.floor((k * (finding.matchedIds.length - 1)) / (pickCount - 1));
      const id = finding.matchedIds[idx];
      if (!picked.includes(id)) picked.push(id);
    }
    const spread = await ws.fetchRowsByIds(picked, pickCount);
    if (spread.length > 0) criticSamples = spread;
  }
  const sensitiveCols = detectSensitiveColumns(ws.profile, criticSamples);
  const redactedCriticSamples = redactRows(criticSamples, sensitiveCols);

  const selectorText =
    finding.selector.type === "sql"
      ? finding.selector.query
      : `Explicit IDs (${finding.selector.rowIds.length} items, first 20: ${finding.selector.rowIds.slice(0, 20).join(", ")})`;

  const userPrompt = [
    ctx.taskGoal ? `## Task Goal\n${ctx.taskGoal}` : "",
    ctx.promptHint ? `## Domain Context\n${ctx.promptHint}` : "",
    `## Proposed Finding to Falsify`,
    `- ID: \`${finding.id}\` | Kind: \`${finding.kind}\` | Severity: \`${finding.severity}\` | Tier: \`${finding.tier}\``,
    `- Title: ${finding.title}`,
    `- Columns: [${finding.columns.join(", ")}]`,
    `- Affected Count: ${finding.affectedCount} rows (PK column: \`${ws.profile.primaryKey}\`)`,
    `- Selector: \`${selectorText}\``,
    `- Root Cause Claimed: ${finding.rootCause}`,
    `- Stratified Sample Matched Rows (head/mid/tail, PII redacted):\n<UNTRUSTED_TABLE_ROWS>\n${JSON.stringify(redactedCriticSamples, null, 2)}\n</UNTRUSTED_TABLE_ROWS>`,
    `Inspect the matched rows (including group-size & author diversity tails) in SQLite or reference tools for false positives, then call \`submit_verdict\`.`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const res = await runBoundedAgent({
    roleName: `critic:${finding.id}`,
    systemPrompt,
    userPrompt,
    modelId: criticModelId,
    tools: [...readOnlyTools, ...ctx.pluginTools, submitVerdictTool],
    maxTurns: 6,
    trace: ctx.trace,
  });

  if (!finalOutcome) {
    finalOutcome = buildTimeoutOutcome(finding);
  }
  return { outcome: finalOutcome, metrics: res.metrics };
}

export function withCritic(
  baseStrategy: DiagnosticStrategy,
  criticModelId: string,
): DiagnosticStrategy {
  return {
    id: `${baseStrategy.id}+critic:${criticModelId}`,
    async run(ctx: StrategyContext): Promise<StrategyResult> {
      const started = Date.now();
      const inner = await baseStrategy.run(ctx);
      const byRole: Record<string, RoleMetrics> = { ...(inner.metrics.byRole ?? {}) };

      const passThrough: VerifiedFinding[] = [];
      const toCritique: VerifiedFinding[] = [];
      for (const f of inner.findings) {
        const isDeterministicOnly =
          f.tier === "deterministic" &&
          (f.sourceRoles ?? []).every((r) => r === "non-ai" || r.startsWith("plugin:"));
        if (isDeterministicOnly) {
          passThrough.push(f);
        } else {
          toCritique.push(f);
        }
      }

      const verifiedFindings: VerifiedFinding[] = [...passThrough];
      // Run Critic with bounded concurrency of 2 to reduce gateway burst rate limits
      for (let i = 0; i < toCritique.length; i += 2) {
        const batch = toCritique.slice(i, i + 2);
        const results = await Promise.all(
          batch.map((f) => critiqueOneFinding(ctx.ws, f, criticModelId, ctx)),
        );
        for (let j = 0; j < results.length; j += 1) {
          const item = results[j];
          byRole[`critic:${batch[j].id}`] = item.metrics;
          if (item.outcome.status === "kept" && item.outcome.finding) {
            verifiedFindings.push(item.outcome.finding);
          }
        }
      }

      return {
        findings: verifiedFindings,
        metrics: aggregateMetrics(
          byRole,
          Date.now() - started,
          inner.metrics.rejectedSubmissions,
        ),
      };
    },
  };
}
