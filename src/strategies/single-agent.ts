import { runAgentScan, type AgentScanOptions } from "../inspect/agent-scan.js";
import { columnKind } from "../privacy/detectors/column-rules.js";
import { valueRules } from "../privacy/detectors/value-rules.js";
import { isRuleActive } from "../rules/schema.js";
import type { DiagnosticPlugin, DiagnosticStrategy } from "../types.js";

export function createSingleAgentStrategy(
  modelId: string,
  plugin?: DiagnosticPlugin,
  strategyId?: string,
  options?: Omit<AgentScanOptions, "modelId" | "plugin" | "strategyId">,
): DiagnosticStrategy {
  return { id: strategyId ?? `single:${modelId}`, run: (ctx) => {
    const pk = ctx.ws.profile.primaryKey;
    const col = ctx.ws.profile.columns.find((item) => item.name === pk);
    const override = options?.rules?.filter((r) => isRuleActive(r, {includeCanary: options.includeCanary}) && !(r.type === 'column_privacy_policy' && r.decision === 'allow_expose' && r.stage !== 'enforced')).findLast((r) => r.type === 'column_privacy_policy' && r.column === pk);
    const values = col ? [...col.topValues.map((v) => v.value), ...ctx.ws.profile.sampleRows.map((r) => String(r[pk] ?? ''))] : [];
    const forced = override?.type === 'column_privacy_policy' && (override.decision === 'force_exclude' || override.decision === 'pseudonymize' || override.decision === 'mask_partial');
    if (col && (forced || columnKind(pk) || values.some((v) => valueRules(v, pk).length)) && !(override?.type === 'column_privacy_policy' && override.decision === 'allow_expose')) {
      throw new Error('Sensitive primary key cannot be exposed to the diagnostic agent; select a non-sensitive primary key or use offline mode');
    }
    return runAgentScan(ctx, {...options, modelId, plugin, strategyId});
  }};
}
