import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadGoldSet } from "./bench.js";
import type { BenchRow } from "./bench.js";
import { resolveCacheRoot } from "./cache.js";
import { quoteIdent } from "./csv-loader.js";
import type {
  DiagnosticReport,
  EvidenceTier,
  IssueKind,
  Severity,
  TableProfile,
  VerifiedFinding,
} from "./types.js";

export interface RunSummary {
  slug: string;
  title: string;
  datasetName: string;
  strategyId: string;
  strategyLabel: string;
  pluginName: string | null;
  sourcePath: string;
  sourceHash: string;
  generatedAt: string;
  rowCount: number;
  columnCount: number;
  malformedRowCount: number;
  primaryKey: string;
  findingCount: number;
  highCount: number;
  mediumCount: number;
  lowCount: number;
  affectedRowUnionCount: number;
  affectedRowUnionRatio: number;
  wallTimeSec: number;
  llmCalls: number;
  listed: boolean;
  benchParent?: string;
  reportPath: string;
  hasSnapshot: boolean;
}

export interface BenchSummary {
  slug: string;
  title: string;
  datasetName: string;
  goldPath: string;
  goldCount: number;
  dirtyTotal: number;
  cleanTotal: number;
  strategyCount: number;
  strategies: string[];
  benchPath: string;
}

export interface SplitGroupStrandedItem {
  groupId: string;
  count: number;
  lookupColumn: string;
  lookupValue: string;
  rows: {
    id: string;
    title: string;
    seriesKey: string;
    author: string;
    highlightField: string;
    highlightValue: string;
  }[];
}

export type SpotlightCard =
  | {
      type: "split_group";
      title: string;
      subtitle: string;
      targetBucket: {
        groupId: string;
        seriesName: string;
        totalCount: number;
        author: string;
        sampleTitles: string[];
        lookupColumn: string;
        lookupValue: string;
      } | null;
      strandedGroups: SplitGroupStrandedItem[];
    }
  | {
      type: "mixed_bucket";
      title: string;
      bucketId: string;
      bucketLabel: string;
      totalCount: number;
      distinctKeyCount: number;
      culpritField: string;
      culpritValue: string;
      lookupColumn: string;
      lookupValue: string;
      samplePosts: {
        id: string;
        title: string;
        key: string;
        author: string;
      }[];
    }
  | {
      type: "entity_conflict";
      title: string;
      entityColumn: string;
      entityValue: string;
      conflictSummary: string;
      diffColumns: string[];
      displayColumns: string[];
      rows: Record<string, unknown>[];
    }
  | {
      type: "value_distribution";
      title: string;
      column: string;
      matchedCount: number;
      totalCount: number;
      items: {
        value: string;
        count: number;
        pctOfMatched: number;
        isEmptyLike: boolean;
      }[];
    };

export interface EnrichedFinding {
  id: string;
  kind: IssueKind;
  kindLabel: string;
  tier: EvidenceTier;
  tierLabel: string;
  severity: Severity;
  severityLabel: string;
  columns: string[];
  title: string;
  affectedCount: number;
  affectedRatio: number;
  sourceRoles: string[];
  criticAction?: "PASS" | "NARROW" | "DOWNGRADE" | "UNVERIFIED";
  criticActionLabel?: string;
  criticNote?: string;
  summaryCause: string;
  mergedAngles: { title: string; detail: string }[];
  suggestion: string;
  externalRef?: { source: string; detail: string };
  selectorSql: string | null;
  displayColumns: string[];
  spotlights: SpotlightCard[];
  sampleRows: Record<string, unknown>[];
  counterExampleRows: Record<string, unknown>[];
}

export interface RunDetailPayload {
  summary: RunSummary;
  taskGoal?: string;
  profile: TableProfile;
  inspectorColumns: string[];
  recommendedLookups: { column: string; value: string; label: string }[];
  findings: EnrichedFinding[];
  malformedSamples: Record<string, unknown>[];
}

export interface BenchStrategyView {
  strategyId: string;
  strategyLabel: string;
  reportSlug: string | null;
  findingsCount: number;
  dirtyFound: number;
  dirtyTotal: number;
  dirtyCaptureRate: number;
  cleanFlagged: number;
  cleanTotal: number;
  cleanFpr: number;
  underGroupedHit: number;
  underGroupedTotal: number;
  underGroupedRate: number;
  overGroupedHit: number;
  overGroupedTotal: number;
  overGroupedRate: number;
  fullTableUnionRows: number;
  wallTimeSec: number;
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  rejectedSubmissions: number;
}

export interface BenchGoldRowView {
  id: string;
  label: "dirty" | "clean";
  labelZh: string;
  category: string;
  categoryLabel: string;
  note: string;
  title: string;
  seriesId: string;
  seriesSize: string;
  authorGuess: string;
  seriesName: string;
  hits: Record<string, boolean>;
  hitCount: number;
}

export interface BenchDetailPayload {
  summary: BenchSummary;
  strategies: BenchStrategyView[];
  goldRows: BenchGoldRowView[];
}

const SEVERITY_LABEL: Record<Severity, string> = {
  high: "严重",
  medium: "中等",
  low: "轻微",
};

const TIER_LABEL: Record<EvidenceTier, string> = {
  deterministic: "已核实",
  reference_backed: "外部库佐证",
  hypothesis: "待人工复核",
};

const KIND_LABEL: Record<IssueKind, string> = {
  schema_slice: "主键与表结构",
  format_type: "格式与占位词",
  field_pollution: "字段串栏/伪空值",
  entity_topology: "跨行归组与冲突",
  constraint_ref: "外键与跨表对照",
};

const CRITIC_LABEL: Record<string, string> = {
  PASS: "复核通过",
  NARROW: "复核收窄范围",
  DOWNGRADE: "复核标为存疑",
  UNVERIFIED: "复核超时待人工确认",
};

const CATEGORY_LABEL: Record<string, string> = {
  dirty_under_grouped: "漏并拆碎（同部作品散成多桶）",
  dirty_over_grouped: "错并混桶（不同作品混进同桶）",
  clean_well_grouped_multi: "正常归并的多话连载（不应报）",
  clean_standalone_oneshot: "正常独立短篇（不应报）",
};

const SENTINEL_PLACEHOLDERS = new Set([
  "",
  "(NULL)",
  "null",
  "none",
  "nil",
  "n/a",
  "na",
  "--",
  "未知",
  "不详",
  "佚名",
  "已删",
  "內容已刪除",
  "内容已删除",
  "自爆",
]);

function safeReadJson<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
}

export function humanDatasetName(sourcePath: string): string {
  const stem = path.basename(sourcePath, path.extname(sourcePath));
  if (stem === "manga-forum30-full") return "Yamibo 漫画区帖子全表";
  return stem.replace(/^数据集-跨表-/, "");
}

export function humanStrategyLabel(strategyId: string): string {
  if (strategyId === "non-ai") return "纯规则基线";
  if (strategyId === "single:deepseek") return "单模型 DeepSeek V4.1";
  if (strategyId === "single:gemini") return "单模型 Gemini 3.8";
  if (strategyId.startsWith("single:") && strategyId.includes("+critic:")) {
    return "单模型 DeepSeek + 独立复核";
  }
  if (strategyId.startsWith("lenses:") && strategyId.includes("+critic:")) {
    if (strategyId.includes("gemini-3.8")) return "三视角并行 + 复核 (Gemini 3.8)";
    if (strategyId.includes("glm-5.3")) return "三视角并行 + 复核 (GLM 5.3)";
    return "三视角并行 + 独立复核";
  }
  if (strategyId.startsWith("lenses:")) return "三视角并行";
  if (strategyId.startsWith("single:")) return `单模型 (${strategyId.slice(7)})`;
  return strategyId;
}

