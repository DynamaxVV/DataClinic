import type { ClinicRule } from "../contracts/rule.js";
import {
  resolveConflictRouting,
  runDeterministicProbes,
  type ProbeRunResult,
} from "../inspect/probes.js";
import type { DiagnosticPlugin, VerifiedFinding, Workspace } from "../types.js";
import { isRuleActive, validateClinicRule } from "./schema.js";
import type { GoldenRegressionEntry } from "./store.js";

export interface BacktestSampleDiff {
  findingId: string;
  change: "added_hit" | "eliminated_false_positive" | "route_changed" | "policy_changed";
  rowId?: string | number;
  column?: string;
  beforeValue?: unknown;
  detail: string;
}

export interface RegressionContradiction {
  entryId: string;
  caseId: string;
  findingId: string;
  previousDecision: GoldenRegressionEntry["decision"];
  previousRationale: string | null;
  reason: string;
}

export type RegressionScope = "source" | "dataset" | "all";

export interface BacktestOptions {
  ws: Workspace;
  draftRule: ClinicRule;
  existingRules?: readonly ClinicRule[];
  regressionEntries?: readonly GoldenRegressionEntry[];
  /**
   * Scope for historical contradiction checks:
   * - `"source"` (default when no `datasetKey`): only entries matching current snapshot `sourceSha256`;
   * - `"dataset"` (default when `datasetKey` is passed): entries matching current `sourceSha256` or `datasetKey`;
   * - `"all"`: explicit cross-table/cross-shard check over all provided entries.
   */
  regressionScope?: RegressionScope;
  datasetKey?: string;
  plugin?: DiagnosticPlugin;
  includeCanary?: boolean;
  maxSampleDiffs?: number;
}

export interface BacktestReport {
  ruleId: string;
  ruleType: ClinicRule["type"];
  sourceSha256: string;
  currentTableImpact: {
    beforeAffectedRows: number;
    afterAffectedRows: number;
    addedHitRows: number;
    eliminatedFalsePositiveRows: number;
    deltaRows: number;
    addedFindingIds: string[];
    removedFindingIds: string[];
    flippedFindingIds: string[];
    sampleDiffs: BacktestSampleDiff[];
  };
  goldenRegression: {
    scope: RegressionScope;
    checkedCount: number;
    skippedUnrelatedCount: number;
    passed: number;
    failed: number;
    contradictions: number;
    contradictionDetails: RegressionContradiction[];
  };
  summary: {
    passed: number;
    failed: number;
    contradictions: number;
  };
  canPromoteWithoutForce: boolean;
}

function uniqueAffectedRowCount(findings: readonly VerifiedFinding[]): number {
  const ids = new Set<string>();
  for (const f of findings) {
    for (const id of f.matchedIds) {
      ids.add(String(id));
    }
  }
  return ids.size;
}

function decisionToRoute(
  entry: GoldenRegressionEntry,
): "quarantine" | "hold_for_human" | "deduplicate_exact" | "skip" | null {
  if (entry.conflictRoute) return entry.conflictRoute;
  switch (entry.decision) {
    case "quarantined":
      return "quarantine";
    case "deduplicated":
      return "deduplicate_exact";
    case "skipped":
      return "skip";
    default:
      return null;
  }
}

function filterRegressionEntriesByScope(
  entries: readonly GoldenRegressionEntry[],
  sourceSha256: string,
  scope: RegressionScope,
  datasetKey?: string,
): { scoped: GoldenRegressionEntry[]; skippedUnrelatedCount: number } {
  if (scope === "all") {
    return { scoped: [...entries], skippedUnrelatedCount: 0 };
  }
  const isMultiSheetDataset = Boolean(datasetKey && datasetKey.includes(":sheet:"));
  const scoped: GoldenRegressionEntry[] = [];
  let skippedUnrelatedCount = 0;
  for (const entry of entries) {
    let included = false;
    const entryIsMultiSheet = Boolean(entry.datasetKey && entry.datasetKey.includes(":sheet:"));
    if (isMultiSheetDataset) {
      // Multi-sheet workbooks share one raw file SHA-256 across sheets:
      // isolate regression checks strictly by matching datasetKey (including :sheet:<name>),
      // and when scope === "source", also require exact sourceSha256 match.
      const matchesDataset = entry.datasetKey === datasetKey;
      included = scope === "source" ? matchesDataset && entry.sourceSha256 === sourceSha256 : matchesDataset;
    } else if (entryIsMultiSheet) {
      // Non-sheet or un-keyed runs must never inherit sheet-scoped entries via shared raw sourceSha256.
      included = false;
    } else {
      const matchesSource = entry.sourceSha256 === sourceSha256;
      const matchesDataset =
        scope === "dataset" && datasetKey !== undefined && entry.datasetKey === datasetKey;
      included = matchesSource || matchesDataset;
    }
    if (included) {
      scoped.push(entry);
    } else {
      skippedUnrelatedCount += 1;
    }
  }
  return { scoped, skippedUnrelatedCount };
}

