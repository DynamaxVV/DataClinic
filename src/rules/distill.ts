import { ContractError } from "../contracts/envelope.js";
import type { PrivacyDecision } from "../contracts/privacy.js";
import type { ClinicRule } from "../contracts/rule.js";
import {
  defaultOutboundGate,
  type OutboundGateHook,
  type OutboundGateResult,
} from "../inspect/agent-scan.js";
import { PROBE_SENTINEL_TOKENS } from "../inspect/probes.js";
import {
  assertCompliantLlmConfig,
  buildLlmRequestHeaders,
  resolveApiKey,
  resolveBaseUrl,
} from "../llm.js";
import { columnKind, columnRules, valueRules } from "../privacy/index.js";
import { redactProfileForPrompt, scrubInlinePii, truncatePromptText } from "../redaction.js";
import type { TableProfile, VerifiedFinding } from "../types.js";
import { createRuleDraft, RULE_TYPES, validateClinicRule } from "./schema.js";

export interface DistillRuleInput {
  profile: TableProfile;
  finding?: VerifiedFinding;
  caseId?: string;
  rationale: string;
  columnHint?: string;
  mode?: "offline" | "redacted" | "local-llm";
  endpoint?: string;
  apiKey?: string;
  modelId?: string;
  allowCustomEndpoint?: boolean;
  outboundGate?: OutboundGateHook;
  outboundPayloadPath?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface DistillRuleResult {
  rule: ClinicRule;
  source: "offline-template" | "llm";
  outboundAudit?: OutboundGateResult;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function rationaleMentionsColumn(rationale: string, colName: string): boolean {
  if (!colName) return false;
  if (/^[A-Za-z0-9_]+$/.test(colName)) {
    const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(colName)}(?![A-Za-z0-9_])`);
    return re.test(rationale);
  }
  return rationale.includes(colName);
}

function findMentionedColumns(profile: TableProfile, rationale: string): string[] {
  // Match longest column names first to avoid partial prefix shadowing
  const sorted = [...profile.columns]
    .map((c) => c.name)
    .filter((name) => name !== "_row_id")
    .sort((a, b) => b.length - a.length);
  const matched: string[] = [];
  for (const name of sorted) {
    if (rationaleMentionsColumn(rationale, name)) {
      matched.push(name);
    }
  }
  return matched;
}

function resolveTargetColumn(
  input: DistillRuleInput,
  fallbackPredicate?: (col: TableProfile["columns"][number]) => boolean,
): string | null {
  if (input.columnHint && input.profile.columns.some((c) => c.name === input.columnHint)) {
    return input.columnHint;
  }
  // Prioritize the finding's primary column over unanchored substring scans
  if (
    input.finding?.columns &&
    input.finding.columns.length > 0 &&
    input.profile.columns.some((c) => c.name === input.finding!.columns[0])
  ) {
    return input.finding.columns[0];
  }
  const mentioned = findMentionedColumns(input.profile, input.rationale);
  if (mentioned.length > 0) return mentioned[0];
  if (fallbackPredicate) {
    const found = input.profile.columns.find(fallbackPredicate);
    if (found) return found.name;
  }
  return null;
}

function extractQuotedTokens(rationale: string): string[] {
  const tokens: string[] = [];
  const patterns = [
    /['‘’]([^'‘’\n]{1,32})['‘’]/g,
    /["“”]([^"“”\n]{1,32})["“”]/g,
    /「([^」\n]{1,32})」/g,
    /『([^』\n]{1,32})』/g,
    /`([^`\n]{1,32})`/g,
  ];
  for (const re of patterns) {
    for (const m of rationale.matchAll(re)) {
      const tok = m[1]?.trim();
      if (tok && !tokens.includes(tok)) {
        tokens.push(tok);
      }
    }
  }
  return tokens;
}

function extractSentinelTokensFromRationale(
  rationale: string,
  profile: TableProfile,
  column: string,
  finding?: VerifiedFinding,
): string[] {
  const colNames = new Set(profile.columns.map((c) => c.name));
  const quoted = extractQuotedTokens(rationale).filter((t) => !colNames.has(t));
  if (quoted.length > 0) return quoted;

  // Zero-sentinel / explicit 0元 / 零值 rationales naturally discuss 0 without requiring quotes
  if (
    (finding?.id.startsWith("nonai-zero-sentinel-") ||
      /(?:^|[^\d.])0\s*元|零元|零值/.test(rationale)) &&
    (/(?:^|[^\d.])0(?:\.0+)?(?:[^\d.]|$)/.test(rationale) || rationale.includes("零"))
  ) {
    return ["0"];
  }

  // Fallback: detect known sentinel tokens mentioned verbatim in rationale
  const lower = rationale.toLowerCase();
  const knownHits: string[] = [];
  for (const tok of PROBE_SENTINEL_TOKENS) {
    if (tok.length >= 2 && lower.includes(tok.toLowerCase())) {
      knownHits.push(tok);
    }
  }
  if (knownHits.length > 0) return knownHits;
  if (rationale.includes("无")) return ["无"];

  // Fallback: top sentinel value from the target column
  const colStats = profile.columns.find((c) => c.name === column);
  if (colStats) {
    for (const tv of colStats.topValues) {
      if (PROBE_SENTINEL_TOKENS.some((s) => s.toLowerCase() === tv.value.trim().toLowerCase())) {
        return [tv.value.trim()];
      }
    }
  }
  return [];
}

function parseNumericBounds(rationale: string): {
  min?: number;
  max?: number;
  disallowZero?: boolean;
  disallowSciNotation?: boolean;
} {
  let min: number | undefined;
  let max: number | undefined;
  let disallowZero: boolean | undefined;
  let disallowSciNotation: boolean | undefined;

  const allowZeroKeepRe =
    /(?:(?:0|零)\s*元?\s*(?:表示|代表|是|属于)?\s*(?:免费|合法|有效|正常|真实|合理)|不是缺|不是缺失|不是空|不是伪空|不要转|别转|保留|允许为?\s*0|允许为?\s*零|not\s+missing)/i;
  const explicitDisallowZeroRe =
    /(?:不能为\s*0|不得为\s*0|不为\s*0|禁止为\s*0|不能等于\s*0|不能是\s*0|不得是\s*0|不允许为?\s*0|非零|大于\s*0|>\s*0|disallow\s*zero|non-?zero)/i;
  const zeroYuanRejectRe =
    /(?:(?:0|零)\s*元)[^\n]{0,20}(?:异常|错误|无效|隔离|拦截|禁止|不能|不得)/i;

  if (
    explicitDisallowZeroRe.test(rationale) ||
    (!allowZeroKeepRe.test(rationale) && zeroYuanRejectRe.test(rationale))
  ) {
    disallowZero = true;
  }

  if (/(?:科学计数|科学记数|sci(?:entific)?\s*notation|指数格式|e\+)/i.test(rationale)) {
    disallowSciNotation = true;
  }

  if (/(?:不能为负|不得为负|非负|大于\s*0|>\s*0|正数)/i.test(rationale)) {
    min = 0;
  }

  // Range syntax: e.g. "0 到 100" / "1~100" / "0至500"
  const rangeMatch = rationale.match(
    /(-?\d+(?:\.\d+)?)\s*(?:到|至|~|～)\s*(-?\d+(?:\.\d+)?)/,
  );
  if (rangeMatch) {
    const a = Number(rangeMatch[1]);
    const b = Number(rangeMatch[2]);
    if (Number.isFinite(a) && Number.isFinite(b) && a <= b) {
      min = a;
      max = b;
    }
  }

  const minMatch = rationale.match(
    /(?:不能小于|不得小于|至少|不低于|大于等于|>=|min\s*[:=])\s*(-?\d+(?:\.\d+)?)/i,
  );
  if (minMatch) {
    const val = Number(minMatch[1]);
    if (Number.isFinite(val)) min = val;
  }

  const maxMatch = rationale.match(
    /(?:不能大于|不得大于|不超过|不高于|小于等于|<=|max\s*[:=])\s*(-?\d+(?:\.\d+)?)/i,
  );
  if (maxMatch) {
    const val = Number(maxMatch[1]);
    if (Number.isFinite(val)) max = val;
  }

  return { min, max, disallowZero, disallowSciNotation };
}

/**
 * Offline deterministic template distillation (zero network calls).
 * Translates a human rejection/supplement rationale + finding context into one of the 5 closed ClinicRule drafts.
 */
export function distillRuleOffline(input: DistillRuleInput): ClinicRule {
  const rationale = input.rationale.trim();
  if (!rationale) {
    throw new ContractError("SCHEMA_INVALID", "Rationale must be non-empty for rule distillation");
  }
  const sourceCaseId = input.caseId ?? input.finding?.id ?? "";
  const mentionedCols = findMentionedColumns(input.profile, rationale);

  // 1. metric_mix_guard
  const isMetricMixIntent =
    /(?:混指标|单列混放|跨量纲|指标混放|禁止直接\s*(?:sum|avg|求和|汇总)|不能直接\s*(?:sum|avg|求和|汇总)|过滤维度|按.*维度.*过滤|metric_mix)/i.test(
      rationale,
    ) ||
    (input.finding?.id.startsWith("nonai-metric-mix-") &&
      /(?:过滤|分组|维度|聚合|汇总|禁止|保护|metric)/i.test(rationale));

  if (isMetricMixIntent) {
    let dimensionColumn: string | undefined;
    let dimensionColumns: string[] | undefined;
    let valueColumn: string | undefined;

    if (input.finding?.columns && input.finding.columns.length >= 2) {
      valueColumn = input.finding.columns[1];
      const findingDims = [input.finding.columns[0], ...input.finding.columns.slice(2)].filter(
        (c) => c !== valueColumn,
      );
      const maskedRationale = rationale.replaceAll(valueColumn, " ");
      const mentionedDims = findMentionedColumns(input.profile, maskedRationale)
        .filter((c) => c !== valueColumn)
        .sort((a, b) => maskedRationale.indexOf(a) - maskedRationale.indexOf(b));
      const dims = [...new Set(mentionedDims.length > 0 ? mentionedDims : findingDims)];
      dimensionColumn = dims[0];
      if (dims.length > 1) dimensionColumns = dims;
    } else {
      const valueColRe = /(?:指标值|统计值|数值|^值$|金额|数量|value|val|num|amount|measure)/i;
      const dimColRe =
        /(?:计量单位|统计单位|单位名称|指标|项目|统计项|统计口径|口径|属性|分组项|分组|类型|报表|维度|metric|indicator|unit)/i;
      const numericMention = mentionedCols.find((c) => {
        const col = input.profile.columns.find((p) => p.name === c);
        return (
          col !== undefined &&
          (col.inferredType === "int" || col.inferredType === "float" || valueColRe.test(c))
        );
      });
      const dimCandFallback =
        mentionedCols.find((c) => dimColRe.test(c)) ??
        input.profile.columns.find((c) => dimColRe.test(c.name))?.name;
      const valCand =
        numericMention ??
        mentionedCols.find((c) => c !== dimCandFallback) ??
        input.profile.columns.find(
          (c) =>
            c.name !== dimCandFallback &&
            c.name !== input.profile.primaryKey &&
            (c.inferredType === "int" ||
              c.inferredType === "float" ||
              /(?:值|数值|金额|数量|value|amount)/i.test(c.name)),
        )?.name;

      valueColumn = valCand;
      const maskedRationale = valueColumn ? rationale.replaceAll(valueColumn, " ") : rationale;
      const mentionedDims = findMentionedColumns(input.profile, maskedRationale)
        .filter((c) => c !== valueColumn)
        .sort((a, b) => maskedRationale.indexOf(a) - maskedRationale.indexOf(b));
      const dims = [
        ...new Set(
          mentionedDims.length > 0
            ? mentionedDims
            : dimCandFallback && dimCandFallback !== valueColumn
              ? [dimCandFallback]
              : [],
        ),
      ];
      dimensionColumn = dims[0];
      if (dims.length > 1) dimensionColumns = dims;
    }

    if (!dimensionColumn || !valueColumn || dimensionColumn === valueColumn) {
      throw new ContractError(
        "SCHEMA_INVALID",
        "Cannot resolve distinct dimensionColumn and valueColumn for metric_mix_guard",
      );
    }

    const requireFilter = !/(?:不需要过滤|允许直接汇总|不限制|\bfalse\b)/i.test(rationale);
    return createRuleDraft({
      type: "metric_mix_guard",
      valueColumn,
      dimensionColumn,
      ...(dimensionColumns ? { dimensionColumns } : {}),
      requireFilterOnAggregate: requireFilter,
      rationale,
      sourceCaseId,
    });
  }

  // 2. column_privacy_policy
  const isPrivacyIntent =
    /(?:假名|假名化|hmac|pseudonym|掩码|部分脱敏|部分掩码|局部脱敏|保留号段|保留区划|保留域名|mask_partial|脱敏|屏蔽|剥离.*敏感|敏感列|隐私|不要放开|不得放开|禁止放开|不能放开|放开.*原值|允许展示|允许公开|允许暴露|禁止暴露|不得暴露|不要暴露|强制排除|allow_expose|force_exclude)/i.test(
      rationale,
    );
  if (isPrivacyIntent) {
    const col = resolveTargetColumn(input, (c) =>
      /(?:姓名|联系人|电话|手机|身份证|银行卡|邮箱|地址|phone|email|name|id_?card|bank)/i.test(c.name),
    );
    if (!col) {
      throw new ContractError(
        "SCHEMA_INVALID",
        "Cannot resolve target column for column_privacy_policy",
      );
    }
    const denyExposeRe =
      /(?:不要放开|不得放开|禁止放开|不能放开|不可放开|禁止暴露|不得暴露|不要暴露|不能暴露|不要展示|禁止展示|禁止公开|不得公开|不可公开|不要保留原值|必须脱敏|强制排除|强制屏蔽|强制剥离|force_exclude)/i;
    const allowExposeRe =
      /(?:放开|豁免脱敏|保留原值|允许展示|允许公开|允许暴露|不是敏感|非敏感|无需脱敏|不脱敏|不需要脱敏|allow_expose)/i;
    let decision: PrivacyDecision = "force_exclude";
    if (/(?:force_exclude|强制排除|强制屏蔽|强制剥离|不要假名|不要部分脱敏)/i.test(rationale)) {
      decision = "force_exclude";
    } else if (/(?:假名|hmac|pseudonym)/i.test(rationale)) {
      decision = "pseudonymize";
    } else if (
      /(?:部分脱敏|部分掩码|局部脱敏|掩码保留|保留前.*后|保留号段|保留区划|保留域名|mask_partial)/i.test(
        rationale,
      )
    ) {
      decision = "mask_partial";
    } else if (denyExposeRe.test(rationale)) {
      decision = "force_exclude";
    } else if (allowExposeRe.test(rationale)) {
      decision = "allow_expose";
    }
    return createRuleDraft({
      type: "column_privacy_policy",
      column: col,
      decision,
      rationale,
      sourceCaseId,
    });
  }

  // Parse numeric bounds ahead of sentinel_override so explicit numeric constraints (e.g. "不能为0")
  // route to numeric_guard, while "零值/0 为真实业务值，保留" on zero-sentinel routes to sentinel_override.
  const bounds = parseNumericBounds(rationale);
  const hasNumericBounds =
    bounds.min !== undefined ||
    bounds.max !== undefined ||
    bounds.disallowZero === true ||
    bounds.disallowSciNotation === true;

  // 3. sentinel_override
  const isZeroSentinelFinding = Boolean(input.finding?.id.startsWith("nonai-zero-sentinel-"));
  const isZeroKeepIntent =
    isZeroSentinelFinding &&
    !bounds.disallowZero &&
    /(?:不是缺|不是缺失|不是空|不是伪空|不要转|别转|保留|有效值|真实|合法|合理|正常|允许为\s*0|允许为\s*零|not\s+missing|exclude)/i.test(
      rationale,
    );
  const isSentinelExclude =
    isZeroKeepIntent ||
    /(?:不是缺|不是缺失|不是空|不是伪空|不要转.*空|别转成?空|不要转.*null|别转.*null|表示不适用|表示免费|保留原值|保留.*不转|请保留|有效值|not\s+missing|exclude)/i.test(
      rationale,
    );
  const isSentinelInclude =
    /(?:当作缺|当成缺|视为缺|视为伪空|当成空|当作空|转成?空|转成?null|也是缺|也是伪空|新增伪空|追加伪空|占位词|占位符|treat.*as\s+null)/i.test(
      rationale,
    );
  if (
    !bounds.disallowZero &&
    (isSentinelExclude ||
      isSentinelInclude ||
      input.finding?.id.startsWith("nonai-sentinel-") ||
      input.finding?.id === "nonai-all-sentinel-empty-col")
  ) {
    const col = resolveTargetColumn(
      input,
      (c) => (isZeroSentinelFinding ? c.inferredType === "float" || c.inferredType === "int" : c.inferredType === "text"),
    );
    if (!col) {
      throw new ContractError(
        "SCHEMA_INVALID",
        "Cannot resolve target column for sentinel_override",
      );
    }
    const tokens = extractSentinelTokensFromRationale(rationale, input.profile, col, input.finding);
    if (tokens.length === 0) {
      throw new ContractError(
        "SCHEMA_INVALID",
        "无法从理由中提取占位词，请用引号标出目标值（例如 '无' 或 '0'）(Cannot extract sentinel token(s) from rationale)",
      );
    }
    if (isSentinelInclude && !isSentinelExclude) {
      return createRuleDraft({
        type: "sentinel_override",
        column: col,
        includeTokens: tokens,
        rationale,
        sourceCaseId,
      });
    }
    return createRuleDraft({
      type: "sentinel_override",
      column: col,
      excludeTokens: tokens,
      rationale,
      sourceCaseId,
    });
  }

  // 4. numeric_guard
  if (hasNumericBounds || input.finding?.id.startsWith("nonai-sci-notation-")) {
    const col = resolveTargetColumn(
      input,
      (c) =>
        c.inferredType === "int" ||
        c.inferredType === "float" ||
        /(?:金额|价格|费|数|量|值|score|amount|price|fee)/i.test(c.name),
    );
    if (!col) {
      throw new ContractError("SCHEMA_INVALID", "Cannot resolve target column for numeric_guard");
    }
    const disallowSciNotation =
      bounds.disallowSciNotation ||
      (input.finding?.id.startsWith("nonai-sci-notation-") ? true : undefined);
    const action: "quarantine" | "hold_for_human" = /(?:人工|复核|待裁|挂起|hold)/i.test(rationale)
      ? "hold_for_human"
      : "quarantine";
    return createRuleDraft({
      type: "numeric_guard",
      column: col,
      ...(bounds.min !== undefined ? { min: bounds.min } : {}),
      ...(bounds.max !== undefined ? { max: bounds.max } : {}),
      ...(bounds.disallowZero ? { disallowZero: true } : {}),
      ...(disallowSciNotation ? { disallowSciNotation: true } : {}),
      action,
      rationale,
      sourceCaseId,
    });
  }

  // 5. conflict_routing_policy
  const isRoutingIntent =
    /(?:去重|精确去重|保留第一条|deduplicate|隔离|quarantine|人工|待裁|交给人|不要自动|hold|跳过|忽略|放行|skip|冲突)/i.test(
      rationale,
    );
  if (isRoutingIntent) {
    let route: "quarantine" | "hold_for_human" | "deduplicate_exact" | "skip" = "quarantine";
    if (/(?:去重|精确去重|保留第一条|deduplicate)/i.test(rationale)) {
      route = "deduplicate_exact";
    } else if (/(?:跳过|忽略|放行|不处理|skip)/i.test(rationale)) {
      route = "skip";
    } else if (/(?:人工|待裁|交给人|不要自动|hold)/i.test(rationale)) {
      route = "hold_for_human";
    }

    let findingPattern = input.finding?.id;
    if (!findingPattern) {
      if (/(?:全行重复|精确重复|分页重复|exact-dup)/i.test(rationale)) {
        findingPattern = "nonai-exact-dup-rows";
      } else if (/(?:重复主键|主键冲突|同键冲突|dup-pk)/i.test(rationale)) {
        findingPattern = "nonai-dup-pk-";
      } else if (/(?:时间倒挂|time-inversion)/i.test(rationale)) {
        findingPattern = "nonai-time-inversion-";
      } else {
        findingPattern = "nonai-dup-pk-";
      }
    }

    return createRuleDraft({
      type: "conflict_routing_policy",
      findingPattern,
      route,
      rationale,
      sourceCaseId,
    });
  }

  throw new ContractError(
    "SCHEMA_INVALID",
    "Unable to distill a valid closed ClinicRule from rationale in offline mode",
  );
}

function stripJsonCodeFences(raw: string): string {
  const withoutThink = raw.replace(/<think>[\s\S]*?<\/think>\s*/gi, "").trim();
  const match = withoutThink.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1].trim() : withoutThink;
}

function buildCompactDistillSchema(
  profile: TableProfile,
  redactedColumns: ReturnType<typeof redactProfileForPrompt>["columns"],
  rationale: string,
  finding?: VerifiedFinding,
): Record<string, unknown>[] {
  const isWide = redactedColumns.length > 25;
  const focusCols = new Set<string>([
    ...findMentionedColumns(profile, rationale),
    ...(finding?.columns ?? []),
  ]);
  return redactedColumns.map((c) => {
    const detailed = !isWide || focusCols.has(c.name);
    if (!detailed) {
      return {
        name: c.name,
        type: c.type,
        nulls: c.nulls,
        empties: c.empties,
        distinct: c.distinct,
        redacted: c.redacted,
      };
    }
    return {
      name: c.name,
      type: c.type,
      nulls: c.nulls,
      empties: c.empties,
      distinct: c.distinct,
      redacted: c.redacted,
      topValues: c.topValues.slice(0, 3).map((tv) => ({
        value: truncatePromptText(tv.value, 48),
        count: tv.count,
      })),
    };
  });
}

function isSensitivePrimaryKey(profile: TableProfile): boolean {
  const pkCol = profile.columns.find((c) => c.name === profile.primaryKey);
  if (!pkCol) return false;
  if (columnKind(pkCol.name) !== undefined) return true;
  const samples: string[] = [];
  for (const tv of pkCol.topValues) samples.push(tv.value);
  for (const pb of pkCol.patternSketch) samples.push(...pb.examples);
  for (const row of profile.sampleRows) {
    const val = row[pkCol.name];
    if (typeof val === "string" && val.trim() !== "") samples.push(val);
  }
  return samples.some(
    (s) => columnRules(s, pkCol.name).length > 0 || valueRules(s, pkCol.name).length > 0,
  );
}

/**
 * Distill a closed `ClinicRule` draft from human rationale.
 * - `mode === "offline"` (default): deterministic template distillation, zero network calls.
 * - `mode === "redacted" | "local-llm"`: domestic/local OpenAI-compatible `fetch` guarded by
 *   `assertCompliantLlmConfig` + `outboundGate` (zero raw rows sent) + strict `validateClinicRule`.
 */
export async function distillRule(input: DistillRuleInput): Promise<DistillRuleResult> {
  const rationale = typeof input.rationale === "string" ? input.rationale.trim() : "";
  if (!rationale) {
    throw new ContractError("SCHEMA_INVALID", "Rationale must be non-empty for rule distillation");
  }

  const mode = input.mode ?? "offline";
  if (mode === "offline") {
    return {
      rule: distillRuleOffline({ ...input, rationale }),
      source: "offline-template",
    };
  }

  const endpoint = input.endpoint?.trim() || resolveBaseUrl();
  const apiKey = input.apiKey?.trim() || resolveApiKey();
  const modelId = input.modelId?.trim() || process.env.DATACLINIC_MODEL || "deepseek-flash";
  // Enforce domestic/local endpoint & model allowlist (unless allowCustomEndpoint opt-in) before constructing or sending any request
  assertCompliantLlmConfig(endpoint, modelId, mode, {
    allowCustomEndpoint: input.allowCustomEndpoint,
  });

  const redacted = redactProfileForPrompt(input.profile);
  const sensitiveColumns = [...redacted.sensitiveColumns];
  let redactedColumns = redacted.columns;
  if (isSensitivePrimaryKey(input.profile) && !sensitiveColumns.includes(input.profile.primaryKey)) {
    sensitiveColumns.push(input.profile.primaryKey);
    redactedColumns = redacted.columns.map((c) =>
      c.name === input.profile.primaryKey
        ? {
            ...c,
            redacted: true,
            topValues: c.topValues.map((tv) => ({ value: "[REDACTED]", count: tv.count })),
          }
        : c,
    );
  }

  const compactSchema = buildCompactDistillSchema(
    input.profile,
    redactedColumns,
    rationale,
    input.finding,
  );
  // Zero raw rows: only compact redacted column metadata + target finding metadata + human rationale
  const requestPayload = {
    table_schema_summary: compactSchema,
    target_finding: input.finding
      ? {
          id: input.finding.id,
          kind: input.finding.kind,
          severity: input.finding.severity,
          columns: input.finding.columns,
          title: scrubInlinePii(input.finding.title),
          affectedCount: input.finding.affectedCount,
        }
      : null,
    human_rationale: rationale,
    allowed_rule_types: [...RULE_TYPES],
  };

  const gate = input.outboundGate ?? defaultOutboundGate;
  const outboundAudit = await gate({
    purpose: "rule_distill",
    endpoint,
    modelId,
    sourceSha256: input.profile.sourceHash,
    payload: requestPayload,
    redactedColumns: sensitiveColumns,
    zeroRawRowsAsserted: true,
    outPath: input.outboundPayloadPath,
  });

  if (!outboundAudit.allowed) {
    throw new ContractError(
      "OUTBOUND_BLOCKED",
      outboundAudit.reason ?? "Outbound distill payload blocked by privacy gate",
      { payloadSha256: outboundAudit.payloadSha256 },
    );
  }

  const systemPrompt = [
    "You translate a human data-governance rationale into ONE strict JSON object matching DataClinic's 5 closed ClinicRule types.",
    "Allowed types and their EXACT camelCase properties & semantics (additionalProperties are strictly forbidden):",
    '1. sentinel_override: { "type": "sentinel_override", "column": "<colName>", "excludeTokens"?: ["..."], "includeTokens"?: ["..."], "rationale": "<string>" }',
    "   - excludeTokens: tokens to EXEMPT from pseudo-null detection and KEEP as valid values (do NOT convert to NULL; use when rationale says 保留原值 / 不是缺失 / 合法业务值 / 不要转为空).",
    "   - includeTokens: extra tokens to ADD to pseudo-null detection and TREAT AS MISSING / NULL (use ONLY when rationale says 当作缺失 / 视为伪空 / 转为空).",
    '2. numeric_guard: { "type": "numeric_guard", "column": "<colName>", "min"?: <number>, "max"?: <number>, "disallowZero"?: <bool>, "disallowSciNotation"?: <bool>, "action": "quarantine" | "hold_for_human", "rationale": "<string>" }',
    '3. column_privacy_policy: { "type": "column_privacy_policy", "column": "<colName>", "decision": "force_exclude" | "pseudonymize" | "mask_partial" | "allow_expose", "rationale": "<string>" }',
    "   - force_exclude: always strip/mask column; pseudonymize: deterministic HMAC pseudonym; mask_partial: preserve structured prefix/suffix mask (phone/ID/bank_card/email); allow_expose: exempt non-PII column.",
    "   - IMPORTANT: Whenever rationale says a column is NOT PII / NOT a phone or ID card / should be exempted from redaction or exposed (e.g. 豁免脱敏 / 允许暴露 / 不要隐藏 / 不是电话 / 不是身份证), ALWAYS output `column_privacy_policy` with `decision: \"allow_expose\"` — NEVER `sentinel_override` or `conflict_routing_policy`.",
    '4. conflict_routing_policy: { "type": "conflict_routing_policy", "findingPattern": "<findingIdOrPrefix>", "route": "quarantine" | "hold_for_human" | "deduplicate_exact" | "skip", "rationale": "<string>" }',
    '5. metric_mix_guard: { "type": "metric_mix_guard", "valueColumn": "<colName>", "dimensionColumn": "<colName>", "dimensionColumns"?: ["<colName>", ...], "requireFilterOnAggregate": <bool>, "rationale": "<string>" }',
    "Rules:",
    "- Use exact column names from table_schema_summary / target_finding.",
    "- NEVER emit SQL statements, WHERE clauses, snake_case aliases, or any extra keys not listed above.",
    "- Return a single raw JSON object only.",
  ].join("\n");

  const fetcher = input.fetchImpl ?? fetch;
  const url = `${endpoint.replace(/\/+$/, "")}/chat/completions`;
  const timeoutMs = input.timeoutMs ?? 30_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let data: { choices?: { message?: { content?: string } }[] };
  try {
    const resp = await fetcher(url, {
      method: "POST",
      redirect: "error",
      signal: controller.signal,
      headers: {
        ...buildLlmRequestHeaders(endpoint),
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: modelId,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: JSON.stringify(outboundAudit.sanitizedPayload ?? requestPayload) },
        ],
      }),
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      throw new Error(`Distill LLM HTTP ${resp.status}: ${errText.slice(0, 300)}`);
    }

    data = (await resp.json()) as {
      choices?: { message?: { content?: string } }[];
    };
  } finally {
    clearTimeout(timer);
  }
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new ContractError("SCHEMA_INVALID", "Distill LLM returned empty content");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonCodeFences(content));
  } catch {
    throw new ContractError("SCHEMA_INVALID", "Distill LLM did not return valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ContractError("SCHEMA_INVALID", "Distill LLM response must be a JSON object");
  }

  const candidateObj = parsed as Record<string, unknown>;
  // Always pin lifecycle metadata deterministically: LLM cannot pre-enforce rules
  const normalized: Record<string, unknown> = {
    ...candidateObj,
    id:
      typeof candidateObj.id === "string" && candidateObj.id.trim()
        ? candidateObj.id.trim()
        : `rule-${String(candidateObj.type ?? "draft").replaceAll("_", "-")}-${Date.now().toString(36)}`,
    enabled: true,
    stage: "draft",
    createdAt: new Date().toISOString(),
    rationale:
      typeof candidateObj.rationale === "string" && candidateObj.rationale.trim()
        ? candidateObj.rationale.trim()
        : input.rationale.trim(),
    sourceCaseId: input.caseId ?? input.finding?.id ?? "",
  };
  delete normalized.backtestSummary;

  const rule = validateClinicRule(normalized);
  const validColumns = new Set(input.profile.columns.map((c) => c.name));
  if ("column" in rule && !validColumns.has(rule.column)) {
    throw new ContractError(
      "SCHEMA_INVALID",
      `Distilled rule references unknown column '${rule.column}'`,
    );
  }
  if (rule.type === "metric_mix_guard") {
    if (!validColumns.has(rule.valueColumn)) {
      throw new ContractError(
        "SCHEMA_INVALID",
        `Distilled metric_mix_guard references unknown valueColumn '${rule.valueColumn}'`,
      );
    }
    if (!validColumns.has(rule.dimensionColumn)) {
      throw new ContractError(
        "SCHEMA_INVALID",
        `Distilled metric_mix_guard references unknown dimensionColumn '${rule.dimensionColumn}'`,
      );
    }
    for (const dim of rule.dimensionColumns ?? []) {
      if (!validColumns.has(dim)) {
        throw new ContractError(
          "SCHEMA_INVALID",
          `Distilled metric_mix_guard references unknown dimensionColumn '${dim}'`,
        );
      }
    }
  }
  return {
    rule,
    source: "llm",
    outboundAudit,
  };
}