function tryResolveCacheRoot(explicitRoot?: string): string | null {
  try {
    return resolveCacheRoot(explicitRoot);
  } catch {
    return null;
  }
}

export function resolveSnapshotPathForReport(
  report: Pick<DiagnosticReport, "sourceHash">,
  cacheRoot?: string,
): string | null {
  const root = tryResolveCacheRoot(cacheRoot);
  if (!root) return null;
  const snapDir = path.join(root, "snapshots");
  if (!fs.existsSync(snapDir)) return null;

  for (const name of fs.readdirSync(snapDir)) {
    if (!name.endsWith(".profile.json")) continue;
    const profilePath = path.join(snapDir, name);
    const prof = safeReadJson<TableProfile>(profilePath);
    if (prof?.sourceHash === report.sourceHash) {
      const sqlitePath = profilePath.replace(/\.profile\.json$/, ".sqlite");
      if (fs.existsSync(sqlitePath)) {
        return sqlitePath;
      }
    }
  }
  return null;
}

export function computeUnionAffectedCount(findings: VerifiedFinding[]): number {
  const union = new Set<string>();
  for (const f of findings) {
    for (const id of f.matchedIds) {
      union.add(String(id));
    }
  }
  return union.size;
}

/**
 * Splits merged "补充关联视角（<title>）：<detail>" paragraphs out of rootCause
 * while respecting nested parentheses inside angle/perspective titles.
 */
export function parseStructuredRootCause(raw: string): {
  summary: string;
  mergedAngles: { title: string; detail: string }[];
} {
  const prefix = "补充关联视角（";
  const summaryLines: string[] = [];
  const mergedAngles: { title: string; detail: string }[] = [];

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith(prefix)) {
      let depth = 1;
      let closeIdx = -1;
      for (let i = prefix.length; i < trimmed.length; i += 1) {
        const ch = trimmed[i];
        if (ch === "（" || ch === "(") {
          depth += 1;
        } else if (ch === "）" || ch === ")") {
          depth -= 1;
          if (depth === 0) {
            closeIdx = i;
            break;
          }
        }
      }
      if (closeIdx > prefix.length && trimmed[closeIdx + 1] === "：") {
        const title = trimmed.slice(prefix.length, closeIdx).trim();
        const detail = trimmed.slice(closeIdx + 2).trim();
        mergedAngles.push({ title, detail });
        continue;
      }
    }
    summaryLines.push(trimmed);
  }

  return {
    summary: summaryLines.join("\n"),
    mergedAngles,
  };
}

function buildRunSummary(
  slug: string,
  reportPath: string,
  report: DiagnosticReport,
  listed: boolean,
  hasSnapshot: boolean,
  benchParent?: string,
): RunSummary {
  const datasetName = humanDatasetName(report.sourcePath);
  const strategyLabel = humanStrategyLabel(report.strategyId);
  const unionCount = computeUnionAffectedCount(report.findings);
  const highCount = report.findings.filter((f) => f.severity === "high").length;
  const mediumCount = report.findings.filter((f) => f.severity === "medium").length;
  const lowCount = report.findings.filter((f) => f.severity === "low").length;

  let title = datasetName;
  if (slug === "parking-lot-nonai" || (slug.includes("nonai") && !benchParent)) {
    title = `${datasetName}（纯规则基线）`;
  } else if (benchParent) {
    title = `${datasetName} · ${strategyLabel}`;
  }

  return {
    slug,
    title,
    datasetName,
    strategyId: report.strategyId,
    strategyLabel,
    pluginName: report.pluginName ?? null,
    sourcePath: report.sourcePath,
    sourceHash: report.sourceHash,
    generatedAt: report.generatedAt,
    rowCount: report.profile.rowCount,
    columnCount: report.profile.columns.length,
    malformedRowCount: report.profile.malformedRowCount,
    primaryKey: report.profile.primaryKey,
    findingCount: report.findings.length,
    highCount,
    mediumCount,
    lowCount,
    affectedRowUnionCount: unionCount,
    affectedRowUnionRatio:
      report.profile.rowCount > 0 ? unionCount / report.profile.rowCount : 0,
    wallTimeSec: Number((report.metrics.wallTimeMs / 1000).toFixed(1)),
    llmCalls: report.metrics.llmCalls,
    listed,
    ...(benchParent ? { benchParent } : {}),
    reportPath,
    hasSnapshot,
  };
}

export function discoverRuns(
  runsRoot = path.resolve("runs"),
  cacheRoot?: string,
): {
  primaryRuns: RunSummary[];
  allRuns: RunSummary[];
  benches: BenchSummary[];
} {
  const primaryRuns: RunSummary[] = [];
  const allRuns: RunSummary[] = [];
  const benches: BenchSummary[] = [];

  if (!fs.existsSync(runsRoot)) {
    return { primaryRuns, allRuns, benches };
  }

  const snapshotPresence = new Map<string, boolean>();
  const hasSnap = (report: DiagnosticReport): boolean => {
    const cached = snapshotPresence.get(report.sourceHash);
    if (cached !== undefined) return cached;
    const hit = resolveSnapshotPathForReport(report, cacheRoot) !== null;
    snapshotPresence.set(report.sourceHash, hit);
    return hit;
  };

  for (const entry of fs.readdirSync(runsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === "ui-dist") continue;
    const dirPath = path.join(runsRoot, entry.name);
    const reportPath = path.join(dirPath, "report.json");
    const benchPath = path.join(dirPath, "bench-report.json");

    if (fs.existsSync(reportPath)) {
      const report = safeReadJson<DiagnosticReport>(reportPath);
      if (report) {
        const summary = buildRunSummary(
          entry.name,
          reportPath,
          report,
          true,
          hasSnap(report),
        );
        primaryRuns.push(summary);
        allRuns.push(summary);
      }
    }

    if (fs.existsSync(benchPath)) {
      const benchRaw = safeReadJson<{ goldCount: number; rows: BenchRow[] }>(benchPath);
      if (benchRaw && Array.isArray(benchRaw.rows)) {
        const datasetName = humanDatasetName(
          benchRaw.rows[0]?.reportMdPath.includes("yamibo") || entry.name.includes("yamibo")
            ? "manga-forum30-full.csv"
            : entry.name,
        );
        const firstRow = benchRaw.rows[0];
        const dirtyTotal = firstRow ? firstRow.tp + firstRow.fn : 0;
        const cleanTotal = firstRow ? firstRow.fp + firstRow.tn : 0;
        benches.push({
          slug: entry.name,
          title: entry.name.includes("yamibo")
            ? "Yamibo 漫画系列归组评测（5 种策略）"
            : `${entry.name} 多策略评测`,
          datasetName,
          goldPath: entry.name.includes("yamibo") ? "plugins/yamibo/gold.jsonl" : "",
          goldCount: benchRaw.goldCount,
          dirtyTotal,
          cleanTotal,
          strategyCount: benchRaw.rows.length,
          strategies: benchRaw.rows.map((r) => r.strategyId),
          benchPath,
        });

        for (const sub of fs.readdirSync(dirPath, { withFileTypes: true })) {
          if (!sub.isDirectory()) continue;
          const subReportPath = path.join(dirPath, sub.name, "report.json");
          const subReport = safeReadJson<DiagnosticReport>(subReportPath);
          if (!subReport) continue;
          const subSlug = `${entry.name}__${sub.name}`;
          allRuns.push(
            buildRunSummary(
              subSlug,
              subReportPath,
              subReport,
              false,
              hasSnap(subReport),
              entry.name,
            ),
          );
        }
      }
    }
  }

  const slugPriority = (slug: string): number => {
    if (slug === "yamibo-full") return 1;
    if (slug === "parking-lot") return 2;
    if (slug === "parking-lot-nonai") return 3;
    return 10;
  };
  primaryRuns.sort(
    (a, b) => slugPriority(a.slug) - slugPriority(b.slug) || b.generatedAt.localeCompare(a.generatedAt),
  );
  allRuns.sort(
    (a, b) => slugPriority(a.slug) - slugPriority(b.slug) || a.slug.localeCompare(b.slug),
  );
  benches.sort((a, b) => a.slug.localeCompare(b.slug));

  return { primaryRuns, allRuns, benches };
}

