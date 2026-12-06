import {
  PLATFORM_HANDLE_VALUE_RE,
  columnKind,
  freeTextColumn,
  isNonPiiColumn,
  isPrivacySentinel,
  nonPiiSuffix,
  validBankCard,
  valueRules,
} from "./privacy/index.js";
import type { ColumnStats, TableProfile } from "./types.js";

const NON_PII_COL_SUFFIX_RE = /(?:数|量|率|类型|类别|状态|方式|标准|时间|日期)$/;
const PARTIAL_MASK_VALUE_RE = /^[A-Za-z0-9\u4e00-\u9fff]{1,4}\*{2,}[A-Za-z0-9\u4e00-\u9fff]{0,4}$/;

/**
 * Scrub inline PII spans (mobile/landline phone, Mod-11 ID card, Luhn bank card, email)
 * using the unified `src/privacy/` value-rules detector with optional column context.
 */
export function scrubInlinePii(text: string, column = ""): string {
  const spans = valueRules(text, column);
  if (spans.length === 0) return text;
  let out = text;
  for (let i = spans.length - 1; i >= 0; i -= 1) {
    const s = spans[i];
    out = out.slice(0, s.start) + `<${s.kind}>` + out.slice(s.end);
  }
  return out;
}

/**
 * Identify columns likely containing PII or masked sensitive identifiers from schema and samples
 * using the unified `src/privacy/` columnKind + valueRules detectors.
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
      Boolean(columnKind(col.name)) ||
      (/(?:传真|fax)/i.test(col.name) && !NON_PII_COL_SUFFIX_RE.test(col.name));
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
      } else if (typeof v === "number" && Number.isFinite(v)) {
        candidates.push(String(v));
      }
    }

    const colIsNonPii = isNonPiiColumn(col.name);
    const colIsFreeText = freeTextColumn.test(col.name);
    if (
      !colIsFreeText &&
      candidates.some(
        (v) =>
          valueRules(v, col.name).length > 0 ||
          (!colIsNonPii && PARTIAL_MASK_VALUE_RE.test(v.trim())),
      )
    ) {
      sensitive.add(col.name);
      continue;
    }

    if (
      !colIsFreeText &&
      !colIsNonPii &&
      !nonPiiSuffix.test(col.name) &&
      (profile.rowCount < 20 || col.distinctCount > 5)
    ) {
      const uniqueClean = [...new Set(candidates.map((v) => v.trim()).filter((v) => v && !isPrivacySentinel(v)))].slice(0, 24);
      if (uniqueClean.length >= 3) {
        const handleHits = uniqueClean.filter((v) => PLATFORM_HANDLE_VALUE_RE.test(v)).length;
        const cardHits = uniqueClean.filter((v) => validBankCard(v)).length;
        if (
          (handleHits >= 3 && handleHits / uniqueClean.length >= 0.6) ||
          (cardHits >= 3 && cardHits / uniqueClean.length >= 0.6)
        ) {
          sensitive.add(col.name);
        }
      }
    }
  }

  return sensitive;
}

/**
 * Safely truncate text for LLM prompts without splitting surrogate pairs.
 */
export function truncatePromptText(text: string, maxChars: number): string {
  if (maxChars <= 0 || text.length <= maxChars) return text;
  let cut = maxChars;
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    cut -= 1;
  }
  const omitted = text.length - cut;
  return `${text.slice(0, cut)}…[+${omitted}c]`;
}

export interface CompactRowsOptions {
  maxCellChars?: number;
  maxTotalChars?: number;
  omitEmptyWhenWide?: boolean;
  wideThreshold?: number;
}

/**
 * Compact already-redacted rows for LLM prompts and tool outputs so wide tables or multi-KB text
 * cells cannot overflow model context windows. Always call AFTER `redactRows`.
 */
