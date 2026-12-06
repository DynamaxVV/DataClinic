import { quoteIdent } from "../csv-loader.js";
import { freeTextColumn } from "../privacy/index.js";
import type {
  ColumnStats,
  CrossTableJoinKey,
  CrossTableRelation,
  FindingDraft,
  ReferenceTableProfile,
  VerifiedFinding,
  Workspace,
} from "../types.js";

const SENTINEL_IGNORE_SQL = "('null', 'none', 'na', 'n/a', '无', '暂无', '未知', '-', '--')";
const MEASURE_COL_RE =
  /(?:指标值|统计值|金额|面积|泊位数|经度|纬度|得分|价格|数值|value|amount|price|lat|lng|lon|score)/i;
const KEY_HINT_RE = /(?:代码|编码|编号|主键|名称|证件|信用|组织|机构|企业|项目|标段|id$|_id$|code$|key$)/i;
const STRICT_CODE_KEY_RE =
  /(?:代码|编码|编号|主键|证件号|身份证|统一.*信用|组织机构代码|id$|_id$|code$|key$|uuid$)/i;
const CDC_COL_RE =
  /(?:^cdc_|^cd_(?:time|operation|batch|id)$|^sync_|^etl_|^binlog_|^_?op_type$|^is_deleted$|^del_flag$|^row_scn$|^数据入库时间$|^入库时间$|数据同步时间|源表数据同步|更新前数据|更新后数据|插入.*更新.*删除|自增序列号)/i;

const STATUS_COL_RE =
  /(?:是否|状态|修复|有效|注销|撤回|撤销|启用|禁用|停用|生效|失效|标志|flag|status|state|repaired|active|valid|enabled|revoked)/i;

const TRUTHY_STATUS_TOKENS = ["1", "y", "yes", "true", "t", "是", "已修复", "已完成", "有效", "正常", "已生效"] as const;
const FALSY_STATUS_TOKENS = ["0", "n", "no", "false", "f", "否", "未修复", "未完成", "无效", "否决", "未生效"] as const;
const TRUTHY_SET = new Set<string>(TRUTHY_STATUS_TOKENS);
const FALSY_SET = new Set<string>(FALSY_STATUS_TOKENS);

function sqlLit(val: string): string {
  return `'${val.replaceAll("'", "''")}'`;
}

function isBusinessColumn(col: ColumnStats): boolean {
  return col.name !== "_row_id" && !/^Unnamed_\d+$/i.test(col.name) && col.inferredType !== "empty";
}

function isJoinKeyCandidate(col: ColumnStats): boolean {
  if (!isBusinessColumn(col)) return false;
  if (col.distinctCount < 2) return false;
  if (MEASURE_COL_RE.test(col.name)) return false;
  if (freeTextColumn.test(col.name)) return false;
  return true;
}

const SYNONYM_MAP: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(?:统一社会信用代码|统一信用代码|社会信用代码|信用代码)$/i, "credit_code"],
  [
    /^(?:法人和其他组织名称|法人名称|企业名称|公司名称|单位名称|机构名称|主体名称|组织名称)$/i,
    "org_name",
  ],
  [/^(?:相关标段编号|标段包编号|标段（包）编号|标段\(包\)编号|标段编号)$/i, "bid_section_code"],
  [/^(?:招标项目编号|项目编号)$/i, "project_code"],
  [/^(?:身份证号|证件号码|身份证件号|证件号)$/i, "id_number"],
  [/^(?:组织机构代码)$/i, "org_code"],
  [/^(?:行政区划代码|地区代码|区域代码)$/i, "region_code"],
];

function normalizeColForMatch(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[\s_\-()（）]+/g, "")
    .toLowerCase();
  for (const [re, canonical] of SYNONYM_MAP) {
    if (re.test(cleaned)) return canonical;
  }
  return cleaned;
}