function queryMatchedRowsByIds(
  db: DatabaseSync,
  pkCol: string,
  selectCols: string[],
  ids: (string | number)[],
  limit = 2000,
): Record<string, unknown>[] {
  if (ids.length === 0) return [];
  const slice = ids.slice(0, limit).map(String);
  const colsSql = selectCols.map((c) => quoteIdent(c)).join(", ");
  const pkQuoted = quoteIdent(pkCol);
  const out: Record<string, unknown>[] = [];
  const chunkSize = 400;

  for (let i = 0; i < slice.length; i += chunkSize) {
    const chunk = slice.slice(i, i + chunkSize);
    const ph = chunk.map(() => "?").join(", ");
    const rows = db
      .prepare(`SELECT ${colsSql} FROM dataset WHERE CAST(${pkQuoted} AS TEXT) IN (${ph})`)
      .all(...chunk) as Record<string, unknown>[];
    for (const r of rows) out.push(r);
  }
  return out;
}

function normalizeText(v: unknown): string {
  return String(v ?? "").trim();
}

function normalizeLower(v: unknown): string {
  return normalizeText(v).toLowerCase();
}

function haversineKm(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const r = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.asin(Math.min(1, Math.sqrt(a)));
}

function buildValueDistributionCard(
  db: DatabaseSync | null,
  report: DiagnosticReport,
  finding: VerifiedFinding,
  primaryCol: string,
): SpotlightCard | null {
  const pk = report.profile.primaryKey;
  const matchedSet = finding.matchedIds;
  const counts = new Map<string, number>();

  if (db) {
    const colQuoted = quoteIdent(primaryCol);
    const pkQuoted = quoteIdent(pk);
    if (matchedSet.length >= report.profile.rowCount * 0.95) {
      const rows = db
        .prepare(
          `SELECT COALESCE(NULLIF(TRIM(CAST(${colQuoted} AS TEXT)), ''), '(空值)') AS val, COUNT(*) AS n FROM dataset GROUP BY val ORDER BY n DESC LIMIT 8`,
        )
        .all() as { val: string; n: number }[];
      for (const r of rows) counts.set(r.val, Number(r.n));
    } else {
      const chunkSize = 400;
      const limitIds = matchedSet.slice(0, 2400).map(String);
      for (let i = 0; i < limitIds.length; i += chunkSize) {
        const chunk = limitIds.slice(i, i + chunkSize);
        const ph = chunk.map(() => "?").join(", ");
        const rows = db
          .prepare(
            `SELECT COALESCE(NULLIF(TRIM(CAST(${colQuoted} AS TEXT)), ''), '(空值)') AS val, COUNT(*) AS n FROM dataset WHERE CAST(${pkQuoted} AS TEXT) IN (${ph}) GROUP BY val`,
          )
          .all(...chunk) as { val: string; n: number }[];
        for (const r of rows) {
          counts.set(r.val, (counts.get(r.val) ?? 0) + Number(r.n));
        }
      }
    }
  } else {
    for (const row of finding.sampleRows) {
      const val = normalizeText(row[primaryCol]) || "(空值)";
      counts.set(val, (counts.get(val) ?? 0) + 1);
    }
  }

  const totalObserved = [...counts.values()].reduce((acc, n) => acc + n, 0) || finding.affectedCount;
  const items = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([value, count]) => ({
      value,
      count,
      pctOfMatched: totalObserved > 0 ? Number(((count / totalObserved) * 100).toFixed(1)) : 0,
      isEmptyLike:
        SENTINEL_PLACEHOLDERS.has(value.toLowerCase()) ||
        value.startsWith("暂无") ||
        value === "(空值)",
    }));

  if (items.length === 0) return null;

  return {
    type: "value_distribution",
    title: `「${primaryCol}」异常取值分布`,
    column: primaryCol,
    matchedCount: finding.affectedCount,
    totalCount: report.profile.rowCount,
    items,
  };
}

