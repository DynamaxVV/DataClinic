import { createHash } from "node:crypto";
import { Value } from "typebox/value";
import { canonicalJson, isJsonInput } from "../contracts/case.js";
import { ContractError } from "../contracts/envelope.js";
import { ClinicRuleSchema, type ClinicRule, type RuleStage } from "../contracts/rule.js";
import type { PrivacyDecision } from "../contracts/privacy.js";

export const RULE_TYPES = [
  "sentinel_override",
  "numeric_guard",
  "column_privacy_policy",
  "conflict_routing_policy",
  "metric_mix_guard",
] as const;

export type ClinicRuleType = ClinicRule["type"];

/**
 * Strict lifecycle transitions for ClinicRule:
 * draft -> backtested -> canary -> enforced -> archived.
 * Skipping backtest or jumping directly to enforced is forbidden.
 */
export const ALLOWED_RULE_STAGE_TRANSITIONS: Readonly<Record<RuleStage, readonly RuleStage[]>> = {
  draft: ["backtested", "archived"],
  backtested: ["canary", "archived"],
  canary: ["enforced", "archived"],
  enforced: ["archived"],
  archived: [],
};

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const FREE_SQL_SNIPPET_RE =
  /(?:;|--|\/\*|\*\/|\b(?:SELECT\s+.+\s+FROM|UNION\s+(?:ALL\s+)?SELECT|DROP\s+TABLE|DELETE\s+FROM|INSERT\s+INTO|UPDATE\s+\S+\s+SET|ALTER\s+TABLE|ATTACH\s+DATABASE|PRAGMA\s+\w+)\b)/i;

function assertSafeIdentifier(value: string, fieldName: string): void {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new ContractError("SCHEMA_INVALID", `Rule field '${fieldName}' must be non-empty`);
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new ContractError("SCHEMA_INVALID", `Rule field '${fieldName}' contains control characters`);
  }
  if (FREE_SQL_SNIPPET_RE.test(value)) {
    throw new ContractError(
      "SCHEMA_INVALID",
      `Rule field '${fieldName}' must not contain free SQL snippets`,
    );
  }
}

function normalizeTokenList(tokens: readonly string[] | undefined, fieldName: string): string[] {
  if (!tokens) return [];
  const out: string[] = [];
  for (const raw of tokens) {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new ContractError(
        "SCHEMA_INVALID",
        `Rule field '${fieldName}' must not contain empty tokens`,
      );
    }
    if (CONTROL_CHAR_RE.test(raw)) {
      throw new ContractError(
        "SCHEMA_INVALID",
        `Rule field '${fieldName}' contains control characters`,
      );
    }
    out.push(trimmed);
  }
  return out;
}

/**
 * Validate a candidate rule strictly against ClinicRuleSchema plus closed-primitive invariants.
 */