function filterFetchableRowIds(ids: readonly (string | number)[]): (string | number)[] {
  return ids.filter((id) => typeof id === "number" || !/^line:\d+$/i.test(id));
}

function checkContradiction(
  rule: ClinicRule,
  entry: GoldenRegressionEntry,
): string | null {
  // Never blanket-skip same-origin cases: explicit semantic contradictions (e.g. includeTokens vs preservedTokens)
  // must STILL fail; only skip generic disposition-only heuristics for the exact originating case.
  const isSameOriginCase = Boolean(rule.sourceCaseId && entry.caseId === rule.sourceCaseId);
  switch (rule.type) {
    case "sentinel_override": {
      const targetsCol =
        entry.columns.includes(rule.column) ||
        entry.findingId === `nonai-sentinel-${rule.column}` ||
        entry.findingId === `nonai-zero-sentinel-${rule.column}` ||
        (entry.findingId === "nonai-all-sentinel-empty-col" && entry.columns.includes(rule.column));
      if (!targetsCol) return null;

      const excludedLower = new Set((rule.excludeTokens ?? []).map((t) => t.trim().toLowerCase()));
      const includedLower = new Set((rule.includeTokens ?? []).map((t) => t.trim().toLowerCase()));

      if (excludedLower.size > 0 && entry.decision === "approved") {
        const treated = (entry.treatedAsSentinel ?? []).map((t) => t.trim().toLowerCase());
        const overlap = treated.find((t) => excludedLower.has(t));
        if (overlap) {
          return `历史裁决已批准将列「${rule.column}」的占位词 '${overlap}' 转为 NULL，与新规则 excludeTokens 冲突`;
        }
        if (
          !isSameOriginCase &&
          treated.length === 0 &&
          (entry.findingId === `nonai-sentinel-${rule.column}` ||
            entry.findingId === `nonai-zero-sentinel-${rule.column}` ||
            entry.findingId === "nonai-all-sentinel-empty-col")
        ) {
          return `历史裁决已批准对列「${rule.column}」执行伪空值转空（${entry.findingId}），与新规则 excludeTokens 冲突`;
        }
      }

      if (includedLower.size > 0) {
        // Check explicit preservedTokens regardless of decision (e.g. 'approved' Option A on a
        // mixed-sentinel case records preservedTokens alongside decision='approved').
        const preserved = (entry.preservedTokens ?? []).map((t) => t.trim().toLowerCase());
        const overlap = preserved.find((t) => includedLower.has(t));
        if (overlap) {
          return `历史裁决已明确保留列「${rule.column}」的有效值 '${overlap}'，与新规则 includeTokens 冲突`;
        }
      }
      return null;
    }

    case "numeric_guard": {
      const targetsCol =
        entry.columns.includes(rule.column) ||
        entry.numericVerdict?.column === rule.column;
      if (!targetsCol) return null;

      if (rule.disallowZero && entry.numericVerdict?.allowZero === true) {
        return `历史裁决明确允许列「${rule.column}」取值为 0，与新规则 disallowZero=true 冲突`;
      }
      if (rule.disallowSciNotation && entry.numericVerdict?.allowSciNotation === true) {
        return `历史裁决明确允许列「${rule.column}」保留科学计数法，与新规则 disallowSciNotation=true 冲突`;
      }
      if (
        rule.min !== undefined &&
        entry.numericVerdict?.min !== undefined &&
        rule.min > entry.numericVerdict.min
      ) {
        return `历史裁决允许列「${rule.column}」下限低至 ${entry.numericVerdict.min}，与新规则 min=${rule.min} 冲突`;
      }
      if (
        rule.max !== undefined &&
        entry.numericVerdict?.max !== undefined &&
        rule.max < entry.numericVerdict.max
      ) {
        return `历史裁决允许列「${rule.column}」上限高达 ${entry.numericVerdict.max}，与新规则 max=${rule.max} 冲突`;
      }
      if (
        !isSameOriginCase &&
        (entry.decision === "rejected" || entry.decision === "skipped") &&
        ((rule.disallowZero && entry.findingId === `nonai-zero-sentinel-${rule.column}`) ||
          (rule.disallowSciNotation && entry.findingId === `nonai-sci-notation-${rule.column}`))
      ) {
        return `历史裁决曾驳回/跳过列「${rule.column}」同类病灶 (${entry.findingId})，与新数值护栏冲突`;
      }
      return null;
    }

    case "column_privacy_policy": {
      if (!entry.columns.includes(rule.column) || !entry.privacyDecision) return null;
      if (entry.privacyDecision !== rule.decision) {
        return `历史裁决对列「${rule.column}」设定隐私策略为 '${entry.privacyDecision}'，与新规则 '${rule.decision}' 冲突`;
      }
      return null;
    }

    case "conflict_routing_policy": {
      const pat = rule.findingPattern.trim();
      const matches = entry.findingId === pat || entry.findingId.startsWith(pat);
      if (!matches) return null;
      const explicitRoute = entry.conflictRoute;
      if (explicitRoute && explicitRoute !== rule.route) {
        return `历史裁决对 '${entry.findingId}' 采用路由 '${explicitRoute}'，与新规则 '${rule.route}' 冲突`;
      }
      if (!explicitRoute && !isSameOriginCase) {
        const inferredRoute = decisionToRoute(entry);
        if (inferredRoute && inferredRoute !== rule.route) {
          return `历史裁决对 '${entry.findingId}' 采用路由 '${inferredRoute}'，与新规则 '${rule.route}' 冲突`;
        }
      }
      return null;
    }

    case "metric_mix_guard": {
      const prev = entry.metricMixProtected;
      const ruleDims = new Set(
        [rule.dimensionColumn, ...(rule.dimensionColumns ?? [])].map((d) => d.trim()),
      );
      if (
        prev &&
        prev.valueColumn === rule.valueColumn &&
        ruleDims.has(prev.dimensionColumn.trim()) &&
        prev.requireFilterOnAggregate !== rule.requireFilterOnAggregate
      ) {
        return `历史裁决对指标列「${rule.valueColumn}」/维度列「${prev.dimensionColumn}」的过滤约束设定相反`;
      }
      if (
        !isSameOriginCase &&
        rule.requireFilterOnAggregate &&
        (entry.decision === "rejected" || entry.decision === "skipped") &&
        entry.findingId === `nonai-metric-mix-${rule.valueColumn}`
      ) {
        return `历史裁决曾驳回列「${rule.valueColumn}」的混指标告警，与新规则 requireFilterOnAggregate=true 冲突`;
      }
      return null;
    }
  }
}