export function compactRowsForPrompt(
  rows: Record<string, unknown>[],
  options: CompactRowsOptions = {},
): {
  rows: Record<string, unknown>[];
  truncatedByBudget: boolean;
  omittedEmptyFields: boolean;
} {
  const maxCellChars = options.maxCellChars ?? 120;
  const maxTotalChars = options.maxTotalChars ?? 4_500;
  const wideThreshold = options.wideThreshold ?? 25;
  const omitEmptyWhenWide = options.omitEmptyWhenWide ?? true;

  const out: Record<string, unknown>[] = [];
  let usedChars = 2; // "[]"
  let truncatedByBudget = false;
  let omittedEmptyFields = false;

  for (const row of rows) {
    const entries = Object.entries(row);
    const isWide = omitEmptyWhenWide && entries.length >= wideThreshold;
    const compact: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      if (isWide && (v === "" || v === null || v === undefined)) {
        omittedEmptyFields = true;
        continue;
      }
      compact[k] = typeof v === "string" ? truncatePromptText(v, maxCellChars) : v;
    }

    let serialized = JSON.stringify(compact);
    // If even the very first row alone exceeds maxTotalChars (e.g. 100+ dense columns),
    // progressively shrink its cells and trim trailing fields so the first row still fits.
    if (out.length === 0 && serialized.length + 2 > maxTotalChars) {
      const tighter: Record<string, unknown> = {};
      let rowBudget = Math.max(256, maxTotalChars - 64);
      let cur = 2;
      for (const [k, v] of Object.entries(compact)) {
        const val = typeof v === "string" ? truncatePromptText(v, Math.min(40, maxCellChars)) : v;
        const piece = `${JSON.stringify(k)}:${JSON.stringify(val)},`;
        if (cur + piece.length > rowBudget) {
          truncatedByBudget = true;
          break;
        }
        tighter[k] = val;
        cur += piece.length;
      }
      out.push(tighter);
      usedChars += JSON.stringify(tighter).length;
      if (rows.length > 1) truncatedByBudget = true;
      break;
    }

    if (usedChars + serialized.length + 1 > maxTotalChars) {
      truncatedByBudget = true;
      break;
    }
    out.push(compact);
    usedChars += serialized.length + 1;
  }

  return { rows: out, truncatedByBudget, omittedEmptyFields };
}

/**
 * Redact sensitive columns (ASCII case-insensitively, matching SQLite identifier rules)
 * and inline PII tokens from row objects before sending to an LLM.
 */
export function redactRows(
  rows: Record<string, unknown>[],
  sensitiveCols: Set<string>,
): Record<string, unknown>[] {
  const sensitiveLower = new Set([...sensitiveCols].map((c) => c.toLowerCase()));
  return rows.map((row) => {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(row)) {
      if (val === null || val === undefined || val === "") {
        out[key] = val;
        continue;
      }
      if (sensitiveCols.has(key) || sensitiveLower.has(key.toLowerCase())) {
        out[key] = "[REDACTED]";
        continue;
      }
      if (typeof val === "string") {
        out[key] = scrubInlinePii(val, key);
      } else if (typeof val === "number" && Number.isFinite(val)) {
        const str = String(val);
        out[key] = valueRules(str, key).length > 0 ? scrubInlinePii(str, key) : val;
      } else {
        out[key] = val;
      }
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
            value: scrubInlinePii(tv.value, c.name),
            count: tv.count,
          })),
      patterns: c.patternSketch.slice(0, 5).map((pb) => ({
        pattern: pb.pattern,
        count: pb.count,
        ratio: pb.ratio,
        examples: isSensitive ? [] : pb.examples.map((ex) => scrubInlinePii(ex, c.name)),
      })),
    };
  });

  return {
    sensitiveColumns: [...sensitiveCols],
    columns,
    sampleRows: redactRows(profile.sampleRows, sensitiveCols),
  };
}

const SIMPLE_IDENT_PART =
  `(?:"(?:""|[^"])+"|` + "`(?:``|[^`])+`" + `|\\[[^\\]]+\\]|[A-Za-z_\\u4e00-\\u9fff][\\w\\u4e00-\\u9fff]*)`;
const SIMPLE_COL_REF_RE = new RegExp(`^${SIMPLE_IDENT_PART}(?:\\.${SIMPLE_IDENT_PART})?$`);
const UNSAFE_AGG_INNER_RE =
  /\b(?:SELECT|CASE|WHEN|THEN|ELSE|PRINTF|UNICODE|SUBSTR|SUBSTRING|HEX|CHAR|INSTR|REPLACE|LOWER|UPPER|QUOTE|ABS|LENGTH|COUNT|CAST|LIKE|GLOB|IIF|TYPEOF|ZEROBLOB|GROUP_CONCAT)\b/i;

