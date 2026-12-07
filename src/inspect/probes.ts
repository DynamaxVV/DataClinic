import { DatabaseSync } from "node:sqlite";
import { quoteIdent } from "../csv-loader.js";
import { DEFAULT_SENTINEL_TOKENS } from "../dsl.js";
import type { PrivacyDecision } from "../contracts/privacy.js";
import type { ClinicRule, RuleStage } from "../contracts/rule.js";
import { isRuleActive } from "../rules/schema.js";
import { findPremaskedPrivacyReviewFindings } from "../privacy/premasked-review.js";
import { discoverCrossTableRelations, runCrossTableProbes } from "./cross-table.js";
import type {
  DiagnosticPlugin,
  DiagnosticStrategy,
  FindingDraft,
  MetricMixSemanticSpec,
  NonAdditiveGuardSpec,
  StrategyContext,
  StrategyResult,
  TableProfile,
  VerifiedFinding,
  Workspace,
} from "../types.js";

/**
 * Default pseudo-null / sentinel tokens recognized by deterministic probes.
 * Re-exported from DEFAULT_SENTINEL_TOKENS so probe detection and `sentinel_to_null`
 * execution stay aligned; domain `sentinel_override` rules can selectively exempt `"无"`.
 */
export const PROBE_SENTINEL_TOKENS: readonly string[] = [...DEFAULT_SENTINEL_TOKENS];

const UNIT_MIX_EXCLUDED_COL_RE =
  /(?:地址|坐落|位置|地点|门牌|日期|时间|年月|月份|印刷号|工作区|小班|林班|邮编|电话|手机|address|date|time)|(?:房号|幢号|栋号|楼号|单元号|室号|层号|车位|编号|代码|标识|名称|许可证号?)\d*$/i;

const UNIT_MIX_DURATION_COL_RE = /(?:工期|期限|周期|时长|年限|duration|term)/i;

const REAL_UNIT_VALUE_RE =
  /^[+-]?\d+(?:\.\d+)?\s*(?:%|‰|万?亿元?|千?万元?|元(?:人民币)?|美元|角|分|亿|万|平方公里|平方千米|平方米|平米|平方|㎡|m2|m²|公顷|亩|千米|公里|米|厘米|毫米|km2|km²|km|cm|mm|m|万吨|吨|千克|公斤|克|斤|两|kg|mg|g|t|万立方米|立方米|立方|方|m3|m³|升|毫升|ml|l|万千瓦时|千瓦时|万千瓦|千瓦|兆瓦|瓦|度|kwh|kw|mw|va|w|v|a|tb|gb|mb|kb|万户|户|家|万人次|人次|万人|人|名|位|个|台|套|辆|艘|架|座|处|间|床|张|条|件|项|笔|次|份|本|册|只|头|羽|尾|棵|株|根|片|块|箱|袋|瓶|盒|包|支|把|副|双|对|天|小时|分钟|秒|周|个月|岁|℃|°c)(?:\/(?:年|月|日|天|小时|次|人|户|㎡|平方米|平米|吨|公里|千米|km|m2|m²|kg))?$/i;

const DURATION_UNIT_VALUE_RE =
  /^[+-]?\d+(?:\.\d+)?\s*(?:年|个月|月|周|天|日|工作日|小时|分钟|秒)(?:[（(][+-]?\d+(?:\.\d+)?\s*(?:年|个月|月|周|天|日|小时)[）)])?$/i;

const FLOAT_DRIFT_SKIP_COL_RE =
  /(?:金额|价格|控制价|单价|预算|资本|费用|收入|产值|投资|面积|长度|宽度|高度|重量|体积|温度|经度|纬度|坐标|比例|占比|比率|率$|得分|分数|均价|均值|平均|lng|lat|lon|amount|price|cost|rate|ratio|score|avg)/i;

const FLOAT_DRIFT_INT_COL_RE =
  /(?:总数|数量|数$|个数|人数|床位|株数|座位|户数|家数|次数|批次|年份|楼层|^层$|编码|代码|编号|医院|卫生院|中心|门诊|机构|疗养院|护理院|areacode|code$|year$|count$|num$)/i;

const PHYSICAL_UNIT_VALUE_RE =
  /^(?:%|‰|万?亿元?|千?万元?|元(?:人民币)?|美元|角|分|平方公里|平方千米|平方米|平米|㎡|m2|m²|公顷|亩|千米|公里|米|厘米|毫米|km2|km²|km|cm|mm|m|万吨|吨|千克|公斤|克|斤|kg|mg|g|t|万立方米|立方米|方|m3|m³|升|毫升|ml|l|万千瓦时|千瓦时|万千瓦|千瓦|兆瓦|瓦|度|kwh|kw|mw|w|万户|户|家|万人次|人次|万人|人|名|位|个|台|套|辆|艘|架|座|处|间|床|张|条|件|项|笔|次|份|本|册|天|小时|分钟|秒|个月|℃|°c)(?:\/(?:年|月|日|天|小时|次|人|户|㎡|平方米|平米|吨|公里|千米|km|m2|m²|kg))?$/i;

export type ConflictRoute = "quarantine" | "hold_for_human" | "deduplicate_exact" | "skip";

export interface ConflictRoutingOverlay {
  ruleId: string;
  route: ConflictRoute;
  recommendedOp: "QuarantineRows" | "DeduplicateExactRows" | "human_review" | "none";
  stage: RuleStage;
  rationale: string;
}

export interface ProbePolicyOverlays {
  columnPrivacy: Record<
    string,
    {
      ruleId: string;
      decision: PrivacyDecision;
      stage: RuleStage;
      rationale: string;
    }
  >;
  conflictRouting: Record<string, ConflictRoutingOverlay>;
  metricMixGuards: {
    ruleId: string;
    valueColumn: string;
    dimensionColumn: string;
    dimensionColumns?: string[];
    requireFilterOnAggregate: boolean;
    stage: RuleStage;
    rationale: string;
  }[];
  appliedRuleIds: string[];
}

export interface RunProbesOptions {
  plugin?: DiagnosticPlugin;
  rules?: readonly ClinicRule[];
  includeCanary?: boolean;
}

export interface ProbeRunResult {
  findings: VerifiedFinding[];
  skippedFindings: VerifiedFinding[];
  policyOverlays: ProbePolicyOverlays;
}

function sqlLiteral(text: string): string {
  return `'${text.replaceAll("'", "''")}'`;
}

export function buildSciNotationWhere(expr: string): string {
  const t = `LOWER(TRIM(CAST(${expr} AS TEXT)))`;
  const mantissa = `substr(${t}, 1, instr(${t}, 'e') - 1)`;
  const expPart = `substr(${t}, instr(${t}, 'e') + 1)`;
  const expDigits = `ltrim(${expPart}, '+-')`;
  return (
    `${expr} IS NOT NULL AND TRIM(CAST(${expr} AS TEXT)) <> '' ` +
    `AND (${t} GLOB '[0-9]*' OR ${t} GLOB '+[0-9]*' OR ${t} GLOB '-[0-9]*' OR ${t} GLOB '.[0-9]*' OR ${t} GLOB '+.[0-9]*' OR ${t} GLOB '-.[0-9]*') ` +
    `AND (${t} GLOB '*[0-9]e[0-9]*' OR ${t} GLOB '*[0-9]e+[0-9]*' OR ${t} GLOB '*[0-9]e-[0-9]*') ` +
    `AND ${t} GLOB '*[0-9]' ` +
    `AND ${t} NOT GLOB '*[^0-9.+e-]*' ` +
    `AND ${t} NOT GLOB '*e*e*' ` +
    `AND ${mantissa} NOT GLOB '*.*.*' ` +
    `AND substr(${t}, 2, CASE WHEN instr(${t}, 'e') > 2 THEN instr(${t}, 'e') - 2 ELSE 0 END) NOT GLOB '*[+-]*' ` +
    `AND ${expPart} NOT GLOB '*.*' ` +
    `AND substr(${t}, instr(${t}, 'e') + 2) NOT GLOB '*[+-]*' ` +
    // Exclude 18-char alphanumeric codes (e.g. Unified Social Credit Code with 'E' at pos 9 or pos 15-17).
    `AND NOT (instr(${mantissa}, '.') = 0 AND ${expPart} NOT GLOB '[+-]*' AND length(ltrim(${mantissa}, '+-')) >= 11) ` +
    `AND length(${expDigits}) BETWEEN 1 AND 3 ` +
    `AND CAST(${expPart} AS INTEGER) BETWEEN -324 AND 308`
  );
}

export function buildPlainDecimalWhere(expr: string): string {
  const t = `TRIM(CAST(${expr} AS TEXT))`;
  return (
    `${expr} IS NOT NULL AND ${t} <> '' ` +
    `AND (${t} GLOB '[0-9]*' OR ${t} GLOB '+[0-9]*' OR ${t} GLOB '-[0-9]*' OR ${t} GLOB '.[0-9]*' OR ${t} GLOB '+.[0-9]*' OR ${t} GLOB '-.[0-9]*') ` +
    `AND ${t} GLOB '*[0-9]*' ` +
    `AND ${t} NOT GLOB '*[^0-9.+-]*' ` +
    `AND ${t} NOT GLOB '*.*.*' ` +
    `AND substr(${t}, 2) NOT GLOB '*[+-]*'`
  );
}

function trimWsExpr(colId: string): string {
  return `TRIM(${colId}, ' ' || char(9) || char(10) || char(13))`;
}

function buildSepDateBranches(t: string, sep: string): string {
  const tail = (pos: number): string =>
    `(length(${t}) = ${pos - 1} OR substr(${t}, ${pos}, 1) IN (' ', 'T', 't', 'Z', 'z'))`;
  return (
    `WHEN ${t} GLOB '[12][0-9][0-9][0-9]${sep}[01][0-9]${sep}[0-3][0-9]*' AND ${tail(11)} THEN substr(${t}, 1, 4) || '-' || substr(${t}, 6, 2) || '-' || substr(${t}, 9, 2) ` +
    `WHEN ${t} GLOB '[12][0-9][0-9][0-9]${sep}[01][0-9]${sep}[1-9]*' AND ${tail(10)} THEN substr(${t}, 1, 4) || '-' || substr(${t}, 6, 2) || '-0' || substr(${t}, 9, 1) ` +
    `WHEN ${t} GLOB '[12][0-9][0-9][0-9]${sep}[1-9]${sep}[0-3][0-9]*' AND ${tail(10)} THEN substr(${t}, 1, 4) || '-0' || substr(${t}, 6, 1) || '-' || substr(${t}, 8, 2) ` +
    `WHEN ${t} GLOB '[12][0-9][0-9][0-9]${sep}[1-9]${sep}[1-9]*' AND ${tail(9)} THEN substr(${t}, 1, 4) || '-0' || substr(${t}, 6, 1) || '-0' || substr(${t}, 8, 1) `
  );
}

function buildEpochMsExpr(colId: string): string {
  const t = trimWsExpr(colId);
  return (
    `CASE ` +
    `WHEN length(${t}) = 10 AND ${t} GLOB '[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]' ` +
    `AND CAST(${t} AS INTEGER) BETWEEN 100000000 AND 4102444800 THEN CAST(${t} AS INTEGER) * 1000 ` +
    `WHEN length(${t}) = 13 AND ${t} GLOB '[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]' ` +
    `AND CAST(${t} AS INTEGER) BETWEEN 100000000000 AND 4102444800000 THEN CAST(${t} AS INTEGER) ` +
    `ELSE NULL END`
  );
}