async function buildSampleDiffs(
  ws: Workspace,
  draftRule: ClinicRule,
  before: ProbeRunResult,
  after: ProbeRunResult,
  maxSamples: number,
): Promise<{
  addedHitRows: number;
  eliminatedFalsePositiveRows: number;
  addedFindingIds: string[];
  removedFindingIds: string[];
  flippedFindingIds: string[];
  sampleDiffs: BacktestSampleDiff[];
}> {
  const beforeMap = new Map(before.findings.map((f) => [f.id, f]));
  const afterMap = new Map(after.findings.map((f) => [f.id, f]));
  const afterSkippedSet = new Set(after.skippedFindings.map((f) => f.id));
  const allIds = [...new Set([...beforeMap.keys(), ...afterMap.keys()])];

  const addedFindingIds: string[] = [];
  const removedFindingIds: string[] = [];
  const flippedFindingIds: string[] = [];
  const sampleDiffs: BacktestSampleDiff[] = [];

  const addedRowIdSet = new Set<string>();
  const eliminatedRowIdSet = new Set<string>();
  const targetCol =
    "column" in draftRule
      ? draftRule.column
      : "valueColumn" in draftRule
        ? draftRule.valueColumn
        : undefined;

  for (const id of allIds) {
    const prev = beforeMap.get(id);
    const next = afterMap.get(id);

    if (!prev && next) {
      addedFindingIds.push(id);
      for (const rid of next.matchedIds) addedRowIdSet.add(String(rid));
      const fetchable = filterFetchableRowIds(next.matchedIds);
      const sampleIds = fetchable.slice(0, Math.max(0, maxSamples - sampleDiffs.length));
      if (sampleIds.length > 0) {
        const rows = await ws.fetchRowsByIds(sampleIds, sampleIds.length);
        const pk = ws.profile.primaryKey;
        const col = targetCol ?? next.columns[0];
        for (const row of rows) {
          if (sampleDiffs.length >= maxSamples) break;
          sampleDiffs.push({
            findingId: id,
            change: "added_hit",
            rowId: row[pk] as string | number,
            ...(col ? { column: col, beforeValue: row[col] } : {}),
            detail: `新规则命中记录 (${next.title})`,
          });
        }
      }
      continue;
    }

    if (prev && !next) {
      removedFindingIds.push(id);
      for (const rid of prev.matchedIds) eliminatedRowIdSet.add(String(rid));
      if (afterSkippedSet.has(id) && sampleDiffs.length < maxSamples) {
        flippedFindingIds.push(id);
        sampleDiffs.push({
          findingId: id,
          change: "route_changed",
          detail: `路由策略变更: ${before.policyOverlays.conflictRouting[id]?.route ?? "default"} -> skip (移入 skippedFindings)`,
        });
      }
      const fetchable = filterFetchableRowIds(prev.matchedIds);
      const sampleIds = fetchable.slice(0, Math.max(0, maxSamples - sampleDiffs.length));
      if (sampleIds.length > 0) {
        const rows = await ws.fetchRowsByIds(sampleIds, sampleIds.length);
        const pk = ws.profile.primaryKey;
        const col = targetCol ?? prev.columns[0];
        for (const row of rows) {
          if (sampleDiffs.length >= maxSamples) break;
          sampleDiffs.push({
            findingId: id,
            change: "eliminated_false_positive",
            rowId: row[pk] as string | number,
            ...(col ? { column: col, beforeValue: row[col] } : {}),
            detail: afterSkippedSet.has(id)
              ? `新规则按 skip 路由移出待处理病灶 (${prev.title})`
              : `新规则消除原病灶误报 (${prev.title})`,
          });
        }
      }
      continue;
    }

    if (prev && next) {
      const prevSet = new Set(prev.matchedIds.map(String));
      const nextSet = new Set(next.matchedIds.map(String));
      const addedRowIds = next.matchedIds.filter((rid) => !prevSet.has(String(rid)));
      const removedRowIds = prev.matchedIds.filter((rid) => !nextSet.has(String(rid)));

      for (const rid of addedRowIds) addedRowIdSet.add(String(rid));
      for (const rid of removedRowIds) eliminatedRowIdSet.add(String(rid));

      const prevRoute = before.policyOverlays.conflictRouting[id]?.route;
      const nextRoute = after.policyOverlays.conflictRouting[id]?.route;
      const routeChanged = prevRoute !== nextRoute;

      if (addedRowIds.length > 0 || removedRowIds.length > 0 || routeChanged) {
        flippedFindingIds.push(id);
      }

      const fetchableAdded = filterFetchableRowIds(addedRowIds);
      if (fetchableAdded.length > 0 && sampleDiffs.length < maxSamples) {
        const take = fetchableAdded.slice(0, maxSamples - sampleDiffs.length);
        const rows = await ws.fetchRowsByIds(take, take.length);
        const pk = ws.profile.primaryKey;
        const col = targetCol ?? next.columns[0];
        for (const row of rows) {
          if (sampleDiffs.length >= maxSamples) break;
          sampleDiffs.push({
            findingId: id,
            change: "added_hit",
            rowId: row[pk] as string | number,
            ...(col ? { column: col, beforeValue: row[col] } : {}),
            detail: `新规则扩大命中范围 (${next.title})`,
          });
        }
      }

      const fetchableRemoved = filterFetchableRowIds(removedRowIds);
      if (fetchableRemoved.length > 0 && sampleDiffs.length < maxSamples) {
        const take = fetchableRemoved.slice(0, maxSamples - sampleDiffs.length);
        const rows = await ws.fetchRowsByIds(take, take.length);
        const pk = ws.profile.primaryKey;
        const col = targetCol ?? prev.columns[0];
        for (const row of rows) {
          if (sampleDiffs.length >= maxSamples) break;
          sampleDiffs.push({
            findingId: id,
            change: "eliminated_false_positive",
            rowId: row[pk] as string | number,
            ...(col ? { column: col, beforeValue: row[col] } : {}),
            detail: `新规则消除该行原误报 (${prev.title})`,
          });
        }
      }

      if (routeChanged && sampleDiffs.length < maxSamples) {
        sampleDiffs.push({
          findingId: id,
          change: "route_changed",
          detail: `路由策略变更: ${prevRoute ?? "default"} -> ${nextRoute ?? "default"}`,
        });
      }
    }
  }

  const addedHitRows = addedRowIdSet.size;
  const eliminatedFalsePositiveRows = eliminatedRowIdSet.size;

  if (draftRule.type === "column_privacy_policy" && sampleDiffs.length < maxSamples) {
    const prevDec = before.policyOverlays.columnPrivacy[draftRule.column]?.decision;
    const nextDec = after.policyOverlays.columnPrivacy[draftRule.column]?.decision;
    if (prevDec !== nextDec) {
      sampleDiffs.push({
        findingId: `policy-privacy-${draftRule.column}`,
        change: "policy_changed",
        column: draftRule.column,
        detail: `列隐私策略变更: ${prevDec ?? "default"} -> ${nextDec ?? "default"}`,
      });
    }
  }

  if (draftRule.type === "conflict_routing_policy") {
    const matched = resolveConflictRouting(draftRule.findingPattern, [
      { ...draftRule, enabled: true, stage: "enforced" },
    ]);
    if (matched && flippedFindingIds.length === 0 && sampleDiffs.length < maxSamples) {
      sampleDiffs.push({
        findingId: draftRule.findingPattern,
        change: "policy_changed",
        detail: `已登记冲突路由策略 (${draftRule.findingPattern} -> ${draftRule.route})，当前快照未命中同类冲突`,
      });
    }
  }

  return {
    addedHitRows,
    eliminatedFalsePositiveRows,
    addedFindingIds,
    removedFindingIds,
    flippedFindingIds,
    sampleDiffs,
  };
}