function buildYamiboSpotlights(
  db: DatabaseSync,
  report: DiagnosticReport,
  finding: VerifiedFinding,
  colSet: Set<string>,
): SpotlightCard[] {
  const pk = report.profile.primaryKey;
  const wantCols = [
    pk,
    "series_id",
    "series_size",
    "series_key",
    "series_name",
    "normalized_core_title",
    "author_guess",
    "group_name",
    "raw_title",
  ].filter((c) => colSet.has(c));

  const matchedRows = queryMatchedRowsByIds(db, pk, wantCols, finding.matchedIds, 1800);
  if (matchedRows.length === 0) return [];

  const matchedIdsByBucket = new Map<string, Record<string, unknown>[]>();
  for (const row of matchedRows) {
    const sid = normalizeText(row.series_id);
    if (!sid) continue;
    const arr = matchedIdsByBucket.get(sid) ?? [];
    arr.push(row);
    matchedIdsByBucket.set(sid, arr);
  }

  // Check if matched rows sit inside multi-key mixed buckets in the full dataset
  const distinctSids = [...matchedIdsByBucket.keys()];
  const mixedBucketInfos: {
    sid: string;
    seriesName: string;
    totalCount: number;
    distinctKeys: number;
    emptyKeys: number;
    topAuthor: string;
    matchedInside: number;
  }[] = [];

  for (let i = 0; i < Math.min(distinctSids.length, 400); i += 200) {
    const chunk = distinctSids.slice(i, i + 200);
    const ph = chunk.map(() => "?").join(", ");
    const stats = db
      .prepare(
        `SELECT series_id,
                MAX(series_name) AS series_name,
                MAX(author_guess) AS top_author,
                COUNT(*) AS total_count,
                COUNT(DISTINCT NULLIF(LOWER(TRIM(COALESCE(series_key, ''))), '')) AS distinct_keys,
                SUM(CASE WHEN TRIM(COALESCE(series_key, '')) = '' THEN 1 ELSE 0 END) AS empty_keys
         FROM dataset
         WHERE series_id IN (${ph})
         GROUP BY series_id
         HAVING total_count >= 2 AND (distinct_keys >= 2 OR empty_keys > 0)`,
      )
      .all(...chunk) as {
      series_id: string;
      series_name: string;
      top_author: string;
      total_count: number;
      distinct_keys: number;
      empty_keys: number;
    }[];

    for (const st of stats) {
      mixedBucketInfos.push({
        sid: String(st.series_id),
        seriesName: normalizeText(st.series_name),
        totalCount: Number(st.total_count),
        distinctKeys: Number(st.distinct_keys),
        emptyKeys: Number(st.empty_keys),
        topAuthor: normalizeText(st.top_author),
        matchedInside: matchedIdsByBucket.get(String(st.series_id))?.length ?? 0,
      });
    }
  }

  const rowsInMixedBuckets = mixedBucketInfos.reduce((sum, x) => sum + x.matchedInside, 0);
  const cards: SpotlightCard[] = [];

  if (
    mixedBucketInfos.length > 0 &&
    rowsInMixedBuckets >= Math.max(2, matchedRows.length * 0.4)
  ) {
    mixedBucketInfos.sort(
      (a, b) => b.distinctKeys - a.distinctKeys || b.totalCount - a.totalCount,
    );
    for (const info of mixedBucketInfos.slice(0, 3)) {
      const bucketRows = db
        .prepare(
          `SELECT ${quoteIdent(pk)} AS pk, raw_title, series_key, author_guess
           FROM dataset
           WHERE series_id = ?
           ORDER BY CAST(${quoteIdent(pk)} AS INTEGER) DESC
           LIMIT 40`,
        )
        .all(info.sid) as {
        pk: unknown;
        raw_title: unknown;
        series_key: unknown;
        author_guess: unknown;
      }[];

      // Pick posts spanning distinct series_key / author values for visual clarity
      const picked: { id: string; title: string; key: string; author: string }[] = [];
      const seenKey = new Set<string>();
      for (const r of bucketRows) {
        const k = normalizeLower(r.series_key) || "(空)";
        if (!seenKey.has(k) || picked.length < 2) {
          seenKey.add(k);
          picked.push({
            id: normalizeText(r.pk),
            title: normalizeText(r.raw_title),
            key: normalizeText(r.series_key) || "(空 series_key)",
            author: normalizeText(r.author_guess) || "(空)",
          });
        }
        if (picked.length >= 4) break;
      }

      const authors = new Map<string, number>();
      for (const r of bucketRows) {
        const a = normalizeText(r.author_guess);
        if (a) authors.set(a, (authors.get(a) ?? 0) + 1);
      }
      const dominantAuthor = [...authors.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? info.topAuthor;

      cards.push({
        type: "mixed_bucket",
        title: `系列 #${info.sid}「${info.seriesName || "未命名"}」（${info.totalCount} 帖混入 ${Math.max(info.distinctKeys, picked.length)} 个作品键）`,
        bucketId: info.sid,
        bucketLabel: info.seriesName,
        totalCount: info.totalCount,
        distinctKeyCount: info.distinctKeys,
        culpritField: info.emptyKeys > 0 ? "空 series_key / 噪声键" : "同槽占位或兜底作者",
        culpritValue: dominantAuthor || "(缺失)",
        lookupColumn: "series_id",
        lookupValue: info.sid,
        samplePosts: picked,
      });
    }
    return cards;
  }

  // Otherwise check for split works sharing series_key or normalized_core_title across distinct series_ids
  const useCoreTitle =
    finding.columns.includes("normalized_core_title") ||
    finding.id.includes("diffkey") ||
    finding.id.includes("repost-label");

  const skeyGroups = new Map<string, Record<string, unknown>[]>();
  for (const row of matchedRows) {
    const key = normalizeLower(row.series_key);
    if (!key || SENTINEL_PLACEHOLDERS.has(key)) continue;
    const arr = skeyGroups.get(key) ?? [];
    arr.push(row);
    skeyGroups.set(key, arr);
  }

  // Query sibling buckets for candidate keys (first check series_key, optionally fallback to normalized_core_title)
  interface SplitCandidate {
    score: number;
    card: Extract<SpotlightCard, { type: "split_group" }>;
  }
  const candidates: SplitCandidate[] = [];

  const lookupKeys = [...skeyGroups.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, 60)
    .map(([k]) => k);

  if (lookupKeys.length > 0 && !finding.id.includes("placeholder")) {
    const ph = lookupKeys.map(() => "?").join(", ");
    const allWithKeys = db
      .prepare(
        `SELECT ${quoteIdent(pk)} AS pk, series_id, series_name, series_key, normalized_core_title, author_guess, group_name, raw_title
         FROM dataset
         WHERE LOWER(TRIM(COALESCE(series_key, ''))) IN (${ph})`,
      )
      .all(...lookupKeys) as Record<string, unknown>[];

    const byKey = new Map<string, Record<string, unknown>[]>();
    for (const r of allWithKeys) {
      const k = normalizeLower(r.series_key);
      const arr = byKey.get(k) ?? [];
      arr.push(r);
      byKey.set(k, arr);
    }

    for (const [k, allRows] of byKey.entries()) {
      const bySid = new Map<string, Record<string, unknown>[]>();
      for (const r of allRows) {
        const sid = normalizeText(r.series_id);
        if (!sid) continue;
        const arr = bySid.get(sid) ?? [];
        arr.push(r);
        bySid.set(sid, arr);
      }
      if (bySid.size < 2) continue;

      const sortedBuckets = [...bySid.entries()].sort((a, b) => b[1].length - a[1].length);
      const [mainSid, mainRows] = sortedBuckets[0];
      const matchedForKey = skeyGroups.get(k) ?? [];
      const matchedSidSet = new Set(matchedForKey.map((r) => normalizeText(r.series_id)));

      const strandedBuckets = sortedBuckets.filter(
        ([sid]) => sid !== mainSid && (matchedSidSet.has(sid) || matchedSidSet.size === 0),
      );
      if (strandedBuckets.length === 0) continue;

      const sampleMain = mainRows[0];
      const mainTitle = normalizeText(sampleMain.series_name) || k;
      const mainAuthor = normalizeText(sampleMain.author_guess);
      const strandedCount = strandedBuckets.reduce((s, [, r]) => s + r.length, 0);

      const mapStrandedRow = (
        r: Record<string, unknown>,
        sid: string,
        bucketSize: number,
        mainAuthor: string,
      ) => {
        const auth = normalizeText(r.author_guess);
        const highlightField =
          auth && mainAuthor && auth !== mainAuthor
            ? "author_guess"
            : bucketSize === 1
              ? "series_id"
              : "series_key";
        const highlightValue =
          highlightField === "author_guess"
            ? auth
            : highlightField === "series_id"
              ? `#${sid}（仅 1 帖）`
              : normalizeText(r.series_key);
        return {
          id: normalizeText(r.pk),
          title: normalizeText(r.raw_title),
          seriesKey: normalizeText(r.series_key),
          author: auth || "(空)",
          highlightField,
          highlightValue,
        };
      };

      const strandedGroups: SplitGroupStrandedItem[] = strandedBuckets.slice(0, 3).map(([sid, rows]) => ({
        groupId: sid,
        count: rows.length,
        lookupColumn: "series_id",
        lookupValue: sid,
        rows: rows.slice(0, 2).map((r) => mapStrandedRow(r, sid, rows.length, mainAuthor)),
      }));

      // Score higher when main bucket is real (>= 3 rows) and contrast is sharp
      const score =
        (mainRows.length >= 5 ? 100 : mainRows.length * 15) +
        Math.min(strandedBuckets.length * 10, 40) +
        (mainAuthor ? 5 : 0);

      candidates.push({
        score,
        card: {
          type: "split_group",
          title: `《${mainTitle}》被拆散至 ${bySid.size} 个系列号`,
          subtitle: `主桶 #${mainSid}（${mainRows.length} 帖）外另有 ${strandedCount} 帖落入 ${strandedBuckets.length} 个碎片桶`,
          targetBucket: {
            groupId: mainSid,
            seriesName: mainTitle,
            totalCount: mainRows.length,
            author: mainAuthor || "(空)",
            sampleTitles: mainRows.slice(0, 2).map((r) => normalizeText(r.raw_title)),
            lookupColumn: "series_id",
            lookupValue: mainSid,
          },
          strandedGroups,
        },
      });
    }
  }

  // Fallback to normalized_core_title siblings (catches 2DK、G笔、闹钟 and 换键孤儿)
  if ((candidates.length === 0 || useCoreTitle) && colSet.has("normalized_core_title")) {
    const coreGroups = new Map<string, Record<string, unknown>[]>();
    for (const row of matchedRows) {
      const nc = normalizeLower(row.normalized_core_title);
      if (!nc || SENTINEL_PLACEHOLDERS.has(nc) || nc.length < 3) continue;
      const arr = coreGroups.get(nc) ?? [];
      arr.push(row);
      coreGroups.set(nc, arr);
    }
    const coreKeys = [...coreGroups.entries()]
      .sort((a, b) => b[1].length - a[1].length)
      .slice(0, 30)
      .map(([c]) => c);

    if (coreKeys.length > 0 && !finding.id.includes("placeholder")) {
      const ph = coreKeys.map(() => "?").join(", ");
      const siblings = db
        .prepare(
          `SELECT ${quoteIdent(pk)} AS pk, series_id, series_name, series_key, normalized_core_title, author_guess, raw_title
           FROM dataset
           WHERE LOWER(TRIM(COALESCE(normalized_core_title, ''))) IN (${ph})`,
        )
        .all(...coreKeys) as Record<string, unknown>[];

      const byCore = new Map<string, Record<string, unknown>[]>();
      for (const r of siblings) {
        const nc = normalizeLower(r.normalized_core_title);
        const arr = byCore.get(nc) ?? [];
        arr.push(r);
        byCore.set(nc, arr);
      }

      for (const [nc, rows] of byCore.entries()) {
        const bySid = new Map<string, Record<string, unknown>[]>();
        for (const r of rows) {
          const sid = normalizeText(r.series_id);
          const arr = bySid.get(sid) ?? [];
          arr.push(r);
          bySid.set(sid, arr);
        }
        if (bySid.size < 2) continue;
        const sorted = [...bySid.entries()].sort((a, b) => b[1].length - a[1].length);
        const [mainSid, mainRows] = sorted[0];
        const matchedCoreSidSet = new Set(
          (coreGroups.get(nc) ?? []).map((r) => normalizeText(r.series_id)),
        );
        const matchedStranded = sorted.filter(
          ([sid]) => sid !== mainSid && matchedCoreSidSet.has(sid),
        );
        const stranded =
          matchedStranded.length > 0 ? matchedStranded : sorted.filter(([sid]) => sid !== mainSid);
        if (stranded.length === 0) continue;
        const mainAuthor = normalizeText(mainRows[0].author_guess);
        const mainTitle = normalizeText(mainRows[0].normalized_core_title) || nc;

        candidates.push({
          score:
            mainRows.length * 12 +
            stranded.length * 10 +
            (matchedStranded.length > 0 ? 40 : 0),
          card: {
            type: "split_group",
            title: `《${mainTitle}》同作品名落入不同系列号`,
            subtitle: `主桶 #${mainSid}（${mainRows.length} 帖）与碎片桶写入了不同作者或键`,
            targetBucket: {
              groupId: mainSid,
              seriesName: mainTitle,
              totalCount: mainRows.length,
              author: mainAuthor || "(空)",
              sampleTitles: mainRows.slice(0, 2).map((r) => normalizeText(r.raw_title)),
              lookupColumn: "series_id",
              lookupValue: mainSid,
            },
            strandedGroups: stranded.slice(0, 3).map(([sid, sRows]) => ({
              groupId: sid,
              count: sRows.length,
              lookupColumn: "series_id",
              lookupValue: sid,
              rows: sRows.slice(0, 2).map((r) => {
                const auth = normalizeText(r.author_guess);
                const highlightField =
                  auth && mainAuthor && auth !== mainAuthor ? "author_guess" : "series_key";
                return {
                  id: normalizeText(r.pk),
                  title: normalizeText(r.raw_title),
                  seriesKey: normalizeText(r.series_key),
                  author: auth || "(空)",
                  highlightField,
                  highlightValue:
                    highlightField === "author_guess" ? auth : normalizeText(r.series_key),
                };
              }),
            })),
          },
        });
      }
    }
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => b.score - a.score);
    const seenTitles = new Set<string>();
    for (const c of candidates) {
      if (seenTitles.has(c.card.title)) continue;
      seenTitles.add(c.card.title);
      cards.push(c.card);
      if (cards.length >= 2) break;
    }
  }

  // Anthology/repost grouped by shared author_guess when singletons have distinct story keys (e.g. ショコラ合集)
  if (
    cards.length === 0 &&
    !finding.id.includes("placeholder") &&
    colSet.has("author_guess") &&
    finding.columns.includes("author_guess")
  ) {
    const byAuthor = new Map<string, Record<string, unknown>[]>();
    for (const r of matchedRows) {
      const a = normalizeText(r.author_guess);
      if (!a) continue;
      const arr = byAuthor.get(a) ?? [];
      arr.push(r);
      byAuthor.set(a, arr);
    }
    const sortedAuth = [...byAuthor.entries()]
      .filter(([, rows]) => new Set(rows.map((x) => normalizeText(x.series_id))).size >= 2)
      .sort((a, b) => b[1].length - a[1].length);

    for (const [auth, rows] of sortedAuth.slice(0, 2)) {
      const sids = new Set(rows.map((x) => normalizeText(x.series_id)));
      cards.push({
        type: "split_group",
        title: `同合集「${auth}」被拆成 ${sids.size} 个独立系列`,
        subtitle: `合集名占用了 author_guess 槽位，导致以下各篇没并入同一个系列`,
        targetBucket: null,
        strandedGroups: rows.slice(0, 4).map((r) => {
          const sid = normalizeText(r.series_id);
          return {
            groupId: sid,
            count: 1,
            lookupColumn: "author_guess",
            lookupValue: auth,
            rows: [
              {
                id: normalizeText(r[pk]),
                title: normalizeText(r.raw_title),
                seriesKey: normalizeText(r.series_key),
                author: auth,
                highlightField: "author_guess",
                highlightValue: auth,
              },
            ],
          };
        }),
      });
    }
  }

  // Always add distribution summary when useful (e.g. 布卡转载 / 已删占位 / 合集统计) and cards < 3
  if (cards.length < 2 || finding.kind === "field_pollution" || finding.kind === "format_type") {
    const distCol = finding.columns.find((c) => colSet.has(c) && c !== "series_id") ?? "series_key";
    const distCard = buildValueDistributionCard(db, report, finding, distCol);
    if (distCard) cards.push(distCard);
  }

  return cards.slice(0, 3);
}