function buildNormalizedDateExpr(colId: string): string {
  const t = trimWsExpr(colId);
  return (
    `CASE ` +
    buildSepDateBranches(t, "-") +
    buildSepDateBranches(t, "/") +
    buildSepDateBranches(t, ".") +
    `WHEN ${t} GLOB '[12][0-9][0-9][0-9]年[01][0-9]月[0-3][0-9]日*' THEN substr(${t}, 1, 4) || '-' || substr(${t}, 6, 2) || '-' || substr(${t}, 9, 2) ` +
    `WHEN ${t} GLOB '[12][0-9][0-9][0-9]年[01][0-9]月[1-9]日*' THEN substr(${t}, 1, 4) || '-' || substr(${t}, 6, 2) || '-0' || substr(${t}, 9, 1) ` +
    `WHEN ${t} GLOB '[12][0-9][0-9][0-9]年[1-9]月[0-3][0-9]日*' THEN substr(${t}, 1, 4) || '-0' || substr(${t}, 6, 1) || '-' || substr(${t}, 8, 2) ` +
    `WHEN ${t} GLOB '[12][0-9][0-9][0-9]年[1-9]月[1-9]日*' THEN substr(${t}, 1, 4) || '-0' || substr(${t}, 6, 1) || '-0' || substr(${t}, 8, 1) ` +
    `WHEN length(${t}) = 8 AND ${t} GLOB '[12][0-9][0-9][0-9][01][0-9][0-3][0-9]' THEN substr(${t}, 1, 4) || '-' || substr(${t}, 5, 2) || '-' || substr(${t}, 7, 2) ` +
    `WHEN length(${t}) = 10 AND ${t} GLOB '[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]' AND CAST(${t} AS INTEGER) BETWEEN 100000000 AND 4102444800 THEN strftime('%Y-%m-%d', CAST(${t} AS INTEGER), 'unixepoch') ` +
    `WHEN length(${t}) = 13 AND ${t} GLOB '[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]' AND CAST(${t} AS INTEGER) BETWEEN 100000000000 AND 4102444800000 THEN strftime('%Y-%m-%d', CAST(${t} AS INTEGER) / 1000, 'unixepoch') ` +
    `ELSE NULL END`
  );
}

function buildChunkedRowSignatureExpr(cols: readonly string[], chunkSize = 50): string {
  const chunks: string[] = [];
  for (let i = 0; i < cols.length; i += chunkSize) {
    const slice = cols.slice(i, i + chunkSize);
    chunks.push(`json_array(${slice.map(quoteIdent).join(", ")})`);
  }
  return chunks.length === 1 ? chunks[0] : chunks.join(" || '|' || ");
}

function extractTimeBusinessPrefix(colName: string, keywordRe: RegExp): string {
  const m = keywordRe.exec(colName);
  if (!m) return "";
  return colName
    .slice(0, m.index)
    .replace(/[\s_\-.]+$/g, "")
    .trim()
    .toLowerCase();
}

interface EffectiveSentinelSpec {
  whereSql: string;
  hasCustomInclude: boolean;
  appliedRuleIds: string[];
  hasAnySentinel: boolean;
  excludedTokens: Set<string>;
}

const CDC_TECH_COL_RE =
  /(?:^cdc_|^cd_(?:time|operation|batch|id)$|^sync_|^etl_|^binlog_|^_?op_type$|^is_deleted$|^del_flag$|^row_scn$|^数据入库时间$|^入库时间$|数据同步时间|源表数据同步|更新前数据|更新后数据|插入.*更新.*删除|自增序列号)/i;
const CDC_SOFT_DELETE_COL_RE = /^(?:is_deleted|del_flag)$/i;
const CDC_OP_TYPE_COL_RE = /(?:^cdc_op|^cd_operation$|^_?op_type$|插入.*更新.*删除)/i;
const CDC_MIRROR_COL_RE = /(?:更新前数据|更新后数据)/i;
const CDC_ACTIVE_SOFT_DELETE_VALS = [
  "1",
  "y",
  "yes",
  "true",
  "t",
  "d",
  "del",
  "delete",
  "deleted",
  "是",
  "已删除",
  "删除",
] as const;
const CDC_ACTIVE_OP_DELETE_VALS = ["d", "del", "delete", "deleted", "删除"] as const;
const CDC_SOFT_DEL_IN_SQL = CDC_ACTIVE_SOFT_DELETE_VALS.map(sqlLiteral).join(", ");
const CDC_OP_DEL_IN_SQL = CDC_ACTIVE_OP_DELETE_VALS.map(sqlLiteral).join(", ");

/**
 * Build all active CDC risk SQL predicates for a single column using three independent checks
 * (soft-delete flag, op-type code, mirror payload) so a column matching multiple CDC patterns
 * (e.g. `cdc_op_更新前数据`) emits every applicable predicate. Excludes only `_row_id`.
 */
function buildColumnActiveCdcPredicates(colName: string): string[] {
  if (colName === "_row_id") return [];
  const colId = quoteIdent(colName);
  const predicates: string[] = [];
  if (CDC_SOFT_DELETE_COL_RE.test(colName)) {
    predicates.push(`(${colId} IS NOT NULL AND LOWER(TRIM(${colId})) IN (${CDC_SOFT_DEL_IN_SQL}))`);
  }
  if (CDC_OP_TYPE_COL_RE.test(colName)) {
    predicates.push(`(${colId} IS NOT NULL AND LOWER(TRIM(${colId})) IN (${CDC_OP_DEL_IN_SQL}))`);
  }
  if (CDC_MIRROR_COL_RE.test(colName)) {
    predicates.push(`(${colId} IS NOT NULL AND ${trimWsExpr(colId)} <> '')`);
  }
  return predicates;
}

/**
 * Directly query `_row_id`s of all rows carrying active soft-delete flags (`is_deleted`/`del_flag`/`op_type`)
 * or non-empty CDC mirror payloads (`更新前数据`/`更新后数据`), independent of `conflict_routing_policy` rules.
 */
export async function queryActiveCdcRiskRowIds(ws: Workspace): Promise<number[]> {
  const { profile } = ws;
  if (profile.rowCount <= 0) return [];
  const predicates = profile.columns.flatMap((col) => buildColumnActiveCdcPredicates(col.name));
  if (predicates.length === 0) return [];
  const res = await ws.query(
    `SELECT _row_id FROM dataset WHERE ${predicates.join(" OR ")} ORDER BY _row_id ASC`,
    profile.rowCount + 1,
  );
  return res.rows
    .map((r) => Number(r._row_id))
    .filter((id) => Number.isInteger(id) && id > 0);
}

/**
 * Synchronous read-only SQLite sibling of `queryActiveCdcRiskRowIds` for shared compiler gates
 * (CLI, Studio, and Engine) before Phase 2 gate creation.
 */
export function queryActiveCdcRiskRowIdsFromSqlite(
  sqlitePath: string,
  profile: TableProfile,
): number[] {
  if (profile.rowCount <= 0) return [];
  const predicates = profile.columns.flatMap((col) => buildColumnActiveCdcPredicates(col.name));
  if (predicates.length === 0) return [];
  const tableName = quoteIdent(profile.tableName || "dataset");
  const db = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const rows = db
      .prepare(`SELECT _row_id FROM ${tableName} WHERE ${predicates.join(" OR ")} ORDER BY _row_id ASC`)
      .all() as Array<{ _row_id?: unknown }>;
    return rows
      .map((r) => Number(r._row_id))
      .filter((id) => Number.isInteger(id) && id > 0);
  } finally {
    db.close();
  }
}

function buildEffectiveSentinelSpec(
  colName: string,
  colId: string,
  activeRules: readonly ClinicRule[],
): EffectiveSentinelSpec {
  const effectiveTokens = new Set(PROBE_SENTINEL_TOKENS.map((t) => t.trim().toLowerCase()));
  const excluded = new Set<string>();
  let hasCustomInclude = false;
  const appliedRuleIds: string[] = [];

  for (const rule of activeRules) {
    if (rule.type !== "sentinel_override" || rule.column !== colName) continue;
    appliedRuleIds.push(rule.id);
    for (const raw of rule.excludeTokens ?? []) {
      const tok = raw.trim().toLowerCase();
      if (!tok) continue;
      if (tok === "暂无" || tok === "暂无*") {
        excluded.add("暂无");
        excluded.add("暂无*");
        for (const existing of [...effectiveTokens]) {
          if (existing.startsWith("暂无")) effectiveTokens.delete(existing);
        }
      } else {
        effectiveTokens.delete(tok);
        excluded.add(tok);
      }
    }
    for (const raw of rule.includeTokens ?? []) {
      const tok = raw.trim().toLowerCase();
      if (!tok) continue;
      effectiveTokens.add(tok);
      excluded.delete(tok);
      hasCustomInclude = true;
    }
  }

  const allowZanwuPrefix = !excluded.has("暂无") && !excluded.has("暂无*");
  const conds: string[] = [];
  if (allowZanwuPrefix) {
    conds.push(`TRIM(${colId}) LIKE '暂无%'`);
  }
  if (effectiveTokens.size > 0) {
    const tokenListSql = [...effectiveTokens].map(sqlLiteral).join(", ");
    conds.push(`LOWER(TRIM(${colId})) IN (${tokenListSql})`);
  }

  if (conds.length === 0) {
    return {
      whereSql: "0 = 1",
      hasCustomInclude,
      appliedRuleIds,
      hasAnySentinel: false,
      excludedTokens: excluded,
    };
  }

  const exactExcluded = [...excluded].filter((t) => t !== "暂无*");
  const exclClause =
    exactExcluded.length > 0
      ? ` AND LOWER(TRIM(${colId})) NOT IN (${exactExcluded.map(sqlLiteral).join(", ")})`
      : "";

  return {
    whereSql: `${colId} IS NOT NULL AND TRIM(${colId}) <> '' AND (${conds.join(" OR ")})${exclClause}`,
    hasCustomInclude,
    appliedRuleIds,
    hasAnySentinel: true,
    excludedTokens: excluded,
  };
}

async function findSliceConcentration(
  ws: Workspace,
  whereSql: string,
  excludeCols: string[],
): Promise<string | null> {
  const pk = ws.profile.primaryKey;
  const candidateCols = ws.profile.columns
    .filter(
      (c) =>
        c.name !== pk &&
        !excludeCols.includes(c.name) &&
        c.distinctCount >= 2 &&
        c.distinctCount <= Math.max(200, Math.floor(ws.profile.rowCount * 0.1)),
    )
    .slice(0, 6);

  for (const col of candidateCols) {
    const colId = quoteIdent(col.name);
    const res = await ws.query(
      `SELECT ${colId} AS val, COUNT(*) AS cnt FROM dataset WHERE (${whereSql}) GROUP BY ${colId} ORDER BY cnt DESC LIMIT 1`,
      1,
    );
    const totalRes = await ws.query(
      `SELECT COUNT(*) AS cnt FROM dataset WHERE (${whereSql})`,
      1,
    );
    const topCnt = Number(res.rows[0]?.cnt ?? 0);
    const totalCnt = Number(totalRes.rows[0]?.cnt ?? 0);
    const minTotal = ws.profile.rowCount < 30 ? 3 : 10;
    if (totalCnt >= minTotal && topCnt > 0 && topCnt / totalCnt >= 0.85) {
      return `异常高度集中于 ${col.name}=${JSON.stringify(res.rows[0]?.val)} (${topCnt}/${totalCnt} 行, ${((topCnt / totalCnt) * 100).toFixed(1)}%)`;
    }
  }
  return null;
}

function routeToRecommendedOp(
  route: ConflictRoute,
): ConflictRoutingOverlay["recommendedOp"] {
  switch (route) {
    case "quarantine":
      return "QuarantineRows";
    case "deduplicate_exact":
      return "DeduplicateExactRows";
    case "hold_for_human":
      return "human_review";
    case "skip":
      return "none";
  }
}

/**
 * Resolve conflict routing override for a given finding id from active conflict_routing_policy rules.
 * Enforced rules ALWAYS take stage precedence over canary rules before exact/longest-prefix tie-breaking.
 */
export function resolveConflictRouting(
  findingId: string,
  activeRules: readonly ClinicRule[],
): ConflictRoutingOverlay | null {
  const stageRank = (stage: ClinicRule["stage"]): number =>
    stage === "enforced" ? 2 : stage === "canary" ? 1 : 0;
  let best: {
    rule: Extract<ClinicRule, { type: "conflict_routing_policy" }>;
    rank: number;
    exact: boolean;
    len: number;
  } | null = null;
  for (const rule of activeRules) {
    if (rule.type !== "conflict_routing_policy") continue;
    const pat = rule.findingPattern.trim();
    const exact = findingId === pat;
    const prefix = !exact && findingId.startsWith(pat);
    if (!exact && !prefix) continue;
    const rank = stageRank(rule.stage);
    if (
      !best ||
      rank > best.rank ||
      (rank === best.rank && exact && !best.exact) ||
      (rank === best.rank && exact === best.exact && pat.length > best.len)
    ) {
      best = { rule, rank, exact, len: pat.length };
    }
  }
  if (!best) return null;
  return {
    ruleId: best.rule.id,
    route: best.rule.route,
    recommendedOp: routeToRecommendedOp(best.rule.route),
    stage: best.rule.stage,
    rationale: best.rule.rationale,
  };
}

const GRAIN_UNIT_COL_RE =
  /(?:计量单位|统计单位|单位名称|^单位$|(?<![a-z])unit(?:_?name)?(?![a-z]))/i;