export function validateClinicRule(input: unknown): ClinicRule {
  if (!isJsonInput(input)) {
    throw new ContractError("SCHEMA_INVALID", "Rule must be plain JSON data");
  }
  if (!Value.Check(ClinicRuleSchema, input)) {
    throw new ContractError("SCHEMA_INVALID", "Rule does not match ClinicRuleSchema");
  }

  const rule = input as ClinicRule;
  assertSafeIdentifier(rule.id, "id");
  if (CONTROL_CHAR_RE.test(rule.sourceCaseId)) {
    throw new ContractError("SCHEMA_INVALID", "Rule field 'sourceCaseId' contains control characters");
  }

  switch (rule.type) {
    case "sentinel_override": {
      assertSafeIdentifier(rule.column, "column");
      const exclude = normalizeTokenList(rule.excludeTokens, "excludeTokens");
      const include = normalizeTokenList(rule.includeTokens, "includeTokens");
      if (exclude.length === 0 && include.length === 0) {
        throw new ContractError(
          "SCHEMA_INVALID",
          "sentinel_override requires at least one token in excludeTokens or includeTokens",
        );
      }
      const excludeLower = new Set(exclude.map((t) => t.toLowerCase()));
      for (const token of include) {
        if (excludeLower.has(token.toLowerCase())) {
          throw new ContractError(
            "SCHEMA_INVALID",
            `sentinel_override token '${token}' cannot appear in both excludeTokens and includeTokens`,
          );
        }
      }
      break;
    }

    case "numeric_guard": {
      assertSafeIdentifier(rule.column, "column");
      const hasConstraint =
        rule.min !== undefined ||
        rule.max !== undefined ||
        rule.disallowZero === true ||
        rule.disallowSciNotation === true;
      if (!hasConstraint) {
        throw new ContractError(
          "SCHEMA_INVALID",
          "numeric_guard requires at least one constraint (min, max, disallowZero, or disallowSciNotation)",
        );
      }
      if (rule.min !== undefined && !Number.isFinite(rule.min)) {
        throw new ContractError("SCHEMA_INVALID", "numeric_guard min must be a finite number");
      }
      if (rule.max !== undefined && !Number.isFinite(rule.max)) {
        throw new ContractError("SCHEMA_INVALID", "numeric_guard max must be a finite number");
      }
      if (rule.min !== undefined && rule.max !== undefined && rule.min > rule.max) {
        throw new ContractError("SCHEMA_INVALID", "numeric_guard min cannot exceed max");
      }
      break;
    }

    case "column_privacy_policy": {
      assertSafeIdentifier(rule.column, "column");
      break;
    }

    case "conflict_routing_policy": {
      assertSafeIdentifier(rule.findingPattern, "findingPattern");
      break;
    }

    case "metric_mix_guard": {
      assertSafeIdentifier(rule.valueColumn, "valueColumn");
      assertSafeIdentifier(rule.dimensionColumn, "dimensionColumn");
      if (rule.valueColumn.trim() === rule.dimensionColumn.trim()) {
        throw new ContractError(
          "SCHEMA_INVALID",
          "metric_mix_guard valueColumn and dimensionColumn must be distinct",
        );
      }
      if (rule.dimensionColumns !== undefined) {
        const seenDims = new Set<string>();
        for (const dim of rule.dimensionColumns) {
          assertSafeIdentifier(dim, "dimensionColumns");
          const trimmed = dim.trim();
          if (trimmed === rule.valueColumn.trim()) {
            throw new ContractError(
              "SCHEMA_INVALID",
              "metric_mix_guard valueColumn and dimensionColumns must be distinct",
            );
          }
          if (seenDims.has(trimmed)) {
            throw new ContractError(
              "SCHEMA_INVALID",
              `metric_mix_guard dimensionColumns contains duplicate '${trimmed}'`,
            );
          }
          seenDims.add(trimmed);
        }
      }
      break;
    }
  }

  return rule;
}

/**
 * Compute a stable semantic fingerprint for a rule (independent of timestamps, stage, and backtestSummary).
 */
export function ruleFingerprint(rule: ClinicRule): string {
  validateClinicRule(rule);
  let core: Record<string, unknown>;
  switch (rule.type) {
    case "sentinel_override":
      core = {
        type: rule.type,
        column: rule.column.trim(),
        excludeTokens: [...new Set((rule.excludeTokens ?? []).map((t) => t.trim().toLowerCase()))].sort(),
        includeTokens: [...new Set((rule.includeTokens ?? []).map((t) => t.trim().toLowerCase()))].sort(),
      };
      break;
    case "numeric_guard":
      core = {
        type: rule.type,
        column: rule.column.trim(),
        min: rule.min ?? null,
        max: rule.max ?? null,
        disallowZero: rule.disallowZero === true,
        disallowSciNotation: rule.disallowSciNotation === true,
        action: rule.action,
      };
      break;
    case "column_privacy_policy":
      core = {
        type: rule.type,
        column: rule.column.trim(),
        decision: rule.decision,
      };
      break;
    case "conflict_routing_policy":
      core = {
        type: rule.type,
        findingPattern: rule.findingPattern.trim(),
        route: rule.route,
      };
      break;
    case "metric_mix_guard": {
      const extraDims = (rule.dimensionColumns ?? []).map((d) => d.trim());
      const allDims = [...new Set([rule.dimensionColumn.trim(), ...extraDims])].sort();
      core = {
        type: rule.type,
        valueColumn: rule.valueColumn.trim(),
        dimensionColumn: rule.dimensionColumn.trim(),
        ...(extraDims.length > 0 ? { dimensionColumns: allDims } : {}),
        requireFilterOnAggregate: rule.requireFilterOnAggregate,
      };
      break;
    }
  }
  return `sha256:${createHash("sha256").update(canonicalJson(core)).digest("hex")}`;
}

/**
 * Compute deterministic SHA-256 over a ruleset (order-independent by rule id).
 */
