import { quoteIdent } from "../csv-loader.js";
import type {
  DiagnosticPlugin,
  DiagnosticStrategy,
  FindingDraft,
  StrategyContext,
  StrategyResult,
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
    if (totalCnt >= 10 && topCnt > 0 && topCnt / totalCnt >= 0.85) {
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
  for (const col of profile.columns) {
    if (col.inferredType !== "text" || profile.rowCount === 0) continue;
    const colId = quoteIdent(col.name);
    const whereSql = `TRIM(${colId}) LIKE '暂无%' OR LOWER(TRIM(${colId})) IN (${sentinelSqlList})`;
    const cntRes = await ws.query(`SELECT COUNT(*) AS cnt FROM dataset WHERE (${whereSql})`, 1);
    const cnt = Number(cntRes.rows[0]?.cnt ?? 0);
    if (cnt >= 10 && cnt / profile.rowCount >= 0.05) {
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
  for (const col of profile.columns) {
    if (profile.rowCount < 10) continue;
    const colId = quoteIdent(col.name);
    const intBucket = col.patternSketch.find((b) => b.pattern === "<int>");
    const floatBucket = col.patternSketch.find((b) => b.pattern === "<float>");

    if (col.inferredType === "float" && intBucket && floatBucket) {
      // Distinguish ".0" integer-floatification drift from genuine decimal columns polluted by "0" placeholders
      const dotZeroWhere = `${colId} IS NOT NULL AND (TRIM(${colId}) GLOB '*[0-9].0' OR TRIM(${colId}) GLOB '*[0-9].00')`;
      const dotZeroCnt = Number(
        (await ws.query(`SELECT COUNT(*) AS cnt FROM dataset WHERE (${dotZeroWhere})`, 1)).rows[0]
          ?.cnt ?? 0,
      );
      if (dotZeroCnt > 0 && intBucket.ratio >= 0.5) {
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
        const zeroEntry = col.topValues.find((v) => v.value === "0");
        if (zeroEntry && zeroEntry.count >= 10 && zeroEntry.count / profile.rowCount >= 0.1 && floatBucket.ratio >= 0.1) {
          const zeroWhere = `TRIM(${colId}) = '0'`;
          const sliceNote = await findSliceConcentration(ws, zeroWhere, [col.name]);
          const draft: FindingDraft = {
            id: `nonai-zero-sentinel-${col.name}`,
            kind: "field_pollution",
            tier: "deterministic",
            severity: "medium",
            columns: [col.name],
            title: `连续数值/坐标列「${col.name}」大量填充字面量 '0' 作为缺失占位`,
            selector: { type: "sql", query: `SELECT ${pkId} FROM dataset WHERE ${zeroWhere}` },
            rootCause: `真实小数列中出现 ${zeroEntry.count} 行字面量 '0'，疑似多源合并时将缺失值填零。${sliceNote ? `切片归因：${sliceNote}。` : ""}`,
            suggestion: "确认 '0' 是否代表缺失，在数值聚合或地图展示前转为 NULL。",
          };
          findings.push(await ws.verifyDraft(draft));
        }
      }
    } else if (col.inferredType === "text" && intBucket && intBucket.ratio >= 0.2) {
      const unitBucket = col.patternSketch.find(
        (b) => b.pattern !== "<int>" && b.pattern !== "<float>" && /\\d\+<cjk>/.test(b.pattern) && b.ratio >= 0.03,
      );
      if (unitBucket) {
        const whereSql = `${colId} IS NOT NULL AND TRIM(${colId}) <> '' AND TRIM(${colId}) GLOB '*[0-9]*' AND TRIM(${colId}) GLOB '*[^0-9a-zA-Z_+-]*'`;
        const check = await ws.query(`SELECT COUNT(*) AS cnt FROM dataset WHERE (${whereSql})`, 1);
        if (Number(check.rows[0]?.cnt ?? 0) > 0) {
          const draft: FindingDraft = {
            id: `nonai-unit-mix-${col.name}`,
            kind: "format_type",
            tier: "deterministic",
            severity: "medium",
            columns: [col.name],
            title: `列「${col.name}」同时混用纯数字与带中文单位/后缀格式（如「${intBucket.examples[0]}」vs「${unitBucket.examples[0]}」）`,
            selector: { type: "sql", query: `SELECT ${pkId} FROM dataset WHERE ${whereSql}` },
            rootCause: "不同采集批次对数值后缀与单位写法不统一，导致无法直接做数值解析或等值聚合。",
            suggestion: "统一剥离单位或拆分为「数值列 + 单位说明」。",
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

export function createNonAiStrategy(plugin?: DiagnosticPlugin): DiagnosticStrategy {
  return {
    id: "non-ai",
    async run(ctx: StrategyContext): Promise<StrategyResult> {
      const started = Date.now();
      const findings = await runDeterministicChecks(ctx.ws, plugin);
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