const GRAIN_ATTR_COL_RE =
  /(?:^属性$|属性名称|统计口径|口径|核算方式|统计方式|basis|scope)/i;
const GRAIN_METRIC_COL_RE =
  /(?:指标|项目|统计项|metric|indicator|stat_?type)/i;
const GRAIN_BREAKDOWN_COL_RE =
  /(?:分组项|分组|分类|类别|类型|category|group_?item)/i;
const GRAIN_REPORT_COL_RE = /(?:报表|表名|report)/i;
const GRAIN_EXCLUDE_COL_RE =
  /(?:序号|编号|流水|主键|地区|区域|区县|省份|城市|街道|乡镇|社区|村|年份|月份|季度|日期|时间|期别|报告期|发布时间|更新时间|备注|附注|说明|描述|地址|网址|url|内容|摘要|date|time|year|month|quarter|period|region|area|city|county|province|comment|note|remark|desc)/i;
const ORG_UNIT_COL_RE =
  /(?:发布|管理|提供|处罚|做地|承担|主持|建设|施工|所属|主管|收件|寄件|联系|所在|申报|审批|执法|监管|检测|检验|抽样|投标|招标|代理|业务|实施)单位/i;

const NON_ADDITIVE_UNIT_VAL_RE = /(?:%|‰|\/|每|指数|倍数|比重|比例)/i;
const NON_ADDITIVE_DIM_VAL_RE =
  /(?:累计值|累计|同比增长|环比增长|累计增长率|增长率|增速|同比|环比|占比|比重|百分比|率$|指数|=100|人均|均价|平均|单价|价格|密度|(?<![a-z])(?:rate|ratio|percent|index|avg|mean|per_capita|cumulative|ytd|yoy|mom)(?![a-z]))/i;

function parseGrainColStem(colName: string): { stem: string; isCode: boolean } {
  const codeMatch = /^(.*?)(?:代码|编码|_?code)$/i.exec(colName.trim());
  if (codeMatch && codeMatch[1].trim()) {
    return { stem: codeMatch[1].trim().toLowerCase(), isCode: true };
  }
  const nameMatch = /^(.*?)(?:名称|_?name)$/i.exec(colName.trim());
  if (nameMatch && nameMatch[1].trim()) {
    return { stem: nameMatch[1].trim().toLowerCase(), isCode: false };
  }
  return { stem: colName.trim().toLowerCase(), isCode: false };
}

function classifyGrainPriority(colName: string): number {
  if (GRAIN_UNIT_COL_RE.test(colName) && !ORG_UNIT_COL_RE.test(colName)) return 1;
  if (GRAIN_ATTR_COL_RE.test(colName)) return 2;
  if (GRAIN_METRIC_COL_RE.test(colName)) return 3;
  if (GRAIN_BREAKDOWN_COL_RE.test(colName)) return 4;
  if (GRAIN_REPORT_COL_RE.test(colName)) return 5;
  return 99;
}

async function isCodeToNameFunctional(
  ws: Workspace,
  codeCol: string,
  nameCol: string,
): Promise<boolean> {
  const cId = quoteIdent(codeCol);
  const nId = quoteIdent(nameCol);
  const cTrim = `TRIM(CAST(${cId} AS TEXT))`;
  const nTrim = `COALESCE(TRIM(CAST(${nId} AS TEXT)), '')`;
  const sql =
    `SELECT 1 FROM (` +
    `SELECT ${cTrim} AS k FROM dataset ` +
    `WHERE ${cId} IS NOT NULL AND ${cTrim} <> '' ` +
    `GROUP BY ${cTrim} HAVING COUNT(DISTINCT ${nTrim}) > 1` +
    `) LIMIT 1`;
  const multiName = await ws.query(sql, 1);
  if (multiName.rows.length > 0) return false;
  const missingName = await ws.query(
    `SELECT 1 FROM dataset WHERE ${cId} IS NOT NULL AND ${cTrim} <> '' AND ${nTrim} = '' LIMIT 1`,
    1,
  );
  return missingName.rows.length === 0;
}

async function isFunctionallyDetermined(
  ws: Workspace,
  keyCols: readonly string[],
  targetCol: string,
): Promise<boolean> {
  if (keyCols.length === 0) return false;
  const keyExprs = keyCols.map((c) => `COALESCE(TRIM(CAST(${quoteIdent(c)} AS TEXT)), '')`).join(", ");
  const targetExpr = `COALESCE(TRIM(CAST(${quoteIdent(targetCol)} AS TEXT)), '')`;
  const res = await ws.query(
    `SELECT 1 FROM (SELECT ${keyExprs} FROM dataset GROUP BY ${keyExprs} HAVING COUNT(DISTINCT ${targetExpr}) > 1) LIMIT 1`,
    1,
  );
  return res.rows.length === 0;
}

async function detectGroupNonAdditive(
  ws: Workspace,
  groupCols: readonly string[],
): Promise<NonAdditiveGuardSpec | null> {
  const dimCol = groupCols[0];
  const dimId = quoteIdent(dimCol);
  const distinctRes = await ws.query(
    `SELECT DISTINCT TRIM(CAST(${dimId} AS TEXT)) AS v FROM dataset WHERE ${dimId} IS NOT NULL AND TRIM(CAST(${dimId} AS TEXT)) <> '' LIMIT 100`,
    100,
  );
  const vals = distinctRes.rows.map((r) => String(r.v ?? "").trim()).filter(Boolean);
  if (vals.length === 0) return null;

  const isUnit = classifyGrainPriority(dimCol) === 1;
  const nonAdditiveRe = isUnit ? NON_ADDITIVE_UNIT_VAL_RE : NON_ADDITIVE_DIM_VAL_RE;
  const badVals = vals.filter((v) => nonAdditiveRe.test(v));
  if (badVals.length === 0) return null;

  const equivalentValues: Record<string, string[]> = {};
  const badLits = badVals.map(sqlLiteral).join(", ");
  for (const codeCol of groupCols.slice(1)) {
    const codeId = quoteIdent(codeCol);
    const badCodeRes = await ws.query(
      `SELECT DISTINCT TRIM(CAST(${codeId} AS TEXT)) AS c FROM dataset ` +
        `WHERE TRIM(CAST(${dimId} AS TEXT)) IN (${badLits}) AND ${codeId} IS NOT NULL AND TRIM(CAST(${codeId} AS TEXT)) <> '' LIMIT 100`,
      100,
    );
    const addCodeRes = await ws.query(
      `SELECT DISTINCT TRIM(CAST(${codeId} AS TEXT)) AS c FROM dataset ` +
        `WHERE TRIM(CAST(${dimId} AS TEXT)) NOT IN (${badLits}) AND ${codeId} IS NOT NULL AND TRIM(CAST(${codeId} AS TEXT)) <> '' LIMIT 100`,
      100,
    );
    const addSet = new Set(addCodeRes.rows.map((r) => String(r.c ?? "").trim()).filter(Boolean));
    const pureBadCodes = badCodeRes.rows
      .map((r) => String(r.c ?? "").trim())
      .filter((c) => c.length > 0 && !addSet.has(c));
    if (pureBadCodes.length > 0) {
      equivalentValues[codeCol] = pureBadCodes;
    }
  }

  return {
    dimension: dimCol,
    values: badVals,
    ...(Object.keys(equivalentValues).length > 0 ? { equivalentValues } : {}),
    forbiddenAggregates: ["sum", "total"],
    reason: isUnit
      ? `单位「${badVals.slice(0, 3).join(" / ")}」属于比率或单价/指数类量纲，禁止直接 SUM`
      : `口径「${badVals.slice(0, 3).join(" / ")}」属于累计值、均值、价格或比率类不可加口径，禁止直接 SUM`,
  };
}

/**
 * Run upgraded deterministic inspection probes and apply active `clinic.rules.json` rules.
 */
