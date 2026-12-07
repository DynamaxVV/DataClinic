import { createHash } from "node:crypto";
import path from "node:path";
import type {
  CaseCandidateOption,
  GateCaseFile,
  GateDecisionManifest,
  HumanCaseDecisionInput,
  PrivacyMode,
  RepairOp,
  Selector,
  TableProfile,
  VerifiedFinding,
} from "./types.js";
import {
  AMBIGUOUS_SENTINEL_TOKENS,
  DEFAULT_SENTINEL_TOKENS,
  UNAMBIGUOUS_SENTINEL_TOKENS,
  validateRepairOpSchema,
} from "./dsl.js";
import { canonicalJson, type Case } from "./contracts/case.js";
import { ContractError } from "./contracts/envelope.js";
import type { PrivacyDecision } from "./contracts/privacy.js";
import type { ClinicRule } from "./contracts/rule.js";
import { isDeterministicProbeFinding } from "./inspect/agent-scan.js";
import type { ProbePolicyOverlays } from "./inspect/probes.js";
import {
  isPremaskedPrivacyReviewFindingId,
} from "./privacy/premasked-review.js";
import { columnKind } from "./privacy/detectors/column-rules.js";
import { appendRegressionLocked } from "./rules/store.js";

const AMBIGUOUS_SENTINEL_LOWER = new Set(
  AMBIGUOUS_SENTINEL_TOKENS.map((t) => t.trim().toLowerCase()),
);
const UNAMBIGUOUS_SENTINEL_LOWER = new Set(
  UNAMBIGUOUS_SENTINEL_TOKENS.map((t) => t.trim().toLowerCase()),
);
const DEFAULT_SENTINEL_LOWER = new Set(
  DEFAULT_SENTINEL_TOKENS.map((t) => t.trim().toLowerCase()),
);

interface ColumnSentinelAnalysis {
  includeTokens: string[];
  excludeTokens: string[];
  unresolvedAmbiguousTokens: string[];
  allUnincludedAmbiguousTokens: string[];
  hasUnresolvedAmbiguous: boolean;
  hasUnobservedDistinct: boolean;
  hasUnambiguousOrIncluded: boolean;
  isAmbiguousOnly: boolean;
}

function analyzeColumnSentinels(
  profile: TableProfile,
  finding: VerifiedFinding,
  colName: string,
  rules?: readonly ClinicRule[],
): ColumnSentinelAnalysis {
  // Process canary before enforced so enforced takes precedence over canary
  const matchingRules = (rules ?? [])
    .filter(
      (r): r is Extract<ClinicRule, { type: "sentinel_override" }> =>
        r.type === "sentinel_override" &&
        r.column === colName &&
        r.enabled !== false &&
        r.stage !== "archived",
    )
    .sort((a, b) => {
      const rank = (stage: ClinicRule["stage"]): number =>
        stage === "enforced" ? 2 : stage === "canary" ? 1 : 0;
      return rank(a.stage) - rank(b.stage);
    });

  const excludedMap = new Map<string, string>();
  const includedMap = new Map<string, string>();
  for (const rule of matchingRules) {
    for (const raw of rule.excludeTokens ?? []) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      excludedMap.set(lower, trimmed);
      includedMap.delete(lower);
    }
    for (const raw of rule.includeTokens ?? []) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      includedMap.set(lower, trimmed);
      excludedMap.delete(lower);
    }
  }

  const excludeZanwuPrefix = excludedMap.has("暂无") || excludedMap.has("暂无*");
  const observed = new Set<string>();
  const colStats = profile.columns.find((c) => c.name === colName);
  for (const row of finding.sampleRows ?? []) {
    const val = row?.[colName];
    if (typeof val === "string" && val.trim() !== "") observed.add(val.trim());
  }
  for (const tv of colStats?.topValues ?? []) {
    if (tv.value.trim() !== "") observed.add(tv.value.trim());
  }
  for (const pb of colStats?.patternSketch ?? []) {
    for (const ex of pb.examples) {
      if (ex.trim() !== "") observed.add(ex.trim());
    }
  }
  for (const row of profile.sampleRows ?? []) {
    const val = row?.[colName];
    if (typeof val === "string" && val.trim() !== "") observed.add(val.trim());
  }

  // Compute coverage strictly from colStats.topValues (never mixing truncated topValues/patternSketch
  // with raw sampleRows into observed.size) and fail closed if any topValues entry was truncated (>=80 chars / '…').
  const distinctTop = new Set(
    (colStats?.topValues ?? []).map((tv) => tv.value.trim()).filter(Boolean),
  );
  const hasUnobservedDistinct =
    !colStats ||
    distinctTop.size < colStats.distinctCount ||
    [...distinctTop].some((v) => v.length >= 80 || v.endsWith("…"));

  const unresolvedAmbiguousMap = new Map<string, string>();
  let hasUnambiguous = false;
  let hasExplicitInclude = false;

  for (const token of observed) {
    const lower = token.toLowerCase();
    if (excludedMap.has(lower)) continue;
    if (includedMap.has(lower)) {
      hasExplicitInclude = true;
      continue;
    }
    if (UNAMBIGUOUS_SENTINEL_LOWER.has(lower) || (!excludeZanwuPrefix && token.startsWith("暂无"))) {
      hasUnambiguous = true;
      continue;
    }
    if (AMBIGUOUS_SENTINEL_LOWER.has(lower)) {
      unresolvedAmbiguousMap.set(lower, token);
    }
  }

  const unresolvedAmbiguousTokens = [...unresolvedAmbiguousMap.values()];
  const allUnincludedAmbiguousTokens = AMBIGUOUS_SENTINEL_TOKENS.filter(
    (t) => !includedMap.has(t.trim().toLowerCase()),
  );
  const hasUnresolvedAmbiguous = unresolvedAmbiguousTokens.length > 0;
  const hasUnambiguousOrIncluded = hasUnambiguous || hasExplicitInclude;

  return {
    includeTokens: [...includedMap.values()],
    excludeTokens: [...excludedMap.values()],
    unresolvedAmbiguousTokens,
    allUnincludedAmbiguousTokens,
    hasUnresolvedAmbiguous,
    hasUnobservedDistinct,
    hasUnambiguousOrIncluded,
    isAmbiguousOnly: hasUnresolvedAmbiguous && !hasUnambiguousOrIncluded,
  };
}

function computeFindingFingerprint(f: VerifiedFinding): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        id: f.id,
        kind: f.kind,
        columns: f.columns,
        affectedCount: f.affectedCount,
        matchedIds: [...(f.matchedIds ?? [])].map(String).sort(),
        rootCause: f.rootCause,
      }),
    )
    .digest("hex")
    .slice(0, 16);
}

function extractCaseNote(c: Case): string | undefined {
  const fromEvidence = [...(c.evidence ?? [])]
    .reverse()
    .find(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        typeof (entry as { reason?: unknown }).reason === "string" &&
        (entry as { reason: string }).reason.trim().length > 0,
    ) as { reason?: string } | undefined;
  if (fromEvidence?.reason?.trim()) return fromEvidence.reason.trim();
  if (typeof c.uiHints?.note === "string" && c.uiHints.note.trim()) {
    return c.uiHints.note.trim();
  }
  return undefined;
}

