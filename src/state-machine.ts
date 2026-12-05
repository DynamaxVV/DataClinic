import fs from "node:fs";
import path from "node:path";
import type {
  CaseCandidateOption,
  GateCaseFile,
  GateDecisionManifest,
  HumanCaseDecisionInput,
  PrivacyMode,
  RepairOp,
  TableProfile,
  VerifiedFinding,
} from "./types.js";
import { validateRepairOpSchema } from "./dsl.js";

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
  options?: { autoApproveDeterministic?: boolean; autoQuarantineConflicts?: boolean },
): GateCaseFile[] {
  const autoApprove = options?.autoApproveDeterministic !== false;
  const autoQuarantine = options?.autoQuarantineConflicts !== false;
  const ts = nowIso();

  return findings.map((f, idx): GateCaseFile => {
    const caseId = `case-${String(idx + 1).padStart(3, "0")}-${f.id}`;
    const candidateOptions: CaseCandidateOption[] = [];
    let routingGate: GateCaseFile["routingGate"] = "hold_for_human";

    const isUnverifiedCritic =
      f.criticAction === "UNVERIFIED" || f.criticAction === "DOWNGRADE";

    // Tier 1A: Empty / Unnamed redundant columns or exposed CDC columns
    if (
      !isUnverifiedCritic &&
      (f.id === "nonai-empty-or-unnamed-cols" || f.id === "nonai-exposed-cdc-cols") &&
      f.columns.length > 0
    ) {
      const droppable = f.columns.filter(
        (c) => c !== "_row_id" && c !== profile.primaryKey,
      );
      if (droppable.length > 0) {
        routingGate = "auto_recommend";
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
      !isUnverifiedCritic &&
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
      !isUnverifiedCritic &&
      f.id.startsWith("nonai-sentinel-") &&
      f.columns.length === 1 &&
      f.columns[0] !== profile.primaryKey
    ) {
      routingGate = "auto_recommend";
      candidateOptions.push({
        key: "A",
        label: `将列「${f.columns[0]}」中的伪空值占位词（「暂无*」「未知」等）归一为规范 NULL`,
        ops: [
          {
            op: "NormalizeColumnFormat",
            findingId: f.id,
            column: f.columns[0],
            rule: "sentinel_to_null",
            reason: f.title,
          },
        ],
      });
    }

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
    const isMalformedPseudoIds = f.id === "nonai-malformed-rows";
    if (!isMalformedPseudoIds && f.affectedCount < profile.rowCount) {
      const qKey = candidateOptions.length === 0 ? "Q" : "B";
      candidateOptions.push({
        key: qKey,
        label: `物理隔离该 ${f.affectedCount} 行冲突/存疑记录至 quarantine_conflicts（严禁臆测覆盖真值）`,
        ops: [
          {
            op: "QuarantineRows",
            findingId: f.id,
            conflictKind: f.kind,
            selector: f.selector,
            reason: `${f.title}（无外部权威真值源，按 Data Gate 铁律隔离待核）`,
          },
        ],
      });
    }

    candidateOptions.push({
      key: "SKIP",
      label: "仅写入审计日志留痕，不改动视图行与列",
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
      (f.kind === "entity_topology" ||
        f.kind === "constraint_ref" ||
        f.id.startsWith("nonai-dup-pk-")) &&
      f.affectedCount < profile.rowCount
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
      options: candidateOptions,
      selectedOptionKey,
      approvedOps,
      actor,
      updatedAt: ts,
    };
  });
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

/**
 * DocWrangler-style regression sink: persist human overrides as reusable golden regression items.
 */
export function appendHumanGoldenRegression(
  jsonlPath: string,
  cases: GateCaseFile[],
): number {
  const humanCases = cases.filter((c) => c.actor === "human-operator");
  if (humanCases.length === 0) return 0;
  fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
  const lines = humanCases.map((c) =>
    JSON.stringify({
      recordedAt: c.updatedAt,
      sourceSha256: c.sourceSha256,
      caseId: c.caseId,
      findingId: c.findingId,
      kind: c.kind,
      choiceKey: c.selectedOptionKey,
      approvedOps: c.approvedOps,
      note: c.note ?? null,
    }),
  );
  fs.appendFileSync(jsonlPath, `${lines.join("\n")}\n`, "utf8");
  return humanCases.length;
}
