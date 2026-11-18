import { runBoundedAgent } from "../llm.js";
import type {
  DiagnosticPlugin,
  DiagnosticStrategy,
  RoleMetrics,
  StrategyContext,
  StrategyResult,
  VerifiedFinding,
} from "../types.js";
import { runDeterministicChecks } from "./non-ai.js";
import { aggregateMetrics, formatProfileForPrompt } from "./shared.js";

interface LensSpec {
  roleName: string;
  focusPrompt: string;
}

export function createMaLensesStrategy(
  modelId: string,
  plugin?: DiagnosticPlugin,
): DiagnosticStrategy {
  return {
    id: `lenses:${modelId}`,
    async run(ctx: StrategyContext): Promise<StrategyResult> {
      const started = Date.now();
      const deterministic = await runDeterministicChecks(ctx.ws, plugin);
      const pk = ctx.ws.profile.primaryKey;
      const hasReference =
        ctx.ws.getAttachedTables().length > 0 || ctx.pluginTools.length > 0;

      const lenses: LensSpec[] = [
        {
          roleName: "lens-field",
          focusPrompt: [
            "Your specialty is **Field Pollution, Format Drift & Batch Slice Attribution**.",
            "Focus ONLY on:",
            "- Columns where bracket/delimiter shifts pushed tags, promo labels, magazine issues, page counts, or emojis into wrong columns (e.g. author/category columns).",
            "- Anomalies that concentrate heavily in a specific batch, ID slice, or flag subset.",
            "- Format/unit inconsistencies or malformed prefixes not yet covered by deterministic checks.",
            "Preferred kinds: `field_pollution`, `format_type`, `schema_slice`.",
          ].join("\n"),
        },
        {
          roleName: "lens-topology",
          focusPrompt: [
            "Your specialty is **Cross-Row Entity Topology & Implicit Constraint Violations**.",
            "Focus ONLY on:",
            "- Same physical entity/work split across multiple keys or rows with conflicting static attributes (e.g. different capacities, coordinates, or labels for the same entity name/ID). IMPORTANT: if an entity already has a clean dominant main bucket (e.g. >=5 rows properly grouped together) with only a few stray orphan rows outside, your SELECT MUST return ONLY the stray/orphan rows outside the main bucket — NEVER taint all rows inside the clean main bucket!",
            "- Cross-column arithmetic or logical contradictions within the same row (e.g. sub-parts summing higher than total).",
            "- Same grouping key bundling completely unrelated entities/authors (false aggregation) vs legitimate multi-author collections or bilingual merges.",
            "Preferred kinds: `entity_topology`, `constraint_ref`.",
          ].join("\n"),
        },
      ];

      if (hasReference) {
        lenses.push({
          roleName: "lens-reference",
          focusPrompt: [
            "Your specialty is **External Reference Alignment & Semantic Disambiguation**.",
            "Focus ONLY on:",
            "- Using the attached reference tables and domain lookup tools to cross-check entity names, creators, bilingual aliases, and collection vs standalone status.",
            "- Catching swallowed canonical titles, bilingual title splits, and distinguishing legitimate multi-creator anthologies from tag-bucket false merges.",
            "Preferred kinds: `constraint_ref`, `entity_topology`.",
          ].join("\n"),
        });
      }

      const sharedUserPrompt = formatProfileForPrompt(
        ctx.ws.profile,
        deterministic,
        ctx.taskGoal,
        ctx.promptHint,
      );
      const maxTurns = Math.min(ctx.budget.maxTurnsPerAgent, 10);
      const allAgentFindings: VerifiedFinding[] = [];
      const byRole: Record<string, RoleMetrics> = {};
      let localRejects = 0;

      await Promise.all(
        lenses.map(async (lens) => {
          const lensFindings: VerifiedFinding[] = [];
          const baseTools = ctx.ws.createBaseTools(
            (f) => {
              f.sourceRoles = [lens.roleName];
              lensFindings.push(f);
            },
            {
              allowSubmit: true,
              onReject: () => {
                localRejects += 1;
                ctx.onRejectedSubmission?.();
              },
            },
          );

          const systemPrompt = [
            "You are a specialist read-only data quality auditor working in an isolated lens.",
            lens.focusPrompt,
            "Strict rules:",
            `1. Never invent numbers or row counts. Always test hypotheses via \`query_sql\` and \`sample_rows\`.`,
            `2. Every \`submit_finding\` SQL MUST be a **table-wide generalized pattern-level query** returning \`${pk}\` of the entire affected defect class (never hardcode one single example bucket like \`WHERE series_id = '123'\` unless no other bucket shares the pattern), avoid tainting healthy >=5-row dominant buckets when flagging split orphans, and exclude legitimate exceptions.`,
            `3. Call \`submit_finding\` IMMEDIATELY once a query confirms a defect (do NOT wait until the end; you have at most ${maxTurns} turns).`,
            `4. Stay strictly within your specialty lens and stop once your high-signal findings are submitted.`,
          ].join("\n");

          const res = await runBoundedAgent({
            roleName: lens.roleName,
            systemPrompt,
            userPrompt: sharedUserPrompt,
            modelId,
            tools: [...baseTools, ...ctx.pluginTools],
            maxTurns,
            trace: ctx.trace,
          });
          byRole[lens.roleName] = res.metrics;
          allAgentFindings.push(...lensFindings);
        }),
      );

      return {
        findings: [...deterministic, ...allAgentFindings],
        metrics: aggregateMetrics(byRole, Date.now() - started, localRejects),
      };
    },
  };
}
