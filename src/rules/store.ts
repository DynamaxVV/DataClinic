import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  ContractError,
  type CapabilityAuthority,
  type CapabilityBinding,
} from "../contracts/envelope.js";
import { isJsonInput } from "../contracts/case.js";
import type { PrivacyDecision } from "../contracts/privacy.js";
import type { ClinicRule, RuleStage } from "../contracts/rule.js";
import type { IssueKind } from "../types.js";
import {
  ALLOWED_RULE_STAGE_TRANSITIONS,
  computeRulesetSha256,
  isRuleActive,
  validateClinicRule,
} from "./schema.js";

export interface ClinicRuleFile {
  schemaVersion: "1.0";
  version: number;
  updatedAt: string;
  rules_sha256: string;
  rules: ClinicRule[];
}

export interface GoldenRegressionEntry {
  entryId: string;
  recordedAt: string;
  sourceSha256: string;
  caseId: string;
  findingId: string;
  kind: IssueKind;
  columns: string[];
  decision: "approved" | "quarantined" | "rejected" | "skipped" | "deduplicated";
  choiceKey?: string | null;
  rationale?: string | null;
  preservedTokens?: string[];
  treatedAsSentinel?: string[];
  numericVerdict?: {
    column: string;
    allowZero?: boolean;
    allowSciNotation?: boolean;
    min?: number;
    max?: number;
  };
  privacyDecision?: PrivacyDecision;
  conflictRoute?: "quarantine" | "hold_for_human" | "deduplicate_exact" | "skip";
  metricMixProtected?: {
    valueColumn: string;
    dimensionColumn: string;
    requireFilterOnAggregate: boolean;
  };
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

function normalizeLegacyRegressionRecord(raw: Record<string, unknown>, idx: number): GoldenRegressionEntry {
  const choiceKey = typeof raw.choiceKey === "string" ? raw.choiceKey : null;
  const approvedOps = Array.isArray(raw.approvedOps) ? raw.approvedOps : [];
  let decision: GoldenRegressionEntry["decision"] = "approved";
  if (
    raw.decision === "approved" ||
    raw.decision === "quarantined" ||
    raw.decision === "rejected" ||
    raw.decision === "skipped" ||
    raw.decision === "deduplicated"
  ) {
    decision = raw.decision;
  } else if (choiceKey?.toUpperCase() === "SKIP") {
    decision = "skipped";
  } else if (approvedOps.some((o) => o && typeof o === "object" && (o as { op?: string }).op === "QuarantineRows")) {
    decision = "quarantined";
  }

  const columns: string[] = Array.isArray(raw.columns)
    ? raw.columns.filter((c): c is string => typeof c === "string")
    : [];
  if (columns.length === 0) {
    for (const op of approvedOps) {
      if (op && typeof op === "object") {
        const col = (op as { column?: unknown }).column;
        const cols = (op as { columns?: unknown }).columns;
        if (typeof col === "string") columns.push(col);
        if (Array.isArray(cols)) {
          for (const c of cols) if (typeof c === "string") columns.push(c);
        }
      }
    }
  }

  return {
    entryId: typeof raw.entryId === "string" && raw.entryId ? raw.entryId : `legacy-${idx + 1}`,
    recordedAt: typeof raw.recordedAt === "string" ? raw.recordedAt : "",
    sourceSha256: typeof raw.sourceSha256 === "string" ? raw.sourceSha256 : "",
    caseId: typeof raw.caseId === "string" ? raw.caseId : "",
    findingId: typeof raw.findingId === "string" ? raw.findingId : "",
    kind: (typeof raw.kind === "string" ? raw.kind : "constraint_ref") as IssueKind,
    columns: [...new Set(columns)],
    decision,
    choiceKey,
    rationale:
      typeof raw.rationale === "string"
        ? raw.rationale
        : typeof raw.note === "string"
          ? raw.note
          : null,
    ...(Array.isArray(raw.preservedTokens) ? { preservedTokens: raw.preservedTokens as string[] } : {}),
    ...(Array.isArray(raw.treatedAsSentinel)
      ? { treatedAsSentinel: raw.treatedAsSentinel as string[] }
      : {}),
    ...(raw.numericVerdict && typeof raw.numericVerdict === "object"
      ? { numericVerdict: raw.numericVerdict as GoldenRegressionEntry["numericVerdict"] }
      : {}),
    ...(typeof raw.privacyDecision === "string"
      ? { privacyDecision: raw.privacyDecision as PrivacyDecision }
      : {}),
    ...(typeof raw.conflictRoute === "string"
      ? { conflictRoute: raw.conflictRoute as GoldenRegressionEntry["conflictRoute"] }
      : {}),
    ...(raw.metricMixProtected && typeof raw.metricMixProtected === "object"
      ? { metricMixProtected: raw.metricMixProtected as GoldenRegressionEntry["metricMixProtected"] }
      : {}),
  };
}

/**
 * Domain-level persistence store for `clinic.rules.json` (atomic, versioned, hash-verified)
 * and append-only `golden_regression.jsonl` human decision ledger.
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
   */
  addDraft(candidate: ClinicRule): { rule: ClinicRule; file: ClinicRuleFile } {
    const rule = validateClinicRule(candidate);
    if (rule.stage !== "draft") {
      throw new ContractError(
        "ILLEGAL_TRANSITION",
        `New rules must enter store at stage 'draft' (received '${rule.stage}'); run backtest before promotion`,
      );
    }
    return withFileLock(this.rulesPath, () => {
      const current = this.readUnlocked();
      if (current.rules.some((r) => r.id === rule.id)) {
        throw new ContractError("SCHEMA_INVALID", `Rule id '${rule.id}' already exists`);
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
   * Enforces backtest prerequisites, contradiction force-gates, and canary -> enforced human/capability gates.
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
            });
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

  /**
   * Append one human decision record to append-only `golden_regression.jsonl`.
   */
  appendRegression(
    input: Omit<GoldenRegressionEntry, "entryId" | "recordedAt"> & {
      entryId?: string;
      recordedAt?: string;
    },
  ): GoldenRegressionEntry {
    const entry: GoldenRegressionEntry = {
      ...input,
      entryId: input.entryId?.trim() || `reg-${randomUUID()}`,
      recordedAt: input.recordedAt ?? new Date().toISOString(),
    };
    if (!isJsonInput(entry)) {
      throw new ContractError("SCHEMA_INVALID", "Golden regression entry must be plain JSON");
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
  }

  /**
   * Read all historical human decision entries from `golden_regression.jsonl`.
   */
  readRegressions(): GoldenRegressionEntry[] {
    if (!fs.existsSync(this.regressionPath)) return [];
    const lines = fs
      .readFileSync(this.regressionPath, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    return lines.map((line, idx) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new ContractError(
          "SCHEMA_INVALID",
          `Malformed JSON at golden_regression.jsonl line ${idx + 1}`,
        );
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new ContractError(
          "SCHEMA_INVALID",
          `Invalid golden regression entry at line ${idx + 1}`,
        );
      }
      return normalizeLegacyRegressionRecord(parsed as Record<string, unknown>, idx);
    });
  }
}