function diceBigrams(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const bigramsA = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i += 1) {
    const bg = a.slice(i, i + 2);
    bigramsA.set(bg, (bigramsA.get(bg) ?? 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i < b.length - 1; i += 1) {
    const bg = b.slice(i, i + 2);
    const cnt = bigramsA.get(bg) ?? 0;
    if (cnt > 0) {
      hits += 1;
      bigramsA.set(bg, cnt - 1);
    }
  }
  return (2 * hits) / (a.length - 1 + (b.length - 1));
}

function scoreColumnNamePair(a: string, b: string): number {
  if (a.trim().toLowerCase() === b.trim().toLowerCase()) return 1.0;
  const normA = normalizeColForMatch(a);
  const normB = normalizeColForMatch(b);
  if (normA === normB) return 0.9;
  const stripAffix = (s: string): string =>
    s
      .replace(/^(?:相关|所属|对应|主表|关联)/, "")
      .replace(/(?:编号|代码|编码|名称|id|code|name)$/i, "");
  const stemA = stripAffix(normA);
  const stemB = stripAffix(normB);
  if (stemA && stemA === stemB) return 0.75;
  const dice = diceBigrams(normA, normB);
  return dice >= 0.45 ? Number((dice * 0.8).toFixed(3)) : 0;
}

function countSampleTopValueOverlap(a: ColumnStats, b: ColumnStats): number {
  const aVals = new Set(
    a.topValues
      .map((t) => t.value.trim())
      .filter((v) => v.length > 0 && !/^(?:null|none|na|n\/a|无|暂无|未知|-|--)$/i.test(v)),
  );
  if (aVals.size === 0) return 0;
  let overlap = 0;
  for (const tv of b.topValues) {
    if (aVals.has(tv.value.trim())) overlap += 1;
  }
  return overlap;
}

/**
 * Discover schema overlaps, candidate join keys, and relation classifications
 * between the primary `dataset` table and all mounted reference tables.
 */
export async function discoverCrossTableRelations(
  ws: Workspace,
): Promise<CrossTableRelation[]> {
  const refs = ws.getReferenceProfiles();
  if (refs.length === 0) {
    delete ws.profile.crossTableRelations;
    return [];
  }

  const pBizCols = ws.profile.columns.filter(isBusinessColumn);
  const pColSet = new Set(pBizCols.map((c) => c.name.trim().toLowerCase()));
  const pCandidates = ws.profile.columns.filter(isJoinKeyCandidate);
  const minPrimaryOrRefSmall = (ref: ReferenceTableProfile): number =>
    Math.min(ws.profile.rowCount, ref.rowCount) <= 5 ? 1 : 2;

  const relations: CrossTableRelation[] = [];

  for (const ref of refs) {
    const rBizCols = ref.columns.filter(isBusinessColumn);
    const rColSet = new Set(rBizCols.map((c) => c.name.trim().toLowerCase()));
    const unionCount = new Set([...pColSet, ...rColSet]).size;
    const interCount = [...pColSet].filter((c) => rColSet.has(c)).length;
    const schemaOverlapRatio = unionCount > 0 ? Number((interCount / unionCount).toFixed(4)) : 0;

    const rCandidates = ref.columns.filter(isJoinKeyCandidate);
    const scoredPairs: Array<{
      pCol: ColumnStats;
      rCol: ColumnStats;
      nameScore: number;
      priority: number;
    }> = [];

    for (const pCol of pCandidates) {
      for (const rCol of rCandidates) {
        const nameScore = scoreColumnNamePair(pCol.name, rCol.name);
        const topOverlap = countSampleTopValueOverlap(pCol, rCol);
        const bothKeyLike =
          (pCol.uniqueRatio >= 0.2 || KEY_HINT_RE.test(pCol.name)) &&
          (rCol.uniqueRatio >= 0.2 || KEY_HINT_RE.test(rCol.name));
        if (nameScore >= 0.5 || (topOverlap > 0 && bothKeyLike)) {
          scoredPairs.push({
            pCol,
            rCol,
            nameScore,
            priority: nameScore + (topOverlap > 0 ? 0.4 : 0) + (bothKeyLike ? 0.2 : 0),
          });
        }
      }
    }

    scoredPairs.sort((a, b) => b.priority - a.priority);
    const topCandidates = scoredPairs.slice(0, 15);

    const verifiedKeys: Array<CrossTableJoinKey & { refUniqueRatio: number }> = [];
    const minOverlap = minPrimaryOrRefSmall(ref);
    const refTableId = quoteIdent(ref.alias);

    for (const cand of topCandidates) {
      const pId = quoteIdent(cand.pCol.name);
      const rId = quoteIdent(cand.rCol.name);
      const sql = `
        WITH
          p_keys AS (
            SELECT DISTINCT TRIM(CAST(${pId} AS TEXT)) AS k
            FROM dataset
            WHERE ${pId} IS NOT NULL AND TRIM(CAST(${pId} AS TEXT)) <> ''
              AND LOWER(TRIM(CAST(${pId} AS TEXT))) NOT IN ${SENTINEL_IGNORE_SQL}
          ),
          r_keys AS (
            SELECT DISTINCT TRIM(CAST(${rId} AS TEXT)) AS k
            FROM ${refTableId}
            WHERE ${rId} IS NOT NULL AND TRIM(CAST(${rId} AS TEXT)) <> ''
              AND LOWER(TRIM(CAST(${rId} AS TEXT))) NOT IN ${SENTINEL_IGNORE_SQL}
          )
        SELECT
          (SELECT COUNT(*) FROM p_keys) AS p_distinct,
          (SELECT COUNT(*) FROM r_keys) AS r_distinct,
          (SELECT COUNT(*) FROM p_keys INNER JOIN r_keys ON p_keys.k = r_keys.k) AS overlap
      `;
      const res = await ws.query(sql, 1);
      const row = res.rows[0] ?? {};
      const pDistinct = Number(row.p_distinct ?? 0);
      const rDistinct = Number(row.r_distinct ?? 0);
      const overlapCount = Number(row.overlap ?? 0);
      if (overlapCount < minOverlap || pDistinct === 0 || rDistinct === 0) continue;

      const primaryCoverage = Number((overlapCount / pDistinct).toFixed(4));
      const refCoverage = Number((overlapCount / rDistinct).toFixed(4));
      if (Math.max(primaryCoverage, refCoverage) < 0.05) continue;

      verifiedKeys.push({
        primaryColumn: cand.pCol.name,
        refColumn: cand.rCol.name,
        overlapCount,
        primaryCoverage,
        refCoverage,
        nameScore: Number(cand.nameScore.toFixed(3)),
        refUniqueRatio: cand.rCol.uniqueRatio,
      });
    }

    const keyRankScore = (k: CrossTableJoinKey): number => {
      const codeBonus =
        k.nameScore >= 0.7 &&
        STRICT_CODE_KEY_RE.test(k.primaryColumn) &&
        STRICT_CODE_KEY_RE.test(k.refColumn) &&
        Math.max(k.primaryCoverage, k.refCoverage) >= 0.5
          ? 0.6
          : 0;
      return k.primaryCoverage + k.refCoverage + k.nameScore * 0.5 + codeBonus;
    };
    verifiedKeys.sort((a, b) => keyRankScore(b) - keyRankScore(a));
    const topKeys = verifiedKeys.slice(0, 3);
    const bestRefUnique = topKeys[0]?.refUniqueRatio ?? 0;
    const joinKeys: CrossTableJoinKey[] = topKeys.map(({ refUniqueRatio: _u, ...k }) => k);

    let relationKind: CrossTableRelation["relationKind"];
    if (schemaOverlapRatio >= 0.85) {
      relationKind = "homogeneous_shard";
    } else if (joinKeys.length > 0 && bestRefUnique >= 0.9 && joinKeys[0].primaryCoverage >= 0.2) {
      relationKind = "foreign_key_candidate";
    } else if (joinKeys.length > 0) {
      relationKind = "shared_entity_key";
    } else {
      relationKind = "domain_companion";
    }

    relations.push({
      refAlias: ref.alias,
      refFile: ref.sourceFile,
      relationKind,
      schemaOverlapRatio,
      joinKeys,
    });
  }

  ws.profile.crossTableRelations = relations;
  return relations;
}

function statusStem(colName: string): string {
  return colName
    .trim()
    .replace(/^(?:是否|有无|状态)/, "")
    .replace(/(?:状态|标志|flag|status|state)$/i, "")
    .trim()
    .toLowerCase();
}

async function findBinaryStatusColumns(
  ws: Workspace,
  tableName: string,
  cols: readonly ColumnStats[],
): Promise<Array<{ name: string; stem: string }>> {
  const tableId = quoteIdent(tableName);
  const out: Array<{ name: string; stem: string }> = [];
  for (const col of cols) {
    if (!isBusinessColumn(col)) continue;
    if (!STATUS_COL_RE.test(col.name)) continue;
    if (col.distinctCount < 2 || col.distinctCount > 12) continue;
    const colId = quoteIdent(col.name);
    const res = await ws.query(
      `SELECT DISTINCT LOWER(TRIM(CAST(${colId} AS TEXT))) AS v FROM ${tableId} ` +
        `WHERE ${colId} IS NOT NULL AND TRIM(CAST(${colId} AS TEXT)) <> '' LIMIT 20`,
      20,
    );
    const vals = res.rows.map((r) => String(r.v ?? "").trim()).filter(Boolean);
    const hasTruthy = vals.some((v) => TRUTHY_SET.has(v));
    const hasFalsy = vals.some((v) => FALSY_SET.has(v));
    if (hasTruthy && hasFalsy) {
      out.push({ name: col.name, stem: statusStem(col.name) });
    }
  }
  return out;
}

function pairStatusColumns(
  primaryCols: Array<{ name: string; stem: string }>,
  refCols: Array<{ name: string; stem: string }>,
): Array<{ primaryCol: string; refCol: string }> {
  const paired: Array<{ primaryCol: string; refCol: string }> = [];
  const usedRef = new Set<string>();
  for (const p of primaryCols) {
    const exactMatch = refCols.find(
      (r) => !usedRef.has(r.name) && ((p.stem && p.stem === r.stem) || p.name.toLowerCase() === r.name.toLowerCase()),
    );
    if (exactMatch) {
      usedRef.add(exactMatch.name);
      paired.push({ primaryCol: p.name, refCol: exactMatch.name });
      continue;
    }
    const fuzzyMatch = refCols.find(
      (r) => !usedRef.has(r.name) && p.stem && r.stem && (p.stem.includes(r.stem) || r.stem.includes(p.stem)),
    );
    if (fuzzyMatch) {
      usedRef.add(fuzzyMatch.name);
      paired.push({ primaryCol: p.name, refCol: fuzzyMatch.name });
    }
  }
  if (paired.length === 0 && primaryCols.length === 1 && refCols.length === 1) {
    paired.push({ primaryCol: primaryCols[0].name, refCol: refCols[0].name });
  }
  return paired;
}

/**
 * Run conservative deterministic cross-table probes (X1 shard duplicates, X2 orphan FKs,
 * X3 binary status contradictions). All findings strictly route to `hold_for_human`.
 */
export async function runCrossTableProbes(
  ws: Workspace,
  relations: readonly CrossTableRelation[],
): Promise<VerifiedFinding[]> {
  if (relations.length === 0 || ws.profile.rowCount === 0) return [];
  const refsByAlias = new Map(ws.getReferenceProfiles().map((r) => [r.alias, r]));
  const pk = ws.profile.primaryKey;
  const pkId = quoteIdent(pk);
  const findings: VerifiedFinding[] = [];

  for (const rel of relations) {
    const ref = refsByAlias.get(rel.refAlias);
    if (!ref || ref.rowCount === 0) continue;
    const refId = quoteIdent(ref.alias);

    // X1: Cross-shard exact duplicate rows on homogeneous shards
    if (rel.relationKind === "homogeneous_shard") {
      const refColByLower = new Map(
        ref.columns.filter(isBusinessColumn).map((c) => [c.name.trim().toLowerCase(), c.name]),
      );
      const sharedPairs: Array<{ pCol: string; rCol: string }> = [];
      for (const pCol of ws.profile.columns) {
        if (!isBusinessColumn(pCol) || CDC_COL_RE.test(pCol.name)) continue;
        const rName = refColByLower.get(pCol.name.trim().toLowerCase());
        if (rName) sharedPairs.push({ pCol: pCol.name, rCol: rName });
      }
      const colsSubset = sharedPairs.slice(0, 24);
      if (colsSubset.length >= 2) {
        const refProj = colsSubset
          .map((pair, idx) => `COALESCE(TRIM(CAST(${quoteIdent(pair.rCol)} AS TEXT)), '') AS c_${idx}`)
          .join(", ");
        const joinOn = colsSubset
          .map((pair, idx) => `COALESCE(TRIM(CAST(d.${quoteIdent(pair.pCol)} AS TEXT)), '') = r.c_${idx}`)
          .join(" AND ");
        const nonEmptyGuard = colsSubset
          .map((pair) => `TRIM(COALESCE(CAST(d.${quoteIdent(pair.pCol)} AS TEXT), '')) <> ''`)
          .join(" OR ");
        const selectorSql = `
          WITH ref_rows AS (
            SELECT DISTINCT ${refProj}
            FROM ${refId}
          )
          SELECT DISTINCT d.${pkId}
          FROM dataset d
          INNER JOIN ref_rows r ON ${joinOn}
          WHERE (${nonEmptyGuard})
        `.trim();
        const cntRes = await ws.query(`SELECT COUNT(*) AS cnt FROM (${selectorSql})`, 1);
        const cnt = Number(cntRes.rows[0]?.cnt ?? 0);
        if (cnt > 0) {
          const draft: FindingDraft = {
            id: `nonai-xtab-shard-dup-${ref.alias}`,
            kind: "entity_topology",
            tier: "deterministic",
            severity: "high",
            columns: colsSubset.slice(0, 5).map((p) => p.pCol),
            title: `同构分片跨表重复：与参照表「${ref.sourceFile}」(${ref.alias}) 存在 ${cnt} 行全业务列精确重复`,
            selector: { type: "sql", query: selectorSql },
            rootCause: `主表与同构参照表「${ref.sourceFile}」在 ${colsSubset.length} 个业务列上存在 ${cnt} 条完全一致记录，跨分片直接合并或分别统计会导致重复计数。`,
            suggestion: "人工复核分片边界后决定保留主表还是隔离跨表重复记录。",
            externalRef: { source: ref.sourceFile, detail: `${ref.alias} (${rel.relationKind})` },
          };
          const verified = await ws.verifyDraft(draft);
          verified.routingGate = "hold_for_human";
          findings.push(verified);
        }
      }
    }

    // X2: Orphan FK records against high-uniqueness reference table
    if (rel.relationKind === "foreign_key_candidate" && rel.joinKeys.length > 0) {
      const topKey = rel.joinKeys[0];
      const refKeyCol = ref.columns.find((c) => c.name === topKey.refColumn);
      if (
        refKeyCol &&
        refKeyCol.uniqueRatio >= 0.95 &&
        topKey.primaryCoverage >= 0.5 &&
        topKey.primaryCoverage < 1.0
      ) {
        const pKeyId = quoteIdent(topKey.primaryColumn);
        const rKeyId = quoteIdent(topKey.refColumn);
        const totalNonEmptyRes = await ws.query(
          `SELECT COUNT(*) AS cnt FROM dataset WHERE ${pKeyId} IS NOT NULL AND TRIM(CAST(${pKeyId} AS TEXT)) <> '' ` +
            `AND LOWER(TRIM(CAST(${pKeyId} AS TEXT))) NOT IN ${SENTINEL_IGNORE_SQL}`,
          1,
        );
        const totalNonEmpty = Number(totalNonEmptyRes.rows[0]?.cnt ?? 0);
        const selectorSql = `
          WITH ref_keys AS (
            SELECT DISTINCT TRIM(CAST(${rKeyId} AS TEXT)) AS k
            FROM ${refId}
            WHERE ${rKeyId} IS NOT NULL AND TRIM(CAST(${rKeyId} AS TEXT)) <> ''
          )
          SELECT d.${pkId}
          FROM dataset d
          LEFT JOIN ref_keys r ON TRIM(CAST(d.${pKeyId} AS TEXT)) = r.k
          WHERE d.${pKeyId} IS NOT NULL AND TRIM(CAST(d.${pKeyId} AS TEXT)) <> ''
            AND LOWER(TRIM(CAST(d.${pKeyId} AS TEXT))) NOT IN ${SENTINEL_IGNORE_SQL}
            AND r.k IS NULL
        `.trim();
        const orphanRes = await ws.query(`SELECT COUNT(*) AS cnt FROM (${selectorSql})`, 1);
        const orphanCount = Number(orphanRes.rows[0]?.cnt ?? 0);
        if (orphanCount > 0 && totalNonEmpty > 0 && orphanCount / totalNonEmpty <= 0.5) {
          const draft: FindingDraft = {
            id: `nonai-xtab-orphan-fk-${ref.alias}-${topKey.primaryColumn}`,
            kind: "constraint_ref",
            tier: "deterministic",
            severity: "medium",
            columns: [topKey.primaryColumn],
            title: `跨表外键断链：列「${topKey.primaryColumn}」在参照表「${ref.sourceFile}」(${ref.alias}.${topKey.refColumn}) 中查无记录`,
            selector: { type: "sql", query: selectorSql },
            rootCause: `参照表「${ref.sourceFile}」的「${topKey.refColumn}」覆盖了主表 ${(topKey.primaryCoverage * 100).toFixed(1)}% 的键值，但仍有 ${orphanCount} 条主表记录找不到对应参照记录（孤儿键比例 ${((orphanCount / totalNonEmpty) * 100).toFixed(1)}%）。`,
            suggestion: "人工核对缺失主档记录是漏同步还是错误编码，确认后再决定隔离或补齐参照表。",
            externalRef: { source: ref.sourceFile, detail: `${topKey.primaryColumn} -> ${ref.alias}.${topKey.refColumn}` },
          };
          const verified = await ws.verifyDraft(draft);
          verified.routingGate = "hold_for_human";
          findings.push(verified);
        }
      }
    }

    // X3: Cross-table binary status contradiction (e.g. blacklist 是否已修复 vs repair record 修复状态)
    if (rel.joinKeys.length > 0) {
      const topKey = rel.joinKeys[0];
      if (topKey.overlapCount >= 3 && Math.max(topKey.primaryCoverage, topKey.refCoverage) >= 0.15) {
        const primaryStatuses = await findBinaryStatusColumns(ws, "dataset", ws.profile.columns);
        const refStatuses = await findBinaryStatusColumns(ws, ref.alias, ref.columns);
        const statusPairs = pairStatusColumns(primaryStatuses, refStatuses);
        if (statusPairs.length > 0) {
          const pair = statusPairs[0];
          const pKeyId = quoteIdent(topKey.primaryColumn);
          const rKeyId = quoteIdent(topKey.refColumn);
          const pStatId = quoteIdent(pair.primaryCol);
          const rStatId = quoteIdent(pair.refCol);
          const truthySql = TRUTHY_STATUS_TOKENS.map(sqlLit).join(", ");
          const falsySql = FALSY_STATUS_TOKENS.map(sqlLit).join(", ");
          const includeMissing = topKey.primaryCoverage >= 0.7;

          const baseCte = `
            WITH ref_status AS (
              SELECT
                TRIM(CAST(${rKeyId} AS TEXT)) AS k,
                MAX(CASE WHEN LOWER(TRIM(CAST(${rStatId} AS TEXT))) IN (${truthySql}) THEN 1 ELSE 0 END) AS has_y,
                MAX(CASE WHEN LOWER(TRIM(CAST(${rStatId} AS TEXT))) IN (${falsySql}) THEN 1 ELSE 0 END) AS has_n
              FROM ${refId}
              WHERE ${rKeyId} IS NOT NULL AND TRIM(CAST(${rKeyId} AS TEXT)) <> ''
              GROUP BY TRIM(CAST(${rKeyId} AS TEXT))
            )
          `;
          const statsSql = `
            ${baseCte}
            SELECT
              SUM(CASE WHEN LOWER(TRIM(CAST(d.${pStatId} AS TEXT))) IN (${falsySql}) AND r.k IS NOT NULL AND r.has_y = 1 AND r.has_n = 0 THEN 1 ELSE 0 END) AS c_0_y,
              SUM(CASE WHEN LOWER(TRIM(CAST(d.${pStatId} AS TEXT))) IN (${truthySql}) AND r.k IS NOT NULL AND r.has_n = 1 AND r.has_y = 0 THEN 1 ELSE 0 END) AS c_1_n,
              ${includeMissing ? `SUM(CASE WHEN LOWER(TRIM(CAST(d.${pStatId} AS TEXT))) IN (${truthySql}) AND r.k IS NULL THEN 1 ELSE 0 END)` : "0"} AS c_1_miss
            FROM dataset d
            LEFT JOIN ref_status r ON TRIM(CAST(d.${pKeyId} AS TEXT)) = r.k
            WHERE d.${pKeyId} IS NOT NULL AND TRIM(CAST(d.${pKeyId} AS TEXT)) <> ''
              AND LOWER(TRIM(CAST(d.${pKeyId} AS TEXT))) NOT IN ${SENTINEL_IGNORE_SQL}
          `.trim();
          const statsRes = await ws.query(statsSql, 1);
          const row = statsRes.rows[0] ?? {};
          const c0y = Number(row.c_0_y ?? 0);
          const c1n = Number(row.c_1_n ?? 0);
          const c1miss = Number(row.c_1_miss ?? 0);
          const totalConflicts = c0y + c1n + c1miss;

          if (totalConflicts > 0) {
            const conds = [
              `(LOWER(TRIM(CAST(d.${pStatId} AS TEXT))) IN (${falsySql}) AND r.k IS NOT NULL AND r.has_y = 1 AND r.has_n = 0)`,
              `(LOWER(TRIM(CAST(d.${pStatId} AS TEXT))) IN (${truthySql}) AND r.k IS NOT NULL AND r.has_n = 1 AND r.has_y = 0)`,
            ];
            if (includeMissing) {
              conds.push(`(LOWER(TRIM(CAST(d.${pStatId} AS TEXT))) IN (${truthySql}) AND r.k IS NULL)`);
            }
            const selectorSql = `
              ${baseCte}
              SELECT DISTINCT d.${pkId}
              FROM dataset d
              LEFT JOIN ref_status r ON TRIM(CAST(d.${pKeyId} AS TEXT)) = r.k
              WHERE d.${pKeyId} IS NOT NULL AND TRIM(CAST(d.${pKeyId} AS TEXT)) <> ''
                AND LOWER(TRIM(CAST(d.${pKeyId} AS TEXT))) NOT IN ${SENTINEL_IGNORE_SQL}
                AND (${conds.join(" OR ")})
            `.trim();
            const parts: string[] = [];
            if (c0y > 0) parts.push(`主表否/参照表是 ${c0y} 条`);
            if (c1n > 0) parts.push(`主表是/参照表否 ${c1n} 条`);
            if (c1miss > 0) parts.push(`主表是/参照表无记录 ${c1miss} 条`);

            const draft: FindingDraft = {
              id: `nonai-xtab-status-conflict-${ref.alias}`,
              kind: "constraint_ref",
              tier: "deterministic",
              severity: "high",
              columns: [topKey.primaryColumn, pair.primaryCol],
              title: `跨表状态打架：主表「${pair.primaryCol}」与参照表「${ref.sourceFile}」(${ref.alias}.${pair.refCol}) 按「${topKey.primaryColumn}」关联存在 ${totalConflicts} 行双向冲突`,
              selector: { type: "sql", query: selectorSql },
              rootCause: `按关联键「${topKey.primaryColumn} ↔ ${topKey.refColumn}」对账发现状态互相矛盾：${parts.join("，")}。直接采信单表状态会导致错判实体合规/修复状态。`,
              suggestion: "严禁自动猜值覆盖；人工复核权威业务台账或隔离冲突记录待核。",
              externalRef: {
                source: ref.sourceFile,
                detail: `${topKey.primaryColumn}=${ref.alias}.${topKey.refColumn}; ${pair.primaryCol} vs ${pair.refCol}`,
              },
            };
            const verified = await ws.verifyDraft(draft);
            verified.routingGate = "hold_for_human";
            findings.push(verified);
          }
        }
      }
    }
  }

  return findings;
}
