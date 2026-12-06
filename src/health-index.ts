import fs from "node:fs";
import path from "node:path";
import type { DataHealthIndex, GateCaseFile, TableProfile, VerifiedFinding } from "./types.js";

export const HEALTH_INDEX_COMPLIANCE_NOTICE =
  "本指标为本地确定性数据健康度指数（data_health_index），前置元数据一致性检查逻辑参考对齐 GB/T 48562-2026（2027-05-01 实施），非 CNAS/CMA 持牌机构官方测评结论，不构成合规过审承诺。";

interface CatalogFieldItem {
  colName?: string;
  colComment?: string;
}

interface CatalogEntry {
  title?: string;
  fileName?: string;
  dataCount?: number | string;
  updateCycleDetail?: string;
  fields?: CatalogFieldItem[];
  columns?: string[];
}

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Number(value.toFixed(1))));
}

function safeRatio(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function toGrade(score: number): "A" | "B" | "C" | "D" {
  if (score >= 90) return "A";
  if (score >= 75) return "B";
  if (score >= 60) return "C";
  return "D";
}

function isGuardedSubstringMatch(a: string, b: string): boolean {
  const left = a.trim().toLowerCase();
  const right = b.trim().toLowerCase();
  if (left.length < 4 || right.length < 4) return false;
  if (!left.includes(right) && !right.includes(left)) return false;
  const shorter = Math.min(left.length, right.length);
  const longer = Math.max(left.length, right.length);
  return shorter / longer >= 0.5;
}

function findCatalogEntry(
  catalogRaw: unknown,
  sourcePath: string,
): CatalogEntry | null {
  const baseName = path.basename(sourcePath);
  const stem = path.basename(sourcePath, path.extname(sourcePath));
  const baseLower = baseName.toLowerCase();
  const stemLower = stem.toLowerCase();

  const entries: CatalogEntry[] = Array.isArray(catalogRaw)
    ? (catalogRaw as CatalogEntry[])
    : catalogRaw &&
        typeof catalogRaw === "object" &&
        Array.isArray((catalogRaw as { datasets?: unknown }).datasets)
      ? ((catalogRaw as { datasets: CatalogEntry[] }).datasets)
      : catalogRaw && typeof catalogRaw === "object"
        ? (Object.values(catalogRaw as Record<string, unknown>).filter(
            (v) => v && typeof v === "object",
          ) as CatalogEntry[])
        : [];

  // Pass 1: exact basename / stem / title match
  for (const item of entries) {
    if (item.fileName) {
      const fBase = path.basename(item.fileName).toLowerCase();
      const fStem = path.basename(item.fileName, path.extname(item.fileName)).toLowerCase();
      if (fBase === baseLower || fStem === stemLower) return item;
    }
    if (item.title && item.title.trim().toLowerCase() === stemLower) {
      return item;
    }
  }

  // Pass 2: guarded substring match (min length >= 4 and >= 50% length overlap)
  for (const item of entries) {
    if (item.fileName) {
      const fStem = path.basename(item.fileName, path.extname(item.fileName));
      if (isGuardedSubstringMatch(fStem, stem)) return item;
    }
    if (item.title && isGuardedSubstringMatch(item.title, stem)) {
      return item;
    }
  }
  return null;
}

export function computeDataHealthIndex(
  profile: TableProfile,
  findings: VerifiedFinding[],
  catalogPath?: string,
): DataHealthIndex {
  const safeRowCount = Number.isFinite(profile.rowCount) && profile.rowCount > 0 ? profile.rowCount : 0;
  const safeMalformedCount =
    Number.isFinite(profile.malformedRowCount) && profile.malformedRowCount > 0
      ? profile.malformedRowCount
      : 0;
  const totalPhysicalRows = safeRowCount + safeMalformedCount;
  const unnamedCols = profile.columns.filter((c) => /^Unnamed_\d+$/i.test(c.name));
  const emptyCols = profile.columns.filter((c) => c.inferredType === "empty");
  const allSentinelFinding = findings.find((f) => f.id === "nonai-all-sentinel-empty-col");
  const allSentinelColSet = new Set(allSentinelFinding?.columns ?? []);

  // 1. Metadata alignment (20%)
  let metadataScore = 100;
  let metadataCheck: DataHealthIndex["metadata_check"] | undefined;

  if (unnamedCols.length > 0) {
    metadataScore -= Math.min(35, unnamedCols.length * 12);
  }
  const cdcFinding = findings.find((f) => f.id === "nonai-exposed-cdc-cols");
  if (cdcFinding) {
    metadataScore -= Math.min(25, cdcFinding.columns.length * 6);
  }
  if (allSentinelColSet.size > 0) {
    metadataScore -= Math.min(25, allSentinelColSet.size * 10);
  }

  if (catalogPath && fs.existsSync(catalogPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(catalogPath, "utf8")) as unknown;
      const matched = findCatalogEntry(parsed, profile.sourcePath);
      const headerMismatches: string[] = [];
      let declaredRowCount: number | undefined;
      let rowCountDiff: number | undefined;
      let staleWarning: string | undefined;

      if (matched) {
        if (matched.dataCount !== undefined && matched.dataCount !== null) {
          const num = Number(matched.dataCount);
          if (Number.isFinite(num) && num >= 0) {
            declaredRowCount = num;
            rowCountDiff = safeRowCount - num;
            if (num > 0 && Math.abs(rowCountDiff) / num > 0.05) {
              metadataScore -= 15;
            }
          }
        }

        const expectedHeaders = matched.columns
          ? matched.columns
          : (matched.fields ?? [])
              .map((f) => f.colComment || f.colName || "")
              .filter(Boolean);
        if (expectedHeaders.length > 0) {
          const actualNames = profile.columns.map((c) => c.name);
          const actualLower = new Map(actualNames.map((n) => [n.toLowerCase(), n]));
          for (const exp of expectedHeaders) {
            if (!actualNames.includes(exp)) {
              const caseHit = actualLower.get(exp.toLowerCase());
              if (caseHit) {
                headerMismatches.push(`大小写偏移: 字典 '${exp}' vs 表头 '${caseHit}'`);
              } else {
                headerMismatches.push(`缺失字典字段: '${exp}'`);
              }
            }
          }
          if (headerMismatches.length > 0) {
            metadataScore -= Math.min(30, headerMismatches.length * 6);
          }
        }

        if (
          matched.updateCycleDetail &&
          /(?:暂停|停止|停更|归档)/.test(matched.updateCycleDetail)
        ) {
          staleWarning = `平台更新状态提示：${matched.updateCycleDetail}`;
          metadataScore -= 10;
        }
      }

      metadataCheck = {
        catalog_matched: Boolean(matched),
        ...(declaredRowCount !== undefined ? { declared_row_count: declaredRowCount } : {}),
        actual_row_count: safeRowCount,
        ...(rowCountDiff !== undefined ? { row_count_diff: rowCountDiff } : {}),
        header_mismatches: [
          ...headerMismatches,
          ...unnamedCols.map((c) => `字典外溢空表头列: '${c.name}'`),
        ],
        ...(staleWarning ? { stale_warning: staleWarning } : {}),
      };
    } catch {
      // Ignore malformed optional catalog JSON
    }
  }

  // Zero usable rows (empty file or 100% malformed CSV): must score Grade D (<= 30)
  if (safeRowCount === 0) {
    const isTotallyMalformed = safeMalformedCount > 0;
    const subMetrics = {
      metadata_alignment: clampScore(
        isTotallyMalformed ? Math.min(25, metadataScore * 0.25) : Math.min(60, metadataScore * 0.6),
      ),
      schema_completeness: 0,
      format_consistency: isTotallyMalformed ? 0 : 20,
      topology_integrity: isTotallyMalformed ? 0 : 20,
    };
    const composite = clampScore(
      subMetrics.metadata_alignment * 0.2 +
        subMetrics.schema_completeness * 0.3 +
        subMetrics.format_consistency * 0.2 +
        subMetrics.topology_integrity * 0.3,
    );
    return {
      data_health_index: composite,
      grade: toGrade(composite),
      sub_metrics: subMetrics,
      ...(metadataCheck ? { metadata_check: metadataCheck } : {}),
      compliance_notice: HEALTH_INDEX_COMPLIANCE_NOTICE,
    };
  }

  // 2. Schema & value completeness (30%)
  let completenessScore = 100;
  if (totalPhysicalRows > 0 && safeMalformedCount > 0) {
    const badRatio = safeMalformedCount / totalPhysicalRows;
    completenessScore -= Math.min(80, 15 + badRatio * 100);
  }
  const deadColNames = new Set<string>([
    ...emptyCols.map((c) => c.name),
    ...allSentinelColSet,
  ]);
  if (profile.columns.length > 0 && deadColNames.size > 0) {
    const deadRatio = deadColNames.size / profile.columns.length;
    completenessScore -= Math.min(60, Math.max(deadColNames.size * 10, deadRatio * 80));
  }
  // High-NULL / empty-string columns (excluding already-counted dead columns)
  const highNullCols = profile.columns.filter((c) => {
    if (deadColNames.has(c.name) || c.name === "_row_id") return false;
    const missingRatio = (c.nullCount + c.emptyCount) / safeRowCount;
    return missingRatio >= 0.5;
  });
  if (highNullCols.length > 0) {
    const nullPenalty = highNullCols.reduce((sum, c) => {
      const missingRatio = Math.min(1, (c.nullCount + c.emptyCount) / safeRowCount);
      return sum + missingRatio * 18;
    }, 0);
    completenessScore -= Math.min(45, nullPenalty);
  }
  // Field pollution (sentinels & zero-sentinels) — uncapped so heavy pollution reflects real damage
  const sentinelFindings = findings.filter((f) => f.kind === "field_pollution");
  let maxPollutionRatio = 0;
  for (const f of sentinelFindings) {
    const ratio = safeRatio(f.affectedRatio);
    if (ratio > maxPollutionRatio) maxPollutionRatio = ratio;
    const isZeroSentinel = f.id.startsWith("nonai-zero-sentinel-");
    const severityBonus = f.severity === "high" ? 10 : f.severity === "medium" ? 5 : 2;
    const ratioPenalty = (isZeroSentinel ? 55 : 42) * ratio;
    completenessScore -= Math.max(6, ratioPenalty) + severityBonus;
  }

  // 3. Format consistency (20%)
  let formatScore = 100;
  const formatFindings = findings.filter((f) => f.kind === "format_type");
  for (const f of formatFindings) {
    const ratio = safeRatio(f.affectedRatio);
    const weight = f.severity === "high" ? 20 : f.severity === "medium" ? 12 : 6;
    formatScore -= weight + Math.min(25, ratio * 40);
  }

  // 4. Topology & business constraint integrity (30%)
  let topologyScore = 100;
  const topoFindings = findings.filter(
    (f) =>
      f.kind === "entity_topology" ||
      f.kind === "constraint_ref" ||
      f.id.startsWith("nonai-dup-pk-"),
  );
  for (const f of topoFindings) {
    const ratio = safeRatio(f.affectedRatio);
    const basePenalty = f.severity === "high" ? 22 : f.severity === "medium" ? 14 : 8;
    topologyScore -= basePenalty + Math.min(35, ratio * 60);
  }
  const exactDupFinding = findings.find((f) => f.id === "nonai-exact-dup-rows");
  if (exactDupFinding) {
    const ratio = safeRatio(exactDupFinding.affectedRatio);
    topologyScore -= 10 + Math.min(40, ratio * 60);
  }
  // Systemic pollution (e.g. >= 40% zeroed coordinates or placeholders) degrades usable entity integrity too
  if (maxPollutionRatio >= 0.4) {
    topologyScore -= Math.min(45, (maxPollutionRatio - 0.3) * 80);
  }

  const subMetrics = {
    metadata_alignment: clampScore(metadataScore),
    schema_completeness: clampScore(completenessScore),
    format_consistency: clampScore(formatScore),
    topology_integrity: clampScore(topologyScore),
  };

  const composite = clampScore(
    subMetrics.metadata_alignment * 0.2 +
      subMetrics.schema_completeness * 0.3 +
      subMetrics.format_consistency * 0.2 +
      subMetrics.topology_integrity * 0.3,
  );

  return {
    data_health_index: composite,
    grade: toGrade(composite),
    sub_metrics: subMetrics,
    ...(metadataCheck ? { metadata_check: metadataCheck } : {}),
    compliance_notice: HEALTH_INDEX_COMPLIANCE_NOTICE,
  };
}

