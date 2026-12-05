import fs from "node:fs";
import path from "node:path";
import type { DataHealthIndex, TableProfile, VerifiedFinding } from "./types.js";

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
  return Math.max(0, Math.min(100, Number(value.toFixed(1))));
}

function toGrade(score: number): "A" | "B" | "C" | "D" {
  if (score >= 90) return "A";
  if (score >= 75) return "B";
  if (score >= 60) return "C";
  return "D";
}

function findCatalogEntry(
  catalogRaw: unknown,
  sourcePath: string,
): CatalogEntry | null {
  const baseName = path.basename(sourcePath);
  const stem = path.basename(sourcePath, path.extname(sourcePath));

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

  for (const item of entries) {
    if (item.fileName && (item.fileName === baseName || item.fileName.includes(stem))) {
      return item;
    }
    if (item.title && (stem.includes(item.title) || item.title.includes(stem))) {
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
  const totalPhysicalRows = profile.rowCount + profile.malformedRowCount;
  const unnamedCols = profile.columns.filter((c) => /^Unnamed_\d+$/i.test(c.name));
  const emptyCols = profile.columns.filter((c) => c.inferredType === "empty");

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
            rowCountDiff = profile.rowCount - num;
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
        actual_row_count: profile.rowCount,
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

  // 2. Schema & value completeness (25%)
  let completenessScore = 100;
  if (totalPhysicalRows > 0 && profile.malformedRowCount > 0) {
    const badRatio = profile.malformedRowCount / totalPhysicalRows;
    completenessScore -= Math.min(45, 10 + badRatio * 150);
  }
  if (profile.columns.length > 0 && emptyCols.length > 0) {
    completenessScore -= Math.min(25, (emptyCols.length / profile.columns.length) * 60);
  }
  const sentinelFindings = findings.filter((f) => f.kind === "field_pollution");
  if (sentinelFindings.length > 0 && profile.columns.length > 0) {
    const avgRatio =
      sentinelFindings.reduce((sum, f) => sum + f.affectedRatio, 0) /
      profile.columns.length;
    completenessScore -= Math.min(30, sentinelFindings.length * 4 + avgRatio * 40);
  }

  // 3. Format consistency (25%)
  let formatScore = 100;
  const formatFindings = findings.filter((f) => f.kind === "format_type");
  for (const f of formatFindings) {
    const weight = f.severity === "high" ? 18 : f.severity === "medium" ? 10 : 5;
    formatScore -= weight + Math.min(12, f.affectedRatio * 25);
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
    const basePenalty = f.severity === "high" ? 20 : f.severity === "medium" ? 12 : 6;
    topologyScore -= basePenalty + Math.min(15, f.affectedRatio * 40);
  }

  const subMetrics = {
    metadata_alignment: clampScore(metadataScore),
    schema_completeness: clampScore(completenessScore),
    format_consistency: clampScore(formatScore),
    topology_integrity: clampScore(topologyScore),
  };

  const composite = clampScore(
    subMetrics.metadata_alignment * 0.2 +
      subMetrics.schema_completeness * 0.25 +
      subMetrics.format_consistency * 0.25 +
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