function isSafeAggregateInner(fnName: string, rawInner: string): boolean {
  let expr = rawInner.trim();
  if (!expr) return false;

  const isCount = fnName.toUpperCase() === "COUNT";
  if (isCount) {
    if (expr === "*" || /^\d+$/.test(expr)) return true;
    expr = expr.replace(/^DISTINCT\s+/i, "").trim();
  }
  if (SIMPLE_COL_REF_RE.test(expr)) return true;
  if (UNSAFE_AGG_INNER_RE.test(expr)) return false;

  // Allow at most 2 layers of harmless whitespace/null wrappers (TRIM, NULLIF(..., ''), COALESCE(..., ''))
  for (let layer = 0; layer < 2; layer += 1) {
    const trimMatch = /^TRIM\s*\(([\s\S]*)\)$/i.exec(expr);
    if (trimMatch) {
      expr = trimMatch[1].trim();
      continue;
    }
    const nullifMatch = /^NULLIF\s*\(([\s\S]*),\s*(?:''|' '|NULL)\s*\)$/i.exec(expr);
    if (nullifMatch) {
      expr = nullifMatch[1].trim();
      continue;
    }
    const coalesceMatch = /^COALESCE\s*\(([\s\S]*),\s*(?:''|' '|0)\s*\)$/i.exec(expr);
    if (coalesceMatch) {
      expr = coalesceMatch[1].trim();
      continue;
    }
    break;
  }

  return SIMPLE_COL_REF_RE.test(expr);
}

const SAFE_CASE_LITERAL_RE = /^(?:[+-]?\d+(?:\.\d+)?|''|NULL)$/i;
const CASE_NULLITY_FORBIDDEN_KW = new Set([
  "SELECT",
  "CASE",
  "WHEN",
  "THEN",
  "ELSE",
  "END",
  "IN",
  "BETWEEN",
  "LIKE",
  "GLOB",
  "REGEXP",
  "MATCH",
  "EXISTS",
  "DISTINCT",
  "TRUE",
  "FALSE",
]);

/**
 * Validate that a `CASE WHEN <cond>` predicate is strictly composed of `<colRef> IS [NOT] NULL`
 * atoms joined only by `AND`/`OR` and balanced parentheses — rejecting any comparisons (`=`, `<>`,
 * `!=`, `<`, `>`, `IN`, `BETWEEN`, `LIKE`, `GLOB`), literals (`1 IS NOT NULL`), or function calls.
 */
