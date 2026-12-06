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

export interface RuleBacktestAnchor {
  regressionCount: number;
  regressionHead: string;
  recordedAt: string;
}

export interface ClinicRuleFile {
  schemaVersion: "1.0";
  version: number;
  updatedAt: string;
  rules_sha256: string;
  rules: ClinicRule[];
  backtestAnchors?: Record<string, RuleBacktestAnchor>;
}

export interface RuleStageTransitionOptions {
  backtestSummary?: { passed: number; failed: number; contradictions: number };
  /** Optional regression ledger anchor captured before async backtestRule() started; verified under file lock. */
  expectedAnchor?: RuleBacktestAnchor;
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

const STALE_LOCK_AGE_MS = 30_000;

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

function inspectLockOwner(lockPath: string): { exists: boolean; livePid: boolean; stale: boolean } {
  try {
    const stat = fs.statSync(lockPath);
    const now = Date.now();
    let parsedPid: number | undefined;
    try {
      const raw = fs.readFileSync(lockPath, "utf8");
      const parsed = JSON.parse(raw) as { pid?: unknown };
      if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
        parsedPid = parsed.pid;
      }
    } catch {
      // Malformed or partial lock file
    }
    if (parsedPid !== undefined) {
      if (isPidAlive(parsedPid)) return { exists: true, livePid: true, stale: false };
      return { exists: true, livePid: false, stale: true };
    }
    return { exists: true, livePid: false, stale: now - stat.mtimeMs > STALE_LOCK_AGE_MS };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false, livePid: false, stale: false };
    }
    return { exists: true, livePid: false, stale: false };
  }
}

function tryRecoverStaleLock(lockPath: string): boolean {
  const pre = inspectLockOwner(lockPath);
  if (!pre.exists) return true;
  if (pre.livePid || !pre.stale) return false;

  // Serialize stale-lock re-inspection + unlink via an exclusive `.recovery` mutex so
  // concurrent processes cannot unlink a newly created live lock after a racing recovery.
  const recoveryPath = `${lockPath}.recovery`;
  const recoveryToken = randomUUID();
  let recFd: number | undefined;
  try {
    recFd = fs.openSync(recoveryPath, "wx", 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") return false;
    const recState = inspectLockOwner(recoveryPath);
    if (recState.livePid || !recState.stale) return false;
    unlinkQuiet(recoveryPath);
    try {
      recFd = fs.openSync(recoveryPath, "wx", 0o600);
    } catch {
      return false;
    }
  }
  try {
    fs.writeFileSync(
      recFd,
      JSON.stringify({ pid: process.pid, lockToken: recoveryToken, createdAt: new Date().toISOString() }),
    );
    fs.fsyncSync(recFd);
    fs.closeSync(recFd);
    recFd = undefined;

    const post = inspectLockOwner(lockPath);
    if (!post.exists) return true;
    if (post.livePid || !post.stale) return false;
    unlinkQuiet(lockPath);
    return true;
  } finally {
    if (recFd !== undefined) {
      try {
        fs.closeSync(recFd);
      } catch {
        // ignore close failure
      }
    }
    unlinkOwnedLock(recoveryPath, recoveryToken);
  }
}

function unlinkOwnedLock(lockPath: string, expectedToken: string): void {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as { lockToken?: unknown };
    if (parsed.lockToken === expectedToken) {
      unlinkQuiet(lockPath);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      // Lock was replaced or unreadable; do not unlink another holder's lock
    }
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
      if (tryRecoverStaleLock(lockPath)) {
        try {
          fd = fs.openSync(lockPath, "wx", 0o600);
        } catch (retryErr) {
          if ((retryErr as NodeJS.ErrnoException).code === "EEXIST") {
            throw new ContractError("STALE_CASE_VERSION", "Rule store busy; retry shortly");
          }
          throw retryErr;
        }
      } else {
        throw new ContractError("STALE_CASE_VERSION", "Rule store busy; retry shortly");
      }
    } else {
      throw err;
    }
  }
  const lockToken = randomUUID();
  try {
    fs.writeFileSync(
      fd,
      JSON.stringify({ pid: process.pid, lockToken, createdAt: new Date().toISOString() }),
    );
    fs.fsyncSync(fd);
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } finally {
      unlinkOwnedLock(lockPath, lockToken);
    }
  }
}

