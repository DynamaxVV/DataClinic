import { quoteIdent } from "../csv-loader.js";
import { runDeterministicProbes, type RunProbesOptions } from "../inspect/probes.js";
import type {
  DiagnosticPlugin,
  DiagnosticStrategy,
  FindingDraft,
  VerifiedFinding,
  Workspace,
} from "../types.js";

const SENTINEL_VALUES = [
  "暂无",
  "暂无信息",
  "暂无收费标准",
  "暂无配建类型",
  "暂无数据",
  "未知",
  "不详",
  "佚名",
  "null",
  "none",
  "nil",
  "n/a",
  "na",
  "--",
];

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

export async function runDeterministicChecks(
  ws: Workspace,
  plugin?: DiagnosticPlugin,
): Promise<VerifiedFinding[]> {
  const findings: VerifiedFinding[] = [];
  const { profile } = ws;
  const pk = profile.primaryKey;
  const pkId = quoteIdent(pk);

  // 1. Malformed CSV rows isolated into _malformed_rows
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

  // 2. Empty or Unnamed redundant columns
  const emptyOrUnnamed = profile.columns.filter(
    (c) => c.inferredType === "empty" || /^Unnamed_\d+$/i.test(c.name),
  );
  if (emptyOrUnnamed.length > 0 && profile.rowCount > 0) {
    const draft: FindingDraft = {
      id: "nonai-empty-or-unnamed-cols",
      kind: "schema_slice",
      tier: "deterministic",
      severity: "medium",
      columns: emptyOrUnnamed.map((c) => c.name),
      title: `存在全空或未命名冗余列 (${emptyOrUnnamed.map((c) => c.name).join(", ")})`,
      selector: { type: "sql", query: `SELECT ${pkId} FROM dataset` },
      rootCause: "导出时末尾多出空逗号或表头缺失，导致结构存在无信息量冗余列。",
      suggestion: "上游导出对齐表头与数据字典时裁剪冗余空列。",
    };
    findings.push(await ws.verifyDraft(draft));
  }

  // 3. Primary-key / identifier semantic columns with duplicate values
  for (const col of profile.columns) {
    if (col.name === pk || profile.rowCount === 0) continue;
    const looksLikeUniqueId =
      /(?:主键|primary_?key|^id$|^tid$)/i.test(col.name) ||
      (/(?:编号|_id)$/i.test(col.name) && col.uniqueRatio >= 0.85);
    if (!looksLikeUniqueId) continue;

    const colId = quoteIdent(col.name);
    const dupCheck = await ws.query(
      `SELECT COUNT(*) AS dup_rows FROM dataset WHERE ${colId} IS NULL OR TRIM(${colId}) = '' OR ${colId} IN (SELECT ${colId} FROM dataset WHERE ${colId} IS NOT NULL AND TRIM(${colId}) <> '' GROUP BY ${colId} HAVING COUNT(*) > 1)`,
      1,
    );
    const dupRows = Number(dupCheck.rows[0]?.dup_rows ?? 0);
    if (dupRows > 0) {
      const draft: FindingDraft = {
        id: `nonai-dup-pk-${col.name}`,
        kind: "schema_slice",
        tier: "deterministic",
        severity: "high",
        columns: [col.name],
        title: `标识列「${col.name}」存在重复或空缺值，无法作为唯一主键`,
        selector: {
          type: "sql",
          query: `SELECT ${pkId} FROM dataset WHERE ${colId} IS NULL OR TRIM(${colId}) = '' OR ${colId} IN (SELECT ${colId} FROM dataset WHERE ${colId} IS NOT NULL AND TRIM(${colId}) <> '' GROUP BY ${colId} HAVING COUNT(*) > 1)`,
        },
        rootCause: `列「${col.name}」出现重复值（最高频: ${col.topValues[0]?.value ?? ""} × ${col.topValues[0]?.count ?? 0}）或空缺，多源拼接时未重新分配唯一键。`,
        suggestion: "切勿以该列做幂等更新键，需先按业务主键或源批次重排唯一标识。",
      };
      findings.push(await ws.verifyDraft(draft));
    }
  }

  // 4. Sentinel / pseudo-null value clustering
  const sentinelSqlList = SENTINEL_VALUES.map((s) => `'${s}'`).join(", ");
  const minSentinelCnt = profile.rowCount < 50 ? 2 : 10;
  const minSentinelRatio = profile.rowCount < 50 ? 0.1 : 0.05;
  for (const col of profile.columns) {
    if (col.inferredType !== "text" || profile.rowCount === 0) continue;
    const colId = quoteIdent(col.name);
    const whereSql = `TRIM(${colId}) LIKE '暂无%' OR LOWER(TRIM(${colId})) IN (${sentinelSqlList})`;
    const cntRes = await ws.query(`SELECT COUNT(*) AS cnt FROM dataset WHERE (${whereSql})`, 1);
    const cnt = Number(cntRes.rows[0]?.cnt ?? 0);
    if (cnt >= minSentinelCnt && cnt / profile.rowCount >= minSentinelRatio) {
      const draft: FindingDraft = {
        id: `nonai-sentinel-${col.name}`,
        kind: "field_pollution",
        tier: "deterministic",
        severity: cnt / profile.rowCount >= 0.5 ? "medium" : "low",
        columns: [col.name],
        title: `列「${col.name}」存在伪空值占位文本（如「暂无*」「未知」）`,
        selector: { type: "sql", query: `SELECT ${pkId} FROM dataset WHERE (${whereSql})` },
        rootCause: "缺失字段被填充为中文或文本占位符，掩盖了真实缺失率并干扰下游枚举统计。",
        suggestion: "在清洗阶段将此类占位词统一还原为规范 NULL 后再统计完整度。",
      };
      findings.push(await ws.verifyDraft(draft));
    }
  }

  // 5. Type / unit format drift within the same column
  const minZeroCnt = profile.rowCount < 50 ? 2 : 10;
  for (const col of profile.columns) {
    if (profile.rowCount < 3) continue;
    const colId = quoteIdent(col.name);
    const intBucket = col.patternSketch.find((b) => b.pattern === "<int>");
    const floatBucket = col.patternSketch.find((b) => b.pattern === "<float>");

    if (col.inferredType === "float" && intBucket && floatBucket) {
      // Distinguish ".0" integer-floatification drift from genuine decimal columns polluted by "0" placeholders
      const dotZeroWhere = `${colId} IS NOT NULL AND (TRIM(${colId}) GLOB '*[0-9].0' OR TRIM(${colId}) GLOB '*[0-9].00')`;
      const realFractionWhere = `${colId} IS NOT NULL AND TRIM(${colId}) GLOB '*[0-9].*[1-9]*' AND TRIM(${colId}) NOT GLOB '*[^0-9.+-]*' AND TRIM(${colId}) NOT GLOB '*.*.*'`;
      const [dotZeroCnt, realFractionCnt] = await Promise.all([
        ws.query(`SELECT COUNT(*) AS cnt FROM dataset WHERE (${dotZeroWhere})`, 1)
          .then((r) => Number(r.rows[0]?.cnt ?? 0)),
        ws.query(`SELECT COUNT(*) AS cnt FROM dataset WHERE (${realFractionWhere})`, 1)
          .then((r) => Number(r.rows[0]?.cnt ?? 0)),
      ]);
      if (realFractionCnt === 0 && dotZeroCnt > 0 && intBucket.ratio >= 0.5) {
        const sliceNote = await findSliceConcentration(ws, dotZeroWhere, [col.name]);
        const draft: FindingDraft = {
          id: `nonai-float-drift-${col.name}`,
          kind: "format_type",
          tier: "deterministic",
          severity: "medium",
          columns: [col.name],
          title: `整型主导列「${col.name}」混入带 .0 的浮点格式字符串`,
          selector: { type: "sql", query: `SELECT ${pkId} FROM dataset WHERE ${dotZeroWhere}` },
          rootCause: `同一列混用整数与 .0 浮点串（如 Excel/Pandas 隐式浮点化）。${sliceNote ? `切片归因：${sliceNote}。` : ""}`,
          suggestion: "核验小数部分是否全为 .0 并统一还原为整型。",
        };
        findings.push(await ws.verifyDraft(draft));
      } else {
        const zeroWhere = `TRIM(${colId}) IN ('0', '0.0', '0.00')`;
        const zeroCnt = Number(
          (await ws.query(`SELECT COUNT(*) AS cnt FROM dataset WHERE (${zeroWhere})`, 1)).rows[0]
            ?.cnt ?? 0,
        );
        if (zeroCnt >= minZeroCnt && zeroCnt / profile.rowCount >= 0.1 && (realFractionCnt > 0 || floatBucket.ratio >= 0.1)) {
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
          findings.push(await ws.verifyDraft(draft));
        }
      }
    } else if (col.inferredType === "text" && (intBucket || floatBucket)) {
      const numericRatio = (intBucket?.ratio ?? 0) + (floatBucket?.ratio ?? 0);
      const unitBucket = col.patternSketch.find(
        (b) =>
          b.pattern !== "<int>" &&
          b.pattern !== "<float>" &&
          /\\d\+(?:\.\\d\+)?(?:<cjk>|%)/.test(b.pattern) &&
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
          findings.push(await ws.verifyDraft(draft));
        }
      }
    }
  }

  // 6. Exposed CDC / internal database sync technical columns
  const cdcCols = profile.columns.filter((c) =>
    /(?:^cdc_|^sync_|^etl_|^binlog_|^_?op_type$|^is_deleted$|^del_flag$|^row_scn$|数据同步时间|源表数据同步|更新前数据|更新后数据|插入.*更新.*删除|自增序列号)/i.test(
      c.name,
    ),
  );
  if (cdcCols.length > 0 && profile.rowCount > 0) {
    const draft: FindingDraft = {
      id: "nonai-exposed-cdc-cols",
      kind: "schema_slice",
      tier: "deterministic",
      severity: "medium",
      columns: cdcCols.map((c) => c.name),
      title: `表结构裸露 ${cdcCols.length} 列底层数据同步/CDC 技术字段 (${cdcCols.map((c) => c.name).slice(0, 4).join(", ")})`,
      selector: { type: "sql", query: `SELECT ${pkId} FROM dataset` },
      rootCause: "上游数据库增量同步（CDC/CDS）日志字段未在出库视图层剥离，直接混入对外业务表头。",
      suggestion: "在输出干净视图前剔除 CDC/同步状态技术列，避免下游模型误读。",
    };
    findings.push(await ws.verifyDraft(draft));
  }

  // 7. Same-row start/end time inversion
  const dateCols = profile.columns.filter((c) =>
    c.patternSketch.some((b) => /^\\d\+-\\d\+-\\d\+/.test(b.pattern)),
  );
  const timePairRules: [RegExp, RegExp][] = [
    [/(?:开始|起始|start|begin)/i, /(?:结束|终止|截止|完成|end|finish|close)/i],
    [/(?:创建|立案|受理|签发|发出|开标)/i, /(?:送达|办结|结案|到期)/i],
    [/起$/, /止$/],
  ];
  const checkedPairs = new Set<string>();
  for (const [startRe, endRe] of timePairRules) {
    const startCol = dateCols.find((c) => startRe.test(c.name));
    const endCol = dateCols.find((c) => c.name !== startCol?.name && endRe.test(c.name));
    if (!startCol || !endCol) continue;
    const pairKey = `${startCol.name}::${endCol.name}`;
    if (checkedPairs.has(pairKey)) continue;
    checkedPairs.add(pairKey);

    const sId = quoteIdent(startCol.name);
    const eId = quoteIdent(endCol.name);
    const whereSql =
      `TRIM(${sId}) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*' ` +
      `AND TRIM(${eId}) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*' ` +
      `AND substr(TRIM(${sId}), 1, 10) > substr(TRIM(${eId}), 1, 10)`;
    const cnt = Number(
      (await ws.query(`SELECT COUNT(*) AS cnt FROM dataset WHERE (${whereSql})`, 1)).rows[0]?.cnt ?? 0,
    );
    if (cnt > 0) {
      const draft: FindingDraft = {
        id: `nonai-time-inversion-${startCol.name}`,
        kind: "entity_topology",
        tier: "deterministic",
        severity: "high",
        columns: [startCol.name, endCol.name],
        title: `同记录时间逻辑倒挂：「${startCol.name}」晚于「${endCol.name}」`,
        selector: { type: "sql", query: `SELECT ${pkId} FROM dataset WHERE (${whereSql})` },
        rootCause: `存在 ${cnt} 条记录起始/触发时间晚于结束/送达时间，违背业务时序约束。`,
        suggestion: "核查源系统时间戳字段映射或批量导入时起止列是否错位，隔离异常记录。",
      };
      findings.push(await ws.verifyDraft(draft));
    }
  }

  // 8. Share / percentage column sum deviation from 100% (small/medium statistical tables)
  if (profile.rowCount >= 2 && profile.rowCount <= 500) {
    const shareCols = profile.columns.filter(
      (c) =>
        /(?:占比|比重|比例|百分比|构成|share|pct)/i.test(c.name) &&
        !/(?:环比|同比|增长|增速|变化)/i.test(c.name) &&
        c.inferredType !== "empty",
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
            .map((v) => `'${String(v).replaceAll("'", "''")}'`);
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
          findings.push(await ws.verifyDraft(draft));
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
          cnt >= 2 &&
          (isUnitScale ? Math.abs(total - 1) > 0.05 : Math.abs(total - 100) > 5);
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
          findings.push(await ws.verifyDraft(draft));
        }
      }
    }
  }

  // 6. Plugin deterministic checks
  if (plugin?.runChecks) {
    const drafts = await plugin.runChecks(ws);
    for (const draft of drafts) {
      const verified = await ws.verifyDraft(draft);
      verified.sourceRoles = [`plugin:${plugin.name}`];
      findings.push(verified);
    }
  }

  for (const f of findings) {
    if (!f.sourceRoles) f.sourceRoles = ["non-ai"];
  }
  return findings;
}

export function createNonAiStrategy(plugin?: DiagnosticPlugin, options?: RunProbesOptions): DiagnosticStrategy {
  return {id: "non-ai", async run(ctx) {
    const started = Date.now();
    const result = await runDeterministicProbes(ctx.ws, {...options, plugin});
    return {...result, metrics: {llmCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, wallTimeMs: Date.now() - started, toolCalls: 0}};
  }};
}