/**
 * Compute current data health index plus an honest `after_governance_estimate` projecting
 * the score once approved repairs, deduplications, column drops, and conflict quarantines take effect.
 */
export function computePostGovernanceHealthIndex(
  profile: TableProfile,
  findings: VerifiedFinding[],
  cases: readonly GateCaseFile[],
  catalogPath?: string,
): DataHealthIndex {
  const before = computeDataHealthIndex(profile, findings, catalogPath);
  if (!Number.isFinite(profile.rowCount) || profile.rowCount <= 0) {
    return {
      ...before,
      after_governance_estimate: {
        score: before.data_health_index,
        grade: before.grade,
      },
    };
  }

  const resolvedFindingIds = new Set<string>();
  const droppedColumns = new Set<string>();

  for (const c of cases) {
    const isResolvedStatus =
      c.status === "approved_auto" ||
      c.status === "approved_human" ||
      c.status === "quarantined";
    if (!isResolvedStatus) continue;
    const isMetricMixApproved =
      c.status === "approved_human" &&
      (c.findingId.startsWith("nonai-metric-mix-") || c.findingId.startsWith("rule-metric-mix-"));
    if (c.approvedOps.length > 0 || isMetricMixApproved) {
      resolvedFindingIds.add(c.findingId);
    }
    for (const op of c.approvedOps) {
      if (op.op === "DropRedundantColumns") {
        for (const col of op.columns) droppedColumns.add(col);
      }
    }
  }

  const remainingFindings = findings.filter((f) => !resolvedFindingIds.has(f.id));
  const projectedProfile: TableProfile = {
    ...profile,
    columns: profile.columns.filter((c) => !droppedColumns.has(c.name)),
  };
  const after = computeDataHealthIndex(projectedProfile, remainingFindings, catalogPath);
  const estimatedScore = clampScore(Math.max(before.data_health_index, after.data_health_index));

  return {
    ...before,
    after_governance_estimate: {
      score: estimatedScore,
      grade: toGrade(estimatedScore),
    },
  };
}