function findActiveRuleConflict(
  candidate: ClinicRule,
  existingRules: readonly ClinicRule[],
): string | null {
  if (!candidate.enabled || (candidate.stage !== "canary" && candidate.stage !== "enforced")) {
    return null;
  }
  for (const other of existingRules) {
    if (other.id === candidate.id) continue;
    if (!other.enabled || (other.stage !== "canary" && other.stage !== "enforced")) continue;
    if (other.type !== candidate.type) continue;

    switch (candidate.type) {
      case "column_privacy_policy": {
        if (
          other.type === "column_privacy_policy" &&
          other.column.trim() === candidate.column.trim() &&
          other.decision !== candidate.decision
        ) {
          return `Conflicting active column_privacy_policy on column '${candidate.column}': '${candidate.decision}' conflicts with active rule '${other.id}' ('${other.decision}')`;
        }
        break;
      }
      case "sentinel_override": {
        if (other.type === "sentinel_override" && other.column.trim() === candidate.column.trim()) {
          const candExcl = new Set((candidate.excludeTokens ?? []).map((t) => t.trim().toLowerCase()));
          const candIncl = new Set((candidate.includeTokens ?? []).map((t) => t.trim().toLowerCase()));
          const otherExcl = new Set((other.excludeTokens ?? []).map((t) => t.trim().toLowerCase()));
          const otherIncl = new Set((other.includeTokens ?? []).map((t) => t.trim().toLowerCase()));
          for (const tok of candExcl) {
            if (otherIncl.has(tok)) {
              return `Conflicting active sentinel_override on column '${candidate.column}': excludeTokens '${tok}' conflicts with includeTokens in active rule '${other.id}'`;
            }
          }
          for (const tok of candIncl) {
            if (otherExcl.has(tok)) {
              return `Conflicting active sentinel_override on column '${candidate.column}': includeTokens '${tok}' conflicts with excludeTokens in active rule '${other.id}'`;
            }
          }
        }
        break;
      }
      case "conflict_routing_policy": {
        if (other.type === "conflict_routing_policy" && other.route !== candidate.route) {
          const otherPat = other.findingPattern.trim();
          const candPat = candidate.findingPattern.trim();
          if (otherPat === candPat || otherPat.startsWith(candPat) || candPat.startsWith(otherPat)) {
            return `Conflicting active conflict_routing_policy on overlapping pattern '${candidate.findingPattern}' / '${other.findingPattern}': '${candidate.route}' conflicts with active rule '${other.id}' ('${other.route}')`;
          }
        }
        break;
      }
      case "metric_mix_guard": {
        if (
          other.type === "metric_mix_guard" &&
          other.valueColumn.trim() === candidate.valueColumn.trim() &&
          other.requireFilterOnAggregate !== candidate.requireFilterOnAggregate
        ) {
          const candDims = new Set([
            candidate.dimensionColumn.trim(),
            ...(candidate.dimensionColumns ?? []).map((d) => d.trim()),
          ]);
          const otherDims = [
            other.dimensionColumn.trim(),
            ...(other.dimensionColumns ?? []).map((d) => d.trim()),
          ];
          const overlapping = otherDims.find((d) => candDims.has(d));
          if (overlapping) {
            return `Conflicting active metric_mix_guard on '${candidate.valueColumn}'/'${overlapping}' with active rule '${other.id}'`;
          }
        }
        break;
      }
      case "numeric_guard":
        break;
    }
  }
  return null;
}