export function computeRulesetSha256(rules: readonly ClinicRule[]): string {
  const sorted = [...rules].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return createHash("sha256").update(canonicalJson(sorted)).digest("hex");
}

type RuleBaseDefaults = {
  id?: string;
  enabled?: boolean;
  createdAt?: string;
  rationale: string;
  sourceCaseId?: string;
};

export type RuleDraftInput =
  | (RuleBaseDefaults & {
      type: "sentinel_override";
      column: string;
      excludeTokens?: string[];
      includeTokens?: string[];
    })
  | (RuleBaseDefaults & {
      type: "numeric_guard";
      column: string;
      min?: number;
      max?: number;
      disallowZero?: boolean;
      disallowSciNotation?: boolean;
      action: "quarantine" | "hold_for_human";
    })
  | (RuleBaseDefaults & {
      type: "column_privacy_policy";
      column: string;
      decision: PrivacyDecision;
    })
  | (RuleBaseDefaults & {
      type: "conflict_routing_policy";
      findingPattern: string;
      route: "quarantine" | "hold_for_human" | "deduplicate_exact" | "skip";
    })
  | (RuleBaseDefaults & {
      type: "metric_mix_guard";
      valueColumn: string;
      dimensionColumn: string;
      dimensionColumns?: string[];
      requireFilterOnAggregate: boolean;
    });

/**
 * Construct a validated draft ClinicRule (always starts at stage='draft').
 */
export function createRuleDraft(input: RuleDraftInput): ClinicRule {
  const createdAt = input.createdAt ?? new Date().toISOString();
  const base = {
    enabled: input.enabled ?? true,
    createdAt,
    rationale: input.rationale,
    sourceCaseId: input.sourceCaseId ?? "",
    stage: "draft" as const,
  };

  let body: Record<string, unknown>;
  switch (input.type) {
    case "sentinel_override":
      body = {
        ...base,
        type: "sentinel_override",
        column: input.column.trim(),
        ...(input.excludeTokens && input.excludeTokens.length > 0
          ? { excludeTokens: input.excludeTokens.map((t) => t.trim()) }
          : {}),
        ...(input.includeTokens && input.includeTokens.length > 0
          ? { includeTokens: input.includeTokens.map((t) => t.trim()) }
          : {}),
      };
      break;
    case "numeric_guard":
      body = {
        ...base,
        type: "numeric_guard",
        column: input.column.trim(),
        ...(input.min !== undefined ? { min: input.min } : {}),
        ...(input.max !== undefined ? { max: input.max } : {}),
        ...(input.disallowZero !== undefined ? { disallowZero: input.disallowZero } : {}),
        ...(input.disallowSciNotation !== undefined
          ? { disallowSciNotation: input.disallowSciNotation }
          : {}),
        action: input.action,
      };
      break;
    case "column_privacy_policy":
      body = {
        ...base,
        type: "column_privacy_policy",
        column: input.column.trim(),
        decision: input.decision,
      };
      break;
    case "conflict_routing_policy":
      body = {
        ...base,
        type: "conflict_routing_policy",
        findingPattern: input.findingPattern.trim(),
        route: input.route,
      };
      break;
    case "metric_mix_guard": {
      const cleanedDims = input.dimensionColumns
        ? [...new Set(input.dimensionColumns.map((d) => d.trim()).filter(Boolean))]
        : [];
      body = {
        ...base,
        type: "metric_mix_guard",
        valueColumn: input.valueColumn.trim(),
        dimensionColumn: input.dimensionColumn.trim(),
        ...(cleanedDims.length > 0 ? { dimensionColumns: cleanedDims } : {}),
        requireFilterOnAggregate: input.requireFilterOnAggregate,
      };
      break;
    }
  }

  const provisionalId =
    input.id?.trim() ||
    `rule-${input.type.replaceAll("_", "-")}-${createHash("sha256")
      .update(canonicalJson(body))
      .digest("hex")
      .slice(0, 10)}`;

  return validateClinicRule({ id: provisionalId, ...body });
}

/**
 * Determine whether a rule is active for deterministic inspection probes.
 */
export function isRuleActive(
  rule: ClinicRule,
  options?: { includeCanary?: boolean },
): boolean {
  if (!rule.enabled) return false;
  if (rule.stage === "enforced") return true;
  if (options?.includeCanary === true && rule.stage === "canary") return true;
  return false;
}
