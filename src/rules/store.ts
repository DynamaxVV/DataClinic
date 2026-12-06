import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { Sha256Schema, canonicalJson, isJsonInput } from "../contracts/case.js";
import {
  ContractError,
  type CapabilityAuthority,
  type CapabilityBinding,
} from "../contracts/envelope.js";
import { PrivacyDecision } from "../contracts/privacy.js";
import type { ClinicRule, RuleStage } from "../contracts/rule.js";
import {
  ALLOWED_RULE_STAGE_TRANSITIONS,
  computeRulesetSha256,
  isRuleActive,
  ruleFingerprint,
  validateClinicRule,
} from "./schema.js";

const ZERO_HASH = "0".repeat(64);
const nonEmpty = Type.String({ minLength: 1 });

export const RegressionDecisionSchema = Type.Enum([
  "approved",
  "quarantined",
  "rejected",
  "skipped",
  "deduplicated",
]);
export type RegressionDecision = Static<typeof RegressionDecisionSchema>;

export const RegressionIssueKindSchema = Type.Enum([
  "schema_slice",
  "format_type",
  "field_pollution",
  "entity_topology",
  "constraint_ref",
]);

export const GoldenRegressionEntrySchema = Type.Object(
  {
    seq: Type.Integer({ minimum: 1 }),
    prevHash: Sha256Schema,
    entryHash: Sha256Schema,
    entryId: nonEmpty,
    recordedAt: nonEmpty,
    sourceSha256: Sha256Schema,
    datasetKey: Type.Optional(nonEmpty),
    caseId: nonEmpty,
    findingId: nonEmpty,
    kind: RegressionIssueKindSchema,
    columns: Type.Array(nonEmpty),
    decision: RegressionDecisionSchema,
    choiceKey: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    rationale: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    preservedTokens: Type.Optional(Type.Array(nonEmpty)),
    treatedAsSentinel: Type.Optional(Type.Array(nonEmpty)),
    numericVerdict: Type.Optional(
      Type.Object(
        {
          column: nonEmpty,
          allowZero: Type.Optional(Type.Boolean()),
          allowSciNotation: Type.Optional(Type.Boolean()),
          min: Type.Optional(Type.Number()),
          max: Type.Optional(Type.Number()),
        },
        { additionalProperties: false },
      ),
    ),
    privacyDecision: Type.Optional(PrivacyDecision),
    conflictRoute: Type.Optional(
      Type.Enum(["quarantine", "hold_for_human", "deduplicate_exact", "skip"]),
    ),
    metricMixProtected: Type.Optional(
      Type.Object(
        {
          valueColumn: nonEmpty,
          dimensionColumn: nonEmpty,
          requireFilterOnAggregate: Type.Boolean(),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

export type GoldenRegressionEntry = Static<typeof GoldenRegressionEntrySchema>;

export type GoldenRegressionInput = Omit<
  GoldenRegressionEntry,
  "seq" | "prevHash" | "entryHash" | "entryId" | "recordedAt"
> & {
  entryId?: string;
  recordedAt?: string;
};

export interface ClinicRuleFile {
  schemaVersion: "1.0";
  version: number;
  updatedAt: string;
  rules_sha256: string;
  rules: ClinicRule[];
}

export interface RuleStageTransitionOptions {
  backtestSummary?: { passed: number; failed: number; contradictions: number };
  force?: boolean;
  actor?: "human-operator" | "system";
  confirmed?: boolean;
  authority?: CapabilityAuthority;
  capabilityToken?: string;
  capabilityBinding?: Omit<CapabilityBinding, "purpose">;
}

export interface RuleStoreOptions {
  regressionPath?: string;
  authority?: CapabilityAuthority;
}

function computeRegressionEntryHash(
  body: Omit<GoldenRegressionEntry, "entryHash">,
): string {
  return createHash("sha256").update(canonicalJson(body)).digest("hex");
}

function unlinkQuiet(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

function withFileLock<T>(file: string, fn: () => T): T {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lockPath = `${file}.lock`;
  let fd: number;
  try {
    fd = fs.openSync(lockPath, "wx", 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      throw new ContractError("STALE_CASE_VERSION", "Rule store busy; retry shortly");
    }
    throw err;
  }
  try {
    fs.writeFileSync(
      fd,
      JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }),
    );
    fs.fsyncSync(fd);
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } finally {
      unlinkQuiet(lockPath);
    }
  }
}

function writeJsonAtomic(file: string, payload: ClinicRuleFile): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
  } finally {
    try {
      if (fd !== undefined) fs.closeSync(fd);
    } finally {
      unlinkQuiet(tmp);
    }
  }
}

function isValidBacktestSummary(
  s: unknown,
): s is { passed: number; failed: number; contradictions: number } {
  if (!s || typeof s !== "object" || Array.isArray(s)) return false;
  const obj = s as Record<string, unknown>;
  return (
    Number.isInteger(obj.passed) &&
    (obj.passed as number) >= 0 &&
    Number.isInteger(obj.failed) &&
    (obj.failed as number) >= 0 &&
    Number.isInteger(obj.contradictions) &&
    (obj.contradictions as number) >= 0
  );
}

/**
 * Domain-level persistence store for `clinic.rules.json` (atomic, versioned, hash-verified)
 * and append-only hash-chained `golden_regression.jsonl` human decision ledger.
 */
export class RuleStore {
  readonly rulesPath: string;
  readonly regressionPath: string;
  private readonly defaultAuthority?: CapabilityAuthority;

  constructor(domainDirOrRulesPath: string, options?: RuleStoreOptions) {
    if (domainDirOrRulesPath.endsWith(".json")) {
      this.rulesPath = path.resolve(domainDirOrRulesPath);
      this.regressionPath = path.resolve(
        options?.regressionPath ?? path.join(path.dirname(this.rulesPath), "golden_regression.jsonl"),
      );
    } else {
      const dir = path.resolve(domainDirOrRulesPath);
      this.rulesPath = path.join(dir, "clinic.rules.json");
      this.regressionPath = path.resolve(
        options?.regressionPath ?? path.join(dir, "golden_regression.jsonl"),
      );
    }
    this.defaultAuthority = options?.authority;
  }

  private readUnlocked(): ClinicRuleFile {
    if (!fs.existsSync(this.rulesPath)) {
      return {
        schemaVersion: "1.0",
        version: 0,
        updatedAt: "",
        rules_sha256: computeRulesetSha256([]),
        rules: [],
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(this.rulesPath, "utf8"));
    } catch {
      throw new ContractError("SCHEMA_INVALID", "Malformed clinic.rules.json");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ContractError("SCHEMA_INVALID", "Invalid clinic.rules.json root");
    }
    const obj = parsed as Record<string, unknown>;
    if (
      obj.schemaVersion !== "1.0" ||
      typeof obj.version !== "number" ||
      !Number.isInteger(obj.version) ||
      obj.version < 0 ||
      typeof obj.rules_sha256 !== "string" ||
      !Array.isArray(obj.rules)
    ) {
      throw new ContractError("SCHEMA_INVALID", "Invalid clinic.rules.json metadata fields");
    }

    const rules = obj.rules.map((r) => validateClinicRule(r));
    if (new Set(rules.map((r) => r.id)).size !== rules.length) {
      throw new ContractError("SCHEMA_INVALID", "Duplicate rule ids in clinic.rules.json");
    }
    const expectedHash = computeRulesetSha256(rules);
    if (obj.rules_sha256 !== expectedHash) {
      throw new ContractError(
        "CHAIN_BROKEN",
        `clinic.rules.json rules_sha256 mismatch: expected ${expectedHash}, got ${obj.rules_sha256}`,
      );
    }

    return {
      schemaVersion: "1.0",
      version: obj.version,
      updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : "",
      rules_sha256: expectedHash,
      rules,
    };
  }

  read(): ClinicRuleFile {
    return this.readUnlocked();
  }

  getRule(ruleId: string): ClinicRule | undefined {
    return this.readUnlocked().rules.find((r) => r.id === ruleId);
  }

  getActiveRules(options?: { includeCanary?: boolean }): ClinicRule[] {
    return this.readUnlocked().rules.filter((r) => isRuleActive(r, options));
  }

  /**
   * Persist a new draft rule. Only stage='draft' is accepted here so callers cannot bypass backtesting.
   * Rejects both duplicate `id` and semantically equivalent non-archived rules via `ruleFingerprint`.
   */
  addDraft(candidate: ClinicRule): { rule: ClinicRule; file: ClinicRuleFile } {
    const rule = validateClinicRule(candidate);
    if (rule.stage !== "draft") {
      throw new ContractError(
        "ILLEGAL_TRANSITION",
        `New rules must enter store at stage 'draft' (received '${rule.stage}'); run backtest before promotion`,
      );
    }
    const fp = ruleFingerprint(rule);
    return withFileLock(this.rulesPath, () => {
      const current = this.readUnlocked();
      if (current.rules.some((r) => r.id === rule.id)) {
        throw new ContractError("SCHEMA_INVALID", `Rule id '${rule.id}' already exists`);
      }
      const dupSemantic = current.rules.find(
        (r) => r.stage !== "archived" && ruleFingerprint(r) === fp,
      );
      if (dupSemantic) {
        throw new ContractError(
          "SCHEMA_INVALID",
          `Semantically duplicate rule already exists ('${dupSemantic.id}', fingerprint ${fp})`,
        );
      }
      const nextRules = [...current.rules, rule];
      const nextFile: ClinicRuleFile = {
        schemaVersion: "1.0",
        version: current.version + 1,
        updatedAt: new Date().toISOString(),
        rules_sha256: computeRulesetSha256(nextRules),
        rules: nextRules,
      };
      writeJsonAtomic(this.rulesPath, nextFile);
      return { rule, file: nextFile };
    });
  }

  /**
   * Transition a stored rule along `draft -> backtested -> canary -> enforced -> archived`.
   * Enforces backtest prerequisites, contradiction force-gates (requiring CapabilityAuthority or
   * explicit human-operator confirmation), and canary -> enforced promotion gates.
   */
  transitionStage(
    ruleId: string,
    toStage: RuleStage,
    options?: RuleStageTransitionOptions,
  ): { rule: ClinicRule; file: ClinicRuleFile } {
    return withFileLock(this.rulesPath, () => {
      const current = this.readUnlocked();
      const idx = current.rules.findIndex((r) => r.id === ruleId);
      if (idx === -1) {
        throw new ContractError("SCHEMA_INVALID", `Unknown rule id '${ruleId}'`);
      }
      const existing = current.rules[idx];
      const allowed = ALLOWED_RULE_STAGE_TRANSITIONS[existing.stage];
      if (!allowed.includes(toStage)) {
        throw new ContractError(
          "ILLEGAL_TRANSITION",
          `Illegal rule stage transition '${existing.stage}' -> '${toStage}' for rule '${ruleId}'`,
        );
      }

      const authority = options?.authority ?? this.defaultAuthority;
      let nextSummary = existing.backtestSummary;
      if (options?.backtestSummary !== undefined) {
        if (!isValidBacktestSummary(options.backtestSummary)) {
          throw new ContractError("SCHEMA_INVALID", "Invalid backtestSummary");
        }
        nextSummary = { ...options.backtestSummary };
      }

      if (toStage === "backtested") {
        if (!nextSummary) {
          throw new ContractError(
            "SCHEMA_INVALID",
            "backtestSummary is required to transition rule to 'backtested'",
          );
        }
      }

      if (toStage === "canary") {
        if (!nextSummary) {
          throw new ContractError(
            "ILLEGAL_TRANSITION",
            "Rule must complete backtesting before entering 'canary'",
          );
        }
        if (nextSummary.contradictions > 0) {
          if (!options?.force) {
            throw new ContractError(
              "CAPABILITY_REQUIRED",
              `Rule '${ruleId}' has ${nextSummary.contradictions} historical contradiction(s); explicit force override is required`,
            );
          }
          if (authority) {
            if (!options.capabilityToken || !options.capabilityBinding) {
              throw new ContractError(
                "CAPABILITY_REQUIRED",
                "force_commit capability token and binding required when contradictions > 0",
              );
            }
            authority.consume(options.capabilityToken, {
              ...options.capabilityBinding,
              purpose: "force_commit",
              ruleId,
              stage: "canary",
            });
          } else if (options.actor !== "human-operator" || options.confirmed !== true) {
            throw new ContractError(
              "CAPABILITY_REQUIRED",
              "Force-committing a rule with contradictions to 'canary' requires actor='human-operator' and confirmed=true when no CapabilityAuthority is configured",
            );
          }
        }
      }

      if (toStage === "enforced") {
        if (options?.force) {
          throw new ContractError(
            "ILLEGAL_TRANSITION",
            "Force commit applies to 'canary' first; promote canary -> enforced with enforce_rule authorization",
          );
        }
        if (!nextSummary) {
          throw new ContractError(
            "ILLEGAL_TRANSITION",
            "Rule must be backtested before entering 'enforced'",
          );
        }
        if (authority) {
          if (!options?.capabilityToken || !options?.capabilityBinding) {
            throw new ContractError(
              "CAPABILITY_REQUIRED",
              "Promoting rule from 'canary' to 'enforced' requires an 'enforce_rule' capability token",
            );
          }
          authority.consume(options.capabilityToken, {
            ...options.capabilityBinding,
            purpose: "enforce_rule",
            ruleId,
            stage: "enforced",
          });
        } else if (options?.actor !== "human-operator" || options?.confirmed !== true) {
          throw new ContractError(
            "CAPABILITY_REQUIRED",
            "Promoting rule from 'canary' to 'enforced' requires human-operator confirmation or CapabilityAuthority token",
          );
        }
      }

      const updatedRule = validateClinicRule({
        ...existing,
        stage: toStage,
        enabled: toStage === "archived" ? false : existing.enabled,
        ...(nextSummary ? { backtestSummary: nextSummary } : {}),
      });

      const nextRules = [...current.rules];
      nextRules[idx] = updatedRule;
      const nextFile: ClinicRuleFile = {
        schemaVersion: "1.0",
        version: current.version + 1,
        updatedAt: new Date().toISOString(),
        rules_sha256: computeRulesetSha256(nextRules),
        rules: nextRules,
      };
      writeJsonAtomic(this.rulesPath, nextFile);
      return { rule: updatedRule, file: nextFile };
    });
  }

  /**
   * Toggle enabled flag on a non-archived rule.
   */
  setEnabled(ruleId: string, enabled: boolean): { rule: ClinicRule; file: ClinicRuleFile } {
    return withFileLock(this.rulesPath, () => {
      const current = this.readUnlocked();
      const idx = current.rules.findIndex((r) => r.id === ruleId);
      if (idx === -1) {
        throw new ContractError("SCHEMA_INVALID", `Unknown rule id '${ruleId}'`);
      }
      const existing = current.rules[idx];
      if (existing.stage === "archived" && enabled) {
        throw new ContractError("ILLEGAL_TRANSITION", "Cannot re-enable an archived rule");
      }
      const updated = validateClinicRule({ ...existing, enabled });
      const nextRules = [...current.rules];
      nextRules[idx] = updated;
      const nextFile: ClinicRuleFile = {
        schemaVersion: "1.0",
        version: current.version + 1,
        updatedAt: new Date().toISOString(),
        rules_sha256: computeRulesetSha256(nextRules),
        rules: nextRules,
      };
      writeJsonAtomic(this.rulesPath, nextFile);
      return { rule: updated, file: nextFile };
    });
  }

  private readRegressionsUnlocked(): GoldenRegressionEntry[] {
    if (!fs.existsSync(this.regressionPath)) return [];
    const lines = fs
      .readFileSync(this.regressionPath, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const entries: GoldenRegressionEntry[] = [];
    let expectedPrevHash = ZERO_HASH;

    for (let idx = 0; idx < lines.length; idx += 1) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(lines[idx]);
      } catch {
        throw new ContractError(
          "SCHEMA_INVALID",
          `Malformed JSON at golden_regression.jsonl line ${idx + 1}`,
        );
      }
      if (!isJsonInput(parsed) || !Value.Check(GoldenRegressionEntrySchema, parsed)) {
        throw new ContractError(
          "SCHEMA_INVALID",
          `Invalid golden regression entry schema at line ${idx + 1}`,
        );
      }
      const entry = parsed as GoldenRegressionEntry;
      if (entry.seq !== idx + 1 || entry.prevHash !== expectedPrevHash) {
        throw new ContractError(
          "CHAIN_BROKEN",
          `Hash chain continuity broken at golden_regression.jsonl line ${idx + 1}`,
        );
      }
      const { entryHash, ...body } = entry;
      const recomputed = computeRegressionEntryHash(body);
      if (recomputed !== entryHash) {
        throw new ContractError(
          "CHAIN_BROKEN",
          `Hash mismatch at golden_regression.jsonl line ${idx + 1}: ledger entry was tampered`,
        );
      }
      expectedPrevHash = entryHash;
      entries.push(entry);
    }

    return entries;
  }

  /**
   * Append one schema-validated, hash-chained human decision record to `golden_regression.jsonl`.
   */
  appendRegression(input: GoldenRegressionInput): GoldenRegressionEntry {
    if (!isJsonInput(input)) {
      throw new ContractError("SCHEMA_INVALID", "Golden regression entry must be plain JSON");
    }
    return withFileLock(this.regressionPath, () => {
      const existing = this.readRegressionsUnlocked();
      const seq = existing.length + 1;
      const prevHash = existing.at(-1)?.entryHash ?? ZERO_HASH;
      const body: Omit<GoldenRegressionEntry, "entryHash"> = {
        ...input,
        seq,
        prevHash,
        entryId: input.entryId?.trim() || `reg-${randomUUID()}`,
        recordedAt: input.recordedAt ?? new Date().toISOString(),
      };
      // Validate candidate structure before hashing and writing (Fail-Closed on unknown enum/fields)
      const provisionalHash = ZERO_HASH;
      if (!Value.Check(GoldenRegressionEntrySchema, { ...body, entryHash: provisionalHash })) {
        throw new ContractError(
          "SCHEMA_INVALID",
          "Golden regression entry does not match GoldenRegressionEntrySchema",
        );
      }
      const entryHash = computeRegressionEntryHash(body);
      const entry: GoldenRegressionEntry = { ...body, entryHash };
      if (!Value.Check(GoldenRegressionEntrySchema, entry)) {
        throw new ContractError("SCHEMA_INVALID", "Invalid final golden regression entry");
      }

      fs.mkdirSync(path.dirname(this.regressionPath), { recursive: true });
      const fd = fs.openSync(this.regressionPath, "a", 0o600);
      try {
        fs.writeSync(fd, `${JSON.stringify(entry)}\n`, undefined, "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return entry;
    });
  }

  /**
   * Read and strictly verify all historical human decision entries from `golden_regression.jsonl`.
   * Fails closed on invalid schema, unknown decisions, or broken hash chain.
   */
  readRegressions(): GoldenRegressionEntry[] {
    return this.readRegressionsUnlocked();
  }
}