function buildGenericEntitySpotlights(
  db: DatabaseSync,
  report: DiagnosticReport,
  finding: VerifiedFinding,
  colSet: Set<string>,
): SpotlightCard[] {
  const pk = report.profile.primaryKey;
  const cards: SpotlightCard[] = [];

  // Primary value distribution for format / sentinel / float drift findings
  const isValueFocus =
    finding.kind === "field_pollution" || finding.kind === "format_type";
  if (isValueFocus && finding.columns.length > 0 && colSet.has(finding.columns[0])) {
    const dist = buildValueDistributionCard(db, report, finding, finding.columns[0]);
    if (dist) cards.push(dist);
  }

  // Choose grouping entity column for cross-row comparison
  const entityCandidates = [
    ...["停车场编号", "唯一主键"].filter((c) => colSet.has(c) && finding.columns.includes(c)),
    ...finding.columns.filter((c) => colSet.has(c) && c !== pk),
  ];
  const groupCol =
    finding.id.includes("dup-pk") && colSet.has("唯一主键")
      ? "唯一主键"
      : entityCandidates[0];

  const shouldShowEntityDiff =
    groupCol &&
    (finding.kind === "entity_topology" ||
      finding.kind === "schema_slice" ||
      (finding.kind === "format_type" && finding.affectedCount <= 200));

  if (shouldShowEntityDiff && groupCol) {
    const wantCols = [
      pk,
      ...finding.columns.filter((c) => colSet.has(c)),
      ...["停车场编号", "停车场名称", "唯一主键", "开放时间", "泊位总数", "开放泊位数", "临停车位数", "月租车位数", "访客车位数"].filter((c) =>
        colSet.has(c),
      ),
    ];
    const uniqueCols = [...new Set(wantCols)].slice(0, 14);
    const matchedRows = queryMatchedRowsByIds(db, pk, uniqueCols, finding.matchedIds, 500);

    const byEntity = new Map<string, Record<string, unknown>[]>();
    for (const r of matchedRows) {
      const key = normalizeText(r[groupCol]);
      if (!key) continue;
      const arr = byEntity.get(key) ?? [];
      arr.push(r);
      byEntity.set(key, arr);
    }

    const scoredGroups: {
      score: number;
      key: string;
      rows: Record<string, unknown>[];
      diffCols: string[];
      summary: string;
    }[] = [];

    for (const [key, rows] of byEntity.entries()) {
      if (rows.length < 2) continue;
      const diffCols: string[] = [];
      for (const c of uniqueCols) {
        if (c === pk) continue;
        const distinct = new Set(rows.map((r) => normalizeText(r[c])));
        if (distinct.size >= 2) diffCols.push(c);
      }

      const notes: string[] = [];
      let score = diffCols.length * 10 + rows.length;

      // Detect geo distance & invalid longitude if present
      if (colSet.has("高德经度坐标") && colSet.has("高德纬度坐标")) {
        const coords = rows
          .map((r) => ({
            lon: Number(r["高德经度坐标"]),
            lat: Number(r["高德纬度坐标"]),
          }))
          .filter((p) => Number.isFinite(p.lon) && Number.isFinite(p.lat) && p.lon !== 0 && p.lat !== 0);
        if (coords.some((p) => p.lon < 100)) {
          notes.push("经度数值截断（出现 <100 异常值）");
          score += 50;
          if (!diffCols.includes("高德经度坐标")) diffCols.push("高德经度坐标");
        }
        if (coords.length >= 2) {
          let maxKm = 0;
          for (let i = 0; i < coords.length; i += 1) {
            for (let j = i + 1; j < coords.length; j += 1) {
              const km = haversineKm(coords[i].lon, coords[i].lat, coords[j].lon, coords[j].lat);
              if (km > maxKm) maxKm = km;
            }
          }
          if (maxKm >= 0.05) {
            notes.push(`坐标最大相差约 ${maxKm >= 1 ? `${maxKm.toFixed(1)} 公里` : `${Math.round(maxKm * 1000)} 米`}`);
            score += maxKm * 10;
          }
        }
      }

      // Detect berth arithmetic mismatch
      const total = Number(rows[0]["泊位总数"]);
      const openB = Number(rows[0]["开放泊位数"]);
      const partSum =
        (Number(rows[0]["临停车位数"]) || 0) +
        (Number(rows[0]["月租车位数"]) || 0) +
        (Number(rows[0]["访客车位数"]) || 0);
      if (Number.isFinite(total) && total > 0 && partSum > total) {
        notes.push(`临停+月租+访客=${partSum} 大于泊位总数 ${total}`);
        score += 45;
        for (const c of ["泊位总数", "开放泊位数", "临停车位数", "月租车位数", "访客车位数"]) {
          if (colSet.has(c) && !diffCols.includes(c)) diffCols.push(c);
        }
      } else if (Number.isFinite(total) && Number.isFinite(openB) && total > 0 && openB !== total) {
        notes.push(`泊位总数=${total} 与开放泊位数=${openB} 不一致`);
        score += 30;
      }

      if (notes.length === 0 && diffCols.length === 0 && groupCol === "唯一主键") {
        notes.push(`主键「${key}」在行 ${rows.map((r) => r[pk]).join("、")} 重复出现`);
      } else if (notes.length === 0 && diffCols.length > 0) {
        notes.push(`${diffCols.slice(0, 3).join("、")} 在同实体多条记录中写法不一致`);
      }

      if (diffCols.length === 0 && notes.length === 0) continue;

      scoredGroups.push({
        score,
        key,
        rows: rows.slice(0, 4),
        diffCols: diffCols.slice(0, 8),
        summary: notes.join("；"),
      });
    }

    scoredGroups.sort((a, b) => b.score - a.score);
    const maxEntityCards = isValueFocus ? 1 : 3;
    for (const g of scoredGroups.slice(0, maxEntityCards)) {
      const nameCol = colSet.has("停车场名称") ? String(g.rows[0]["停车场名称"] ?? "") : "";
      const displayCols = [
        pk,
        ...["唯一主键", "停车场编号"].filter((c) => c !== pk && colSet.has(c)),
        ...g.diffCols.slice(0, 5),
      ];
      cards.push({
        type: "entity_conflict",
        title: `${groupCol} ${g.key}${nameCol ? ` · ${nameCol}` : ""}`,
        entityColumn: groupCol,
        entityValue: g.key,
        conflictSummary: g.summary,
        diffColumns: g.diffCols,
        displayColumns: [...new Set(displayCols)].slice(0, 7),
        rows: g.rows,
      });
    }
  }

  if (cards.length === 0 && finding.columns.length > 0 && colSet.has(finding.columns[0])) {
    const fallbackDist = buildValueDistributionCard(db, report, finding, finding.columns[0]);
    if (fallbackDist) cards.push(fallbackDist);
  }

  return cards.slice(0, 3);
}

