import type { EvidenceTier, Severity, VerifiedFinding } from "./types.js";

const TIER_RANK: Record<EvidenceTier, number> = {
  deterministic: 3,
  reference_backed: 2,
  hypothesis: 1,
};

const SEVERITY_RANK: Record<Severity, number> = {
  high: 3,
  medium: 2,
  low: 1,
};

function hasColumnOverlap(a: string[], b: string[]): boolean {
  if (a.length === 0 && b.length === 0) return true;
  const setB = new Set(b);
  return a.some((col) => setB.has(col));
}

export function computeOverlapMinRatio(
  idsA: (string | number)[],
  idsB: (string | number)[],
): number {
  if (idsA.length === 0 || idsB.length === 0) return 0;
  const small = idsA.length <= idsB.length ? idsA : idsB;
  const largeSet = new Set(
    (idsA.length <= idsB.length ? idsB : idsA).map((x) => String(x)),
  );
  let hits = 0;
  for (const item of small) {
    if (largeSet.has(String(item))) hits += 1;
  }
  return hits / small.length;
}

function choosePrimary(a: VerifiedFinding, b: VerifiedFinding): [VerifiedFinding, VerifiedFinding] {
  const tierDiff = TIER_RANK[a.tier] - TIER_RANK[b.tier];
  if (tierDiff !== 0) return tierDiff > 0 ? [a, b] : [b, a];
  const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
  if (sevDiff !== 0) return sevDiff > 0 ? [a, b] : [b, a];
  return a.affectedCount >= b.affectedCount ? [a, b] : [b, a];
}

function mergePair(a: VerifiedFinding, b: VerifiedFinding): VerifiedFinding {
  const [primary, secondary] = choosePrimary(a, b);
  const mergedCols = [...new Set([...primary.columns, ...secondary.columns])];
  const mergedRoles = [
    ...new Set([...(primary.sourceRoles ?? []), ...(secondary.sourceRoles ?? [])]),
  ];
  const mergedCounterIds = [
    ...new Set([
      ...(primary.counterExamples ?? []),
      ...(secondary.counterExamples ?? []),
    ]),
  ];
  const counterRowsMap = new Map<string, Record<string, unknown>>();
  for (const row of [
    ...(primary.counterExampleRows ?? []),
    ...(secondary.counterExampleRows ?? []),
  ]) {
    counterRowsMap.set(JSON.stringify(row), row);
  }

  let rootCause = primary.rootCause;
  if (
    secondary.title !== primary.title &&
    !rootCause.includes(secondary.title)
  ) {
    rootCause = `${primary.rootCause}\n补充关联视角（${secondary.title}）：${secondary.rootCause}`;
  }

  return {
    ...primary,
    columns: mergedCols,
    sourceRoles: mergedRoles,
    externalRef: primary.externalRef ?? secondary.externalRef,
    rootCause,
    ...(mergedCounterIds.length > 0 ? { counterExamples: mergedCounterIds } : {}),
    ...(counterRowsMap.size > 0
      ? { counterExampleRows: [...counterRowsMap.values()].slice(0, 5) }
      : {}),
  };
}

export function mergeFindings(findings: VerifiedFinding[]): VerifiedFinding[] {
  const merged: VerifiedFinding[] = [];

  for (const item of findings) {
    let absorbed = false;
    for (let i = 0; i < merged.length; i += 1) {
      const existing = merged[i];
      const compatible =
        hasColumnOverlap(existing.columns, item.columns) ||
        (existing.columns.length === 0 && item.columns.length === 0);
      if (compatible && computeOverlapMinRatio(existing.matchedIds, item.matchedIds) >= 0.75) {
        merged[i] = mergePair(existing, item);
        absorbed = true;
        break;
      }
    }
    if (!absorbed) {
      merged.push({ ...item });
    }
  }

  return merged.sort((a, b) => {
    const sev = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    if (sev !== 0) return sev;
    const tier = TIER_RANK[b.tier] - TIER_RANK[a.tier];
    if (tier !== 0) return tier;
    return b.affectedCount - a.affectedCount;
  });
}
