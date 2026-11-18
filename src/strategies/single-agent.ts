import { runBoundedAgent } from "../llm.js";
import type {
  DiagnosticPlugin,
  DiagnosticStrategy,
  StrategyContext,
  StrategyResult,
  VerifiedFinding,
} from "../types.js";
import { runDeterministicChecks } from "./non-ai.js";
import { aggregateMetrics, formatProfileForPrompt } from "./shared.js";

export function createSingleAgentStrategy(
  modelId: string,
  plugin?: DiagnosticPlugin,
  strategyId?: string,
): DiagnosticStrategy {
  return {
    id: strategyId ?? `single:${modelId}`,
    async run(ctx: StrategyContext): Promise<StrategyResult> {
      const started = Date.now();
      const deterministic = await runDeterministicChecks(ctx.ws, plugin);
      const agentFindings: VerifiedFinding[] = [];
      let localRejects = 0;

      const baseTools = ctx.ws.createBaseTools(
        (f) => {
          f.sourceRoles = [`single:${modelId}`];
          agentFindings.push(f);
        },
        {
          allowSubmit: true,
          onReject: () => {
            localRejects += 1;
            ctx.onRejectedSubmission?.();
          },
        },
      );

      const pk = ctx.ws.profile.primaryKey;
      const systemPrompt = [
        "You are a read-only tabular data quality auditor.",
        "Investigate the SQLite table `dataset` using `query_sql`, `sample_rows`, and any domain reference tools.",
        "Rules:",
        `1. Never guess row counts or invent data. Always verify hypotheses via \`query_sql\` (GROUP BY / HAVING / pattern checks).`,
        `2. Focus on non-trivial defects: primary-key collisions, batch/slice anomalies, cross-row attribute conflicts for the same physical entity, cross-column arithmetic/logical contradictions, bracket/slot shifts, bilingual entity splits, and reference mismatches.`,
        `3. When submitting a finding via \`submit_finding\`, write a **table-wide generalized pattern-level SQL selector** returning \`${pk}\` that captures the entire defect class across the whole dataset — NEVER hardcode a single illustrative bucket like \`WHERE series_id = '123'\` unless literally that single entity exhibits the flaw. Also avoid tainting healthy rows inside a clean >=5-row dominant bucket when flagging split orphans.`,
        `4. Submit each verified defect via \`submit_finding\` IMMEDIATELY as soon as a query confirms it — do NOT stockpile findings for a final turn. Your turn budget is ${ctx.budget.maxTurnsPerAgent} turns.`,
        `5. Do not re-submit problems already covered in the deterministic list unless you pinpoint a deeper semantic subset. If no further real defects exist, stop cleanly.`,
      ].join("\n");

      const userPrompt = formatProfileForPrompt(
        ctx.ws.profile,
        deterministic,
        ctx.taskGoal,
        ctx.promptHint,
      );

      const res = await runBoundedAgent({
        roleName: "single-agent",
        systemPrompt,
        userPrompt,
        modelId,
        tools: [...baseTools, ...ctx.pluginTools],
        maxTurns: ctx.budget.maxTurnsPerAgent,
        trace: ctx.trace,
      });

      return {
        findings: [...deterministic, ...agentFindings],
        metrics: aggregateMetrics(
          { "single-agent": res.metrics },
          Date.now() - started,
          localRejects,
        ),
      };
    },
  };
}