export function buildSpotlightCards(
  db: DatabaseSync | null,
  report: DiagnosticReport,
  finding: VerifiedFinding,
): SpotlightCard[] {
  const colSet = new Set(report.profile.columns.map((c) => c.name));
  if (!db) {
    const fallbackCol = finding.columns[0] ?? report.profile.primaryKey;
    const dist = buildValueDistributionCard(null, report, finding, fallbackCol);
    return dist ? [dist] : [];
  }

  if (colSet.has("series_id") && colSet.has("series_key")) {
    return buildYamiboSpotlights(db, report, finding, colSet);
  }
  return buildGenericEntitySpotlights(db, report, finding, colSet);
}

function chooseDefaultDisplayColumns(
  profile: TableProfile,
  finding: VerifiedFinding,
): string[] {
  const colSet = new Set(profile.columns.map((c) => c.name));
  const titleHint = ["raw_title", "停车场名称", "series_name", "name", "title"].filter((c) =>
    colSet.has(c),
  );
  const cols = [profile.primaryKey, ...titleHint.slice(0, 1), ...finding.columns].filter(
    (c, idx, arr) => colSet.has(c) && arr.indexOf(c) === idx,
  );
  return cols.slice(0, 7);
}

function chooseInspectorColumns(profile: TableProfile): string[] {
  const colSet = new Set(profile.columns.map((c) => c.name));
  const priority = [
    "series_id",
    "series_key",
    "author_guess",
    "normalized_core_title",
    "group_name",
    "停车场编号",
    "停车场名称",
    "唯一主键",
    "城区编号",
    "开放时间",
    profile.primaryKey,
  ];
  const chosen: string[] = [];
  for (const col of priority) {
    if (colSet.has(col) && !chosen.includes(col)) chosen.push(col);
  }
  for (const col of profile.columns) {
    if (!chosen.includes(col.name) && col.distinctCount > 1 && col.distinctCount < profile.rowCount * 0.9) {
      chosen.push(col.name);
    }
    if (chosen.length >= 10) break;
  }
  return chosen.length > 0 ? chosen : profile.columns.slice(0, 8).map((c) => c.name);
}