export async function runDeterministicProbes(
  ws: Workspace,
  options?: RunProbesOptions,
): Promise<ProbeRunResult> {
  const findings: VerifiedFinding[] = [];
  const { profile } = ws;
  const pk = profile.primaryKey;
  const pkId = quoteIdent(pk);
  const activeRules = (options?.rules ?? []).filter((r) =>
    isRuleActive(r, { includeCanary: options?.includeCanary }),
  );
  const appliedRuleIds = new Set<string>();
  const policyOverlays: ProbePolicyOverlays = {
    columnPrivacy: {},
    conflictRouting: {},
    metricMixGuards: [],
    appliedRuleIds: [],
  };

  // Surface column_privacy_policy & metric_mix_guard policies up front
  const columnNames = new Set(profile.columns.map((c) => c.name));
  for (const rule of activeRules) {
    if (rule.type === "column_privacy_policy" && columnNames.has(rule.column) &&
        (rule.decision !== "allow_expose" || rule.stage === "enforced")) {
      policyOverlays.columnPrivacy[rule.column] = {
        ruleId: rule.id,
        decision: rule.decision,
        stage: rule.stage,
        rationale: rule.rationale,
      };
      appliedRuleIds.add(rule.id);
    } else if (
      rule.type === "metric_mix_guard" &&
      columnNames.has(rule.valueColumn) &&
      columnNames.has(rule.dimensionColumn)
    ) {
      const validExtraDims = (rule.dimensionColumns ?? []).filter(
        (d) => columnNames.has(d) && d !== rule.valueColumn,
      );
      policyOverlays.metricMixGuards.push({
        ruleId: rule.id,
        valueColumn: rule.valueColumn,
        dimensionColumn: rule.dimensionColumn,
        ...(validExtraDims.length > 0 ? { dimensionColumns: validExtraDims } : {}),
        requireFilterOnAggregate: rule.requireFilterOnAggregate,
        stage: rule.stage,
        rationale: rule.rationale,
      });
      appliedRuleIds.add(rule.id);
    }
  }

  // 1. Malformed CSV/JSONL rows isolated into _malformed_rows
  if (profile.malformedRowCount > 0) {
    const badRes = await ws.query(
      "SELECT line_no, raw_line, parse_error FROM _malformed_rows ORDER BY line_no",
      500,
    );
    const lineIds = badRes.rows.map((r) => `line:${String(r.line_no)}`);
    const denom = profile.rowCount + profile.malformedRowCount;
    findings.push({
      id: "nonai-malformed-rows",
      kind: "schema_slice",
      tier: "deterministic",
      severity: "high",
      columns: [],
      title: `存在 ${profile.malformedRowCount} 行 CSV/JSONL 结构损坏行（已旁路隔离）`,
      selector: { type: "ids", rowIds: lineIds },
      rootCause:
        "原始文本存在未闭合引号或列数与表头不一致的损坏记录，导入时已隔离至 _malformed_rows 以防止解析中断。",
      suggestion: "按 _malformed_rows 中的 line_no 定位源文本修复引号转义或错位分隔符。",
      affectedCount: profile.malformedRowCount,
      affectedRatio: denom > 0 ? Number((profile.malformedRowCount / denom).toFixed(6)) : 0,
      matchedIds: lineIds,
      sampleRows: badRes.rows.slice(0, 5),
      sourceRoles: ["non-ai"],
    });
  }

  // 2. Truly empty columns, non-empty Unnamed columns, all-sentinel empty columns, and partial sentinels
  const trulyEmptyCols: string[] = [];
  const unnamedWithDataCols: string[] = [];
  const allSentinelCols: string[] = [];
  const sentinelSpecByCol = new Map<string, EffectiveSentinelSpec>();
  const nonEmptyCountByCol = new Map<string, number>();

  if (profile.rowCount > 0) {
    for (const col of profile.columns) {
      if (col.name === "_row_id") continue;
      const colId = quoteIdent(col.name);
      // Verify directly against SQLite (stripping spaces, tabs, CR, LF) so stale inferredType or whitespace-only values cannot cause false negatives or false positives
      const nonEmptyRes = await ws.query(
        `SELECT COUNT(*) AS cnt FROM dataset WHERE ${colId} IS NOT NULL AND ${trimWsExpr(colId)} <> ''`,
        1,
      );
      const nonEmptyCnt = Number(nonEmptyRes.rows[0]?.cnt ?? 0);
      nonEmptyCountByCol.set(col.name, nonEmptyCnt);

      const isEmptyByStatsOrSql =
        nonEmptyCnt === 0 &&
        (col.inferredType === "empty" ||
          col.nullCount + col.emptyCount >= profile.rowCount ||
          nonEmptyCnt === 0);

      if (col.name !== pk && isEmptyByStatsOrSql) {
        trulyEmptyCols.push(col.name);
        continue;
      }

      if (col.name !== pk && /^Unnamed_\d+$/i.test(col.name)) {
        unnamedWithDataCols.push(col.name);
      }

      const sentinelSpec = buildEffectiveSentinelSpec(col.name, colId, activeRules);
      sentinelSpecByCol.set(col.name, sentinelSpec);
      for (const rid of sentinelSpec.appliedRuleIds) appliedRuleIds.add(rid);

      if (col.name !== pk && sentinelSpec.hasAnySentinel && nonEmptyCnt > 0) {
        const sentRes = await ws.query(
          `SELECT COUNT(*) AS cnt FROM dataset WHERE (${sentinelSpec.whereSql})`,
          1,
        );
        const sentCnt = Number(sentRes.rows[0]?.cnt ?? 0);
        if (sentCnt === nonEmptyCnt) {
          allSentinelCols.push(col.name);
        }
      }
    }
  }

  if (trulyEmptyCols.length > 0 && profile.rowCount > 0) {
    const allUnnamed = trulyEmptyCols.every((col) => /^Unnamed_\d+$/.test(col));
    const draft: FindingDraft = {
      id: "nonai-empty-or-unnamed-cols",
      kind: "schema_slice",
      tier: "deterministic",
      severity: "medium",
      columns: trulyEmptyCols,
      title: allUnnamed
        ? `CSV 行尾多逗号导致多余空列 (${trulyEmptyCols.join(", ")})`
        : `存在全空冗余列 (${trulyEmptyCols.join(", ")})`,
      selector: { type: "sql", query: `SELECT ${pkId} FROM dataset` },
      rootCause: allUnnamed
        ? `原文件每行末尾多了一个逗号，Excel 默认隐藏看不见，但程序解析时会多出一列无表头的全空列（临时记作 ${trulyEmptyCols.join("、")}），不含任何业务数据。`
        : "该列全部单元格为空（若列名为 Unnamed_N，通常是 CSV 行尾多了一个逗号导致，Excel 默认隐藏但程序会解析出空列），无任何有效业务信息。",
      suggestion: "编译可信视图时将自动剥离该全空冗余列，不影响原表已有业务字段。",
    };
    const verified = await ws.verifyDraft(draft);
    verified.routingGate = "auto_recommend";
    findings.push(verified);
  }

  if (unnamedWithDataCols.length > 0 && profile.rowCount > 0) {
    const draft: FindingDraft = {
      id: "nonai-unnamed-cols",
      kind: "schema_slice",
      tier: "deterministic",
      severity: "medium",
      columns: unnamedWithDataCols,
      title: `存在缺失表头但含业务数据的未命名列 (${unnamedWithDataCols.join(", ")})`,
      selector: { type: "sql", query: `SELECT ${pkId} FROM dataset` },
      rootCause: "源文件表头缺失导致自动命名为 Unnamed_*，但该列包含非空数据，禁止按全空列静默删除。",
      suggestion: "由人工核对数据字典后补齐列名，或在确认无用后显式裁决移除。",
    };
    const verified = await ws.verifyDraft(draft);
    verified.routingGate = "hold_for_human";
    findings.push(verified);
  }

  if (allSentinelCols.length > 0 && profile.rowCount > 0) {
    const draft: FindingDraft = {
      id: "nonai-all-sentinel-empty-col",
      kind: "schema_slice",
      tier: "deterministic",
      severity: "medium",
      columns: allSentinelCols,
      title: `存在全伪空值冗余列 (${allSentinelCols.join(", ")})，去除占位词后有效值为 0`,
      selector: { type: "sql", query: `SELECT ${pkId} FROM dataset` },
      rootCause:
        "列内所有非空单元格均命中伪空值占位词（如「暂无*」「未知」「N/A」），转 NULL 后会退化为全空列残留于洁净视图。",
      suggestion: "直接通过 DropRedundantColumns 剥离全伪空值列，避免空列残留。",
    };
    const verified = await ws.verifyDraft(draft);
    verified.routingGate = "auto_recommend";
    findings.push(verified);
  }

  const allSentinelSet = new Set(allSentinelCols);
  const trulyEmptySet = new Set(trulyEmptyCols);

  // 3. Exposed CDC / internal database sync technical columns.
  // Column-drop finding (`nonai-exposed-cdc-cols`) exempts primary key, _row_id, and already-caught empty/all-sentinel columns,
  // whereas active soft-delete / mirror row isolation scans ALL CDC columns excluding only `_row_id` (even when selected as `--pk`).
  const cdcCols = profile.columns.filter(
    (c) =>
      c.name !== pk &&
      c.name !== "_row_id" &&
      !trulyEmptySet.has(c.name) &&
      !allSentinelSet.has(c.name) &&
      CDC_TECH_COL_RE.test(c.name),
  );
  const activeRiskCols: string[] = [];
  const softDeleteActiveCols: string[] = [];
  const softDeleteRowPredicates: string[] = [];

  if (profile.rowCount > 0) {
    for (const c of profile.columns) {
      const colPreds = buildColumnActiveCdcPredicates(c.name);
      if (colPreds.length === 0) continue;
      const combined = colPreds.length === 1 ? colPreds[0] : `(${colPreds.join(" OR ")})`;
      const hitRes = await ws.query(`SELECT 1 AS hit FROM dataset WHERE ${combined} LIMIT 1`, 1);
      if (hitRes.rows.length > 0) {
        activeRiskCols.push(c.name);
        softDeleteActiveCols.push(c.name);
        softDeleteRowPredicates.push(combined);
      }
    }
  }

  if (cdcCols.length > 0 && profile.rowCount > 0) {
    const hasActiveRisk = activeRiskCols.length > 0;
    const draft: FindingDraft = {
      id: "nonai-exposed-cdc-cols",
      kind: "schema_slice",
      tier: "deterministic",
      severity: hasActiveRisk ? "high" : "medium",
      columns: cdcCols.map((c) => c.name),
      title: `表结构裸露 ${cdcCols.length} 列底层数据同步/CDC 技术字段 (${cdcCols.map((c) => c.name).slice(0, 4).join(", ")})`,
      selector: { type: "sql", query: `SELECT ${pkId} FROM dataset` },
      rootCause: hasActiveRisk
        ? `检测到包含有效软删除/镜像语义的 CDC 字段 (${activeRiskCols.join(", ")})，直接静默删列会导致已删除记录或更新前镜像混入洁净表。`
        : "上游数据库增量同步（CDC/CDS）日志字段未在出库视图层剥离，直接混入对外业务表头。",
      suggestion: hasActiveRisk
        ? "交由人工复核软删除/变更标志取值，先按业务语义过滤或隔离失效行，再决定是否剥离 CDC 技术列。"
        : "在输出干净视图前剔除 CDC/同步状态技术列，避免下游模型误读。",
    };
    const verified = await ws.verifyDraft(draft);
    verified.routingGate = hasActiveRisk ? "hold_for_human" : "auto_recommend";
    if (hasActiveRisk) {
      verified.sourceRoles = [...(verified.sourceRoles ?? []), "route:hold_for_human"];
    }
    findings.push(verified);
  }

  // Emit a dedicated row-level finding for active soft-delete / mirror rows (immune to conflict_routing_policy `skip`,
  // and independent of whether the CDC column itself was chosen as `--pk`) so they are quarantined out of clean_verified_view.
  if (softDeleteRowPredicates.length > 0 && profile.rowCount > 0) {
    const softDelFindingId = "nonai-cdc-active-soft-delete";
    const softDelRoute = resolveConflictRouting(softDelFindingId, activeRules);
    if (softDelRoute && softDelRoute.route !== "skip") {
      appliedRuleIds.add(softDelRoute.ruleId);
      policyOverlays.conflictRouting[softDelFindingId] = softDelRoute;
    }
    const softDelDraft: FindingDraft = {
      id: softDelFindingId,
      kind: "constraint_ref",
      tier: "deterministic",
      severity: "high",
      columns: softDeleteActiveCols,
      title: `检测到有效软删除标志记录 (${softDeleteActiveCols.join(", ")})，需隔离出洁净供数视图`,
      selector: {
        type: "sql",
        query: `SELECT ${pkId} FROM dataset WHERE ${softDeleteRowPredicates.join(" OR ")}`,
      },
      rootCause: `CDC/软删除字段 (${softDeleteActiveCols.join(", ")}) 中存在显式删除标记或镜像负载记录，若不隔离将导致失效业务行混入下游洁净表。`,
      suggestion: "将命中软删除/镜像标志的记录物理隔离至 quarantine_conflicts，并保留原始行守恒。",
    };
    const verifiedSoftDel = await ws.verifyDraft(softDelDraft);
    const holdByRule = softDelRoute?.route === "hold_for_human";
    verifiedSoftDel.routingGate = holdByRule ? "hold_for_human" : "auto_recommend";
    verifiedSoftDel.sourceRoles = [
      ...(verifiedSoftDel.sourceRoles ?? []),
      holdByRule ? "route:hold_for_human" : "route:quarantine",
    ];
    findings.push(verifiedSoftDel);
  }

  // 4. Exact full-row duplicates (separated from conflicting primary-key duplicates)
  const bizCols = profile.columns.map((c) => c.name).filter((c) => c !== "_row_id");
  if (bizCols.length > 0 && profile.rowCount >= 2) {
    const bizColsSql = bizCols.map(quoteIdent).join(", ");
    const exactDupSql =
      `WITH grp AS (` +
      `SELECT ${pkId}, COUNT(*) OVER (PARTITION BY ${bizColsSql}) AS _dup_cnt FROM dataset` +
      `) SELECT ${pkId} FROM grp WHERE _dup_cnt > 1`;
    const dupCntRes = await ws.query(
      `WITH grp AS (SELECT COUNT(*) AS _c FROM dataset GROUP BY ${bizColsSql} HAVING COUNT(*) > 1) ` +
        `SELECT COUNT(*) AS groups, COALESCE(SUM(_c), 0) AS total_rows FROM grp`,
      1,
    );
    const totalExactDupRows = Number(dupCntRes.rows[0]?.total_rows ?? 0);
    const exactDupGroups = Number(dupCntRes.rows[0]?.groups ?? 0);
    if (totalExactDupRows > 0) {
      const excessRows = totalExactDupRows - exactDupGroups;
      const draft: FindingDraft = {
        id: "nonai-exact-dup-rows",
        kind: "schema_slice",
        tier: "deterministic",
        severity: "medium",
        columns: bizCols,
        title: `存在 ${exactDupGroups} 组全业务列完全重复记录（共 ${totalExactDupRows} 行，多余 ${excessRows} 行）`,
        selector: { type: "sql", query: exactDupSql },
        rootCause:
          "多批次分页导出漂移或重复拼接导致整行所有业务字段完全一致，区别于同键属性冲突，可通过确定性精确去重收口。",
        suggestion: "使用 DeduplicateExactRows 保留每组最小 _row_id 记录，多余重复行记账剔除。",
      };
      const verified = await ws.verifyDraft(draft);
      verified.routingGate = "auto_recommend";
      findings.push(verified);
    }
  }

  // 5. Primary-key / identifier columns with blank keys or conflicting cross-row attributes
  const hasTrueUniquePk =
    pk !== "_row_id" &&
    profile.columns.some(
      (c) => c.name === pk && c.nullCount === 0 && c.emptyCount === 0 && c.uniqueRatio >= 0.99,
    );
  const secondaryFkNameRe =
    /(?:^fk_|_fk$|外键|父级?|上级|所属|关联|主体|企业|公司|单位|机构|部门|项目|区域|地区|分类|类别|用户|客户|订单|parent|dept|department|org|company|unit|user|customer|client|group|category|type|region|area|project|owner|tenant|account)[\w\u4e00-\u9fff]*(?:_id|编号|主键)$/i;

  for (const col of profile.columns) {
    if (col.name === pk || profile.rowCount === 0) continue;
    if (col.inferredType === "empty" || trulyEmptySet.has(col.name) || allSentinelSet.has(col.name)) {
      continue;
    }
    const isPkNamed =
      /(?:主键|primary_?key|^id$|^tid$)/i.test(col.name) && !/ids$/i.test(col.name);
    const isCodeOrFkId = /(?:编号|_id)$/i.test(col.name);

    let looksLikeUniqueId = false;
    if (isPkNamed) {
      looksLikeUniqueId = col.distinctCount >= 2 && col.uniqueRatio >= 0.85;
    } else if (isCodeOrFkId) {
      if (hasTrueUniquePk) {
        // When a table already has a true unique PK (>=0.99), skip 1:N foreign-key columns.
        if (
          secondaryFkNameRe.test(col.name) ||
          col.uniqueRatio < 0.7 ||
          (/_id$/i.test(col.name) && col.uniqueRatio < 0.85)
        ) {
          looksLikeUniqueId = false;
        } else {
          looksLikeUniqueId = col.distinctCount >= 2;
        }
      } else {
        looksLikeUniqueId = col.distinctCount >= 2 && col.uniqueRatio >= 0.5;
      }
    }
    if (!looksLikeUniqueId) continue;

    const colId = quoteIdent(col.name);
    const otherCols = bizCols.filter((c) => c !== col.name);
    let conflictSql: string;
    if (otherCols.length > 0) {
      const otherJsonExpr = buildChunkedRowSignatureExpr(otherCols, 50);
      conflictSql =
        `WITH marked AS (` +
        `SELECT ${pkId}, ${colId} AS _k, ` +
        `CASE WHEN ${colId} IS NULL OR TRIM(${colId}) = '' THEN 1 ELSE 0 END AS _is_blank, ` +
        `${otherJsonExpr} AS _sig FROM dataset` +
        `), bad_keys AS (` +
        `SELECT _k FROM marked WHERE _is_blank = 0 GROUP BY _k HAVING COUNT(DISTINCT _sig) > 1` +
        `) SELECT ${pkId} FROM marked WHERE _is_blank = 1 OR _k IN (SELECT _k FROM bad_keys) ` +
        `ORDER BY _is_blank ASC, TRIM(CAST(_k AS TEXT)) ASC, ${pkId} ASC`;
    } else {
      conflictSql = `SELECT ${pkId} FROM dataset WHERE ${colId} IS NULL OR TRIM(${colId}) = ''`;
    }

    const dupCheck = await ws.query(
      `SELECT COUNT(*) AS dup_rows FROM (${conflictSql})`,
      1,
    );
    const dupRows = Number(dupCheck.rows[0]?.dup_rows ?? 0);
    if (dupRows > 0) {
      const draft: FindingDraft = {
        id: `nonai-dup-pk-${col.name}`,
        kind: "entity_topology",
        tier: "deterministic",
        severity: "high",
        columns: [col.name],
        title: `标识列「${col.name}」存在同键属性冲突或主键值空缺`,
        selector: { type: "sql", query: conflictSql },
        rootCause: `列「${col.name}」存在相同业务键对应不同属性值的冲突记录或空键值，无法自动猜测真值。`,
        suggestion: "禁止覆盖猜测真值，必须通过 QuarantineRows 物理隔离或交由人工裁决。",
      };
      const verified = await ws.verifyDraft(draft);
      verified.routingGate = "hold_for_human";
      findings.push(verified);
    }
  }

  // 6. Partial sentinel / pseudo-null value clustering (excluding already-flagged all-sentinel columns)
  const minSentinelCnt = profile.rowCount < 50 ? 2 : 10;
  const minSentinelRatio = profile.rowCount < 50 ? 0.1 : 0.05;
  for (const col of profile.columns) {
    if (profile.rowCount === 0 || col.name === pk) continue;
    if (trulyEmptySet.has(col.name) || allSentinelSet.has(col.name)) continue;
    const spec = sentinelSpecByCol.get(col.name);
    if (!spec || !spec.hasAnySentinel) continue;
    // Allow text columns, or any column explicitly targeted by sentinel_override includeTokens
    if (col.inferredType !== "text" && !spec.hasCustomInclude) continue;

    const cntRes = await ws.query(
      `SELECT COUNT(*) AS cnt FROM dataset WHERE (${spec.whereSql})`,
      1,
    );
    const cnt = Number(cntRes.rows[0]?.cnt ?? 0);
    const triggered = spec.hasCustomInclude
      ? cnt > 0
      : cnt >= minSentinelCnt && cnt / profile.rowCount >= minSentinelRatio;

    if (triggered) {
      const draft: FindingDraft = {
        id: `nonai-sentinel-${col.name}`,
        kind: "field_pollution",
        tier: "deterministic",
        severity: cnt / profile.rowCount >= 0.5 ? "medium" : "low",
        columns: [col.name],
        title: `列「${col.name}」存在伪空值占位文本（如「暂无*」「未知」）`,
        selector: { type: "sql", query: `SELECT ${pkId} FROM dataset WHERE (${spec.whereSql})` },
        rootCause: "缺失字段被填充为文本占位符，掩盖真实缺失率并干扰下游枚举与空值统计。",
        suggestion: "在清洗阶段将此类占位词统一还原为规范 NULL 后再统计完整度。",
      };
      const verified = await ws.verifyDraft(draft);
      verified.routingGate = "auto_recommend";
      findings.push(verified);
    }
  }

  // 7. Numeric format drift: integer `.0` drift, scientific notation overflow, zero sentinel, and unit mixing
  const minZeroCnt = profile.rowCount < 50 ? 2 : 10;
  for (const col of profile.columns) {
    if (profile.rowCount < 2 || trulyEmptySet.has(col.name) || allSentinelSet.has(col.name)) {
      continue;
    }
    const colId = quoteIdent(col.name);

    // 7a. Scientific notation overflow (e.g. Excel truncated IDs or large amounts like 1.5e+08)
    const sciWhere = buildSciNotationWhere(colId);
    const sciCnt = Number(
      (await ws.query(`SELECT COUNT(*) AS cnt FROM dataset WHERE (${sciWhere})`, 1)).rows[0]?.cnt ??
        0,
    );
    if (sciCnt > 0) {
      const draft: FindingDraft = {
        id: `nonai-sci-notation-${col.name}`,
        kind: "format_type",
        tier: "deterministic",
        severity: "high",
        columns: [col.name],
        title: `列「${col.name}」存在科学计数法格式值（疑似 Excel 溢出或精度截断）`,
        selector: { type: "sql", query: `SELECT ${pkId} FROM dataset WHERE (${sciWhere})` },
        rootCause: `列「${col.name}」有 ${sciCnt} 条记录呈科学计数法字符串形式，可能导致长编号丢精度或金额汇总异常。`,
        suggestion: "回溯源系统导出格式并确认真实数值精度，必要时配置 numeric_guard 隔离异常行。",
      };
      const verified = await ws.verifyDraft(draft);
      verified.routingGate = "hold_for_human";
      findings.push(verified);
    }

    if (profile.rowCount < 3) continue;
    const intBucket = col.patternSketch.find((b) => b.pattern === "<int>");
    const floatBucket = col.patternSketch.find((b) => b.pattern === "<float>");

    // 7b. Integer `.0` / `.00` / `.000` floatification drift (float & text-mixed columns) vs zero sentinel
    let floatDriftFired = false;
    if ((col.inferredType === "float" || col.inferredType === "text") && floatBucket) {
      const plainDec = buildPlainDecimalWhere(colId);
      const dotZeroWhere = `(${plainDec}) AND (TRIM(${colId}) GLOB '*[0-9].0' OR TRIM(${colId}) GLOB '*[0-9].00' OR TRIM(${colId}) GLOB '*[0-9].000')`;
      const dotOneZeroWhere = `(${plainDec}) AND TRIM(${colId}) GLOB '*[0-9].0'`;
      const realFractionWhere = `(${plainDec}) AND TRIM(${colId}) GLOB '*.*[1-9]*'`;
      const [dotZeroCnt, dotOneZeroCnt, realFractionCnt] = await Promise.all([
        ws.query(`SELECT COUNT(*) AS cnt FROM dataset WHERE (${dotZeroWhere})`, 1)
          .then((r) => Number(r.rows[0]?.cnt ?? 0)),
        ws.query(`SELECT COUNT(*) AS cnt FROM dataset WHERE (${dotOneZeroWhere})`, 1)
          .then((r) => Number(r.rows[0]?.cnt ?? 0)),
        ws.query(`SELECT COUNT(*) AS cnt FROM dataset WHERE (${realFractionWhere})`, 1)
          .then((r) => Number(r.rows[0]?.cnt ?? 0)),
      ]);
      const numericRatio = (intBucket?.ratio ?? 0) + floatBucket.ratio;
      const mixedIntDrift = Boolean(
        intBucket &&
          (intBucket.ratio >= 0.5 ||
            (col.inferredType === "text" && intBucket.count >= 5 && dotZeroCnt >= 2 && numericRatio >= 0.5)),
      );
      const pureDotOneZeroDrift =
        !FLOAT_DRIFT_SKIP_COL_RE.test(col.name) &&
        dotOneZeroCnt >= 2 &&
        (col.inferredType === "float" || (dotOneZeroCnt >= 5 && floatBucket.ratio >= 0.03));
      const pureMultiZeroIntDrift =
        !FLOAT_DRIFT_SKIP_COL_RE.test(col.name) &&
        FLOAT_DRIFT_INT_COL_RE.test(col.name) &&
        dotZeroCnt >= 2 &&
        (col.inferredType === "float" || (dotZeroCnt >= 5 && floatBucket.ratio >= 0.03));

      if (realFractionCnt === 0 && dotZeroCnt > 0 && (mixedIntDrift || pureDotOneZeroDrift || pureMultiZeroIntDrift)) {
        const sliceNote = await findSliceConcentration(ws, dotZeroWhere, [col.name]);
        const draft: FindingDraft = {
          id: `nonai-float-drift-${col.name}`,
          kind: "format_type",
          tier: "deterministic",
          severity: "medium",
          columns: [col.name],
          title: `整型主导列「${col.name}」混入带 .0 的浮点格式字符串`,
          selector: { type: "sql", query: `SELECT ${pkId} FROM dataset WHERE ${dotZeroWhere}` },
          rootCause: `整型列存在带 .0/.00/.000 的浮点格式串（如 Excel/Pandas 隐式浮点化）。${sliceNote ? `切片归因：${sliceNote}。` : ""}`,
          suggestion: "核验小数部分是否全为 0 并统一还原为整型。",
        };
        const verified = await ws.verifyDraft(draft);
        verified.routingGate = "auto_recommend";
        findings.push(verified);
        floatDriftFired = true;
      } else if (
        col.inferredType === "float" ||
        (col.inferredType === "text" && numericRatio >= 0.5)
      ) {
        const zeroSpec = buildEffectiveSentinelSpec(col.name, colId, activeRules);
        const zeroLiterals = ["0", "0.0", "0.00", "0.000"].filter(
          (lit) => !zeroSpec.excludedTokens.has(lit) && !zeroSpec.excludedTokens.has("0"),
        );
        if (zeroLiterals.length > 0) {
          const zeroWhere = `TRIM(${colId}) IN (${zeroLiterals.map(sqlLiteral).join(", ")})`;
          const zeroCnt = Number(
            (await ws.query(`SELECT COUNT(*) AS cnt FROM dataset WHERE (${zeroWhere})`, 1)).rows[0]
              ?.cnt ?? 0,
          );
          if (
            zeroCnt >= minZeroCnt &&
            zeroCnt / profile.rowCount >= 0.1 &&
            (realFractionCnt > 0 || (col.inferredType === "float" && Boolean(intBucket) && floatBucket.ratio >= 0.1))
          ) {
            const sliceNote = await findSliceConcentration(ws, zeroWhere, [col.name]);
            const draft: FindingDraft = {
              id: `nonai-zero-sentinel-${col.name}`,
              kind: "field_pollution",
              tier: "deterministic",
              severity: "medium",
              columns: [col.name],
              title: `连续数值/坐标列「${col.name}」大量填充字面量 '0' 作为缺失占位`,
              selector: { type: "sql", query: `SELECT ${pkId} FROM dataset WHERE ${zeroWhere}` },
              rootCause: `真实小数列中出现 ${zeroCnt} 行字面量 '0' / '0.0'，疑似多源合并时将缺失值填零。${sliceNote ? `切片归因：${sliceNote}。` : ""}`,
              suggestion: "确认 '0' 是否代表缺失，在数值聚合或地图展示前转为 NULL。",
            };
            const verified = await ws.verifyDraft(draft);
            verified.routingGate = "hold_for_human";
            findings.push(verified);
          }
        }
      }
    }

    if (
      !floatDriftFired &&
      col.inferredType === "text" &&
      (intBucket || floatBucket) &&
      !UNIT_MIX_EXCLUDED_COL_RE.test(col.name)
    ) {
      // 7c. Unit mixing within the same numeric/text column
      const numericRatio = (intBucket?.ratio ?? 0) + (floatBucket?.ratio ?? 0);
      const isDurationCol = UNIT_MIX_DURATION_COL_RE.test(col.name);
      const unitValueOk = (ex: string): boolean => {
        const trimmed = ex.trim();
        return REAL_UNIT_VALUE_RE.test(trimmed) || (isDurationCol && DURATION_UNIT_VALUE_RE.test(trimmed));
      };
      const unitBucket = col.patternSketch.find(
        (b) =>
          b.pattern !== "<int>" &&
          b.pattern !== "<float>" &&
          /^[+-]?\\d\+/.test(b.pattern) &&
          b.examples.length > 0 &&
          b.examples.every(unitValueOk) &&
          (b.count >= 2 || b.ratio >= 0.03),
      );
      if (numericRatio >= 0.15 && unitBucket) {
        const plainExample = intBucket?.examples[0] ?? floatBucket?.examples[0] ?? "";
        const whereSql = `${colId} IS NOT NULL AND TRIM(${colId}) <> '' AND TRIM(${colId}) GLOB '*[0-9]*' AND TRIM(${colId}) GLOB '*[^0-9.+-]*'`;
        const check = await ws.query(`SELECT COUNT(*) AS cnt FROM dataset WHERE (${whereSql})`, 1);
        if (Number(check.rows[0]?.cnt ?? 0) > 0) {
          const draft: FindingDraft = {
            id: `nonai-unit-mix-${col.name}`,
            kind: "format_type",
            tier: "deterministic",
            severity: "medium",
            columns: [col.name],
            title: `列「${col.name}」同时混用纯数字与带单位/百分号格式（如「${plainExample}」vs「${unitBucket.examples[0]}」）`,
            selector: { type: "sql", query: `SELECT ${pkId} FROM dataset WHERE ${whereSql}` },
            rootCause: "不同采集批次对数值后缀与单位写法不统一，导致无法直接做数值解析或等值聚合。",
            suggestion: "统一剥离单位或拆分为「数值列 + 单位说明」。",
          };
          const verified = await ws.verifyDraft(draft);
          verified.routingGate = "hold_for_human";
          findings.push(verified);
        }
      }
    }
  }

  // 8. Multi-format same-row start/end time inversion (YYYY-MM-DD, YYYY/MM/DD, YYYY.MM.DD, YYYYMMDD, 10/13-digit Epoch)
  const dateCols = profile.columns.filter(
    (c) =>
      c.patternSketch.some(
        (b) =>
          /^\\d\+[-/.]\\d\+[-/.]\\d\+/.test(b.pattern) ||
          (b.pattern === "<int>" &&
            b.examples.some((ex) => {
              const trimmed = ex.trim();
              return (
                /^[12]\d{3}[01]\d[0-3]\d$/.test(trimmed) ||
                /^\d{10}$/.test(trimmed) ||
                /^\d{13}$/.test(trimmed)
              );
            })),
      ) ||
      (/(?:日期|时间|有效期|截止|开始|结束|发证|签发|起$|止$|date|time|timestamp|epoch)/i.test(c.name) &&
        c.inferredType !== "empty"),
  );
  const timePairRules: Array<{ startRe: RegExp; endRe: RegExp; strictPrefix: boolean }> = [
    { startRe: /(?:公示开始)/i, endRe: /(?:公示截止|公示结束)/i, strictPrefix: true },
    { startRe: /(?:开始|起始|start|begin)/i, endRe: /(?:结束|终止|截止|完成|end|finish|close)/i, strictPrefix: true },
    { startRe: /(?:签发|发证|批准|核准)/i, endRe: /(?:到期|有效期|终止|截止|失效|过期|废止|结束)/i, strictPrefix: false },
    { startRe: /(?:创建|立案|受理|发出|开标)/i, endRe: /(?:送达|办结|结案|到期|有效期)/i, strictPrefix: false },
    { startRe: /起$/, endRe: /止$/, strictPrefix: true },
  ];
  const checkedPairs = new Set<string>();
  const usedTimeFindingIds = new Set<string>();
  for (const { startRe, endRe, strictPrefix } of timePairRules) {
    const startCols = dateCols.filter((c) => startRe.test(c.name));
    const endCols = dateCols.filter((c) => endRe.test(c.name));
    for (const startCol of startCols) {
      const startPrefix = extractTimeBusinessPrefix(startCol.name, startRe);
      for (const endCol of endCols) {
        if (startCol.name === endCol.name) continue;
        const endPrefix = extractTimeBusinessPrefix(endCol.name, endRe);
        if (strictPrefix) {
          if (startPrefix !== endPrefix) continue;
        } else if (startPrefix && endPrefix && startPrefix !== endPrefix) {
          continue;
        }
        const pairKey = `${startCol.name}::${endCol.name}`;
        if (checkedPairs.has(pairKey)) continue;
        checkedPairs.add(pairKey);

        const sExpr = buildNormalizedDateExpr(quoteIdent(startCol.name));
        const eExpr = buildNormalizedDateExpr(quoteIdent(endCol.name));
        const sEpoch = buildEpochMsExpr(quoteIdent(startCol.name));
        const eEpoch = buildEpochMsExpr(quoteIdent(endCol.name));
        const whereSql =
          `(((${sExpr}) IS NOT NULL AND (${eExpr}) IS NOT NULL AND (${sExpr}) > (${eExpr})) ` +
          `OR ((${sEpoch}) IS NOT NULL AND (${eEpoch}) IS NOT NULL AND (${sEpoch}) > (${eEpoch})))`;
        const cnt = Number(
          (await ws.query(`SELECT COUNT(*) AS cnt FROM dataset WHERE (${whereSql})`, 1)).rows[0]?.cnt ??
            0,
        );
        if (cnt > 0) {
          const baseId = `nonai-time-inversion-${startCol.name}`;
          const findingId = usedTimeFindingIds.has(baseId) ? `${baseId}-${endCol.name}` : baseId;
          usedTimeFindingIds.add(findingId);
          const draft: FindingDraft = {
            id: findingId,
            kind: "entity_topology",
            tier: "deterministic",
            severity: "high",
            columns: [startCol.name, endCol.name],
            title: `同记录时间逻辑倒挂：「${startCol.name}」晚于「${endCol.name}」`,
            selector: { type: "sql", query: `SELECT ${pkId} FROM dataset WHERE (${whereSql})` },
            rootCause: `存在 ${cnt} 条记录起始/发证时间晚于结束/到期时间，违背业务时序约束。`,
            suggestion: "核查源系统时间戳字段映射或批量导入时起止列是否错位，隔离异常记录。",
          };
          const verified = await ws.verifyDraft(draft);
          verified.routingGate = "hold_for_human";
          findings.push(verified);
        }
      }
    }
  }

  // 9. Share / percentage column sum deviation from 100% (small/medium statistical tables)
  if (profile.rowCount >= 2 && profile.rowCount <= 500) {
    const shareCols = profile.columns.filter(
      (c) =>
        /(?:占比|比重|比例|百分比|构成|share|pct)/i.test(c.name) &&
        !/(?:环比|同比|增长|增速|变化)/i.test(c.name) &&
        !trulyEmptySet.has(c.name) &&
        !allSentinelSet.has(c.name),
    );
    const groupCol = profile.columns.find(
      (c) =>
        c.name !== pk &&
        c.distinctCount >= 2 &&
        c.distinctCount <= 20 &&
        /(?:年|月|期|区|市|县|省|year|month|period|region)/i.test(c.name),
    );
    for (const col of shareCols) {
      const colId = quoteIdent(col.name);
      const numExpr = `CAST(RTRIM(TRIM(${colId}), '%') AS REAL)`;
      const validWhere =
        `${colId} IS NOT NULL AND TRIM(${colId}) <> '' AND ` +
        `RTRIM(TRIM(${colId}), '%') GLOB '*[0-9]*' AND ${numExpr} >= 0`;

      if (groupCol && groupCol.name !== col.name) {
        const gId = quoteIdent(groupCol.name);
        const grpRes = await ws.query(
          `SELECT ${gId} AS grp, SUM(${numExpr}) AS total, MAX(${numExpr}) AS mx, COUNT(*) AS cnt ` +
            `FROM dataset WHERE (${validWhere}) GROUP BY ${gId} HAVING cnt >= 2`,
          25,
        );
        const badGroups = grpRes.rows.filter((r) => {
          const total = Number(r.total ?? 0);
          const mx = Number(r.mx ?? 0);
          const isUnitScale = mx <= 1.0 && total <= 1.5;
          return isUnitScale ? Math.abs(total - 1) > 0.05 : Math.abs(total - 100) > 5;
        });
        if (badGroups.length > 0) {
          const nonNullGrps = badGroups
            .map((g) => g.grp)
            .filter((v) => v !== null && v !== undefined)
            .map((v) => sqlLiteral(String(v)));
          const hasNullGrp = badGroups.some((g) => g.grp === null || g.grp === undefined);
          const groupConds: string[] = [];
          if (nonNullGrps.length > 0) groupConds.push(`${gId} IN (${nonNullGrps.join(", ")})`);
          if (hasNullGrp) groupConds.push(`${gId} IS NULL`);
          const firstBad = badGroups[0];
          const draft: FindingDraft = {
            id: `nonai-share-sum-${col.name}`,
            kind: "constraint_ref",
            tier: "deterministic",
            severity: "medium",
            columns: [groupCol.name, col.name],
            title: `占比列「${col.name}」按「${groupCol.name}」分组求和偏离 100%（如 ${String(firstBad.grp ?? "(NULL)")} 组合计 ${Number(firstBad.total).toFixed(2)}）`,
            selector: {
              type: "sql",
              query: `SELECT ${pkId} FROM dataset WHERE (${groupConds.join(" OR ")}) AND (${validWhere})`,
            },
            rootCause: `共 ${badGroups.length} 个分组的构成比例之和明显偏离 100%（或 1.0），可能存在漏行、重复统计或口径混用。`,
            suggestion: "按分组回算分子分母来源，确认是否存在未收录分项或汇总行混入明细。",
          };
          const verified = await ws.verifyDraft(draft);
          verified.routingGate = "hold_for_human";
          findings.push(verified);
        }
      } else if (!groupCol && profile.rowCount <= 30) {
        const sumRes = await ws.query(
          `SELECT SUM(${numExpr}) AS total, MAX(${numExpr}) AS mx, COUNT(*) AS cnt FROM dataset WHERE (${validWhere})`,
          1,
        );
        const cnt = Number(sumRes.rows[0]?.cnt ?? 0);
        const total = Number(sumRes.rows[0]?.total ?? 0);
        const mx = Number(sumRes.rows[0]?.mx ?? 0);
        const isUnitScale = mx <= 1.0 && total <= 1.5;
        const deviated =
          cnt >= 2 && (isUnitScale ? Math.abs(total - 1) > 0.05 : Math.abs(total - 100) > 5);
        if (deviated) {
          const draft: FindingDraft = {
            id: `nonai-share-sum-${col.name}`,
            kind: "constraint_ref",
            tier: "deterministic",
            severity: "medium",
            columns: [col.name],
            title: `占比列「${col.name}」全表求和偏离 100%（实测合计 ${total.toFixed(2)}）`,
            selector: { type: "sql", query: `SELECT ${pkId} FROM dataset WHERE (${validWhere})` },
            rootCause: `小表构成列累计和为 ${total.toFixed(2)}，与 100%（或 1.0）存在显著偏差，可能存在漏项、汇总行混入或分母口径不一致。`,
            suggestion: "核验明细分项是否完整或剔除混入的小计行。",
          };
          const verified = await ws.verifyDraft(draft);
          verified.routingGate = "hold_for_human";
          findings.push(verified);
        }
      }
    }
  }

  // 10. Single-column mixed-metric detection (multi-dimension grain + non-additive guards)
  // Pre-seed valueColumns explicitly exempted by `metric_mix_guard` with `requireFilterOnAggregate === false`.
  const exemptMetricMixValCols = new Set<string>(
    policyOverlays.metricMixGuards
      .filter((g) => g.requireFilterOnAggregate === false)
      .map((g) => g.valueColumn),
  );
  const coveredMetricMixPairs = new Set<string>();
  if (profile.rowCount >= 2) {
    const pickMetricValueCol = (dimColName: string, dimIdx: number) => {
      const valCandidates = profile.columns
        .map((c, idx) => ({ col: c, idx }))
        .filter(
          ({ col: c }) =>
            c.name !== pk &&
            c.name !== dimColName &&
            !trulyEmptySet.has(c.name) &&
            !exemptMetricMixValCols.has(c.name) &&
            !/(?:序号|编号|年份|月份|日期|时间|主键|代码|id$|_id$|code$|year|month|date)/i.test(c.name) &&
            (c.inferredType === "int" ||
              c.inferredType === "float" ||
              /(?:指标值|统计值|数值|值|金额|数量|value|val|num|amount|measure)/i.test(c.name)),
        )
        .sort((a, b) => {
          const score = (item: { col: (typeof profile.columns)[number]; idx: number }): number => {
            let s = 0;
            if (/(?:指标值|统计值|数值|^值$|value|val|measure)/i.test(item.col.name)) s += 4;
            if (Math.abs(item.idx - dimIdx) === 1) s += 3;
            if (item.col.inferredType === "int" || item.col.inferredType === "float") s += 1;
            return s;
          };
          return score(b) - score(a);
        });
      return valCandidates[0]?.col;
    };

    interface MetricMixTrigger {
      valCol: TableProfile["columns"][number];
      seedDims: string[];
      physUnits?: string[];
      hasPctMix?: boolean;
      plainCnt?: number;
      pctCnt?: number;
    }
    const triggeredByValCol = new Map<string, MetricMixTrigger>();
    const recordTrigger = (
      valCol: TableProfile["columns"][number],
      dimColName: string,
      extra?: { physUnits?: string[]; hasPctMix?: boolean; plainCnt?: number; pctCnt?: number },
    ): void => {
      const prev = triggeredByValCol.get(valCol.name);
      if (prev) {
        if (!prev.seedDims.includes(dimColName)) prev.seedDims.push(dimColName);
        if (extra?.physUnits && !prev.physUnits) prev.physUnits = extra.physUnits;
        if (extra?.hasPctMix) {
          prev.hasPctMix = true;
          prev.plainCnt = extra.plainCnt;
          prev.pctCnt = extra.pctCnt;
        }
        return;
      }
      triggeredByValCol.set(valCol.name, {
        valCol,
        seedDims: [dimColName],
        ...extra,
      });
    };

    // 10a. Explicit measurement-unit column holding >=2 distinct physical units (e.g. %, 元, 元/平方米, 万吨)
    const unitDimCandidates = profile.columns.filter(
      (c) =>
        c.name !== pk &&
        c.distinctCount >= 2 &&
        c.distinctCount <= 30 &&
        GRAIN_UNIT_COL_RE.test(c.name) &&
        !ORG_UNIT_COL_RE.test(c.name),
    );
    for (const unitCol of unitDimCandidates) {
      const unitId = quoteIdent(unitCol.name);
      const distinctRes = await ws.query(
        `SELECT DISTINCT ${unitId} AS v FROM dataset WHERE ${unitId} IS NOT NULL AND TRIM(${unitId}) <> '' LIMIT 50`,
        50,
      );
      const vals = distinctRes.rows.map((r) => String(r.v ?? "").trim()).filter(Boolean);
      const physUnits = vals.filter((v) => PHYSICAL_UNIT_VALUE_RE.test(v));
      if (physUnits.length < 2 || physUnits.length / Math.max(1, vals.length) < 0.5) continue;
      const unitIdx = profile.columns.findIndex((c) => c.name === unitCol.name);
      const valCol = pickMetricValueCol(unitCol.name, unitIdx);
      if (!valCol) continue;
      const valId = quoteIdent(valCol.name);
      const whereSql = `${valId} IS NOT NULL AND TRIM(${valId}) <> ''`;
      const cnt = Number(
        (await ws.query(`SELECT COUNT(*) AS cnt FROM dataset WHERE (${whereSql})`, 1)).rows[0]?.cnt ?? 0,
      );
      if (cnt > 0) {
        recordTrigger(valCol, unitCol.name, { physUnits });
      }
    }

    const dimCandidates = profile.columns.filter(
      (c) =>
        c.name !== pk &&
        c.distinctCount >= 2 &&
        c.distinctCount <= 50 &&
        /(?:指标|项目|统计项|类型|口径|属性|metric|indicator|stat_?type)/i.test(c.name),
    );
    const absUnitRe =
      /(?:户数|人数|数量|金额|元|万元|亿元|产量|面积|次数|累计值|本期值|当期值|绝对值|总量|households|amount|count|revenue|total)/i;
    const rateUnitRe = /(?:同比|环比|占比|比重|百分比|增长率|增速|率|%|percent|ratio|rate|growth|yoy|mom)/i;

    for (const dimCol of dimCandidates) {
      const dimId = quoteIdent(dimCol.name);
      const distinctRes = await ws.query(
        `SELECT DISTINCT ${dimId} AS v FROM dataset WHERE ${dimId} IS NOT NULL AND TRIM(${dimId}) <> '' LIMIT 50`,
        50,
      );
      const vals = distinctRes.rows.map((r) => String(r.v ?? ""));
      const hasAbs = vals.some((v) => absUnitRe.test(v));
      const hasRate = vals.some((v) => rateUnitRe.test(v));
      const hasNonRate = vals.some((v) => !rateUnitRe.test(v));
      if (!hasRate) continue;

      const dimIdx = profile.columns.findIndex((c) => c.name === dimCol.name);
      if (hasAbs) {
        const valCol = pickMetricValueCol(dimCol.name, dimIdx);
        if (valCol) {
          const valId = quoteIdent(valCol.name);
          const whereSql = `${valId} IS NOT NULL AND TRIM(${valId}) <> ''`;
          const cnt = Number(
            (await ws.query(`SELECT COUNT(*) AS cnt FROM dataset WHERE (${whereSql})`, 1)).rows[0]
              ?.cnt ?? 0,
          );
          if (cnt > 0) {
            recordTrigger(valCol, dimCol.name);
            continue;
          }
        }
      }

      // Secondary mixed-metric shape: dimension column has rate labels + non-rate labels (e.g. months "01..12" & "同比增幅"),
      // and value column(s) mix plain numeric values with percentage ("%") strings.
      if (hasNonRate) {
        const mixedCols = profile.columns.filter(
          (c) =>
            c.name !== pk &&
            c.name !== dimCol.name &&
            !trulyEmptySet.has(c.name) &&
            !exemptMetricMixValCols.has(c.name) &&
            c.inferredType === "text" &&
            !/(?:序号|编号|年份|月份|日期|时间|主键|名称|地区|区县|地址|备注|说明|类型|id$|_id$|code$|year|month|date)/i.test(c.name),
        );
        for (const valCol of mixedCols) {
          const valId = quoteIdent(valCol.name);
          const strippedPct = `SUBSTR(TRIM(${valId}), 1, LENGTH(TRIM(${valId})) - 1)`;
          const pctWhere = `${valId} IS NOT NULL AND TRIM(${valId}) GLOB '*%' AND LENGTH(TRIM(${valId})) > 1 AND (${buildPlainDecimalWhere(strippedPct)})`;
          const plainWhere = buildPlainDecimalWhere(valId);
          const mixStats = await ws.query(
            `SELECT SUM(CASE WHEN (${plainWhere}) THEN 1 ELSE 0 END) AS plain_cnt, SUM(CASE WHEN (${pctWhere}) THEN 1 ELSE 0 END) AS pct_cnt FROM dataset`,
            1,
          );
          const plainCnt = Number(mixStats.rows[0]?.plain_cnt ?? 0);
          const pctCnt = Number(mixStats.rows[0]?.pct_cnt ?? 0);
          if (plainCnt > 0 && pctCnt > 0) {
            recordTrigger(valCol, dimCol.name, { hasPctMix: true, plainCnt, pctCnt });
          }
        }
      }
    }

    for (const trigger of triggeredByValCol.values()) {
      const { valCol, seedDims } = trigger;
      const seedSet = new Set(seedDims);
      const valId = quoteIdent(valCol.name);
      const whereSql = `${valId} IS NOT NULL AND TRIM(${valId}) <> ''`;

      // Collect all grain-defining categorical dimensions on this confirmed EAV/mixed-metric value column
      const eligible = profile.columns
        .map((c, idx) => ({ col: c, idx, ...parseGrainColStem(c.name), priority: classifyGrainPriority(c.name) }))
        .filter((item) => {
          const { col: c, isCode, priority } = item;
          if (c.name === pk || c.name === valCol.name || c.name === "_row_id") return false;
          if (trulyEmptySet.has(c.name) || /^Unnamed_\d+$/i.test(c.name)) return false;
          if (CDC_TECH_COL_RE.test(c.name)) return false;
          if (c.distinctCount < 2 || c.distinctCount > 100) return false;
          if (seedSet.has(c.name)) return true;
          if (triggeredByValCol.has(c.name)) return false;
          if (ORG_UNIT_COL_RE.test(c.name)) return false;
          if (GRAIN_EXCLUDE_COL_RE.test(c.name)) return false;
          if (c.uniqueRatio > 0.35) return false;
          if ((c.inferredType === "int" || c.inferredType === "float") && !isCode) return false;
          return priority < 99 || isCode;
        });

      const primaryByStem = new Map<string, (typeof eligible)[number]>();
      for (const item of eligible) {
        if (!item.isCode && item.priority < 99) {
          if (!primaryByStem.has(item.stem)) primaryByStem.set(item.stem, item);
        }
      }

      const rawGroups: Array<{
        primary: string;
        codes: string[];
        isSeed: boolean;
        priority: number;
        idx: number;
      }> = [];
      const seenPrimary = new Set<string>();

      for (const item of eligible) {
        if (item.isCode && primaryByStem.has(item.stem)) continue;
        if (!seedSet.has(item.col.name) && item.priority >= 99) continue;
        if (seenPrimary.has(item.col.name)) continue;
        seenPrimary.add(item.col.name);

        const codes: string[] = [];
        for (const cand of eligible) {
          if (cand.isCode && cand.stem === item.stem && cand.col.name !== item.col.name) {
            if (await isCodeToNameFunctional(ws, cand.col.name, item.col.name)) {
              codes.push(cand.col.name);
            }
          }
        }
        rawGroups.push({
          primary: item.col.name,
          codes,
          isSeed: seedSet.has(item.col.name),
          priority: item.priority,
          idx: item.idx,
        });
      }

      rawGroups.sort((a, b) => {
        if (a.isSeed !== b.isSeed) return a.isSeed ? 0 : 1;
        if (a.priority !== b.priority) return a.priority - b.priority;
        return a.idx - b.idx;
      });

      const keptGroups: Array<{ primary: string; codes: string[] }> = [];
      for (const grp of rawGroups) {
        if (grp.isSeed || keptGroups.length === 0) {
          keptGroups.push({ primary: grp.primary, codes: grp.codes });
          continue;
        }
        const redundant = await isFunctionallyDetermined(
          ws,
          keptGroups.map((k) => k.primary),
          grp.primary,
        );
        if (!redundant) {
          keptGroups.push({ primary: grp.primary, codes: grp.codes });
        }
      }

      if (keptGroups.length === 0) continue;

      const nonAdditive: NonAdditiveGuardSpec[] = [];
      for (const grp of keptGroups) {
        const spec = await detectGroupNonAdditive(ws, [grp.primary, ...grp.codes]);
        if (spec) nonAdditive.push(spec);
      }

      const dimensionSpecs: Array<string | string[]> = keptGroups.map((grp) =>
        grp.codes.length > 0 ? [grp.primary, ...grp.codes] : grp.primary,
      );
      const metricMixSpec: MetricMixSemanticSpec = {
        valueColumn: valCol.name,
        dimensions: dimensionSpecs,
        ...(nonAdditive.length > 0 ? { nonAdditive } : {}),
      };

      for (const grp of keptGroups) {
        for (const col of [grp.primary, ...grp.codes]) {
          coveredMetricMixPairs.add(`${valCol.name}\0${col.toLowerCase()}`);
        }
      }

      const primaryDims = keptGroups.map((g) => g.primary);
      const primaryDim = primaryDims[0];
      const otherDims = primaryDims.slice(1);
      const dimsLabel = primaryDims.map((d) => `「${d}」`).join("×");
      const nonAddNote =
        nonAdditive.length > 0
          ? `；且 ${nonAdditive.map((r) => `「${r.dimension}」含不可加口径(${r.values.slice(0, 3).join("/")})`).join("、")} 禁止直接 SUM`
          : "";

      let title: string;
      let rootCause: string;
      if (primaryDims.length > 1) {
        const unitSummary = trigger.physUnits
          ? `（含物理量纲 ${trigger.physUnits.slice(0, 4).join(" / ")} 及 ${otherDims.length} 个正交口径维度）`
          : `（共 ${primaryDims.length} 个口径维度）`;
        title = `数值列「${valCol.name}」按 ${dimsLabel} 多维混放不同口径指标${unitSummary}，禁止缺维过滤或对不可加口径直接 SUM`;
        rootCause = `仅按单一维度过滤仍会将不同口径混在一起${nonAddNote}。查询「${valCol.name}」时必须同时过滤或分组 ${dimsLabel}（同名代码列等价放行）${nonAdditive.length > 0 ? "，且不可加口径仅允许 AVG/MIN/MAX" : ""}。`;
      } else if (trigger.physUnits) {
        title = `数值列「${valCol.name}」按「${primaryDim}」混放多种物理量纲（${trigger.physUnits.slice(0, 4).join(" / ")}），禁止无维度过滤直接聚合`;
        rootCause = `计量单位列「${primaryDim}」包含 ${trigger.physUnits.length} 种不同量纲，直接对「${valCol.name}」执行 SUM/AVG 会将不同单位数值错误相加${nonAddNote}。`;
      } else if (trigger.hasPctMix) {
        title = `数值列「${valCol.name}」按「${primaryDim}」跨量纲混放绝对值与百分比，禁止无维度过滤直接聚合`;
        rootCause = `维度列「${primaryDim}」同时包含绝对期别与比率/增速项，列「${valCol.name}」混存 ${trigger.plainCnt} 行纯数值与 ${trigger.pctCnt} 行百分比字符串，直接 SUM/AVG 会算错口径${nonAddNote}。`;
      } else {
        title = `数值列「${valCol.name}」按「${primaryDim}」跨量纲混放不同指标，禁止无维度过滤直接聚合`;
        rootCause = `维度列「${primaryDim}」同时包含绝对量纲与比率/增速类指标，直接对「${valCol.name}」执行 SUM/AVG 会产生无意义跨量纲汇总${nonAddNote}。`;
      }

      const draft: FindingDraft = {
        id: `nonai-metric-mix-${valCol.name}`,
        kind: "constraint_ref",
        tier: "deterministic",
        severity: "high",
        // Keep columns[0]=primaryDim and columns[1]=valCol.name for downstream rule/Studio compatibility.
        columns: [primaryDim, valCol.name, ...otherDims],
        title,
        selector: { type: "sql", query: `SELECT ${pkId} FROM dataset WHERE (${whereSql})` },
        rootCause,
        suggestion: `配置 metric_mix_guard 规则并在下游查询强制按 ${dimsLabel} 过滤或分组${nonAdditive.length > 0 ? "，对不可加口径改用 AVG/MIN/MAX" : ""}。`,
        metricMixSpec,
      };
      const verified = await ws.verifyDraft(draft);
      verified.routingGate = "hold_for_human";
      findings.push(verified);
    }
  }

  // Suppress redundant `nonai-unit-mix-<col>` findings when `nonai-metric-mix-<col>` already
  // explains the unit/percentage split via a dimension column (e.g., `统计类型 = 同比增幅`)
  // and enforces query-time protection through `clinic.semantic.yaml`.
  const metricMixCoveredCols = new Set(
    findings
      .filter((f) => f.id.startsWith("nonai-metric-mix-"))
      .map((f) => f.id.slice("nonai-metric-mix-".length)),
  );
  if (metricMixCoveredCols.size > 0) {
    for (let i = findings.length - 1; i >= 0; i -= 1) {
      const f = findings[i];
      if (f.id.startsWith("nonai-unit-mix-")) {
        const colName = f.id.slice("nonai-unit-mix-".length);
        if (metricMixCoveredCols.has(colName)) {
          findings.splice(i, 1);
        }
      }
    }
  }

  // 11. Active `numeric_guard` rules execution
  for (const rule of activeRules) {
    if (rule.type !== "numeric_guard") continue;
    if (!columnNames.has(rule.column) || profile.rowCount === 0) continue;

    const colId = quoteIdent(rule.column);
    const sciExpr = buildSciNotationWhere(colId);
    const decExpr = buildPlainDecimalWhere(colId);
    const validNumExpr = `((${decExpr}) OR (${sciExpr}))`;
    const violationConds: string[] = [];
    const descParts: string[] = [];

    if (rule.disallowSciNotation) {
      violationConds.push(`(${sciExpr})`);
      descParts.push("禁止科学计数法");
    }
    if (rule.disallowZero) {
      violationConds.push(`((${validNumExpr}) AND CAST(TRIM(${colId}) AS REAL) = 0)`);
      descParts.push("不能为 0");
    }
    if (rule.min !== undefined) {
      violationConds.push(`((${validNumExpr}) AND CAST(TRIM(${colId}) AS REAL) < ${rule.min})`);
      descParts.push(`>= ${rule.min}`);
    }
    if (rule.max !== undefined) {
      violationConds.push(`((${validNumExpr}) AND CAST(TRIM(${colId}) AS REAL) > ${rule.max})`);
      descParts.push(`<= ${rule.max}`);
    }
    if (violationConds.length === 0) continue;

    appliedRuleIds.add(rule.id);
    const whereSql = violationConds.join(" OR ");
    const cnt = Number(
      (await ws.query(`SELECT COUNT(*) AS cnt FROM dataset WHERE (${whereSql})`, 1)).rows[0]?.cnt ??
        0,
    );
    if (cnt > 0) {
      const draft: FindingDraft = {
        id: `rule-numeric-guard-${rule.id}`,
        kind: "constraint_ref",
        tier: "deterministic",
        severity: "high",
        columns: [rule.column],
        title: `规则 [${rule.id}] 拦截列「${rule.column}」数值约束违例（${descParts.join("、")}）`,
        selector: { type: "sql", query: `SELECT ${pkId} FROM dataset WHERE (${whereSql})` },
        rootCause: `已生效数值护栏规则要求列「${rule.column}」满足：${descParts.join("；")}。理由：${rule.rationale}`,
        suggestion:
          rule.action === "quarantine"
            ? "按规则策略将违例记录隔离至 quarantine_conflicts。"
            : "按规则策略将违例记录挂起交由人工复核。",
      };
      const verified = await ws.verifyDraft(draft);
      verified.routingGate = rule.action === "quarantine" ? "auto_recommend" : "hold_for_human";
      verified.sourceRoles = ["non-ai", `rule:${rule.id}`];
      findings.push(verified);
    }
  }

  // 12. Active `metric_mix_guard` rules not already covered by heuristic detection
  for (const guard of policyOverlays.metricMixGuards) {
    if (!guard.requireFilterOnAggregate) continue;
    if (exemptMetricMixValCols.has(guard.valueColumn) || profile.rowCount === 0) continue;
    const allGuardDims = [guard.dimensionColumn, ...(guard.dimensionColumns ?? [])];
    const uncoveredDims = allGuardDims.filter(
      (d) => !coveredMetricMixPairs.has(`${guard.valueColumn}\0${d.toLowerCase()}`),
    );
    if (uncoveredDims.length === 0) continue;
    const valId = quoteIdent(guard.valueColumn);
    const whereSql = `${valId} IS NOT NULL AND TRIM(${valId}) <> ''`;
    const cnt = Number(
      (await ws.query(`SELECT COUNT(*) AS cnt FROM dataset WHERE (${whereSql})`, 1)).rows[0]?.cnt ??
        0,
    );
    if (cnt > 0) {
      const dimsDesc = uncoveredDims.map((d) => `「${d}」`).join("×");
      const draft: FindingDraft = {
        id: `rule-metric-mix-${guard.ruleId}`,
        kind: "constraint_ref",
        tier: "deterministic",
        severity: "high",
        columns: [uncoveredDims[0], guard.valueColumn, ...uncoveredDims.slice(1)],
        title: `规则 [${guard.ruleId}] 声明列「${guard.valueColumn}」按${dimsDesc}混放指标`,
        selector: { type: "sql", query: `SELECT ${pkId} FROM dataset WHERE (${whereSql})` },
        rootCause: `已生效指标混放护栏要求查询「${guard.valueColumn}」聚合时强制按${dimsDesc}过滤或分组。理由：${guard.rationale}`,
        suggestion: `下游查询必须携带${dimsDesc}的 WHERE 或 GROUP BY 条件。`,
        metricMixSpec: {
          valueColumn: guard.valueColumn,
          dimensions: allGuardDims,
        },
      };
      const verified = await ws.verifyDraft(draft);
      verified.routingGate = "hold_for_human";
      verified.sourceRoles = ["non-ai", `rule:${guard.ruleId}`];
      findings.push(verified);
    }
  }

  // 13. Plugin deterministic checks
  if (options?.plugin?.runChecks) {
    const drafts = await options.plugin.runChecks(ws);
    for (const draft of drafts) {
      const verified = await ws.verifyDraft(draft);
      verified.sourceRoles = [`plugin:${options.plugin.name}`];
      findings.push(verified);
    }
  }

  // 13b. Cross-table reference discovery and conservative probes (strictly hold_for_human)
  if (ws.getReferenceProfiles().length > 0) {
    const relations =
      ws.profile.crossTableRelations &&
      ws.profile.crossTableRelations.length === ws.getReferenceProfiles().length
        ? ws.profile.crossTableRelations
        : await discoverCrossTableRelations(ws);
    const xtabFindings = await runCrossTableProbes(ws, relations);
    for (const xf of xtabFindings) {
      xf.routingGate = "hold_for_human";
      xf.sourceRoles = ["non-ai"];
      findings.push(xf);
    }
  }

  // 13c. Whole-column pre-masked PII headers require an explicit human decision.
  // This is a full DISTINCT scan, not a sample; any non-masked value keeps the
  // column on the existing fail-closed auto-exclude path.
  const privacyPolicyColumns = activeRules
    .filter((rule) => rule.type === "column_privacy_policy")
    .map((rule) => rule.column);
  const premaskedFindings = await findPremaskedPrivacyReviewFindings(ws, {
    skipColumns: privacyPolicyColumns,
  });
  for (const finding of premaskedFindings) {
    finding.sourceRoles = ["non-ai", "privacy:premasked-review"];
    findings.push(finding);
  }

  // 14. Apply active `conflict_routing_policy` overrides with distinct 4-route semantics:
  // - skip: move out of active `findings` into `skippedFindings` (never collapse to auto_recommend)
  // - deduplicate_exact: mark `recommendedOp: DeduplicateExactRows` & `route:deduplicate_exact`
  // - quarantine: mark `recommendedOp: QuarantineRows` & `route:quarantine`
  // - hold_for_human: pin `routingGate = "hold_for_human"` & `recommendedOp: human_review`
  const activeFindings: VerifiedFinding[] = [];
  const skippedFindings: VerifiedFinding[] = [];
  for (const f of findings) {
    if (!f.sourceRoles) f.sourceRoles = ["non-ai"];
    const override = resolveConflictRouting(f.id, activeRules);
    if (!override) {
      activeFindings.push(f);
      continue;
    }

    policyOverlays.conflictRouting[f.id] = override;
    appliedRuleIds.add(override.ruleId);
    if (!f.sourceRoles.includes(`rule:${override.ruleId}`)) {
      f.sourceRoles.push(`rule:${override.ruleId}`);
    }
    const routeTag = `route:${override.route}`;
    if (!f.sourceRoles.includes(routeTag)) {
      f.sourceRoles.push(routeTag);
    }

    if (override.route === "skip") {
      // Explicitly omit from active findings and do not mark as auto_recommend
      delete f.routingGate;
      skippedFindings.push(f);
    } else if (override.route === "hold_for_human") {
      f.routingGate = "hold_for_human";
      activeFindings.push(f);
    } else {
      // quarantine or deduplicate_exact — distinguished via policyOverlays.conflictRouting[id].recommendedOp and route:* tag
      f.routingGate = "auto_recommend";
      activeFindings.push(f);
    }
  }

  policyOverlays.appliedRuleIds = [...appliedRuleIds];
  return { findings: activeFindings, skippedFindings, policyOverlays };
}

/**
 * Create a DiagnosticStrategy backed by the upgraded deterministic probes & active rules.
 */
export function createProbesStrategy(options?: RunProbesOptions): DiagnosticStrategy {
  return {
    id: "non-ai-probes",
    async run(ctx: StrategyContext): Promise<StrategyResult> {
      const started = Date.now();
      const { findings } = await runDeterministicProbes(ctx.ws, options);
      return {
        findings,
        metrics: {
          llmCalls: 0,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          wallTimeMs: Date.now() - started,
          toolCalls: 0,
        },
      };
    },
  };
}
