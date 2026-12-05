import type { ColumnStats, TableProfile } from "./types.js";

const PII_COL_NAME_RE =
  /(?:姓名|联系人|法定代表人|法人代表|负责人|电话|手机|座机|传真|身份证|证件号|护照|银行卡|银行账号|住址|详细地址|联系地址|邮箱|e-?mail|mobile|phone|tel|id_?card)/i;

const NON_PII_COL_SUFFIX_RE = /(?:数|量|率|类型|类别|状态|方式|标准|时间|日期)$/;
const STRICT_PII_COL_RE = /(?:手机号|电话号|身份证号|证件号|银行卡号|邮箱|email)/i;

const MOBILE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
const ID_CARD_RE =
  /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PARTIAL_MASK_VALUE_RE = /^[A-Za-z0-9\u4e00-\u9fff]{1,4}\*{2,}[A-Za-z0-9\u4e00-\u9fff]{0,4}$/;

function isStrongPiiValue(val: string): boolean {
  const s = val.trim();
  if (!s) return false;
  MOBILE_RE.lastIndex = 0;
  ID_CARD_RE.lastIndex = 0;
  EMAIL_RE.lastIndex = 0;
  return (
    MOBILE_RE.test(s) ||
    ID_CARD_RE.test(s) ||
    EMAIL_RE.test(s) ||
    PARTIAL_MASK_VALUE_RE.test(s)
  );
}

/**
 * Scrub inline mobile numbers, 18-digit ID card numbers, and emails from arbitrary text.
 */
export function scrubInlinePii(text: string): string {
  return text
    .replace(ID_CARD_RE, "<ID_CARD>")
    .replace(MOBILE_RE, "<PHONE>")
    .replace(EMAIL_RE, "<EMAIL>");
}

/**
 * Identify columns likely containing PII or masked sensitive identifiers from schema and samples.
 */
export function detectSensitiveColumns(
  profile: TableProfile,
  extraRows: Record<string, unknown>[] = [],
): Set<string> {
  const sensitive = new Set<string>();
  const rows = [...profile.sampleRows, ...extraRows];

  for (const col of profile.columns) {
    if (col.name === profile.primaryKey) continue;

    const nameMatches =
      STRICT_PII_COL_RE.test(col.name) ||
      (PII_COL_NAME_RE.test(col.name) && !NON_PII_COL_SUFFIX_RE.test(col.name));
    if (nameMatches) {
      sensitive.add(col.name);
      continue;
    }

    const candidates: string[] = [];
    for (const tv of col.topValues) candidates.push(tv.value);
    for (const pb of col.patternSketch) candidates.push(...pb.examples);
    for (const row of rows) {
      const v = row[col.name];
      if (typeof v === "string" && v.trim() !== "") {
        candidates.push(v);
      }
    }

    if (candidates.some(isStrongPiiValue)) {
      sensitive.add(col.name);
    }
  }

  return sensitive;
}

/**
 * Redact sensitive columns and inline PII tokens from row objects before sending to an LLM.
 */
export function redactRows(
  rows: Record<string, unknown>[],
  sensitiveCols: Set<string>,
): Record<string, unknown>[] {
  return rows.map((row) => {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(row)) {
      if (val === null || val === undefined || val === "") {
        out[key] = val;
        continue;
      }
      if (sensitiveCols.has(key)) {
        out[key] = "[REDACTED]";
        continue;
      }
      out[key] = typeof val === "string" ? scrubInlinePii(val) : val;
    }
    return out;
  });
}

/**
 * Produce a redacted column summary and sample rows safe to include in LLM prompts.
 */
export function redactProfileForPrompt(profile: TableProfile): {
  sensitiveColumns: string[];
  columns: {
    name: string;
    type: ColumnStats["inferredType"];
    nulls: number;
    empties: number;
    distinct: number;
    redacted: boolean;
    topValues: { value: string; count: number }[];
    patterns: { pattern: string; count: number; ratio: number; examples: string[] }[];
  }[];
  sampleRows: Record<string, unknown>[];
} {
  const sensitiveCols = detectSensitiveColumns(profile);
  const columns = profile.columns.map((c) => {
    const isSensitive = sensitiveCols.has(c.name);
    return {
      name: c.name,
      type: c.inferredType,
      nulls: c.nullCount,
      empties: c.emptyCount,
      distinct: c.distinctCount,
      redacted: isSensitive,
      topValues: isSensitive
        ? []
        : c.topValues.slice(0, 6).map((tv) => ({
            value: scrubInlinePii(tv.value),
            count: tv.count,
          })),
      patterns: c.patternSketch.slice(0, 5).map((pb) => ({
        pattern: pb.pattern,
        count: pb.count,
        ratio: pb.ratio,
        examples: isSensitive ? [] : pb.examples.map(scrubInlinePii),
      })),
    };
  });

  return {
    sensitiveColumns: [...sensitiveCols],
    columns,
    sampleRows: redactRows(profile.sampleRows, sensitiveCols),
  };
}

/**
 * Check whether an agent SQL query explicitly projects a sensitive column outside aggregate/null-check wrappers.
 */
export function findProjectedSensitiveColumns(
  sql: string,
  sensitiveCols: Set<string>,
): string[] {
  if (sensitiveCols.size === 0) return [];
  const stripped = sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:''|[^'])*'/g, "''");

  const hits = new Set<string>();
  const selectMatches = stripped.matchAll(/\bSELECT\s+([\s\S]*?)\bFROM\b/gi);
  for (const match of selectMatches) {
    let projection = match[1].trim();
    if (projection === "*" || /^dataset\.\*$/i.test(projection)) {
      continue;
    }

    // Strip safe aggregate / null-check wrappers before scanning column identifiers
    projection = projection
      .replace(/\bCOUNT\s*\([^)]*\)/gi, " ")
      .replace(/\bLENGTH\s*\([^)]*\)/gi, " ")
      .replace(/\bCASE\s+WHEN[\s\S]*?END\b/gi, (block) =>
        /\bIS\s+(?:NOT\s+)?NULL\b/i.test(block) && !/\bTHEN\s+[^0-9'\s]/i.test(block)
          ? " "
          : block,
      );

    for (const col of sensitiveCols) {
      const escaped = col.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const quoted = `"${col.replaceAll('"', '""')}"`;
      if (
        projection.includes(quoted) ||
        new RegExp(`(?:^|[^\\w\u4e00-\u9fff])${escaped}(?:$|[^\\w\u4e00-\u9fff])`).test(projection)
      ) {
        hits.add(col);
      }
    }
  }
  return [...hits];
}