export function buildRunDetailPayload(
  slug: string,
  runsRoot = path.resolve("runs"),
  cacheRoot?: string,
): RunDetailPayload {
  const { allRuns } = discoverRuns(runsRoot, cacheRoot);
  const summary = allRuns.find((r) => r.slug === slug);
  if (!summary) {
    throw new Error(`Unknown run slug '${slug}'`);
  }
  const report = safeReadJson<DiagnosticReport>(summary.reportPath);
  if (!report) {
    throw new Error(`Failed to read report.json for '${slug}'`);
  }

  const snapPath = resolveSnapshotPathForReport(report, cacheRoot);
  const db = snapPath ? new DatabaseSync(snapPath, { open: true, readOnly: true }) : null;

  try {
    const inspectorColumns = chooseInspectorColumns(report.profile);
    const enriched: EnrichedFinding[] = report.findings.map((f) => {
      const parsed = parseStructuredRootCause(f.rootCause);
      const spotlights = buildSpotlightCards(db, report, f);
      return {
        id: f.id,
        kind: f.kind,
        kindLabel: KIND_LABEL[f.kind] ?? f.kind,
        tier: f.tier,
        tierLabel: TIER_LABEL[f.tier] ?? f.tier,
        severity: f.severity,
        severityLabel: SEVERITY_LABEL[f.severity] ?? f.severity,
        columns: f.columns,
        title: f.title,
        affectedCount: f.affectedCount,
        affectedRatio: f.affectedRatio,
        sourceRoles: f.sourceRoles ?? [],
        criticAction: f.criticAction,
        criticActionLabel: f.criticAction ? (CRITIC_LABEL[f.criticAction] ?? f.criticAction) : undefined,
        criticNote: f.criticNote,
        summaryCause: parsed.summary,
        mergedAngles: parsed.mergedAngles,
        suggestion: f.suggestion,
        externalRef: f.externalRef,
        selectorSql: f.selector.type === "sql" ? f.selector.query : null,
        displayColumns: chooseDefaultDisplayColumns(report.profile, f),
        spotlights,
        sampleRows: f.sampleRows,
        counterExampleRows: f.counterExampleRows ?? [],
      };
    });

    const recommendedLookups: { column: string; value: string; label: string }[] = [];
    const seenLookup = new Set<string>();
    for (const f of enriched) {
      for (const card of f.spotlights) {
        if (card.type === "mixed_bucket") {
          const key = `${card.lookupColumn}:${card.lookupValue}`;
          if (!seenLookup.has(key)) {
            seenLookup.add(key);
            recommendedLookups.push({
              column: card.lookupColumn,
              value: card.lookupValue,
              label: `#${card.bucketId} ${card.bucketLabel || ""} (${card.totalCount}条)`.trim(),
            });
          }
        } else if (card.type === "split_group") {
          if (card.targetBucket) {
            const key = `${card.targetBucket.lookupColumn}:${card.targetBucket.lookupValue}`;
            if (!seenLookup.has(key)) {
              seenLookup.add(key);
              recommendedLookups.push({
                column: card.targetBucket.lookupColumn,
                value: card.targetBucket.lookupValue,
                label: `主桶 #${card.targetBucket.groupId} ${card.targetBucket.seriesName}`,
              });
            }
          }
          for (const sg of card.strandedGroups.slice(0, 1)) {
            const key = `${sg.lookupColumn}:${sg.lookupValue}`;
            if (!seenLookup.has(key)) {
              seenLookup.add(key);
              recommendedLookups.push({
                column: sg.lookupColumn,
                value: sg.lookupValue,
                label: `散落 ${sg.lookupColumn}=${sg.lookupValue}`,
              });
            }
          }
        } else if (card.type === "entity_conflict") {
          const key = `${card.entityColumn}:${card.entityValue}`;
          if (!seenLookup.has(key)) {
            seenLookup.add(key);
            recommendedLookups.push({
              column: card.entityColumn,
              value: card.entityValue,
              label: `${card.entityValue}`,
            });
          }
        }
        if (recommendedLookups.length >= 8) break;
      }
      if (recommendedLookups.length >= 8) break;
    }

    let malformedSamples: Record<string, unknown>[] = [];
    if (db && report.profile.malformedRowCount > 0) {
      malformedSamples = db
        .prepare("SELECT line_no, raw_line, parse_error FROM _malformed_rows LIMIT 20")
        .all() as Record<string, unknown>[];
    }

    return {
      summary,
      taskGoal: report.taskGoal,
      profile: report.profile,
      inspectorColumns,
      recommendedLookups,
      findings: enriched,
      malformedSamples,
    };
  } finally {
    db?.close();
  }
}

/**
 * Exports a compact, read-only SQLite bundle containing `dataset` and `finding_hits`
 * for in-browser SQLite inspection via Observable `FileAttachment(...).sqlite()`.
 * Stages temporarily in `<cacheRoot>/ui-staging` and cleans up unconditionally.
 */
export function exportCompactReportSqlite(
  slug: string,
  runsRoot = path.resolve("runs"),
  cacheRoot?: string,
  options?: { trimColumnsAboveBytes?: number },
): Buffer {
  const resolvedCache = resolveCacheRoot(cacheRoot);
  const stagingDir = path.join(resolvedCache, "ui-staging");
  fs.mkdirSync(stagingDir, { recursive: true });

  const { allRuns } = discoverRuns(runsRoot, resolvedCache);
  const summary = allRuns.find((r) => r.slug === slug);
  if (!summary) {
    throw new Error(`Unknown run slug '${slug}'`);
  }
  const report = safeReadJson<DiagnosticReport>(summary.reportPath);
  if (!report) {
    throw new Error(`Failed to read report.json for '${slug}'`);
  }

  const snapPath = resolveSnapshotPathForReport(report, resolvedCache);
  const safeSlug = slug.replaceAll(/[^A-Za-z0-9._-]+/g, "_");
  const tmpSqlite = path.join(
    stagingDir,
    `run-${safeSlug}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.sqlite`,
  );

  const trimThreshold = options?.trimColumnsAboveBytes ?? 25 * 1024 * 1024;

  const populateDb = (targetPath: string, omitColumns: Set<string>): void => {
    const outDb = new DatabaseSync(targetPath);
    try {
      const pk = report.profile.primaryKey;
      const keepCols = report.profile.columns
        .map((c) => c.name)
        .filter((c) => c === pk || !omitColumns.has(c));
      const selectCols = keepCols.includes("_row_id") ? keepCols : ["_row_id", ...keepCols];

      if (snapPath && fs.existsSync(snapPath)) {
        outDb.exec(`ATTACH DATABASE '${snapPath.replaceAll("'", "''")}' AS src`);
        const selectExpr = selectCols.map((c) => quoteIdent(c)).join(", ");
        outDb.exec(`CREATE TABLE dataset AS SELECT ${selectExpr} FROM src.dataset`);
        outDb.exec("DETACH DATABASE src");
      } else {
        // Fallback when snapshot does not exist on disk: populate from embedded samples
        const colDefs = selectCols.map((c) => `${quoteIdent(c)} TEXT`).join(", ");
        outDb.exec(`CREATE TABLE dataset (${colDefs})`);
        const seen = new Set<string>();
        const ins = outDb.prepare(
          `INSERT INTO dataset (${selectCols.map((c) => quoteIdent(c)).join(", ")}) VALUES (${selectCols.map(() => "?").join(", ")})`,
        );
        outDb.exec("BEGIN");
        let seq = 1;
        for (const r of [...report.profile.sampleRows, ...report.findings.flatMap((f) => f.sampleRows)]) {
          const pkVal = normalizeText(r[pk]);
          if (pkVal && seen.has(pkVal)) continue;
          if (pkVal) seen.add(pkVal);
          ins.run(
            ...selectCols.map((c) => {
              if (c === "_row_id" && r[c] == null) return String(seq);
              return r[c] == null ? null : String(r[c]);
            }),
          );
          seq += 1;
        }
        outDb.exec("COMMIT");
      }

      // Map primary key -> dataset rowid for O(1) hit inserts
      const pkToRowid = new Map<string, number>();
      const pkRows = outDb
        .prepare(`SELECT rowid AS rid, CAST(${quoteIdent(pk)} AS TEXT) AS pk FROM dataset`)
        .all() as { rid: number; pk: string | null }[];
      for (const r of pkRows) {
        if (r.pk !== null && !pkToRowid.has(r.pk)) {
          pkToRowid.set(r.pk, Number(r.rid));
        }
      }

      outDb.exec(
        "CREATE TABLE finding_hits (finding_id TEXT NOT NULL, row_ord INTEGER NOT NULL, dataset_rowid INTEGER NOT NULL)",
      );
      const insertHit = outDb.prepare(
        "INSERT INTO finding_hits (finding_id, row_ord, dataset_rowid) VALUES (?, ?, ?)",
      );
      outDb.exec("BEGIN");
      for (const f of report.findings) {
        let ord = 0;
        for (const rawId of f.matchedIds) {
          const rid = pkToRowid.get(String(rawId));
          if (rid !== undefined) {
            insertHit.run(f.id, ord, rid);
            ord += 1;
          }
        }
      }
      outDb.exec("COMMIT");

      outDb.exec("CREATE INDEX idx_finding_hits ON finding_hits(finding_id, row_ord)");
      outDb.exec(`CREATE INDEX idx_ui_pk ON dataset(${quoteIdent(pk)})`);

      const lookupCols = chooseInspectorColumns(report.profile)
        .filter((c) => c !== pk && keepCols.includes(c))
        .slice(0, 4);
      lookupCols.forEach((col, i) => {
        outDb.exec(`CREATE INDEX idx_ui_lookup_${i} ON dataset(${quoteIdent(col)})`);
      });

      outDb.exec("VACUUM");
    } finally {
      outDb.close();
    }
  };

  try {
    populateDb(tmpSqlite, new Set());
    let buf = fs.readFileSync(tmpSqlite);
    if (
      buf.byteLength > trimThreshold &&
      report.profile.columns.some((c) => c.name === "display_title") &&
      report.profile.columns.some((c) => c.name === "raw_title")
    ) {
      fs.rmSync(tmpSqlite, { force: true });
      populateDb(tmpSqlite, new Set(["display_title"]));
      buf = fs.readFileSync(tmpSqlite);
    }
    return buf;
  } finally {
    if (fs.existsSync(tmpSqlite)) {
      fs.rmSync(tmpSqlite, { force: true });
    }
  }
}