function assertCapabilityBindingMatches(
  binding: Omit<CapabilityBinding, "purpose">,
  ruleId: string,
  stage: RuleStage,
): void {
  if (binding.ruleId !== undefined && binding.ruleId !== ruleId) {
    throw new ContractError(
      "CAPABILITY_REQUIRED",
      `Capability binding ruleId '${binding.ruleId}' does not match target rule '${ruleId}'`,
    );
  }
  if (binding.stage !== undefined && binding.stage !== stage) {
    throw new ContractError(
      "CAPABILITY_REQUIRED",
      `Capability binding stage '${binding.stage}' does not match target stage '${stage}'`,
    );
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

function isValidBacktestAnchor(a: unknown): a is RuleBacktestAnchor {
  if (!a || typeof a !== "object" || Array.isArray(a)) return false;
  const obj = a as Record<string, unknown>;
  return (
    typeof obj.regressionCount === "number" &&
    Number.isInteger(obj.regressionCount) &&
    obj.regressionCount >= 0 &&
    typeof obj.regressionHead === "string" &&
    /^[0-9a-f]{64}$/.test(obj.regressionHead) &&
    typeof obj.recordedAt === "string"
  );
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

    let backtestAnchors: Record<string, RuleBacktestAnchor> | undefined;
    if (obj.backtestAnchors !== undefined) {
      if (!obj.backtestAnchors || typeof obj.backtestAnchors !== "object" || Array.isArray(obj.backtestAnchors)) {
        throw new ContractError("SCHEMA_INVALID", "Invalid backtestAnchors in clinic.rules.json");
      }
      backtestAnchors = {};
      for (const [k, rawAnchor] of Object.entries(obj.backtestAnchors as Record<string, unknown>)) {
        if (!rawAnchor || typeof rawAnchor !== "object" || Array.isArray(rawAnchor)) {
          throw new ContractError("SCHEMA_INVALID", `Invalid backtestAnchor entry for '${k}'`);
        }
        const a = rawAnchor as Record<string, unknown>;
        if (
          typeof a.regressionCount !== "number" ||
          !Number.isInteger(a.regressionCount) ||
          a.regressionCount < 0 ||
          typeof a.regressionHead !== "string" ||
          !/^[0-9a-f]{64}$/.test(a.regressionHead) ||
          typeof a.recordedAt !== "string"
        ) {
          throw new ContractError("SCHEMA_INVALID", `Malformed backtestAnchor fields for '${k}'`);
        }
        backtestAnchors[k] = {
          regressionCount: a.regressionCount,
          regressionHead: a.regressionHead,
          recordedAt: a.recordedAt,
        };
      }
    }

    return {
      schemaVersion: "1.0",
      version: obj.version,
      updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : "",
      rules_sha256: expectedHash,
      rules,
      ...(backtestAnchors ? { backtestAnchors } : {}),
    };
  }

  private withUnifiedLock<T>(fn: () => T): T {
    // ALWAYS lock BOTH resolved rulesPath and resolved regressionPath in canonical lexicographical
    // order (even when co-located in the same directory) so custom domain rules files (e.g.
    // `domain.rules.json`) and CLI `appendHumanGoldenRegression` serialize on the exact same
    // `${path.resolve(regressionPath)}.lock` without any deadlock risk.
    const rulesTarget = path.resolve(this.rulesPath);
    const regTarget = path.resolve(this.regressionPath);
    if (rulesTarget === regTarget) {
      return withFileLock(rulesTarget, fn);
    }
    const ordered = [rulesTarget, regTarget].sort();
    return withFileLock(ordered[0], () => withFileLock(ordered[1], fn));
  }

  private currentRegressionAnchorUnlocked(): RuleBacktestAnchor {
    const entries = this.readRegressionsUnlocked();
    return {
      regressionCount: entries.length,
      regressionHead: entries.at(-1)?.entryHash ?? ZERO_HASH,
      recordedAt: new Date().toISOString(),
    };
  }

  /**
   * Read the current golden_regression.jsonl head anchor so callers can capture it BEFORE
   * running an asynchronous `backtestRule()` and pass it as `expectedAnchor` when recording
   * the backtest summary or transitioning to `backtested`.
   */
  getRegressionAnchor(): RuleBacktestAnchor {
    return this.currentRegressionAnchorUnlocked();
  }

  read(): ClinicRuleFile {
    return this.readUnlocked();
  }

  getRule(ruleId: string): ClinicRule | undefined {
    return this.readUnlocked().rules.find((r) => r.id === ruleId);
  }

  getActiveRules(options?: { includeCanary?: boolean }): ClinicRule[] {
    // Order canary before enforced so last-write-wins overlay loops in probes/state-machine
    // always give enforced rules precedence over canary rules.
    return this.readUnlocked()
      .rules.filter((r) => isRuleActive(r, options))
      .sort((a, b) => {
        const rankA = a.stage === "enforced" ? 1 : 0;
        const rankB = b.stage === "enforced" ? 1 : 0;
        if (rankA !== rankB) return rankA - rankB;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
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
    return this.withUnifiedLock(() => {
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
        ...(current.backtestAnchors ? { backtestAnchors: { ...current.backtestAnchors } } : {}),
      };
      writeJsonAtomic(this.rulesPath, nextFile);
      return { rule, file: nextFile };
    });
  }

  /**
   * Record a freshly computed backtest summary for a rule in `draft`, `backtested`, or `canary`
   * stage, binding it to the current `golden_regression.jsonl` ledger head so subsequent promotions
   * can detect stale backtests if new human decisions were appended in the meantime.
   */
  recordBacktestSummary(
    ruleId: string,
    backtestSummary: { passed: number; failed: number; contradictions: number },
    options?: { expectedAnchor?: RuleBacktestAnchor },
  ): { rule: ClinicRule; file: ClinicRuleFile } {
    if (!isValidBacktestSummary(backtestSummary)) {
      throw new ContractError("SCHEMA_INVALID", "Invalid backtestSummary");
    }
    if (options?.expectedAnchor !== undefined && !isValidBacktestAnchor(options.expectedAnchor)) {
      throw new ContractError("SCHEMA_INVALID", "Invalid expectedAnchor");
    }
    return this.withUnifiedLock(() => {
      const current = this.readUnlocked();
      const idx = current.rules.findIndex((r) => r.id === ruleId);
      if (idx === -1) {
        throw new ContractError("SCHEMA_INVALID", `Unknown rule id '${ruleId}'`);
      }
      const existing = current.rules[idx];
      if (existing.stage === "enforced" || existing.stage === "archived") {
        throw new ContractError(
          "ILLEGAL_TRANSITION",
          `Cannot re-record backtestSummary for rule '${ruleId}' in stage '${existing.stage}'`,
        );
      }
      const anchor = this.currentRegressionAnchorUnlocked();
      if (
        options?.expectedAnchor &&
        (options.expectedAnchor.regressionCount !== anchor.regressionCount ||
          options.expectedAnchor.regressionHead !== anchor.regressionHead)
      ) {
        throw new ContractError(
          "STALE_CASE_VERSION",
          `Golden regression ledger changed during backtest for rule '${ruleId}' (expected ${options.expectedAnchor.regressionCount} entries / head ${options.expectedAnchor.regressionHead.slice(0, 12)}, found ${anchor.regressionCount} entries / head ${anchor.regressionHead.slice(0, 12)}); re-run backtest`,
        );
      }
      const updatedRule = validateClinicRule({
        ...existing,
        backtestSummary: { ...backtestSummary },
      });
      const nextRules = [...current.rules];
      nextRules[idx] = updatedRule;
      const nextAnchors: Record<string, RuleBacktestAnchor> = {
        ...(current.backtestAnchors ?? {}),
        [ruleId]: anchor,
      };
      const nextFile: ClinicRuleFile = {
        schemaVersion: "1.0",
        version: current.version + 1,
        updatedAt: new Date().toISOString(),
        rules_sha256: computeRulesetSha256(nextRules),
        rules: nextRules,
        backtestAnchors: nextAnchors,
      };
      writeJsonAtomic(this.rulesPath, nextFile);
      return { rule: updatedRule, file: nextFile };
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
    return this.withUnifiedLock(() => {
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
        if (toStage !== "backtested") {
          throw new ContractError(
            "ILLEGAL_TRANSITION",
            `backtestSummary may only be updated when transitioning to 'backtested' (attempted on '${toStage}')`,
          );
        }
        if (!isValidBacktestSummary(options.backtestSummary)) {
          throw new ContractError("SCHEMA_INVALID", "Invalid backtestSummary");
        }
        nextSummary = { ...options.backtestSummary };
      }

      let nextAnchors: Record<string, RuleBacktestAnchor> | undefined = current.backtestAnchors
        ? { ...current.backtestAnchors }
        : undefined;

      if (toStage === "backtested") {
        if (!nextSummary) {
          throw new ContractError(
            "SCHEMA_INVALID",
            "backtestSummary is required to transition rule to 'backtested'",
          );
        }
        if (options?.expectedAnchor !== undefined && !isValidBacktestAnchor(options.expectedAnchor)) {
          throw new ContractError("SCHEMA_INVALID", "Invalid expectedAnchor");
        }
        const currentAnchor = this.currentRegressionAnchorUnlocked();
        if (
          options?.expectedAnchor &&
          (options.expectedAnchor.regressionCount !== currentAnchor.regressionCount ||
            options.expectedAnchor.regressionHead !== currentAnchor.regressionHead)
        ) {
          throw new ContractError(
            "STALE_CASE_VERSION",
            `Golden regression ledger changed during backtest for rule '${ruleId}' (expected ${options.expectedAnchor.regressionCount} entries / head ${options.expectedAnchor.regressionHead.slice(0, 12)}, found ${currentAnchor.regressionCount} entries / head ${currentAnchor.regressionHead.slice(0, 12)}); re-run backtest`,
          );
        }
        nextAnchors = {
          ...(nextAnchors ?? {}),
          [ruleId]: currentAnchor,
        };
      }

      if (toStage === "canary" || toStage === "enforced") {
        const recordedAnchor = nextAnchors?.[ruleId];
        if (recordedAnchor) {
          const currentAnchor = this.currentRegressionAnchorUnlocked();
          if (
            recordedAnchor.regressionCount !== currentAnchor.regressionCount ||
            recordedAnchor.regressionHead !== currentAnchor.regressionHead
          ) {
            throw new ContractError(
              "STALE_CASE_VERSION",
              `Golden regression ledger changed since rule '${ruleId}' was backtested (expected ${recordedAnchor.regressionCount} entries / head ${recordedAnchor.regressionHead.slice(0, 12)}, found ${currentAnchor.regressionCount} entries / head ${currentAnchor.regressionHead.slice(0, 12)}); re-run backtest before promotion`,
            );
          }
        }
      }

      if (toStage === "canary") {
        if (!nextSummary) {
          throw new ContractError(
            "ILLEGAL_TRANSITION",
            "Rule must complete backtesting before entering 'canary'",
          );
        }
        if (nextSummary.contradictions > 0 || nextSummary.failed > 0) {
          if (!options?.force) {
            throw new ContractError(
              "CAPABILITY_REQUIRED",
              `Rule '${ruleId}' has ${nextSummary.contradictions} contradiction(s) and ${nextSummary.failed} failed regression check(s); explicit force override is required`,
            );
          }
          if (authority) {
            if (!options.capabilityToken || !options.capabilityBinding) {
              throw new ContractError(
                "CAPABILITY_REQUIRED",
                "force_commit capability token and binding required when contradictions > 0 or failed > 0",
              );
            }
            assertCapabilityBindingMatches(options.capabilityBinding, ruleId, "canary");
            authority.consume(options.capabilityToken, {
              ...options.capabilityBinding,
              purpose: "force_commit",
              ruleId,
              stage: "canary",
            });
          } else if (options.actor !== "human-operator" || options.confirmed !== true) {
            throw new ContractError(
              "CAPABILITY_REQUIRED",
              "Force-committing a rule with contradictions or failed checks to 'canary' requires actor='human-operator' and confirmed=true when no CapabilityAuthority is configured",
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
          assertCapabilityBindingMatches(options.capabilityBinding, ruleId, "enforced");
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

      const activeConflict = findActiveRuleConflict(updatedRule, current.rules);
      if (activeConflict) {
        throw new ContractError("ILLEGAL_TRANSITION", activeConflict);
      }

      const nextRules = [...current.rules];
      nextRules[idx] = updatedRule;
      const nextFile: ClinicRuleFile = {
        schemaVersion: "1.0",
        version: current.version + 1,
        updatedAt: new Date().toISOString(),
        rules_sha256: computeRulesetSha256(nextRules),
        rules: nextRules,
        ...(nextAnchors ? { backtestAnchors: nextAnchors } : {}),
      };
      writeJsonAtomic(this.rulesPath, nextFile);
      return { rule: updatedRule, file: nextFile };
    });
  }

  /**
   * Toggle enabled flag on a non-archived rule.
   */
  setEnabled(ruleId: string, enabled: boolean): { rule: ClinicRule; file: ClinicRuleFile } {
    return this.withUnifiedLock(() => {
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
      if (enabled) {
        const activeConflict = findActiveRuleConflict(updated, current.rules);
        if (activeConflict) {
          throw new ContractError("ILLEGAL_TRANSITION", activeConflict);
        }
      }
      const nextRules = [...current.rules];
      nextRules[idx] = updated;
      const nextFile: ClinicRuleFile = {
        schemaVersion: "1.0",
        version: current.version + 1,
        updatedAt: new Date().toISOString(),
        rules_sha256: computeRulesetSha256(nextRules),
        rules: nextRules,
        ...(current.backtestAnchors ? { backtestAnchors: { ...current.backtestAnchors } } : {}),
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

  private appendRegressionUnlocked(input: GoldenRegressionInput): GoldenRegressionEntry {
    const existing = this.readRegressionsUnlocked();
    const seq = existing.length + 1;
    const prevHash = existing.at(-1)?.entryHash ?? ZERO_HASH;
    // Strip any stray chain fields so caller-supplied entryHash/seq/prevHash cannot poison the hash body
    const {
      entryHash: _ignoredEntryHash,
      seq: _ignoredSeq,
      prevHash: _ignoredPrevHash,
      ...sanitizedInput
    } = input as GoldenRegressionInput & {
      entryHash?: unknown;
      seq?: unknown;
      prevHash?: unknown;
    };
    const body: Omit<GoldenRegressionEntry, "entryHash"> = {
      ...sanitizedInput,
      seq,
      prevHash,
      entryId: sanitizedInput.entryId?.trim() || `reg-${randomUUID()}`,
      recordedAt: sanitizedInput.recordedAt ?? new Date().toISOString(),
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
    let needsLeadingNewline = false;
    if (fs.existsSync(this.regressionPath)) {
      const st = fs.statSync(this.regressionPath);
      if (st.size > 0) {
        const checkFd = fs.openSync(this.regressionPath, "r");
        try {
          const tail = Buffer.alloc(1);
          fs.readSync(checkFd, tail, 0, 1, st.size - 1);
          needsLeadingNewline = tail[0] !== 0x0a;
        } finally {
          fs.closeSync(checkFd);
        }
      }
    }
    const fd = fs.openSync(this.regressionPath, "a", 0o600);
    try {
      const prefix = needsLeadingNewline ? "\n" : "";
      fs.writeSync(fd, `${prefix}${JSON.stringify(entry)}\n`, undefined, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return entry;
  }

  /**
   * Append one schema-validated, hash-chained human decision record to `golden_regression.jsonl`.
   */
  appendRegression(input: GoldenRegressionInput): GoldenRegressionEntry {
    if (!isJsonInput(input)) {
      throw new ContractError("SCHEMA_INVALID", "Golden regression entry must be plain JSON");
    }
    return this.withUnifiedLock(() => this.appendRegressionUnlocked(input));
  }

  /**
   * Append directly under `${path.resolve(regressionPath)}.lock` without touching an unrelated
   * default `clinic.rules.json.lock`, serializing cleanly with any RuleStore sharing that ledger.
   */
  appendRegressionLedgerOnly(input: GoldenRegressionInput): GoldenRegressionEntry {
    if (!isJsonInput(input)) {
      throw new ContractError("SCHEMA_INVALID", "Golden regression entry must be plain JSON");
    }
    return withFileLock(path.resolve(this.regressionPath), () => this.appendRegressionUnlocked(input));
  }

  /**
   * Read and strictly verify all historical human decision entries from `golden_regression.jsonl`.
   * Fails closed on invalid schema, unknown decisions, or broken hash chain.
   */
  readRegressions(): GoldenRegressionEntry[] {
    return this.readRegressionsUnlocked();
  }
}

/**
 * Append a golden regression record directly using the shared `${path.resolve(regressionPath)}.lock`
 * so CLI/state-machine writers serialize cleanly with any custom `*.rules.json` RuleStore.
 */
export function appendRegressionLocked(
  regressionPath: string,
  input: GoldenRegressionInput,
): GoldenRegressionEntry {
  const absReg = path.resolve(regressionPath);
  const store = new RuleStore(path.dirname(absReg), { regressionPath: absReg });
  return store.appendRegressionLedgerOnly(input);
}