function extractQuotedTokensSimple(text: string): string[] {
  const tokens: string[] = [];
  const patterns = [
    /['‘’]([^'‘’\n]{1,32})['‘’]/g,
    /["“”]([^"“”\n]{1,32})["“”]/g,
    /「([^」\n]{1,32})」/g,
    /『([^』\n]{1,32})』/g,
    /`([^`\n]{1,32})`/g,
  ];
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      const tok = m[1]?.trim();
      if (tok && !tokens.includes(tok)) tokens.push(tok);
    }
  }
  return tokens;
}

function dedupeNonEmpty(items: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    const s = raw.trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Detect deterministic zero-padding dictionary drift inside a low-cardinality column
 * (e.g. "2" vs "02" or "1" vs "01") so we can offer a clean MapDictionaryValue option.
 */
function inferZeroPadMapping(
  profile: TableProfile,
  colName: string,
): Record<string, string> | null {
  const col = profile.columns.find((c) => c.name === colName);
  if (!col || col.topValues.length < 2 || col.distinctCount > 20) return null;

  const byNumeric = new Map<number, { value: string; count: number }[]>();
  for (const tv of col.topValues) {
    const trimmed = tv.value.trim();
    if (!/^\d+$/.test(trimmed)) continue;
    const num = Number(trimmed);
    const list = byNumeric.get(num) ?? [];
    list.push({ value: trimmed, count: tv.count });
    byNumeric.set(num, list);
  }

  const mapping: Record<string, string> = {};
  for (const variants of byNumeric.values()) {
    if (variants.length < 2) continue;
    // Canonicalize toward the highest-frequency representation
    const sorted = [...variants].sort((a, b) => b.count - a.count || b.value.length - a.value.length);
    const canonical = sorted[0].value;
    for (let i = 1; i < sorted.length; i += 1) {
      mapping[sorted[i].value] = canonical;
    }
  }
  return Object.keys(mapping).length > 0 ? mapping : null;
}

/**
 * Build version-pinned GateCaseFiles from VerifiedFindings following the Three-Way Prescription:
 * 1. Deterministic format/schema noise -> `auto_recommend` (DropRedundantColumns / NormalizeColumnFormat)
 * 2. Low-cardinality code variants -> `hold_for_human` with MapDictionaryValue vs QuarantineRows
 * 3. Cross-row entity/topology/time/PK conflicts -> `hold_for_human` (YOUR CALL), strictly QuarantineRows (zero value-guessing!)
 */
export function buildGateCaseFiles(
  profile: TableProfile,
  findings: VerifiedFinding[],
  options?: { autoApproveDeterministic?: boolean; autoQuarantineConflicts?: boolean; rules?: readonly ClinicRule[] },
): GateCaseFile[] {
  const autoApprove = options?.autoApproveDeterministic !== false;
  const autoQuarantine = options?.autoQuarantineConflicts !== false;
  const ts = nowIso();

  return findings.map((f, idx): GateCaseFile => {
    const caseId = `case-${String(idx + 1).padStart(3, "0")}-${f.id}`;
    const candidateOptions: CaseCandidateOption[] = [];
    let routingGate: GateCaseFile["routingGate"] = "hold_for_human";

    const isDeterministicProbe = isDeterministicProbeFinding(f);

    // Whole-column pre-masked PII headers are deliberately not auto-released.
    // They become a human-only privacy case; approving the case can only happen
    // through an explicit privacy decision.
    if (isPremaskedPrivacyReviewFindingId(f.id) && f.columns.length === 1) {
      const column = f.columns[0];
      const kind = columnKind(column) ?? "NAME";
      const distinctNonEmpty =
        f.premaskedReview?.distinctNonEmpty ?? Math.max(1, f.affectedCount);
      const weakMaskCount = f.premaskedReview?.weakMaskCount ?? 0;
      return {
        caseId,
        findingId: f.id,
        sourceSha256: profile.sourceHash,
        kind: f.kind,
        severity: f.severity,
        routingGate: "hold_for_human",
        status: "pending_review",
        title: f.title,
        columns: f.columns,
        affectedCount: f.affectedCount,
        findingFingerprint: computeFindingFingerprint(f),
        options: [
          {
            key: "A",
            label: `确认放行：保留「${column}」整列${weakMaskCount > 0 ? "（当前掩码偏弱）" : ""}`,
            ops: [],
            privacyColumn: column,
            privacyDecision: "allow_expose",
          },
          {
            key: "B",
            label: `保持剥离：最终视图删除「${column}」整列（更安全）`,
            ops: [],
            privacyColumn: column,
            privacyDecision: "force_exclude",
          },
        ],
        selectedOptionKey: null,
        approvedOps: [],
        actor: "unassigned",
        privacyReview: {
          column,
          kind,
          distinctNonEmpty,
          weakMaskCount,
          sampleValues: f.premaskedReview?.sampleValues ?? [],
          recommendedDecision: "force_exclude",
        },
        updatedAt: ts,
      };
    }

    // Tier 1A: Empty / Unnamed redundant columns or exposed CDC columns
    if (
      isDeterministicProbe &&
      (f.id === "nonai-empty-or-unnamed-cols" || f.id === "nonai-all-sentinel-empty-col" || f.id === "nonai-exposed-cdc-cols") &&
      f.columns.length > 0
    ) {
      const droppable = f.columns.filter(
        (c) => c !== "_row_id" && c !== profile.primaryKey,
      );
      if (droppable.length > 0) {
        const allSentinelHasAmbiguous =
          f.id === "nonai-all-sentinel-empty-col" &&
          droppable.some((c) => {
            const info = analyzeColumnSentinels(profile, f, c, options?.rules);
            // Always hold for human if an ambiguous token is observed OR if bounded profiling did not
            // observe every distinct value in the column (unobserved non-sentinel or ambiguous tokens cannot be ruled out).
            return info.hasUnresolvedAmbiguous || info.hasUnobservedDistinct;
          });
        routingGate = allSentinelHasAmbiguous ? "hold_for_human" : "auto_recommend";
        candidateOptions.push({
          key: "A",
          label: `在可信视图中物理剥离冗余/技术列 [${droppable.join(", ")}]`,
          ops: [
            {
              op: "DropRedundantColumns",
              findingId: f.id,
              columns: droppable,
              reason: f.title,
            },
          ],
        });
      }
    }

    // Tier 1B: Deterministic `.0` floatification drift on integer-dominant column
    if (
      candidateOptions.length === 0 &&
      isDeterministicProbe &&
      f.id.startsWith("nonai-float-drift-") &&
      f.columns.length === 1 &&
      f.columns[0] !== profile.primaryKey
    ) {
      routingGate = "auto_recommend";
      candidateOptions.push({
        key: "A",
        label: `确定性剥离列「${f.columns[0]}」末尾 .0/.00 浮点后缀`,
        ops: [
          {
            op: "NormalizeColumnFormat",
            findingId: f.id,
            column: f.columns[0],
            rule: "strip_dot_zero",
            reason: f.title,
          },
        ],
      });
    }

    // Tier 1C: Deterministic sentinel / pseudo-null text -> canonical NULL
    if (
      candidateOptions.length === 0 &&
      isDeterministicProbe &&
      f.id.startsWith("nonai-sentinel-") &&
      f.columns.length === 1 &&
      f.columns[0] !== profile.primaryKey
    ) {
      const colName = f.columns[0];
      const sentinelInfo = analyzeColumnSentinels(profile, f, colName, options?.rules);
      const excludeWithAllAmbiguous = dedupeNonEmpty([
        ...sentinelInfo.excludeTokens,
        ...sentinelInfo.allUnincludedAmbiguousTokens,
      ]);
      if (sentinelInfo.hasUnresolvedAmbiguous && sentinelInfo.hasUnambiguousOrIncluded) {
        // Mixed unambiguous + unresolved ambiguous sentinels (e.g. "未知" + "无"):
        // Never auto-approve converting ambiguous tokens; hold for human with Option A (unambiguous only,
        // excluding ALL un-included AMBIGUOUS_SENTINEL_TOKENS so even rare unseen tokens stay untouched)
        // vs Option B (all sentinels, explicitly approved by human).
        routingGate = "hold_for_human";
        candidateOptions.push({
          key: "A",
          label: `仅将列「${colName}」中的无歧义伪空值归一为 NULL（保留 ${sentinelInfo.unresolvedAmbiguousTokens.map((t) => `'${t}'`).join("/")} 原值）`,
          ops: [
            {
              op: "NormalizeColumnFormat",
              findingId: f.id,
              column: colName,
              rule: "sentinel_to_null",
              ...(sentinelInfo.includeTokens.length > 0 ? { sentinelValues: sentinelInfo.includeTokens } : {}),
              ...(excludeWithAllAmbiguous.length > 0 ? { excludeSentinels: excludeWithAllAmbiguous } : {}),
              reason: f.title,
            },
          ],
        });
        candidateOptions.push({
          key: "B",
          label: `将列「${colName}」中全部伪空值（含 ${sentinelInfo.unresolvedAmbiguousTokens.map((t) => `'${t}'`).join("/")}）归一为规范 NULL`,
          ops: [
            {
              op: "NormalizeColumnFormat",
              findingId: f.id,
              column: colName,
              rule: "sentinel_to_null",
              ...(sentinelInfo.includeTokens.length > 0 ? { sentinelValues: sentinelInfo.includeTokens } : {}),
              ...(sentinelInfo.excludeTokens.length > 0 ? { excludeSentinels: sentinelInfo.excludeTokens } : {}),
              reason: f.title,
            },
          ],
        });
      } else if (sentinelInfo.isAmbiguousOnly) {
        // Ambiguous-only column (e.g. ONLY '无' observed): strictly hold_for_human so explicit human approval
        // converts the observed ambiguous token(s), while still excluding any OTHER unobserved ambiguous tokens.
        routingGate = "hold_for_human";
        const observedAmbLower = new Set(sentinelInfo.unresolvedAmbiguousTokens.map((t) => t.trim().toLowerCase()));
        const excludeUnobservedAmbiguous = dedupeNonEmpty([
          ...sentinelInfo.excludeTokens,
          ...sentinelInfo.allUnincludedAmbiguousTokens.filter(
            (t) => !observedAmbLower.has(t.trim().toLowerCase()),
          ),
        ]);
        candidateOptions.push({
          key: "A",
          label: `将列「${colName}」中的疑似语义占位词（${sentinelInfo.unresolvedAmbiguousTokens.map((t) => `'${t}'`).join("/")}）归一为规范 NULL（其余未观测歧义词保持原值）`,
          ops: [
            {
              op: "NormalizeColumnFormat",
              findingId: f.id,
              column: colName,
              rule: "sentinel_to_null",
              ...(sentinelInfo.includeTokens.length > 0 ? { sentinelValues: sentinelInfo.includeTokens } : {}),
              ...(excludeUnobservedAmbiguous.length > 0 ? { excludeSentinels: excludeUnobservedAmbiguous } : {}),
              reason: f.title,
            },
          ],
        });
      } else {
        // Auto-recommend unambiguous-only normalization: ALWAYS exclude all un-included AMBIGUOUS_SENTINEL_TOKENS
        // so rare unseen '无'/'-'/'--'/'/' outside topValues/sampleRows can never be silently converted to NULL.
        routingGate = "auto_recommend";
        candidateOptions.push({
          key: "A",
          label: `将列「${colName}」中的伪空值占位词（「暂无*」「未知」等）归一为规范 NULL`,
          ops: [
            {
              op: "NormalizeColumnFormat",
              findingId: f.id,
              column: colName,
              rule: "sentinel_to_null",
              ...(sentinelInfo.includeTokens.length > 0 ? { sentinelValues: sentinelInfo.includeTokens } : {}),
              ...(excludeWithAllAmbiguous.length > 0 ? { excludeSentinels: excludeWithAllAmbiguous } : {}),
              reason: f.title,
            },
          ],
        });
      }
    }

    if (isDeterministicProbe && f.id === "nonai-exact-dup-rows") {
      routingGate = "auto_recommend";
      candidateOptions.push({ key: "A", label: "精确去重，保留每组最早记录", ops: [{op: "DeduplicateExactRows", findingId: f.id, columns: profile.columns.map((c) => c.name).filter((c) => c !== "_row_id"), reason: f.title}] });
    }
    if (f.routingGate === "hold_for_human") routingGate = "hold_for_human";
    if (f.sourceRoles?.includes("route:hold_for_human")) routingGate = "hold_for_human";
    if (f.sourceRoles?.includes("route:quarantine")) routingGate = "hold_for_human";

    // Tier 2: Format / code dictionary variants (hold_for_human unless explicitly chosen)
    if (
      candidateOptions.length === 0 &&
      f.kind === "format_type" &&
      f.columns.length === 1 &&
      f.columns[0] !== profile.primaryKey
    ) {
      const zeroPadMap = inferZeroPadMapping(profile, f.columns[0]);
      if (zeroPadMap) {
        candidateOptions.push({
          key: "A",
          label: `按高频主编码映射归一（${Object.entries(zeroPadMap)
            .map(([k, v]) => `'${k}'→'${v}'`)
            .join(", ")}）`,
          ops: [
            {
              op: "MapDictionaryValue",
              findingId: f.id,
              column: f.columns[0],
              mapping: zeroPadMap,
              reason: f.title,
            },
          ],
        });
      }
    }

    // Tier 3 (Mandatory safety fallback & primary action for all entity/constraint/PK conflicts):
    // Never guess external truth values — physically isolate conflicting rows into `quarantine_conflicts`!
    // Mixed-metric findings are column-level aggregation guards enforced via `clinic.semantic.yaml` at query time,
    // never row-level defects; do not offer or auto-apply QuarantineRows unless explicitly routed by a rule.
    const isMalformedPseudoIds = f.id === "nonai-malformed-rows";
    const isMetricMix =
      f.id.startsWith("nonai-metric-mix-") || f.id.startsWith("rule-metric-mix-");
    const isDupPk = f.id.startsWith("nonai-dup-pk-");
    const isZeroSentinel = f.id.startsWith("nonai-zero-sentinel-");
    const isShareSum = f.id.startsWith("nonai-share-sum-");
    const isTimeInversion = f.id.startsWith("nonai-time-inversion-");
    const isNumericGuardRule = f.id.startsWith("rule-numeric-guard-");
    const explicitHold = Boolean(f.sourceRoles?.includes("route:hold_for_human"));
    const explicitQuarantine = Boolean(f.sourceRoles?.includes("route:quarantine"));
    const isExplicitRuleQuarantine =
      explicitQuarantine || (isNumericGuardRule && f.routingGate === "auto_recommend");
    const isFindingHeld =
      explicitHold ||
      (!isExplicitRuleQuarantine && !isTimeInversion && f.routingGate === "hold_for_human");
    const isPhysicalContradiction =
      isTimeInversion ||
      (f.kind === "entity_topology" && !isDupPk && f.routingGate !== "hold_for_human");
    const exceedsCircuitBreaker =
      !isExplicitRuleQuarantine &&
      profile.rowCount >= 20 &&
      f.affectedCount / profile.rowCount > 0.2;

    if (
      !isMalformedPseudoIds &&
      (!isMetricMix || explicitQuarantine) &&
      f.affectedCount < profile.rowCount
    ) {
      const qKey =
        candidateOptions.length === 0
          ? "Q"
          : candidateOptions.length === 1
            ? "B"
            : "C";
      const useMaterializedIds =
        f.selector.type === "sql" &&
        f.matchedIds.length > 0 &&
        (f.id.startsWith("nonai-xtab-") ||
          /\bref_[A-Za-z0-9_]+\b/i.test(f.selector.query) ||
          /^\s*WITH\b/i.test(f.selector.query));
      const quarantineSelector: Selector = useMaterializedIds
        ? { type: "ids", rowIds: f.matchedIds }
        : f.selector;
      candidateOptions.push({
        key: qKey,
        label: `物理隔离该 ${f.affectedCount} 行冲突/存疑记录至 quarantine_conflicts（严禁臆测覆盖真值）`,
        ops: [
          {
            op: "QuarantineRows",
            findingId: f.id,
            conflictKind: f.kind,
            selector: quarantineSelector,
            reason: `${f.title}（无外部权威真值源，按 Data Gate 铁律隔离待核）`,
          },
        ],
      });
    }

    candidateOptions.push({
      key: "SKIP",
      label: isMetricMix
        ? "保留原行并启用查询语义护栏（按口径维度拆维，禁止对不可加口径直接 SUM）"
        : "仅写入审计日志留痕，不改动视图行与列",
      ops: [],
    });

    // Determine initial disposition
    let status: GateCaseFile["status"] = "pending_review";
    let selectedOptionKey: string | null = null;
    let approvedOps: RepairOp[] = [];
    let actor: GateCaseFile["actor"] = "unassigned";

    if (routingGate === "auto_recommend" && autoApprove && candidateOptions[0]) {
      status = "approved_auto";
      selectedOptionKey = candidateOptions[0].key;
      approvedOps = candidateOptions[0].ops;
      actor = "deterministic-auto";
    } else if (
      autoQuarantine &&
      !isFindingHeld &&
      isDeterministicProbe &&
      !isMalformedPseudoIds &&
      f.affectedCount < profile.rowCount &&
      (isExplicitRuleQuarantine ||
        (!isMetricMix &&
          !isDupPk &&
          !isZeroSentinel &&
          !isShareSum &&
          isPhysicalContradiction &&
          !exceedsCircuitBreaker))
    ) {
      const qOpt = candidateOptions.find((o) =>
        o.ops.some((op) => op.op === "QuarantineRows"),
      );
      if (qOpt) {
        status = "quarantined";
        selectedOptionKey = qOpt.key;
        approvedOps = qOpt.ops;
        actor = "deterministic-auto";
      }
    }

    return {
      caseId,
      findingId: f.id,
      sourceSha256: profile.sourceHash,
      kind: f.kind,
      severity: f.severity,
      routingGate,
      status,
      title: f.title,
      columns: f.columns,
      affectedCount: f.affectedCount,
      findingFingerprint: computeFindingFingerprint(f),
      options: candidateOptions,
      selectedOptionKey,
      approvedOps,
      actor,
      updatedAt: ts,
    };
  });
}

/** Bridge the legacy repair representation and the versioned Studio contract. */
export function toStudioCases(cases: readonly GateCaseFile[]): Case[] {
  return cases.map(({caseId, findingId, sourceSha256, status, updatedAt, ...details}) => ({
    caseId, findingId, sourceSha256, updatedAt,
    status: status === "approved_auto" ? "AUTO_APPROVED" : status === "approved_human" ? "APPROVED" : status === "quarantined" ? "QUARANTINED" : status === "skipped" ? "ARCHIVED" : "AWAITING_HUMAN",
    uiHints: details,
  }));
}

function resolveCompiledPriorStatus(
  c: Case,
): "AUTO_APPROVED" | "APPROVED" | "QUARANTINED" | null {
  const approvedOps = c.uiHints?.approvedOps;
  if (
    approvedOps !== undefined &&
    (!Array.isArray(approvedOps) ||
      approvedOps.some(
        (op) =>
          !op ||
          typeof op !== "object" ||
          typeof (op as { op?: unknown }).op !== "string",
      ))
  ) {
    return null;
  }
  const transition = [...(c.evidence ?? [])]
    .reverse()
    .find(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        (entry as { transition?: unknown }).transition === "COMPILED",
    ) as { from?: unknown } | undefined;
  if (
    transition?.from === "AUTO_APPROVED" ||
    transition?.from === "APPROVED" ||
    transition?.from === "QUARANTINED"
  ) {
    return transition.from;
  }
  const prior = c.uiHints?.actor;
  const selected = c.uiHints?.selectedOptionKey;
  if (prior === "deterministic-auto" && typeof selected === "string") {
    return "AUTO_APPROVED";
  }
  if (prior === "human-operator" && typeof selected === "string") {
    return Array.isArray(approvedOps) &&
      approvedOps.some((op) => (op as { op?: unknown }).op === "QuarantineRows")
      ? "QUARANTINED"
      : "APPROVED";
  }
  return null;
}

export function studioCasesToGate(cases: readonly Case[], baseline: readonly GateCaseFile[]): GateCaseFile[] {
  return cases.map((c) => {
    const original = baseline.find((b) => b.findingId === c.findingId);
    if (!original || original.sourceSha256 !== c.sourceSha256) throw new Error(`Case ${c.caseId} does not match the current source findings`);
    if (["STALE", "DETECTED", "TRIALED"].includes(c.status)) throw new Error(`Case ${c.caseId} is not ready for compilation`);
    if (c.status === "AWAITING_HUMAN") return {...original, status: "pending_review", actor: "unassigned", selectedOptionKey: null, approvedOps: []};
    const note = extractCaseNote(c);
    let status = c.status;
    if (status === 'COMPILED') {
      const resolved = resolveCompiledPriorStatus(c);
      if (!resolved) throw new Error(`Compiled case ${c.caseId} has no recorded disposition`);
      status = resolved;
    }
    if (status === 'AUTO_APPROVED') {
      const key = c.uiHints?.selectedOptionKey;
      const option = original.options.find((o) => o.key === key && o.ops.length > 0);
      if (!option) throw new Error(`Auto-approved case ${c.caseId} has no applicable operation`);
      return {...original, status: 'approved_auto', actor: 'deterministic-auto', selectedOptionKey: option.key, approvedOps: option.ops, updatedAt: c.updatedAt};
    }
    if (status === "APPROVED" || status === "QUARANTINED") {
      const selectedKey = typeof c.uiHints?.selectedOptionKey === "string" ? c.uiHints.selectedOptionKey : undefined;
      const privacySelection = original.options.find(
        (option) =>
          option.privacyColumn &&
          option.privacyDecision &&
          option.key === selectedKey,
      );
      const inferredPrivacySelection =
        privacySelection ??
        original.options.find(
          (option) =>
            option.privacyColumn &&
            option.privacyDecision === (status === "QUARANTINED" ? "force_exclude" : "allow_expose"),
        );
      if (inferredPrivacySelection) {
        return {
          ...original,
          status: "approved_human",
          actor: "human-operator",
          selectedOptionKey: inferredPrivacySelection.key,
          approvedOps: [],
          ...(note ? { note } : {}),
          updatedAt: c.updatedAt,
        };
      }
      if (selectedKey === 'CUSTOM') {
        const ops = c.uiHints?.approvedOps;
        if (!Array.isArray(ops) || !ops.length || ops.some((op) => !op || typeof op !== 'object' || op.findingId !== c.findingId)) throw new Error(`Case ${c.caseId} has invalid custom operations`);
        const quarantines = ops.some((op) => op.op === 'QuarantineRows');
        if (quarantines !== (status === 'QUARANTINED')) throw new Error(`Case ${c.caseId} has a mismatched custom disposition`);
        return {...original, status: quarantines ? 'quarantined' : 'approved_human', actor: 'human-operator', selectedOptionKey: 'CUSTOM', approvedOps: ops as RepairOp[], ...(note ? {note} : {}), updatedAt: c.updatedAt};
      }
      const selected = selectedKey && selectedKey !== 'SKIP' ? original.options.find((o) => o.key === selectedKey) : undefined;
      const choice = (selected && (status === "QUARANTINED" ? selected.ops.some((o) => o.op === 'QuarantineRows') : selected.ops.length > 0 && selected.ops.every((o) => o.op !== 'QuarantineRows')) ? selected : undefined) ?? original.options.find((o) => status === "QUARANTINED"
        ? o.ops.some((op) => op.op === "QuarantineRows")
        : o.ops.length > 0 && o.ops.every((op) => op.op !== "QuarantineRows"));
      if (!choice && status === 'QUARANTINED') {
        throw new ContractError('ILLEGAL_TRANSITION', `Case ${c.caseId} has no applicable quarantine option`);
      }
      if (!choice && status === 'APPROVED') {
        const hasQuarantineOption = original.options.some((o) => o.ops.some((op) => op.op === 'QuarantineRows'));
        if (hasQuarantineOption) {
          throw new ContractError(
            'ILLEGAL_TRANSITION',
            `Case ${c.caseId} only supports quarantine or rejection (no non-quarantine repair option); cannot mark APPROVED`,
          );
        }
      }
      const actor = status === "QUARANTINED" && c.uiHints?.actor === "deterministic-auto" ? "deterministic-auto" : "human-operator";
      return {...original, status: status === "QUARANTINED" ? "quarantined" : "approved_human", actor, selectedOptionKey: choice?.key ?? 'SKIP', approvedOps: choice?.ops ?? [], ...(note ? {note} : {}), updatedAt: c.updatedAt};
    }
    return {...original, status: "skipped", actor: "human-operator", selectedOptionKey: "SKIP", approvedOps: [], ...(note ? {note} : {}), updatedAt: c.updatedAt};
  });
}

function extractCaseColumns(c: Case): Set<string> {
  const cols = new Set<string>();
  const rawCols = c.uiHints?.columns;
  if (Array.isArray(rawCols)) {
    for (const item of rawCols) {
      if (typeof item === "string" && item.trim()) cols.add(item.trim());
    }
  }
  const singleCol = c.uiHints?.column;
  if (typeof singleCol === "string" && singleCol.trim()) {
    cols.add(singleCol.trim());
  }
  return cols;
}

/**
 * Determine whether an active rule in `rules` specifically matches and explains why a
 * previously recorded case's finding is no longer emitted in `baseline`.
 * Unrelated active rules never authorize dropping missing APPROVED/QUARANTINED/COMPILED cases.
 */
export function isFindingSuppressedByActiveRules(
  c: Case,
  rules: readonly ClinicRule[],
): boolean {
  const findingId = c.findingId?.trim() ?? "";
  if (!findingId) return false;
  const caseCols = extractCaseColumns(c);

  for (const rule of rules) {
    if (rule.enabled === false) continue;
    if (rule.stage !== "canary" && rule.stage !== "enforced") continue;

    switch (rule.type) {
      case "conflict_routing_policy": {
        const pat = rule.findingPattern.trim();
        if (pat && rule.route === "skip" && (findingId === pat || findingId.startsWith(pat))) {
          return true;
        }
        break;
      }
      case "sentinel_override": {
        const col = rule.column.trim();
        if (!col) break;
        const excludeTokens = rule.excludeTokens ?? [];
        const includeTokens = rule.includeTokens ?? [];
        const hasExclude = excludeTokens.length > 0;
        const hasInclude = includeTokens.length > 0;
        const excludesZero = excludeTokens.some((t) => t.trim() === "0");
        if (findingId === `nonai-sentinel-${col}` && (hasExclude || hasInclude)) {
          return true;
        }
        if (findingId === "nonai-all-sentinel-empty-col" && hasExclude && caseCols.has(col)) {
          return true;
        }
        if (findingId === `nonai-zero-sentinel-${col}` && excludesZero) {
          return true;
        }
        break;
      }
      case "numeric_guard": {
        const col = rule.column.trim();
        if (!col) break;
        // Only explicit disallowZero=false suppresses zero-sentinel probes, and only explicit
        // disallowSciNotation=false suppresses sci-notation probes; min/max-only guards never do.
        if (findingId === `nonai-zero-sentinel-${col}` && rule.disallowZero === false) {
          return true;
        }
        if (findingId === `nonai-sci-notation-${col}` && rule.disallowSciNotation === false) {
          return true;
        }
        break;
      }
      case "metric_mix_guard": {
        const valCol = rule.valueColumn.trim();
        if (!valCol) break;
        if (
          rule.requireFilterOnAggregate === false &&
          (findingId === `nonai-metric-mix-${valCol}` || findingId === `rule-metric-mix-${rule.id}`)
        ) {
          return true;
        }
        break;
      }
      case "column_privacy_policy": {
        const col = rule.column.trim();
        if (!col) break;
        if (
          rule.decision === "allow_expose" &&
          (findingId.includes("privacy") || findingId.includes("pii")) &&
          (caseCols.has(col) || findingId.endsWith(`-${col}`))
        ) {
          return true;
        }
        break;
      }
    }
  }
  return false;
}

function hasCaseSnapshotDrifted(c: Case, base: GateCaseFile): boolean {
  const countDrifted =
    typeof c.uiHints?.affectedCount === "number" &&
    c.uiHints.affectedCount !== base.affectedCount;
  const fpDrifted =
    typeof c.uiHints?.findingFingerprint === "string" &&
    typeof base.findingFingerprint === "string" &&
    c.uiHints.findingFingerprint !== base.findingFingerprint;
  return countDrifted || fpDrifted;
}

function isAutoApprovedInvalidated(c: Case, base: GateCaseFile): boolean {
  const isAutoOrigin =
    c.status === "AUTO_APPROVED" ||
    (c.status === "COMPILED" && resolveCompiledPriorStatus(c) === "AUTO_APPROVED");
  return (
    isAutoOrigin &&
    (base.routingGate === "hold_for_human" || hasCaseSnapshotDrifted(c, base))
  );
}

function isMalformedCompiledDisposition(c: Case): boolean {
  return c.status === "COMPILED" && resolveCompiledPriorStatus(c) === null;
}

export function reconcileStudioCases(
  cases: readonly Case[],
  baseline: readonly GateCaseFile[],
  options?: { activeRules?: readonly ClinicRule[]; allowRuleSuppressed?: boolean },
): { cases: GateCaseFile[]; newCases: GateCaseFile[]; reconciledStudioCases: Case[] } {
  const baselineById = new Map(baseline.map((c) => [c.findingId, c]));
  const suppressed = cases.filter((c) => !c.findingId || !baselineById.has(c.findingId));
  const alwaysSafeSuppressedStatuses = [
    "ARCHIVED",
    "REJECTED",
    "RULE_DRAFTED",
    "AUTO_APPROVED",
    "AWAITING_HUMAN",
  ];
  const ruleSuppressibleStatuses = ["QUARANTINED", "APPROVED", "COMPILED"];

  const unsafe = suppressed.find((c) => {
    if (alwaysSafeSuppressedStatuses.includes(c.status)) return false;
    if (ruleSuppressibleStatuses.includes(c.status)) {
      if (options?.allowRuleSuppressed === true) return false;
      if (options?.activeRules && isFindingSuppressedByActiveRules(c, options.activeRules)) {
        return false;
      }
    }
    return true;
  });
  if (unsafe) {
    throw new ContractError(
      "ILLEGAL_TRANSITION",
      `Case ${unsafe.caseId} no longer has a matching finding; review it before recompilation`,
    );
  }

  // Pre-scan per findingId so:
  // 1) A valid (non-drifted) non-ARCHIVED case supersedes any stale ARCHIVED or stale decision records.
  // 2) Multiple ARCHIVED records for the same findingId deduplicate cleanly (preferring a non-drifted match).
  // 3) Malformed COMPILED cases (invalid approvedOps) always surface for human review rather than being masked by an older ARCHIVED entry.
  const validNonArchivedFindings = new Set<string>();
  const malformedCompiledFindings = new Set<string>();
  const preferredArchivedByFinding = new Map<string, Case>();
  for (const c of cases) {
    if (!c.findingId) continue;
    const base = baselineById.get(c.findingId);
    if (!base) continue;
    const drifted = hasCaseSnapshotDrifted(c, base);
    if (c.status === "ARCHIVED") {
      if (!drifted && !preferredArchivedByFinding.has(c.findingId)) {
        preferredArchivedByFinding.set(c.findingId, c);
      }
    } else if (c.status === "AUTO_APPROVED") {
      if (!isAutoApprovedInvalidated(c, base)) {
        validNonArchivedFindings.add(c.findingId);
      }
    } else if (
      c.status === "APPROVED" ||
      c.status === "QUARANTINED" ||
      c.status === "COMPILED"
    ) {
      if (isMalformedCompiledDisposition(c)) {
        malformedCompiledFindings.add(c.findingId);
      } else if (!isAutoApprovedInvalidated(c, base) && !drifted) {
        validNonArchivedFindings.add(c.findingId);
      }
    } else {
      validNonArchivedFindings.add(c.findingId);
    }
  }

  const existingCaseIds = new Set(cases.map((c) => c.caseId));
  const allocateReopenedId = (base: GateCaseFile): string => {
    let reopenedId = base.caseId;
    if (existingCaseIds.has(reopenedId)) {
      reopenedId = `${base.caseId}-reopened-${base.affectedCount}`;
      let suffix = 2;
      while (existingCaseIds.has(reopenedId)) {
        reopenedId = `${base.caseId}-reopened-${base.affectedCount}-${suffix}`;
        suffix += 1;
      }
    }
    existingCaseIds.add(reopenedId);
    return reopenedId;
  };

  const retained: Case[] = [];
  const reopened: GateCaseFile[] = [];
  const represented = new Set<string>();
  const reopenedFindings = new Set<string>();

  const reopenOnce = (base: GateCaseFile): void => {
    represented.add(base.findingId);
    if (reopenedFindings.has(base.findingId)) return;
    reopenedFindings.add(base.findingId);
    reopened.push({
      ...base,
      caseId: allocateReopenedId(base),
      status: "pending_review",
      actor: "unassigned",
      selectedOptionKey: null,
      approvedOps: [],
    });
  };

  for (const c of cases) {
    if (!c.findingId) continue;
    const base = baselineById.get(c.findingId);
    if (!base) continue;

    if (c.status === "ARCHIVED") {
      if (validNonArchivedFindings.has(c.findingId) || malformedCompiledFindings.has(c.findingId)) {
        // Superseded by a valid non-ARCHIVED case or a malformed COMPILED case that requires human re-triage.
        continue;
      }
      const preferred = preferredArchivedByFinding.get(c.findingId);
      if (preferred) {
        // Deduplicate multiple ARCHIVED records for the same findingId: retain only the preferred match.
        if (c === preferred && !represented.has(c.findingId)) {
          represented.add(c.findingId);
          retained.push(c);
        }
        continue;
      }
      // Every ARCHIVED record for this findingId has drifted -> reopen at most once and drop stale ARCHIVED.
      reopenOnce(base);
      continue;
    }

    if (
      isAutoApprovedInvalidated(c, base) ||
      isMalformedCompiledDisposition(c) ||
      ((c.status === "APPROVED" || c.status === "QUARANTINED" || c.status === "COMPILED") &&
        hasCaseSnapshotDrifted(c, base))
    ) {
      // Stale decision (or AUTO_APPROVED whose baseline now requires human review / drifted,
      // or COMPILED with missing/malformed disposition): never silently reuse stale or ambiguous
      // ops. Malformed COMPILED cases always reopen unless superseded by a valid non-ARCHIVED
      // record (never masked by an older ARCHIVED entry).
      const suppressedByArchive =
        !isMalformedCompiledDisposition(c) && preferredArchivedByFinding.has(c.findingId);
      if (!validNonArchivedFindings.has(c.findingId) && !suppressedByArchive) {
        reopenOnce(base);
      }
      continue;
    }

    represented.add(c.findingId);
    retained.push(c);
  }

  const brandNew = baseline.filter((c) => !represented.has(c.findingId));
  const newCases = [...reopened, ...brandNew];
  const reconciledStudioCases = [...retained, ...toStudioCases(newCases)];
  return { cases: [...studioCasesToGate(retained, baseline), ...newCases], newCases, reconciledStudioCases };
}

/**
 * Apply human single-key (`A` / `Q` / `SKIP`) or custom DSL decisions onto a version-pinned manifest.
 * Enforces `sourceSha256` snapshot lock (提案钉版) so stale manifests never apply to mutated tables.
 */
export function applyHumanDecisions(
  profile: TableProfile,
  cases: GateCaseFile[],
  decisions: HumanCaseDecisionInput[],
  expectedSourceSha256?: string,
): GateCaseFile[] {
  if (expectedSourceSha256 && expectedSourceSha256 !== profile.sourceHash) {
    throw new Error(
      `SOURCE_HASH_DRIFT: Decision manifest is pinned to source_sha256=${expectedSourceSha256.slice(0, 12)}, ` +
        `but current dataset is ${profile.sourceHash.slice(0, 12)}. Re-run diagnosis before applying decisions.`,
    );
  }

  const nextCases = cases.map((c) => ({ ...c, options: [...c.options], approvedOps: [...c.approvedOps] }));

  for (const dec of decisions) {
    const target = nextCases.find(
      (c) =>
        (dec.caseId && c.caseId === dec.caseId) ||
        (dec.findingId && c.findingId === dec.findingId),
    );
    if (!target) {
      throw new Error(
        `Decision target not found: caseId=${dec.caseId ?? "N/A"} findingId=${dec.findingId ?? "N/A"}`,
      );
    }
    if (target.sourceSha256 !== profile.sourceHash) {
      throw new Error(
        `SOURCE_HASH_DRIFT on ${target.caseId}: case pinned to ${target.sourceSha256.slice(0, 12)} vs ${profile.sourceHash.slice(0, 12)}`,
      );
    }

    const key = dec.choiceKey.trim().toUpperCase();
    if (key === "SKIP") {
      target.status = "skipped";
      target.selectedOptionKey = "SKIP";
      target.approvedOps = [];
      target.actor = "human-operator";
      target.note = dec.note;
      target.updatedAt = nowIso();
      continue;
    }

    let chosenOps: RepairOp[] | undefined = dec.customOps;
    let selectedKey = dec.choiceKey.trim();

    if (!chosenOps) {
      const opt = target.options.find((o) => o.key.toUpperCase() === key);
      if (!opt) {
        throw new Error(
          `Invalid choiceKey '${dec.choiceKey}' for ${target.caseId}. Available: [${target.options.map((o) => o.key).join(", ")}]`,
        );
      }
      chosenOps = opt.ops;
      selectedKey = opt.key;
    }

    // Hard guardrail: forbid value-mutating ops on cross-row entity/constraint conflicts unless explicitly human-noted
    for (const op of chosenOps) {
      const valid = validateRepairOpSchema(profile, op);
      if (!valid.ok) {
        throw new Error(`Invalid RepairOp in ${target.caseId}: ${valid.reason}`);
      }
    }

    const isQuarantine = chosenOps.some((o) => o.op === "QuarantineRows");
    target.status = isQuarantine ? "quarantined" : "approved_human";
    target.selectedOptionKey = selectedKey;
    target.approvedOps = chosenOps;
    target.actor = "human-operator";
    target.note = dec.note;
    target.updatedAt = nowIso();
  }

  return nextCases;
}

export function createDecisionManifest(
  profile: TableProfile,
  privacyMode: PrivacyMode,
  cases: GateCaseFile[],
): GateDecisionManifest {
  return {
    manifestVersion: "1.0",
    sourcePath: profile.sourcePath,
    sourceSha256: profile.sourceHash,
    createdAt: nowIso(),
    privacyMode,
    cases,
  };
}

export function collectApprovedRepairOps(cases: GateCaseFile[]): RepairOp[] {
  const ops: RepairOp[] = [];
  for (const c of cases) {
    if (
      c.status === "approved_auto" ||
      c.status === "approved_human" ||
      c.status === "quarantined"
    ) {
      ops.push(...c.approvedOps);
    }
  }
  return ops;
}

export function collectApprovedPrivacyDecisions(
  cases: readonly GateCaseFile[],
): Record<string, PrivacyDecision> {
  const decisions: Record<string, PrivacyDecision> = {};
  for (const c of cases) {
    if (
      c.status !== "approved_auto" &&
      c.status !== "approved_human" &&
      c.status !== "quarantined"
    ) {
      continue;
    }
    const selected = c.selectedOptionKey
      ? c.options.find((option) => option.key === c.selectedOptionKey)
      : undefined;
    if (!selected?.privacyColumn || !selected.privacyDecision) continue;
    decisions[selected.privacyColumn] = selected.privacyDecision;
  }
  return decisions;
}

export function withCasePrivacyOverlays(
  overlays: ProbePolicyOverlays | undefined,
  cases: readonly GateCaseFile[],
): ProbePolicyOverlays {
  const base: ProbePolicyOverlays = {
    columnPrivacy: { ...(overlays?.columnPrivacy ?? {}) },
    conflictRouting: { ...(overlays?.conflictRouting ?? {}) },
    metricMixGuards: [...(overlays?.metricMixGuards ?? [])],
    appliedRuleIds: [...(overlays?.appliedRuleIds ?? [])],
  };
  for (const c of cases) {
    if (
      c.status !== "approved_auto" &&
      c.status !== "approved_human" &&
      c.status !== "quarantined"
    ) {
      continue;
    }
    const selected = c.options.find(
      (option) => option.key === c.selectedOptionKey && option.privacyColumn && option.privacyDecision,
    );
    if (!selected?.privacyColumn || !selected.privacyDecision) continue;
    base.columnPrivacy[selected.privacyColumn] = {
      ruleId: `case:${c.caseId}`,
      decision: selected.privacyDecision,
      stage: "enforced",
      rationale: c.note ?? selected.label,
    };
  }
  return base;
}

/**
 * DocWrangler-style regression sink: persist human overrides as reusable golden regression items.
 */
export function appendHumanGoldenRegression(
  jsonlPath: string,
  cases: GateCaseFile[],
  options?: { datasetKey?: string },
): number {
  const humanCases = cases.filter((c) => c.actor === "human-operator");
  if (humanCases.length === 0) return 0;
  const absJsonlPath = path.resolve(jsonlPath);
  const datasetKey = options?.datasetKey?.trim() || undefined;
  for (const c of humanCases) {
    const decision =
      c.status === "quarantined"
        ? "quarantined"
        : c.status === "skipped"
          ? "skipped"
          : c.approvedOps.some((op) => op.op === "DeduplicateExactRows")
            ? "deduplicated"
            : "approved";
    const rationale = c.note?.trim() ?? "";

    // 1. Sentinel tokens (`preservedTokens` / `treatedAsSentinel`)
    const preservedTokens: string[] = [];
    const treatedAsSentinel: string[] = [];
    for (const op of c.approvedOps) {
      if (op.op === "NormalizeColumnFormat" && op.rule === "sentinel_to_null") {
        if (op.sentinelValues?.length) treatedAsSentinel.push(...op.sentinelValues);
        if (op.excludeSentinels?.length) preservedTokens.push(...op.excludeSentinels);
      }
    }
    const isSentinelFinding =
      c.findingId.startsWith("nonai-sentinel-") ||
      c.findingId === "nonai-all-sentinel-empty-col" ||
      c.findingId.startsWith("nonai-zero-sentinel-");
    if (isSentinelFinding) {
      const colSet = new Set(c.columns);
      const quoted = extractQuotedTokensSimple(rationale).filter((t) => !colSet.has(t));
      const mentionedDefaults: string[] = [];
      if (quoted.length === 0 && rationale) {
        const lowerR = rationale.toLowerCase();
        for (const tok of DEFAULT_SENTINEL_LOWER) {
          if (tok.length >= 2 && lowerR.includes(tok)) mentionedDefaults.push(tok);
        }
        if (mentionedDefaults.length === 0 && rationale.includes("无")) {
          mentionedDefaults.push("无");
        }
      }
      const extracted =
        quoted.length > 0
          ? quoted
          : mentionedDefaults.length > 0
            ? mentionedDefaults
            : c.findingId.startsWith("nonai-zero-sentinel-")
              ? ["0"]
              : [];
      if (decision === "skipped") {
        preservedTokens.push(...extracted);
      } else if (decision === "approved" && treatedAsSentinel.length === 0) {
        treatedAsSentinel.push(...extracted);
      }
    }
    const finalPreserved = dedupeNonEmpty(preservedTokens);
    const finalTreated = dedupeNonEmpty(treatedAsSentinel);

    // 2. Numeric verdict (`numericVerdict`) — negation-aware: disallow cues take precedence over allow cues
    let numericVerdict:
      | { column: string; allowZero?: boolean; allowSciNotation?: boolean; min?: number; max?: number }
      | undefined;
    const primaryCol = c.columns[0];
    if (primaryCol) {
      const nv: { column: string; allowZero?: boolean; allowSciNotation?: boolean; min?: number; max?: number } = {
        column: primaryCol,
      };
      const disallowZeroRe =
        /(?:不允许为?\s*0|不得为?\s*0|不能为?\s*0|禁止为?\s*0|不为?\s*0|不能等于\s*0|不允许为?\s*零|不得为?\s*零|不能为?\s*零|disallow\s*zero|disallowZero)/i;
      const allowZeroRe =
        /(?:允许为?\s*0|允许为?\s*零|0\s*元?\s*(?:表示|代表|是)?\s*(?:免费|有效|合法|正常)|allowZero)/i;
      if (disallowZeroRe.test(rationale)) {
        nv.allowZero = false;
      } else if (
        (c.findingId.startsWith("nonai-zero-sentinel-") && decision === "skipped") ||
        allowZeroRe.test(rationale)
      ) {
        nv.allowZero = true;
      }

      const disallowSciRe =
        /(?:不允许科学计数|不得科学计数|不能科学计数|禁止科学计数|不允许科学记数|不得科学记数|不能科学记数|disallowSciNotation)/i;
      const allowSciRe = /(?:允许科学计数|保留科学计数|允许科学记数|保留科学记数|allowSciNotation)/i;
      if (disallowSciRe.test(rationale)) {
        nv.allowSciNotation = false;
      } else if (
        (c.findingId.startsWith("nonai-sci-notation-") && decision === "skipped") ||
        allowSciRe.test(rationale)
      ) {
        nv.allowSciNotation = true;
      }
      if (decision === "skipped" && rationale) {
        const minMatch = rationale.match(/(?:允许(?:低至|下限|最小)|min\s*[:=])\s*(-?\d+(?:\.\d+)?)/i);
        if (minMatch) {
          const v = Number(minMatch[1]);
          if (Number.isFinite(v)) nv.min = v;
        }
        const maxMatch = rationale.match(/(?:允许(?:高达|上限|最大)|max\s*[:=])\s*(-?\d+(?:\.\d+)?)/i);
        if (maxMatch) {
          const v = Number(maxMatch[1]);
          if (Number.isFinite(v)) nv.max = v;
        }
      }
      if (
        nv.allowZero !== undefined ||
        nv.allowSciNotation !== undefined ||
        nv.min !== undefined ||
        nv.max !== undefined
      ) {
        numericVerdict = nv;
      }
    }

    // 3. Privacy decision (`privacyDecision`) — negation-aware: deny cues take precedence over allow cues
    let privacyDecision: PrivacyDecision | undefined;
    const denyExposeRe =
      /(?:不要放开|不得放开|禁止放开|不能放开|不可放开|不允许放开|禁止暴露|不得暴露|不要暴露|不能暴露|不允许暴露|禁止展示|不得展示|禁止公开|不得公开|不可公开|强制排除|必须脱敏|force_exclude)/i;
    const allowExposeRe =
      /(?:放开|豁免脱敏|保留原值|允许展示|允许公开|允许暴露|不是敏感|不脱敏|allow_expose)/i;
    if (
      c.columns.length > 0 &&
      (denyExposeRe.test(rationale) ||
        /(?:假名|hmac|pseudonym|掩码|部分脱敏|部分掩码|局部脱敏|保留号段|保留区划|保留域名|mask_partial|脱敏|屏蔽|剥离.*敏感|敏感列|隐私|放开.*原值|允许展示|允许公开|允许暴露|allow_expose)/i.test(
          rationale,
        ))
    ) {
      if (/(?:force_exclude|强制排除|强制屏蔽|强制剥离|不要假名|不要部分脱敏)/i.test(rationale)) {
        privacyDecision = "force_exclude";
      } else if (/(?:假名|hmac|pseudonym)/i.test(rationale)) {
        privacyDecision = "pseudonymize";
      } else if (
        /(?:部分脱敏|部分掩码|局部脱敏|掩码保留|保留前.*后|保留号段|保留区划|保留域名|mask_partial)/i.test(
          rationale,
        )
      ) {
        privacyDecision = "mask_partial";
      } else if (denyExposeRe.test(rationale)) {
        privacyDecision = "force_exclude";
      } else if (allowExposeRe.test(rationale)) {
        privacyDecision = "allow_expose";
      }
    }

    // 4. Conflict routing (`conflictRoute`)
    let conflictRoute: "quarantine" | "hold_for_human" | "deduplicate_exact" | "skip" | undefined;
    const isConflictLike =
      c.kind === "entity_topology" ||
      c.kind === "constraint_ref" ||
      c.findingId.startsWith("nonai-dup-pk-") ||
      c.findingId.startsWith("nonai-exact-dup-rows") ||
      c.findingId.startsWith("nonai-time-inversion-");
    if (isConflictLike) {
      if (decision === "quarantined") {
        conflictRoute = "quarantine";
      } else if (decision === "deduplicated") {
        conflictRoute = "deduplicate_exact";
      } else if (decision === "skipped") {
        conflictRoute = /(?:人工|复核|待裁|挂起|hold)/i.test(rationale) ? "hold_for_human" : "skip";
      }
    }

    // 5. Metric mix protection (`metricMixProtected`)
    let metricMixProtected:
      | { valueColumn: string; dimensionColumn: string; requireFilterOnAggregate: boolean }
      | undefined;
    if (
      (c.findingId.startsWith("nonai-metric-mix-") || c.findingId.startsWith("rule-metric-mix-")) &&
      c.columns.length >= 2
    ) {
      metricMixProtected = {
        dimensionColumn: c.columns[0],
        valueColumn: c.columns[1],
        requireFilterOnAggregate: decision !== "skipped",
      };
    }

    appendRegressionLocked(absJsonlPath, {
      recordedAt: c.updatedAt,
      sourceSha256: c.sourceSha256,
      ...(datasetKey ? { datasetKey } : {}),
      caseId: c.caseId,
      findingId: c.findingId,
      kind: c.kind,
      columns: c.columns,
      decision,
      choiceKey: c.selectedOptionKey,
      ...(rationale ? { rationale } : {}),
      ...(finalPreserved.length > 0 ? { preservedTokens: finalPreserved } : {}),
      ...(finalTreated.length > 0 ? { treatedAsSentinel: finalTreated } : {}),
      ...(numericVerdict ? { numericVerdict } : {}),
      ...(privacyDecision ? { privacyDecision } : {}),
      ...(conflictRoute ? { conflictRoute } : {}),
      ...(metricMixProtected ? { metricMixProtected } : {}),
    });
  }
  return humanCases.length;
}