export function isPureNullityCondition(cond: string): boolean {
  type Tok =
    | { kind: "LPAREN" | "RPAREN" | "AND" | "OR" | "IS" | "NOT" | "NULL" }
    | { kind: "IDENT" };

  const tokens: Tok[] = [];
  let i = 0;
  while (i < cond.length) {
    const ch = cond[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "LPAREN" });
      i += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "RPAREN" });
      i += 1;
      continue;
    }
    const readIdentPart = (): boolean => {
      const c = cond[i];
      if (c === '"' || c === "`" || c === "[") {
        const endChar = c === "[" ? "]" : c;
        i += 1;
        let closed = false;
        while (i < cond.length) {
          if (cond[i] === endChar && endChar !== "]" && cond[i + 1] === endChar) {
            i += 2;
          } else if (cond[i] === endChar) {
            i += 1;
            closed = true;
            break;
          } else {
            i += 1;
          }
        }
        return closed;
      }
      const m = /^[A-Za-z_\u4e00-\u9fff][\w\u4e00-\u9fff]*/.exec(cond.slice(i));
      if (!m) return false;
      i += m[0].length;
      return true;
    };

    const start = i;
    if (!readIdentPart()) return false;
    const rawFirst = cond.slice(start, i);
    const isQuoted = rawFirst[0] === '"' || rawFirst[0] === "`" || rawFirst[0] === "[";
    if (!isQuoted && cond[i] !== ".") {
      const upper = rawFirst.toUpperCase();
      if (upper === "AND") {
        tokens.push({ kind: "AND" });
        continue;
      }
      if (upper === "OR") {
        tokens.push({ kind: "OR" });
        continue;
      }
      if (upper === "IS") {
        tokens.push({ kind: "IS" });
        continue;
      }
      if (upper === "NOT") {
        tokens.push({ kind: "NOT" });
        continue;
      }
      if (upper === "NULL") {
        tokens.push({ kind: "NULL" });
        continue;
      }
      if (CASE_NULLITY_FORBIDDEN_KW.has(upper)) return false;
    }
    if (cond[i] === ".") {
      i += 1;
      if (!readIdentPart()) return false;
    }
    let k = i;
    while (k < cond.length && /\s/.test(cond[k])) k += 1;
    if (cond[k] === "(") return false;
    tokens.push({ kind: "IDENT" });
  }

  if (tokens.length === 0) return false;
  let pos = 0;
  const parseExpr = (): boolean => {
    if (!parseAtom()) return false;
    while (pos < tokens.length && (tokens[pos].kind === "AND" || tokens[pos].kind === "OR")) {
      pos += 1;
      if (!parseAtom()) return false;
    }
    return true;
  };
  const parseAtom = (): boolean => {
    if (pos >= tokens.length) return false;
    if (tokens[pos].kind === "LPAREN") {
      pos += 1;
      if (!parseExpr()) return false;
      if (pos >= tokens.length || tokens[pos].kind !== "RPAREN") return false;
      pos += 1;
      return true;
    }
    if (tokens[pos].kind !== "IDENT") return false;
    pos += 1;
    if (pos >= tokens.length || tokens[pos].kind !== "IS") return false;
    pos += 1;
    if (pos < tokens.length && tokens[pos].kind === "NOT") pos += 1;
    if (pos >= tokens.length || tokens[pos].kind !== "NULL") return false;
    pos += 1;
    return true;
  };

  return parseExpr() && pos === tokens.length;
}

function isSafeNullityCaseBlock(block: string): boolean {
  const trimmed = block.trim();
  if (!/^CASE\s+/i.test(trimmed) || !/\s+END$/i.test(trimmed)) return false;
  if (/\bCASE\b/i.test(trimmed.slice(4))) return false;
  const body = trimmed.slice(4, -3).trim();

  let branchesPart = body;
  const elseMatch = /\s+ELSE\s+([^\s]+)$/i.exec(body);
  if (elseMatch) {
    if (!SAFE_CASE_LITERAL_RE.test(elseMatch[1].trim())) return false;
    branchesPart = body.slice(0, elseMatch.index).trim();
  }

  const whenBranches = branchesPart.split(/\bWHEN\b/i);
  if (whenBranches.length < 2 || whenBranches[0].trim() !== "") return false;
  for (let idx = 1; idx < whenBranches.length; idx += 1) {
    const branch = whenBranches[idx].trim();
    const thenIdx = branch.search(/\bTHEN\b/i);
    if (thenIdx <= 0) return false;
    const cond = branch.slice(0, thenIdx).trim();
    const thenVal = branch.slice(thenIdx + 4).trim();
    if (!SAFE_CASE_LITERAL_RE.test(thenVal)) return false;
    if (!isPureNullityCondition(cond)) return false;
  }
  return true;
}

const FORBIDDEN_ALIAS_KEYWORDS = new Set([
  "OVER",
  "FILTER",
  "COLLATE",
  "AND",
  "OR",
  "IS",
  "IN",
  "LIKE",
  "GLOB",
  "REGEXP",
  "MATCH",
  "BETWEEN",
  "WHEN",
  "THEN",
  "ELSE",
  "END",
  "FROM",
  "WHERE",
  "GROUP",
  "HAVING",
  "ORDER",
  "LIMIT",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "NOT",
  "NULL",
  "ASC",
  "DESC",
]);