/**
 * Deterministically backtest a candidate ClinicRule draft against:
 * 1. The current read-only SQLite snapshot (before vs after probe impact & sample diffs);
 * 2. Scoped historical human decisions in `golden_regression.jsonl` (default scoped to current `sourceSha256`,
 *    or `datasetKey` / explicit `regressionScope: "all"` for cross-shard checks).
 */
export async function backtestRule(options: BacktestOptions): Promise<BacktestReport> {
  const draft = validateClinicRule(options.draftRule);
  const maxSamples = options.maxSampleDiffs ?? 5;
  const scope: RegressionScope =
    options.regressionScope ?? (options.datasetKey ? "dataset" : "source");

  const activeExisting = (options.existingRules ?? []).filter((r) =>
    isRuleActive(r, { includeCanary: options.includeCanary }),
  );
  const before = await runDeterministicProbes(options.ws, {
    plugin: options.plugin,
    rules: activeExisting,
    includeCanary: options.includeCanary,
  });

  const simulatedRule: ClinicRule = { ...draft, enabled: true, stage: "enforced" };
  const simulatedRules: ClinicRule[] = [
    ...activeExisting.filter((r) => r.id !== draft.id),
    simulatedRule,
  ];
  const after = await runDeterministicProbes(options.ws, {
    plugin: options.plugin,
    rules: simulatedRules,
    includeCanary: options.includeCanary,
  });

  const beforeAffectedRows = uniqueAffectedRowCount(before.findings);
  const afterAffectedRows = uniqueAffectedRowCount(after.findings);
  const impact = await buildSampleDiffs(options.ws, draft, before, after, maxSamples);

  const { scoped, skippedUnrelatedCount } = filterRegressionEntriesByScope(
    options.regressionEntries ?? [],
    options.ws.profile.sourceHash,
    scope,
    options.datasetKey,
  );

  const contradictionDetails: RegressionContradiction[] = [];
  for (const entry of scoped) {
    const reason = checkContradiction(draft, entry);
    if (reason) {
      contradictionDetails.push({
        entryId: entry.entryId,
        caseId: entry.caseId,
        findingId: entry.findingId,
        previousDecision: entry.decision,
        previousRationale: entry.rationale ?? null,
        reason,
      });
    }
  }

  const checkedCount = scoped.length;
  const contradictions = contradictionDetails.length;
  const failed = contradictions;
  const passed = checkedCount - failed;

  return {
    ruleId: draft.id,
    ruleType: draft.type,
    sourceSha256: options.ws.profile.sourceHash,
    currentTableImpact: {
      beforeAffectedRows,
      afterAffectedRows,
      addedHitRows: impact.addedHitRows,
      eliminatedFalsePositiveRows: impact.eliminatedFalsePositiveRows,
      deltaRows: afterAffectedRows - beforeAffectedRows,
      addedFindingIds: impact.addedFindingIds,
      removedFindingIds: impact.removedFindingIds,
      flippedFindingIds: impact.flippedFindingIds,
      sampleDiffs: impact.sampleDiffs,
    },
    goldenRegression: {
      scope,
      checkedCount,
      skippedUnrelatedCount,
      passed,
      failed,
      contradictions,
      contradictionDetails,
    },
    summary: {
      passed,
      failed,
      contradictions,
    },
    canPromoteWithoutForce: contradictions === 0 && failed === 0,
  };
}