export function buildBenchDetailPayload(
  benchSlug: string,
  runsRoot = path.resolve("runs"),
  cacheRoot?: string,
): BenchDetailPayload {
  const { allRuns, benches } = discoverRuns(runsRoot, cacheRoot);
  const summary = benches.find((b) => b.slug === benchSlug);
  if (!summary) {
    throw new Error(`Unknown bench slug '${benchSlug}'`);
  }

  const benchRaw = safeReadJson<{ goldCount: number; rows: BenchRow[] }>(summary.benchPath);
  if (!benchRaw) {
    throw new Error(`Failed to read bench-report.json for '${benchSlug}'`);
  }

  const subRuns = allRuns.filter((r) => r.benchParent === benchSlug);
  const subByStrategy = new Map<string, RunSummary>();
  for (const sr of subRuns) {
    subByStrategy.set(sr.strategyId, sr);
  }

  const goldPathAbs = path.resolve(summary.goldPath || "plugins/yamibo/gold.jsonl");
  const goldItems = fs.existsSync(goldPathAbs) ? loadGoldSet(goldPathAbs) : [];

  const strategyFlaggedSets = new Map<string, Set<string>>();
  let sampleSourceHash: string | null = null;

  const strategies: BenchStrategyView[] = benchRaw.rows.map((r) => {
    const matchedSub =
      subByStrategy.get(r.strategyId) ??
      subRuns.find((sr) => sr.reportPath === r.reportMdPath.replace(/\.md$/, ".json"));

    let fullTableUnionRows = 0;
    const flaggedSet = new Set<string>();
    const jsonPath = r.reportMdPath.replace(/\.md$/, ".json");
    const rep =
      safeReadJson<DiagnosticReport>(jsonPath) ??
      (matchedSub ? safeReadJson<DiagnosticReport>(matchedSub.reportPath) : null);

    if (rep) {
      if (!sampleSourceHash) sampleSourceHash = rep.sourceHash;
      for (const f of rep.findings) {
        for (const id of f.matchedIds) {
          flaggedSet.add(String(id));
        }
      }
      fullTableUnionRows = flaggedSet.size;
    }
    strategyFlaggedSets.set(r.strategyId, flaggedSet);

    const under = r.byCategory["dirty_under_grouped"] ?? { total: 0, flagged: 0, rate: 0 };
    const over = r.byCategory["dirty_over_grouped"] ?? { total: 0, flagged: 0, rate: 0 };
    const dirtyTotal = r.tp + r.fn;
    const cleanTotal = r.fp + r.tn;

    return {
      strategyId: r.strategyId,
      strategyLabel: humanStrategyLabel(r.strategyId),
      reportSlug: matchedSub?.slug ?? null,
      findingsCount: r.findingsCount,
      dirtyFound: r.tp,
      dirtyTotal,
      dirtyCaptureRate: dirtyTotal > 0 ? r.tp / dirtyTotal : 0,
      cleanFlagged: r.fp,
      cleanTotal,
      cleanFpr: r.cleanFpr,
      underGroupedHit: under.flagged,
      underGroupedTotal: under.total,
      underGroupedRate: under.rate,
      overGroupedHit: over.flagged,
      overGroupedTotal: over.total,
      overGroupedRate: over.rate,
      fullTableUnionRows,
      wallTimeSec: Number((r.metrics.wallTimeMs / 1000).toFixed(1)),
      llmCalls: r.metrics.llmCalls,
      inputTokens: r.metrics.inputTokens,
      outputTokens: r.metrics.outputTokens,
      rejectedSubmissions: r.metrics.rejectedSubmissions ?? 0,
    };
  });

  // Hydrate gold.jsonl rows from cached SQLite snapshot when present
  const goldMetaById = new Map<
    string,
    { raw_title?: string; series_id?: string; series_size?: string; author_guess?: string; series_name?: string }
  >();
  if (sampleSourceHash && goldItems.length > 0) {
    const snapPath = resolveSnapshotPathForReport({ sourceHash: sampleSourceHash }, cacheRoot);
    if (snapPath && fs.existsSync(snapPath)) {
      const db = new DatabaseSync(snapPath, { open: true, readOnly: true });
      try {
        const ids = goldItems.map((g) => String(g.id));
        const ph = ids.map(() => "?").join(", ");
        const rows = db
          .prepare(
            `SELECT CAST(tid AS TEXT) AS tid, raw_title, series_id, series_size, author_guess, series_name FROM dataset WHERE CAST(tid AS TEXT) IN (${ph})`,
          )
          .all(...ids) as {
          tid: string;
          raw_title?: string;
          series_id?: string;
          series_size?: string;
          author_guess?: string;
          series_name?: string;
        }[];
        for (const row of rows) {
          goldMetaById.set(String(row.tid), row);
        }
      } finally {
        db.close();
      }
    }
  }

  const goldRows: BenchGoldRowView[] = goldItems.map((g) => {
    const id = String(g.id);
    const meta = goldMetaById.get(id) ?? {};
    const hits: Record<string, boolean> = {};
    let hitCount = 0;
    for (const st of strategies) {
      const hit = strategyFlaggedSets.get(st.strategyId)?.has(id) ?? false;
      hits[st.strategyId] = hit;
      if (hit) hitCount += 1;
    }
    return {
      id,
      label: g.label,
      labelZh: g.label === "dirty" ? "问题样本" : "正常对照",
      category: g.category,
      categoryLabel: CATEGORY_LABEL[g.category] ?? g.category,
      note: g.note ?? "",
      title: meta.raw_title ?? "",
      seriesId: meta.series_id ?? "",
      seriesSize: meta.series_size ?? "",
      authorGuess: meta.author_guess ?? "",
      seriesName: meta.series_name ?? "",
      hits,
      hitCount,
    };
  });

  return {
    summary,
    strategies,
    goldRows,
  };
}