function skipQuotedOrStringSpan(sql: string, i: number): number {
  const ch = sql[i];
  const endChar = ch === "[" ? "]" : ch;
  let k = i + 1;
  while (k < sql.length) {
    if (sql[k] === endChar && endChar !== "]" && sql[k + 1] === endChar) {
      k += 2;
    } else if (sql[k] === endChar) {
      return k + 1;
    } else {
      k += 1;
    }
  }
  return sql.length;
}

export function splitTopLevelProjectionItems(projection: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < projection.length) {
    const ch = projection[i];
    if (ch === '"' || ch === "`" || ch === "[" || ch === "'") {
      i = skipQuotedOrStringSpan(projection, i);
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) {
      items.push(projection.slice(start, i));
      start = i + 1;
    }
    i += 1;
  }
  items.push(projection.slice(start));
  return items;
}

const STRICT_ALIAS_AFTER_PAREN_RE = new RegExp(
  `^(?:AS\\s+(${SIMPLE_IDENT_PART})|(${SIMPLE_IDENT_PART}))$`,
  "i",
);

function isValidProjectionSuffixAlias(suffix: string): boolean {
  const s = suffix.trim();
  if (!s) return true;
  const m = STRICT_ALIAS_AFTER_PAREN_RE.exec(s);
  if (!m) return false;
  if (m[1]) return true; // Explicit `AS <ident>`
  const bare = m[2];
  if (bare.startsWith('"') || bare.startsWith("`") || bare.startsWith("[")) return true;
  return !FORBIDDEN_ALIAS_KEYWORDS.has(bare.toUpperCase());
}

/**
 * Strip ONLY pure nullity `CASE WHEN ... END` blocks and standalone top-level projection items
 * of the exact form `COUNT(<safe>) [AS alias]` (or `LENGTH(<safe>) [AS alias]` when `allowLength=true`).
 * Nested/wrapped expressions (`IIF(LENGTH(col)>2,...)`, `SUM(LENGTH(col))`, `COUNT(col) OVER (...)`,
 * `LENGTH(col) + 1`) are left verbatim so sensitive columns remain detectable and get blocked.
 */
export function stripSafeAggregateWrappers(
  projection: string,
  options: { allowLength?: boolean } = {},
): string {
  const allowLength = options.allowLength ?? true;

  // Step A: strip ONLY pure IS [NOT] NULL CASE blocks first so e.g. SUM(CASE WHEN c IS NULL THEN 1 ELSE 0 END) works.
  const withoutSafeCases = projection.replace(/\bCASE\s+WHEN[\s\S]*?\bEND\b/gi, (block) =>
    isSafeNullityCaseBlock(block) ? " " : block,
  );

  // Step B: preserve leading SELECT DISTINCT / ALL modifier before splitting comma items.
  const modMatch = /^\s*(DISTINCT|ALL)\b([\s\S]*)$/i.exec(withoutSafeCases);
  const modifierPrefix = modMatch ? `${modMatch[1]} ` : "";
  const itemsSource = modMatch ? modMatch[2] : withoutSafeCases;
  const rawItems = splitTopLevelProjectionItems(itemsSource);

  // Step C: inspect each standalone top-level projection item individually.
  const cleanedItems = rawItems.map((rawItem) => {
    const trimmed = rawItem.trim();
    if (!trimmed) return rawItem;
    const fnMatch = /^(COUNT|LENGTH)\s*\(/i.exec(trimmed);
    if (!fnMatch) return rawItem;
    const fnName = fnMatch[1].toUpperCase();
    if (fnName === "LENGTH" && !allowLength) return rawItem;

    const openParen = fnMatch[0].length - 1;
    let j = openParen + 1;
    let depth = 1;
    while (j < trimmed.length && depth > 0) {
      const c = trimmed[j];
      if (c === '"' || c === "`" || c === "[" || c === "'") {
        j = skipQuotedOrStringSpan(trimmed, j);
        continue;
      }
      if (c === "(") depth += 1;
      else if (c === ")") depth -= 1;
      j += 1;
    }
    if (depth !== 0) return rawItem;

    const inner = trimmed.slice(openParen + 1, j - 1);
    const suffix = trimmed.slice(j);
    if (!isSafeAggregateInner(fnName, inner)) return rawItem;
    if (!isValidProjectionSuffixAlias(suffix)) return rawItem;
    return " ";
  });

  return `${modifierPrefix}${cleanedItems.join(", ")}`;
}

/**
 * Depth-aware extractor for every SELECT projection clause in comment/literal-stripped SQL.
 * Handles nested parentheses (e.g. `SELECT COALESCE(a, 1), phone FROM dataset`) and subqueries cleanly.
 */
export function extractSelectProjections(
  codeOnly: string,
): Array<{ projection: string; depth: number }> {
  const results: Array<{ projection: string; depth: number }> = [];
  const openSelects: Array<{ start: number; depth: number }> = [];
  let depth = 0;
  let i = 0;

  while (i < codeOnly.length) {
    const ch = codeOnly[i];
    if (ch === '"' || ch === "`" || ch === "[") {
      const endChar = ch === "[" ? "]" : ch;
      i += 1;
      while (i < codeOnly.length) {
        if (codeOnly[i] === endChar && endChar !== "]" && codeOnly[i + 1] === endChar) {
          i += 2;
        } else if (codeOnly[i] === endChar) {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < codeOnly.length) {
        if (codeOnly[i] === "'" && codeOnly[i + 1] === "'") i += 2;
        else if (codeOnly[i] === "'") {
          i += 1;
          break;
        } else i += 1;
      }
      continue;
    }
    if (ch === "(") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      while (openSelects.length > 0 && openSelects[openSelects.length - 1].depth >= depth) {
        const closed = openSelects.pop()!;
        results.push({
          projection: codeOnly.slice(closed.start, i),
          depth: closed.depth,
        });
      }
      depth -= 1;
      i += 1;
      continue;
    }

    const prev = i > 0 ? codeOnly[i - 1] : "";
    if (!prev || !/[\w\u4e00-\u9fff]/.test(prev)) {
      if ((ch === "S" || ch === "s") && /^SELECT\b/i.test(codeOnly.slice(i))) {
        openSelects.push({ start: i + 6, depth });
        i += 6;
        continue;
      }
      if (
        openSelects.length > 0 &&
        openSelects[openSelects.length - 1].depth === depth &&
        (ch === "F" || ch === "f") &&
        /^FROM\b/i.test(codeOnly.slice(i))
      ) {
        const closed = openSelects.pop()!;
        results.push({
          projection: codeOnly.slice(closed.start, i),
          depth: closed.depth,
        });
        i += 4;
        continue;
      }
    }
    i += 1;
  }

  while (openSelects.length > 0) {
    const closed = openSelects.pop()!;
    results.push({
      projection: codeOnly.slice(closed.start),
      depth: closed.depth,
    });
  }
  return results;
}

const BARE_STAR_PROJECTION_RE =
  /^(?:(?:DISTINCT|ALL)\s+)?(?:(?:"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[A-Za-z_\u4e00-\u9fff][\w\u4e00-\u9fff]*)\s*\.\s*)?\*$/i;

export function sqlMentionsColumnInsensitive(codeOnly: string, colName: string): boolean {
  const lowerCode = codeOnly.toLowerCase();
  const lowerCol = colName.toLowerCase();
  const escaped = colName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const quoted = `"${lowerCol.replaceAll('"', '""')}"`;
  const backtick = `\`${lowerCol.replaceAll("`", "``")}\``;
  const bracket = `[${lowerCol}]`;
  return (
    lowerCode.includes(quoted) ||
    lowerCode.includes(backtick) ||
    lowerCode.includes(bracket) ||
    new RegExp(`(?:^|[^\\w\u4e00-\u9fff])${escaped}(?:$|[^\\w\u4e00-\u9fff])`, "i").test(codeOnly)
  );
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
  for (const { projection: rawProj, depth } of extractSelectProjections(stripped)) {
    const trimmed = rawProj.trim();
    if (BARE_STAR_PROJECTION_RE.test(trimmed)) {
      continue;
    }

    const projection = stripSafeAggregateWrappers(trimmed, { allowLength: depth === 0 });
    for (const col of sensitiveCols) {
      if (sqlMentionsColumnInsensitive(projection, col)) {
        hits.add(col);
      }
    }
  }
  return [...hits];
}
