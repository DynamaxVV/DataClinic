import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { CaseStore, writeManifest } from "../../cases/store.js";
import { quoteIdent } from "../../csv-loader.js";
import { buildMapDictionarySqlExpr, buildNormalizeSqlExpr } from "../../dsl.js";
import { compileVerifiedDuckDbGate } from "../../gate/duckdb-compiler.js";
import { computeDataHealthIndex } from "../../health-index.js";
import { isDeterministicProbeFinding } from "../../inspect/agent-scan.js";
import { PROBE_SENTINEL_TOKENS, runDeterministicProbes } from "../../inspect/probes.js";
import { GateReadOnlyEngine } from "../../mcp/read-only-server.js";
import { detectSensitiveColumns, scrubInlinePii } from "../../redaction.js";
import { computeRulesetSha256 } from "../../rules/schema.js";
import { buildGateCaseFiles, reconcileStudioCases, toStudioCases } from "../../state-machine.js";
import { readOutboundPayloadHash } from "../../strategies/shared.js";
import { verifyGateSafe } from "../../verify/index.js";
import {
  ALLOWED_TRANSITIONS,
  CapabilityAuthority,
  ContractError,
  caseVersion,
  type CapabilityBinding,
  type Case,
  type CaseStatus,
  type ClinicRule,
  type Envelope,
  type ErrorCode,
  type PrivacyDecision,
  type Replay,
  type RuleStage,
} from "../../contracts/index.js";
import { DataClinicEngine } from "../../engine.js";
import {
  PrivacyChain,
  columnKind,
  columnRules,
  mergeSpans,
  pseudonym,
  valueRules,
  type LocalNerBackend,
} from "../../privacy/index.js";
import { searchRunbooks } from "../../prove/runbooks.js";
import {
  buildReplayPayload,
  redactReplayData,
  renderReplayHtml,
  verifyAuditChain,
} from "../../replay/index.js";
import {
  backtestRule,
  distillRule,
  distillRuleOffline,
  ruleFingerprint,
  RuleStore,
  type BacktestReport,
  type GoldenRegressionInput,
} from "../../rules/index.js";
import type {
  ColumnStats,
  DiagnosticPlugin,
  IssueKind,
  RepairOp,
  TableProfile,
  VerifiedFinding,
  Workspace,
  PrivacyMode,
} from "../../types.js";
import { renderStudioHtml } from "./template.js";

export interface StudioHealthSummary {
  score: number;
  grade: string;
  dimensions?: Array<{ label: string; score: number }>;
}

export interface StudioEvent {
  seq: number;
  type:
    | "case_updated"
    | "rule_distilled"
    | "rule_backtested"
    | "rule_committed"
    | "replay_exported"
    | "gate_compiled";
  timestamp: string;
  payload: Record<string, unknown>;
}

/** Redacted summary view returned by `/api/state` and `/api/cases` (raw `evidence` omitted). */
export interface StudioCaseSummary extends Omit<Case, "evidence"> {
  caseVersion: string;
  allowedTransitions: readonly CaseStatus[];
  title: string;
  affectedCount?: number;
  columns: string[];
  evidenceCount: number;
  columnProfile?: ColumnStats;
  trialDiffs?: Array<{ rowId?: string | number; column?: string; before?: unknown; after?: unknown }>;
  runbookExcerpts?: Array<{ file: string; line: number; text: string; score?: number }>;
}

export interface StudioColumnQualityBar {
  validPct: number;
  anomalyPct: number;
  missingOrSentinelPct: number;
  totalRows: number;
}

export interface StudioNumericBin {
  label: string;
  start: number;
  end: number;
  beforeCount: number;
  afterCount: number;
}

export interface StudioNumericDistribution {
  kind: "numeric";
  totalNumeric: number;
  min: number;
  max: number;
  p1: number;
  p99: number;
  outlierLowCount: number;
  outlierHighCount: number;
  hasAfterDelta: boolean;
  afterMode: "trial_preview" | "applied";
  bins: StudioNumericBin[];
}

export interface StudioCategoricalDistribution {
  kind: "categorical";
  topValues: Array<{ value: string; count: number; isSentinel: boolean }>;
}

export interface StudioColumnSummary {
  column: string;
  isSensitive: boolean;
  qualityBar: StudioColumnQualityBar;
  distribution: StudioNumericDistribution | StudioCategoricalDistribution;
}

export interface StudioOutboundFileSummary {
  exists: boolean;
  valid: boolean;
  filename: string;
  sha256: string | null;
  bytes: number;
  purpose: string | null;
  model: string | null;
  zeroRawRowsAsserted: boolean;
  redactedColumns: string[];
  redactedColumnsCount: number;
  previewJson: string | null;
  truncated: boolean;
  error?: string;
}

export type StudioVerifyCheckStatus = "pass" | "failed" | "missing" | "unverified";

export interface StudioVerifyCheckItem {
  name: string;
  label: string;
  status: StudioVerifyCheckStatus;
  passed: boolean;
}

export interface StudioProbePreset {
  id: string;
  label: string;
  kind: "deny" | "allow";
  sql: string;
}

/** Full detail view returned on demand by `/api/cases/:caseId/evidence`. */
export interface StudioCaseView extends Case {
  caseVersion: string;
  allowedTransitions: readonly CaseStatus[];
  title: string;
  affectedCount?: number;
  columns: string[];
  columnProfile?: ColumnStats;
  columnSummary?: StudioColumnSummary;
  trialDiffs?: Array<{ rowId?: string | number; column?: string; before?: unknown; after?: unknown }>;
  conflictSamples?: Record<string, unknown>[];
  runbookExcerpts?: Array<{ file: string; line: number; text: string; score?: number }>;
}

export interface StudioServerOptions {
  /** Path to cases_manifest.json managed by CaseStore. */
  manifestPath: string;
  /** Path to clinic.rules.json or its containing domain directory. */
  rulesDirOrPath: string;
  /** Optional path to golden_regression.jsonl (defaults next to clinic.rules.json). */
  regressionPath?: string;
  /** Optional append-only engine audit chain JSONL path. */
  auditPath?: string;
  /** Optional source CSV/JSONL path (hashed dynamically on disk for drift detection). */
  sourcePath?: string;
  /** Fallback trusted sourceSha256 when sourcePath is omitted. */
  sourceSha256?: string;
  /** Optional dynamic source hash callback. */
  getSourceSha256?: () => string;
  /** Optional display filename in top status bar (defaults to basename of sourcePath). */
  sourceFile?: string;
  /** Optional read-only Workspace for real-time rule backtesting & column profiles. */
  ws?: Workspace;
  /** Optional TableProfile (defaults to ws.profile). */
  profile?: TableProfile;
  /** Optional findings list to enrich case cards & offline rule distillation. */
  findings?: readonly VerifiedFinding[];
  /** Optional health index summary for top bar & KPI card. */
  healthIndex?: StudioHealthSummary;
  /** Optional static or dynamic row conservation counts. */
  conservation?: Replay["conservation"];
  getConservation?: (cases: readonly Case[]) => Replay["conservation"];
  /** Optional excluded sensitive columns for replay export. */
  excludedColumns?: readonly string[];
  extraSensitiveColumns?: string[];
  /** Optional metering summary for replay export. */
  meteringSummary?: Record<string, number>;
  /** Optional local directory of .md/.txt runbooks for read-only BM25 excerpts. */
  runbooksDir?: string;
  /** Optional dataset key for scoped golden regression checks during backtest. */
  datasetKey?: string;
  /** Optional diagnostic plugin for backtesting. */
  plugin?: DiagnosticPlugin;
  /** Distillation mode (defaults to 'offline'). */
  distillMode?: "offline" | "redacted" | "local-llm";
  modelId?: string;
  outDir?: string;
  outboundPayloadHash?: string;
  privacyMode?: PrivacyMode;
  includeCanary?: boolean;
  /** Optional local NER backend used during replay export. */
  nerBackend?: LocalNerBackend;
  /** Require local NER backend on replay export (default false). */
  requireNerOnReplay?: boolean;
  /** Optional CapabilityAuthority instance (defaults to a fresh session authority). */
  authority?: CapabilityAuthority;
  /** Loopback bind host (defaults to '127.0.0.1'). */
  host?: string;
  /** Bind port (defaults to 0 for ephemeral loopback port). */
  port?: number;
  /** Explicitly permit binding non-loopback host (default false). */
  allowNonLoopback?: boolean;
  /** Optional SSE keepalive interval in ms (default 15000). */
  keepAliveMs?: number;
}

export interface StudioServerHandle {
  server: Server;
  host: string;
  port: number;
  url: string;
  /** Random 32-byte hex session token required on `/api/*` via `X-Studio-Token` (or `?token=` for SSE/download). */
  sessionToken: string;
  engine: DataClinicEngine;
  authority: CapabilityAuthority;
  caseStore: CaseStore;
  ruleStore: RuleStore;
  close(): Promise<void>;
}

const LOOPBACK_BIND_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const LOOPBACK_URL_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);
const VALID_ISSUE_KINDS = new Set<IssueKind>([
  "schema_slice",
  "format_type",
  "field_pollution",
  "entity_topology",
  "constraint_ref",
]);

function httpStatusForErrorCode(code: ErrorCode): number {
  switch (code) {
    case "STALE_CASE_VERSION":
    case "SOURCE_HASH_DRIFT":
      return 409;
    case "CAPABILITY_REQUIRED":
      return 403;
    case "OUTBOUND_BLOCKED":
      return 422;
    case "CHAIN_BROKEN":
      return 500;
    default:
      return 400;
  }
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Cross-Origin-Resource-Policy": "same-origin",
  });
  res.end(payload);
}

function safeDecodePathParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ContractError("SCHEMA_INVALID", "Malformed URL percent-encoding in path parameter");
  }
}

function constantTimeTokenMatch(expected: string, supplied: string | undefined): boolean {
  if (!supplied) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(supplied, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function isValidHostHeader(
  hostHeader: string | undefined,
  actualPort: number,
  allowedHostnames: ReadonlySet<string>,
): boolean {
  if (!hostHeader || /[\s/\\@]/.test(hostHeader)) return false;
  let parsed: URL;
  try {
    parsed = new URL(`http://${hostHeader}`);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    return false;
  }
  const effectivePort = parsed.port || "80";
  if (effectivePort !== String(actualPort)) return false;
  return allowedHostnames.has(parsed.hostname.toLowerCase());
}

function isValidLoopbackOrigin(
  originHeader: string | undefined,
  actualPort: number,
  allowedHostnames: ReadonlySet<string>,
): boolean {
  if (originHeader === undefined) return true;
  if (!originHeader || originHeader === "null") return false;
  let parsed: URL;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") return false;
  if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    return false;
  }
  const effectivePort = parsed.port || "80";
  if (effectivePort !== String(actualPort)) return false;
  return allowedHostnames.has(parsed.hostname.toLowerCase());
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes = 1024 * 1024,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new ContractError("SCHEMA_INVALID", "Request body exceeds maximum size (1 MiB)");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ContractError("SCHEMA_INVALID", "Malformed JSON request body");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ContractError("SCHEMA_INVALID", "Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function statusToRegressionDecision(
  status: CaseStatus,
): GoldenRegressionInput["decision"] | null {
  switch (status) {
    case "APPROVED":
      return "approved";
    case "QUARANTINED":
      return "quarantined";
    case "REJECTED":
      return "rejected";
    default:
      return null;
  }
}

function normalizeEvidenceRecords(evidence: readonly unknown[] | undefined): Record<string, unknown>[] {
  if (!Array.isArray(evidence)) return [];
  return evidence.map((item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? (item as Record<string, unknown>)
      : { value: item },
  );
}

const OUTBOUND_PREVIEW_MAX_CHARS = 8192;
const OUTBOUND_MAX_FILE_BYTES = 16 * 1024 * 1024;
const PROBE_SQL_MAX_CHARS = 4096;

const GATE_VERIFY_CHECK_DEFS: ReadonlyArray<{ name: string; label: string }> = [
  { name: "audit_lineage_log hash chain", label: "审计哈希链" },
  { name: "_gate_metadata cross-check", label: "元数据交叉核对" },
  { name: "raw / clean / quarantine / dedup conservation", label: "四元组行守恒" },
  { name: "table content hashes", label: "三表内容哈希" },
  { name: "clean_verified_view definition and physical column exclusion", label: "敏感列物理剥离" },
  { name: "gate_receipt.json anchors", label: "编译凭单锚点" },
];

function scrubLocalPaths(text: string, outDir?: string): string {
  let out = text;
  if (outDir) {
    out = out.replaceAll(path.resolve(outDir), "<GATE_DIR>").replaceAll(outDir, "<GATE_DIR>");
  }
  const home = os.homedir();
  if (home && home.length > 1) {
    out = out.replaceAll(home, "<HOME>");
  }
  return out
    .replace(/(?<![A-Za-z0-9_])\/Users\/[^\s"'`<>),;]+/g, "<HOME_PATH>")
    .replace(/(?<![A-Za-z0-9_])\/home\/[^\s"'`<>),;]+/g, "<HOME_PATH>")
    .replace(/(?<![A-Za-z0-9_])\/Volumes\/[^\s"'`<>),;]+/g, "<VOLUME_PATH>")
    .replace(/(?<![A-Za-z0-9_])\/private\/(?:tmp|var)\/[^\s"'`<>),;]+/g, "<TMP_PATH>")
    .replace(/(?<![A-Za-z0-9_])\/tmp\/[^\s"'`<>),;]+/g, "<TMP_PATH>")
    .replace(/(?<![A-Za-z0-9_])\/var\/[^\s"'`<>),;]+/g, "<VAR_PATH>")
    .replace(/(?<![A-Za-z0-9_])[A-Za-z]:(?:\\\\|\\)[^\s"'`<>),;]+/g, "<WIN_PATH>");
}

async function scrubTextWithPrivacyChain(
  text: string,
  chain: PrivacyChain,
  key: Buffer,
  column = "",
  freeText = true,
): Promise<string> {
  if (!text) return text;
  const spans = mergeSpans(await chain.detect(text, column, freeText, true));
  if (spans.length === 0) return text;
  let out = text;
  for (const s of [...spans].reverse()) {
    if (s.end > text.length) continue;
    const placeholder = pseudonym(s.kind, text.slice(s.start, s.end), key);
    out = out.slice(0, s.start) + placeholder + out.slice(s.end);
  }
  return out;
}

function formatAxisNumber(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const abs = Math.abs(n);
  if (abs === 0) return "0";
  if (abs >= 1e9) return `${(n / 1e9).toFixed(1)}G`;
  if (abs >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (abs >= 1e4) return `${(n / 1e3).toFixed(1)}k`;
  if (Number.isInteger(n)) return String(n);
  if (abs < 0.01) return n.toExponential(1);
  return Number(n.toFixed(2)).toString();
}

function sqlStringLiteral(val: string): string {
  return `'${val.replaceAll("'", "''")}'`;
}

function buildPlainDecimalWhere(expr: string): string {
  const t = `TRIM(CAST(${expr} AS TEXT))`;
  return (
    `${expr} IS NOT NULL AND ${t} <> '' ` +
    `AND (${t} GLOB '[0-9]*' OR ${t} GLOB '+[0-9]*' OR ${t} GLOB '-[0-9]*' OR ${t} GLOB '.[0-9]*' OR ${t} GLOB '+.[0-9]*' OR ${t} GLOB '-.[0-9]*') ` +
    `AND ${t} GLOB '*[0-9]*' ` +
    `AND ${t} NOT GLOB '*[^0-9.+-]*' ` +
    `AND ${t} NOT GLOB '*.*.*' ` +
    `AND substr(${t}, 2) NOT GLOB '*[+-]*'`
  );
}

function buildSciNotationWhere(expr: string): string {
  const t = `LOWER(TRIM(CAST(${expr} AS TEXT)))`;
  return (
    `${expr} IS NOT NULL AND TRIM(CAST(${expr} AS TEXT)) <> '' ` +
    `AND (${t} GLOB '[0-9]*' OR ${t} GLOB '+[0-9]*' OR ${t} GLOB '-[0-9]*' OR ${t} GLOB '.[0-9]*' OR ${t} GLOB '+.[0-9]*' OR ${t} GLOB '-.[0-9]*') ` +
    `AND (${t} GLOB '*[0-9]e[0-9]*' OR ${t} GLOB '*[0-9]e+[0-9]*' OR ${t} GLOB '*[0-9]e-[0-9]*') ` +
    `AND ${t} GLOB '*[0-9]' ` +
    `AND ${t} NOT GLOB '*[^0-9.+e-]*' ` +
    `AND ${t} NOT GLOB '*e*e*' ` +
    `AND substr(${t}, 1, instr(${t}, 'e') - 1) NOT GLOB '*.*.*' ` +
    `AND substr(${t}, 2, CASE WHEN instr(${t}, 'e') > 2 THEN instr(${t}, 'e') - 2 ELSE 0 END) NOT GLOB '*[+-]*' ` +
    `AND substr(${t}, instr(${t}, 'e') + 1) NOT GLOB '*.*' ` +
    `AND substr(${t}, instr(${t}, 'e') + 2) NOT GLOB '*[+-]*'`
  );
}

function buildStrictNumericWhere(expr: string): string {
  return `(typeof(${expr}) IN ('integer', 'real') OR (${buildPlainDecimalWhere(expr)}) OR (${buildSciNotationWhere(expr)}))`;
}

function resolveActiveSentinels(
  primaryCol: string,
  rules: readonly ClinicRule[],
  includeCanary: boolean,
): { tokens: string[]; excludedTokens: string[]; allowZanwuPrefix: boolean } {
  const tokens = new Set(PROBE_SENTINEL_TOKENS.map((t) => t.trim().toLowerCase()).filter(Boolean));
  const excluded = new Set<string>();
  for (const r of rules) {
    if (!r.enabled || r.type !== "sentinel_override" || r.column !== primaryCol) continue;
    if (r.stage !== "enforced" && !(includeCanary && r.stage === "canary")) continue;
    for (const ex of r.excludeTokens ?? []) {
      const cleaned = ex.trim().toLowerCase();
      if (cleaned) {
        tokens.delete(cleaned);
        excluded.add(cleaned);
      }
    }
    for (const inc of r.includeTokens ?? []) {
      const cleaned = inc.trim().toLowerCase();
      if (cleaned) {
        tokens.add(cleaned);
        excluded.delete(cleaned);
      }
    }
  }
  return {
    tokens: [...tokens],
    excludedTokens: [...excluded],
    allowZanwuPrefix: !excluded.has("暂无"),
  };
}

function resolveChartSensitiveColumns(params: {
  profile: TableProfile;
  excludedColumns: readonly string[];
  extraSensitiveColumns?: readonly string[];
  rules: readonly ClinicRule[];
  includeCanary: boolean;
}): Set<string> {
  const { profile, excludedColumns, extraSensitiveColumns, rules, includeCanary } = params;
  const sensitive = new Set<string>([...detectSensitiveColumns(profile)]);

  // Evaluate EVERY column including profile.primaryKey via columnKind + columnRules + valueRules
  for (const col of profile.columns) {
    if (col.name === "_row_id") continue;
    if (columnKind(col.name)) {
      sensitive.add(col.name);
      continue;
    }
    let hit = false;
    for (const tv of col.topValues.slice(0, 12)) {
      if (
        columnRules(tv.value, col.name).length > 0 ||
        valueRules(tv.value, col.name).length > 0
      ) {
        hit = true;
        break;
      }
    }
    if (!hit) {
      for (const row of profile.sampleRows.slice(0, 10)) {
        const raw = row[col.name];
        if (raw === null || raw === undefined) continue;
        const text = String(raw);
        if (
          columnRules(text, col.name).length > 0 ||
          valueRules(text, col.name).length > 0
        ) {
          hit = true;
          break;
        }
      }
    }
    if (hit) sensitive.add(col.name);
  }

  // Apply column_privacy_policy rules BEFORE explicit exclusions (matching duckdb-compiler.ts precedence)
  for (const r of rules) {
    if (!r.enabled || r.type !== "column_privacy_policy") continue;
    if (r.decision === "allow_expose") {
      if (r.stage === "enforced") {
        sensitive.delete(r.column);
      }
    } else if (r.stage === "enforced" || (includeCanary && r.stage === "canary")) {
      sensitive.add(r.column);
    }
  }

  // Explicit extraSensitiveColumns and compiled excludedColumns NEVER get overridden by allow_expose
  for (const col of extraSensitiveColumns ?? []) {
    if (col) sensitive.add(col);
  }
  for (const col of excludedColumns) {
    if (col) sensitive.add(col);
  }

  return sensitive;
}

function buildSelectorMatchPredicate(
  selector: VerifiedFinding["selector"],
  primaryKey: string,
): string | null {
  const pkId = quoteIdent(primaryKey);
  if (selector.type === "sql") {
    const cleanSel = selector.query.trim().replace(/;+\s*$/, "");
    if (!cleanSel) return null;
    // Detect if selector explicitly projects _row_id
    const projectsRowId = /^SELECT\s+(?:DISTINCT\s+)?(?:["`[]?_row_id["`\]]?)\s+FROM\b/i.test(cleanSel);
    return `${projectsRowId ? '"_row_id"' : pkId} IN (${cleanSel})`;
  }
  if (selector.type === "ids" && selector.rowIds.length > 0 && selector.rowIds.length <= 1000) {
    const litList = selector.rowIds
      .map((id) => (typeof id === "number" ? String(id) : sqlStringLiteral(String(id))))
      .join(", ");
    return `${pkId} IN (${litList})`;
  }
  return null;
}

function resolveEffectiveOpsForCase(
  targetCase: Case,
  finding: VerifiedFinding | undefined,
  primaryCol: string,
  isCompiled: boolean,
  compiledOpsJson?: string,
): { afterMode: "trial_preview" | "applied"; ops: RepairOp[] } {
  const nonAppliedStatuses: ReadonlySet<CaseStatus> = new Set([
    "REJECTED",
    "RULE_DRAFTED",
    "ARCHIVED",
    "STALE",
  ]);
  const decidedApplicableStatuses: ReadonlySet<CaseStatus> = new Set([
    "AUTO_APPROVED",
    "APPROVED",
    "QUARANTINED",
    "COMPILED",
  ]);
  const resolveAfterMode = (ops: RepairOp[]): "trial_preview" | "applied" =>
    isCompiled &&
    decidedApplicableStatuses.has(targetCase.status) &&
    compiledOpsJson !== undefined &&
    JSON.stringify(ops) === compiledOpsJson
      ? "applied"
      : "trial_preview";

  if (nonAppliedStatuses.has(targetCase.status)) {
    return { afterMode: "trial_preview", ops: [] };
  }

  const hints = targetCase.uiHints;
  if (hints?.selectedOptionKey === "SKIP") {
    return { afterMode: resolveAfterMode([]), ops: [] };
  }
  // Only accept non-empty approvedOps early; empty approvedOps falls through to option resolution
  if (
    decidedApplicableStatuses.has(targetCase.status) &&
    Array.isArray(hints?.approvedOps) &&
    hints.approvedOps.length > 0
  ) {
    const ops = hints.approvedOps as RepairOp[];
    return { afterMode: resolveAfterMode(ops), ops };
  }

  const options = Array.isArray(hints?.options)
    ? (hints.options as Array<{ key?: string; ops?: RepairOp[] }>)
    : [];
  if (options.length > 0) {
    if (targetCase.status === "QUARANTINED") {
      const qOpt = options.find((o) => Array.isArray(o.ops) && o.ops.some((op) => op.op === "QuarantineRows"));
      if (qOpt?.ops) return { afterMode: resolveAfterMode(qOpt.ops), ops: qOpt.ops };
    }
    if (typeof hints?.selectedOptionKey === "string") {
      const matched = options.find((o) => o.key === hints.selectedOptionKey);
      if (matched?.ops) return { afterMode: resolveAfterMode(matched.ops), ops: matched.ops };
    }
    const firstWithOps = options.find((o) => Array.isArray(o.ops) && o.ops.length > 0);
    const ops = firstWithOps?.ops ?? [];
    return { afterMode: resolveAfterMode(ops), ops };
  }

  if (!finding) return { afterMode: resolveAfterMode([]), ops: [] };
  if (finding.id === "nonai-exact-dup-rows") {
    const ops: RepairOp[] = [
      {
        op: "DeduplicateExactRows",
        findingId: finding.id,
        columns: finding.columns,
        reason: finding.title,
      },
    ];
    return { afterMode: resolveAfterMode(ops), ops };
  }
  if (finding.id.startsWith("nonai-float-drift-")) {
    const ops: RepairOp[] = [
      {
        op: "NormalizeColumnFormat",
        findingId: finding.id,
        column: primaryCol,
        rule: "strip_dot_zero",
        reason: finding.title,
      },
    ];
    return { afterMode: resolveAfterMode(ops), ops };
  }
  if (finding.id.startsWith("nonai-whitespace-")) {
    const ops: RepairOp[] = [
      {
        op: "NormalizeColumnFormat",
        findingId: finding.id,
        column: primaryCol,
        rule: "trim_whitespace",
        reason: finding.title,
      },
    ];
    return { afterMode: resolveAfterMode(ops), ops };
  }
  if (finding.id.startsWith("nonai-sentinel-")) {
    const ops: RepairOp[] = [
      {
        op: "NormalizeColumnFormat",
        findingId: finding.id,
        column: primaryCol,
        rule: "sentinel_to_null",
        reason: finding.title,
      },
    ];
    return { afterMode: resolveAfterMode(ops), ops };
  }
  if (
    targetCase.status === "QUARANTINED" ||
    finding.kind === "entity_topology" ||
    finding.kind === "constraint_ref" ||
    finding.id.startsWith("nonai-sci-notation-") ||
    finding.id.startsWith("nonai-zero-sentinel-")
  ) {
    const ops: RepairOp[] = [
      {
        op: "QuarantineRows",
        findingId: finding.id,
        conflictKind: finding.kind,
        selector: finding.selector,
        reason: finding.title,
      },
    ];
    return { afterMode: resolveAfterMode(ops), ops };
  }
  return { afterMode: resolveAfterMode([]), ops: [] };
}

async function computeColumnSummary(params: {
  ws?: Workspace;
  profile?: TableProfile;
  targetCase: Case;
  primaryCol?: string;
  finding?: VerifiedFinding;
  excludedColumns: readonly string[];
  extraSensitiveColumns?: readonly string[];
  rules: readonly ClinicRule[];
  includeCanary: boolean;
  isCompiled: boolean;
  compiledOpsJson?: string;
  pseudonymKey: Buffer;
  nerBackend?: LocalNerBackend;
}): Promise<StudioColumnSummary | undefined> {
  const {
    ws,
    profile,
    targetCase,
    primaryCol,
    finding,
    excludedColumns,
    extraSensitiveColumns,
    rules,
    includeCanary,
    isCompiled,
    compiledOpsJson,
    pseudonymKey,
    nerBackend,
  } = params;
  if (!ws || !profile || !primaryCol || primaryCol === "_row_id") return undefined;
  const colStats = profile.columns.find((col) => col.name === primaryCol);
  if (!colStats) return undefined;

  const sensitiveSet = resolveChartSensitiveColumns({
    profile,
    excludedColumns,
    extraSensitiveColumns,
    rules,
    includeCanary,
  });
  const isSensitive = sensitiveSet.has(primaryCol);
  const colId = quoteIdent(primaryCol);

  const { tokens: activeSentinels, excludedTokens, allowZanwuPrefix } = resolveActiveSentinels(
    primaryCol,
    rules,
    includeCanary,
  );
  const activeSentinelSet = new Set(activeSentinels);
  const excludedSentinelSet = new Set(excludedTokens);
  const sentinelMatchClauses: string[] = [];
  if (allowZanwuPrefix) {
    sentinelMatchClauses.push(`TRIM(CAST(${colId} AS TEXT)) LIKE '暂无%'`);
  }
  if (activeSentinels.length > 0) {
    sentinelMatchClauses.push(
      `LOWER(TRIM(CAST(${colId} AS TEXT))) IN (${activeSentinels.map(sqlStringLiteral).join(", ")})`,
    );
  }
  const missingClauses: string[] = [
    `${colId} IS NULL`,
    `TRIM(CAST(${colId} AS TEXT)) = ''`,
  ];
  if (sentinelMatchClauses.length > 0) {
    const sentinelCond = `(${sentinelMatchClauses.join(" OR ")})`;
    if (excludedTokens.length > 0) {
      missingClauses.push(
        `(${sentinelCond} AND LOWER(TRIM(CAST(${colId} AS TEXT))) NOT IN (${excludedTokens.map(sqlStringLiteral).join(", ")}))`,
      );
    } else {
      missingClauses.push(sentinelCond);
    }
  }
  const missingOrSentinelPred = `(${missingClauses.join(" OR ")})`;

  let missingOrSentinelCount = colStats.nullCount + colStats.emptyCount;
  try {
    const qRes = await ws.query(
      `SELECT COUNT(*) AS cnt FROM dataset WHERE ${missingOrSentinelPred}`,
      1,
    );
    const row = qRes.rows[0] as { cnt?: unknown } | undefined;
    if (row && row.cnt !== undefined) {
      missingOrSentinelCount = Number(row.cnt) || 0;
    }
  } catch {
    // Fall back to column stats
  }

  const totalRows = Math.max(0, profile.rowCount);
  const isSentinelFinding = Boolean(
    targetCase.findingId?.startsWith("nonai-sentinel-") ||
      targetCase.findingId === "nonai-all-sentinel-empty-col",
  );
  const rawAffected =
    typeof targetCase.uiHints?.affectedCount === "number"
      ? targetCase.uiHints.affectedCount
      : (finding?.affectedCount ?? 0);

  // Compute mutually-exclusive anomalyCount: rows matched by selector that are NOT in missingOrSentinelPred
  let anomalyCount = 0;
  if (totalRows > 0) {
    const selectorPred = finding?.selector
      ? buildSelectorMatchPredicate(finding.selector, profile.primaryKey)
      : null;
    if (selectorPred) {
      try {
        const aRes = await ws.query(
          `SELECT COUNT(*) AS cnt FROM dataset WHERE (${selectorPred}) AND NOT ${missingOrSentinelPred}`,
          1,
        );
        anomalyCount = Number((aRes.rows[0] as { cnt?: unknown } | undefined)?.cnt ?? 0) || 0;
      } catch {
        anomalyCount = isSentinelFinding
          ? 0
          : Math.min(Math.max(0, totalRows - missingOrSentinelCount), rawAffected);
      }
    } else if (!isSentinelFinding) {
      anomalyCount = Math.min(Math.max(0, totalRows - missingOrSentinelCount), rawAffected);
    }
  }

  let qualityBar: StudioColumnQualityBar;
  if (totalRows === 0) {
    qualityBar = { validPct: 0, anomalyPct: 0, missingOrSentinelPct: 0, totalRows: 0 };
  } else {
    const boundedMissing = Math.min(totalRows, Math.max(0, missingOrSentinelCount));
    const boundedAnomaly = Math.min(Math.max(0, totalRows - boundedMissing), Math.max(0, anomalyCount));
    const missingOrSentinelPct = Number(((boundedMissing / totalRows) * 100).toFixed(1));
    const anomalyPct = Number(((boundedAnomaly / totalRows) * 100).toFixed(1));
    const validPct = Number(Math.max(0, 100 - missingOrSentinelPct - anomalyPct).toFixed(1));
    qualityBar = { validPct, anomalyPct, missingOrSentinelPct, totalRows };
  }

  // Never plot raw sensitive/PII columns as numeric histograms or expose raw values
  if (isSensitive) {
    return {
      column: primaryCol,
      isSensitive: true,
      qualityBar,
      distribution: {
        kind: "categorical",
        topValues: colStats.topValues.slice(0, 6).map((tv) => ({
          value: "[REDACTED]",
          count: tv.count,
          isSentinel: false,
        })),
      },
    };
  }

  const numericWhere = buildStrictNumericWhere(colId);
  try {
    const numStatsRes = await ws.query(
      `SELECT
        COUNT(*) AS cnt,
        MIN(CAST(TRIM(CAST(${colId} AS TEXT)) AS REAL)) AS min_v,
        MAX(CAST(TRIM(CAST(${colId} AS TEXT)) AS REAL)) AS max_v
      FROM dataset
      WHERE ${numericWhere}`,
      1,
    );
    const numRow = numStatsRes.rows[0] as { cnt?: unknown; min_v?: unknown; max_v?: unknown } | undefined;
    const totalNumeric = Number(numRow?.cnt ?? 0);
    const minVal = Number(numRow?.min_v);
    const maxVal = Number(numRow?.max_v);

    if (totalNumeric >= 5 && Number.isFinite(minVal) && Number.isFinite(maxVal)) {
      const p1Idx = totalNumeric >= 20 ? Math.floor((totalNumeric - 1) * 0.01) : 0;
      const p99Idx = totalNumeric >= 20 ? Math.floor((totalNumeric - 1) * 0.99) : totalNumeric - 1;

      const [p1Res, p99Res] = await Promise.all([
        ws.query(
          `SELECT CAST(TRIM(CAST(${colId} AS TEXT)) AS REAL) AS v FROM dataset WHERE ${numericWhere} ORDER BY v ASC LIMIT 1 OFFSET ${p1Idx}`,
          1,
        ),
        ws.query(
          `SELECT CAST(TRIM(CAST(${colId} AS TEXT)) AS REAL) AS v FROM dataset WHERE ${numericWhere} ORDER BY v ASC LIMIT 1 OFFSET ${p99Idx}`,
          1,
        ),
      ]);
      const p1 = Number((p1Res.rows[0] as { v?: unknown } | undefined)?.v ?? minVal);
      const p99 = Number((p99Res.rows[0] as { v?: unknown } | undefined)?.v ?? maxVal);

      let lo = Number.isFinite(p1) ? p1 : minVal;
      let hi = Number.isFinite(p99) ? p99 : maxVal;
      if (hi <= lo) {
        lo -= 0.5;
        hi += 0.5;
      }
      const binCount = 10;
      const step = (hi - lo) / binCount;
      const makeBinExpr = (valueRef: string) => {
        const v = `CAST(TRIM(CAST(${valueRef} AS TEXT)) AS REAL)`;
        return (
          `CASE ` +
          `WHEN ${v} < ${lo} THEN -1 ` +
          `WHEN ${v} > ${hi} THEN ${binCount} ` +
          `WHEN ${v} = ${hi} THEN ${binCount - 1} ` +
          `ELSE MIN(${binCount - 1}, MAX(0, CAST(((${v} - (${lo})) / ${step}) AS INTEGER))) ` +
          `END`
        );
      };
      const binExpr = makeBinExpr(colId);

      const beforeRes = await ws.query(
        `SELECT ${binExpr} AS b, COUNT(*) AS c FROM dataset WHERE ${numericWhere} GROUP BY b ORDER BY b ASC`,
        20,
      );
      const beforeMap = new Map<number, number>();
      for (const r of beforeRes.rows) {
        const b = Number((r as { b?: unknown }).b);
        const c = Number((r as { c?: unknown }).c ?? 0);
        if (Number.isInteger(b)) beforeMap.set(b, c);
      }

      // Compute exact afterCount in the EXACT same order as dsl.ts / duckdb-compiler.ts:
      // 1) Column projections (NormalizeColumnFormat + MapDictionaryValue),
      // 2) Exclude QuarantineRows rows,
      // 3) DeduplicateExactRows on the remaining non-quarantined raw rows, then project values.
      const { afterMode, ops } = resolveEffectiveOpsForCase(
        targetCase,
        finding,
        primaryCol,
        isCompiled,
        compiledOpsJson,
      );
      let afterMap: Map<number, number> | null = null;

      if (ops.length > 0) {
        try {
          const hasDedup = ops.some((op) => op.op === "DeduplicateExactRows");
          const quarantineOps = ops.filter(
            (op): op is Extract<RepairOp, { op: "QuarantineRows" }> => op.op === "QuarantineRows",
          );
          const projectionOps = ops.filter(
            (op): op is Extract<RepairOp, { op: "NormalizeColumnFormat" | "MapDictionaryValue" }> =>
              op.op === "NormalizeColumnFormat" || op.op === "MapDictionaryValue",
          );
          const targetProjectionOps = projectionOps.filter((op) => op.column === primaryCol);

          if (hasDedup || quarantineOps.length > 0 || targetProjectionOps.length > 0) {
            // Step 1: Build per-column projected SQL expressions matching dsl.ts
            const projectedExprByCol = new Map<string, string>();
            for (const pop of projectionOps) {
              const cur = projectedExprByCol.get(pop.column) ?? quoteIdent(pop.column);
              if (pop.op === "NormalizeColumnFormat") {
                projectedExprByCol.set(
                  pop.column,
                  buildNormalizeSqlExpr(cur, pop.rule, pop.sentinelValues).nextExpr,
                );
              } else if (pop.op === "MapDictionaryValue" && Object.keys(pop.mapping).length > 0) {
                projectedExprByCol.set(
                  pop.column,
                  buildMapDictionarySqlExpr(cur, pop.mapping, pop.whereSql).nextExpr,
                );
              }
            }
            const projectedValExpr = projectedExprByCol.get(primaryCol) ?? colId;

            // Step 2: Quarantine exclusion predicates evaluated BEFORE dedup
            const quarantineWhereClauses: string[] = [];
            for (const qop of quarantineOps) {
              const selPred = buildSelectorMatchPredicate(qop.selector, profile.primaryKey);
              if (selPred) quarantineWhereClauses.push(`NOT (${selPred})`);
            }
            const quarantineWhereSql =
              quarantineWhereClauses.length > 0
                ? ` WHERE ${quarantineWhereClauses.join(" AND ")}`
                : "";

            const dedupOp = ops.find(
              (op): op is Extract<RepairOp, { op: "DeduplicateExactRows" }> =>
                op.op === "DeduplicateExactRows",
            );
            const allBizCols = profile.columns
              .map((c) => c.name)
              .filter((name) => name !== "_row_id");
            const dedupCols =
              dedupOp && Array.isArray(dedupOp.columns) && dedupOp.columns.length > 0
                ? dedupOp.columns.filter((name) => name !== "_row_id" && allBizCols.includes(name))
                : allBizCols;
            const bizCols = dedupCols.length > 0 ? dedupCols : allBizCols;

            const valBinExpr = makeBinExpr("_val");
            const valNumWhere = buildStrictNumericWhere("_val");

            let afterSql = "";
            if (hasDedup && bizCols.length > 0) {
              // Match dsl.ts:506 exactly: deduplicate on RAW business-column values AFTER quarantine exclusion,
              // then evaluate projected target column expression on surviving rows.
              const rawPartitionCols = bizCols.map((name) => quoteIdent(name)).join(", ");
              afterSql =
                `WITH non_quarantined AS (` +
                `SELECT ${projectedValExpr} AS _val, _row_id, ${rawPartitionCols} FROM dataset${quarantineWhereSql}` +
                `), ` +
                `ranked AS (` +
                `SELECT _val, ROW_NUMBER() OVER (PARTITION BY ${rawPartitionCols} ORDER BY _row_id ASC) AS _rn ` +
                `FROM non_quarantined` +
                `) ` +
                `SELECT ${valBinExpr} AS b, COUNT(*) AS c ` +
                `FROM ranked ` +
                `WHERE _rn = 1 AND (${valNumWhere}) ` +
                `GROUP BY b ORDER BY b ASC`;
            } else {
              afterSql =
                `WITH projected AS (` +
                `SELECT ${projectedValExpr} AS _val FROM dataset${quarantineWhereSql}` +
                `) ` +
                `SELECT ${valBinExpr} AS b, COUNT(*) AS c ` +
                `FROM projected ` +
                `WHERE (${valNumWhere}) ` +
                `GROUP BY b ORDER BY b ASC`;
            }

            const afterRes = await ws.query(afterSql, 20);
            afterMap = new Map<number, number>();
            for (const r of afterRes.rows) {
              const b = Number((r as { b?: unknown }).b);
              const c = Number((r as { c?: unknown }).c ?? 0);
              if (Number.isInteger(b)) afterMap.set(b, c);
            }
          }
        } catch {
          afterMap = null;
        }
      }

      const bins: StudioNumericBin[] = [];
      let hasAfterDelta = false;
      for (let i = 0; i < binCount; i += 1) {
        const start = lo + i * step;
        const end = i === binCount - 1 ? hi : lo + (i + 1) * step;
        const beforeCount = beforeMap.get(i) ?? 0;
        const afterCount = afterMap ? (afterMap.get(i) ?? 0) : beforeCount;
        if (afterCount !== beforeCount) hasAfterDelta = true;
        bins.push({
          label: `${formatAxisNumber(start)}–${formatAxisNumber(end)}`,
          start: Number(start.toPrecision(6)),
          end: Number(end.toPrecision(6)),
          beforeCount,
          afterCount,
        });
      }

      const outlierLowCount = beforeMap.get(-1) ?? 0;
      const outlierHighCount = beforeMap.get(binCount) ?? 0;
      if (afterMap) {
        if ((afterMap.get(-1) ?? 0) !== outlierLowCount || (afterMap.get(binCount) ?? 0) !== outlierHighCount) {
          hasAfterDelta = true;
        }
      }

      return {
        column: primaryCol,
        isSensitive: false,
        qualityBar,
        distribution: {
          kind: "numeric",
          totalNumeric,
          min: minVal,
          max: maxVal,
          p1,
          p99,
          outlierLowCount,
          outlierHighCount,
          hasAfterDelta,
          afterMode,
          bins,
        },
      };
    }
  } catch {
    // Fall back to categorical distribution
  }

  const chain = new PrivacyChain(nerBackend);
  const topValues = await Promise.all(
    colStats.topValues.slice(0, 6).map(async (tv) => {
      const cleaned = await scrubTextWithPrivacyChain(
        scrubInlinePii(tv.value),
        chain,
        pseudonymKey,
        primaryCol,
        true,
      );
      const trimmed = tv.value.trim();
      const lowerTrimmed = trimmed.toLowerCase();
      const isSentinel =
        !excludedSentinelSet.has(lowerTrimmed) &&
        (activeSentinelSet.has(lowerTrimmed) || (allowZanwuPrefix && trimmed.startsWith("暂无")));
      return { value: cleaned, count: tv.count, isSentinel };
    }),
  );

  return {
    column: primaryCol,
    isSensitive: false,
    qualityBar,
    distribution: {
      kind: "categorical",
      topValues,
    },
  };
}

const ALLOWED_OUTBOUND_PURPOSES = new Set(["agent_scan", "rule_distill"]);
const PLACEHOLDER_OR_MASK_RE =
  /^(?:\{\{(?:PHONE|EMAIL|ID_CARD|BANK_CARD|NAME|ADDRESS|ACCOUNT)_[a-z2-7]{8}\}\}|\[REDACTED(?:_FREE_TEXT_NO_NER|_COLUMN)?\]|<[A-Z_]+>)$/;
const SAFE_STRUCTURAL_STRING_RE =
  /^(?:[a-f0-9]{64}|\d{4}-\d{2}-\d{2}T[\d:.+-]+Z?|[A-Za-z0-9_.:/-]{1,48})$/;
const ALWAYS_REDACT_FREE_TEXT_KEYS = new Set([
  "human_rationale",
  "rationale",
  "note",
  "notes",
  "reason",
  "title",
  "description",
  "rootcause",
  "root_cause",
  "suggestion",
  "text",
  "message",
  "content",
  "prompt",
  "examples",
  "samplerows",
  "sample_rows",
  "address",
  "name",
  "备注",
  "说明",
  "办理记录",
  "地址",
  "住址",
  "姓名",
  "联系人",
]);

function sanitizeOutboundForNoNer(
  value: unknown,
  key: string,
  knownColumns: ReadonlySet<string>,
): unknown {
  const lowerKey = key.toLowerCase();
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (typeof value === "string") {
    if (PLACEHOLDER_OR_MASK_RE.test(value)) return value;
    if (knownColumns.has(value)) return value;
    if (ALWAYS_REDACT_FREE_TEXT_KEYS.has(lowerKey)) {
      return "[REDACTED_FREE_TEXT_NO_NER]";
    }
    if (SAFE_STRUCTURAL_STRING_RE.test(value)) {
      return value;
    }
    return "[REDACTED_FREE_TEXT_NO_NER]";
  }
  if (Array.isArray(value)) {
    if (lowerKey === "samplerows" || lowerKey === "sample_rows") {
      return ["[REDACTED_FREE_TEXT_NO_NER]"];
    }
    return value.map((item) => sanitizeOutboundForNoNer(item, key, knownColumns));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeOutboundForNoNer(v, k, knownColumns);
    }
    return out;
  }
  return "[REDACTED_FREE_TEXT_NO_NER]";
}

async function inspectOutboundFiles(
  outDir: string | undefined,
  pseudonymKey: Buffer,
  nerBackend?: LocalNerBackend,
  knownColumns: ReadonlySet<string> = new Set(),
): Promise<{ totalBytes: number; files: StudioOutboundFileSummary[] }> {
  if (!outDir || !fs.existsSync(outDir)) {
    return { totalBytes: 0, files: [] };
  }
  const resolvedOutDir = path.resolve(outDir);
  const candidates = ["outbound_payload.json", "distill_outbound_payload.json"];
  const files: StudioOutboundFileSummary[] = [];
  let totalBytes = 0;
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);

  for (const filename of candidates) {
    const targetPath = path.resolve(resolvedOutDir, filename);
    if (path.dirname(targetPath) !== resolvedOutDir) continue;

    let fd: number | undefined;
    let rawBuf: Buffer;
    try {
      fd = fs.openSync(targetPath, openFlags);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        files.push({
          exists: true,
          valid: false,
          filename,
          sha256: null,
          bytes: 0,
          purpose: null,
          model: null,
          zeroRawRowsAsserted: false,
          redactedColumns: [],
          redactedColumnsCount: 0,
          previewJson: null,
          truncated: false,
          error: "Refused non-regular file",
        });
        continue;
      }
      if (stat.size > OUTBOUND_MAX_FILE_BYTES) {
        files.push({
          exists: true,
          valid: false,
          filename,
          sha256: null,
          bytes: stat.size,
          purpose: null,
          model: null,
          zeroRawRowsAsserted: false,
          redactedColumns: [],
          redactedColumnsCount: 0,
          previewJson: null,
          truncated: false,
          error: "Outbound audit file exceeds maximum inspection size",
        });
        continue;
      }
      rawBuf = fs.readFileSync(fd);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") continue;
      files.push({
        exists: true,
        valid: false,
        filename,
        sha256: null,
        bytes: 0,
        purpose: null,
        model: null,
        zeroRawRowsAsserted: false,
        redactedColumns: [],
        redactedColumnsCount: 0,
        previewJson: null,
        truncated: false,
        error: code === "ELOOP" ? "Refused symbolic link" : "Failed to open outbound file safely",
      });
      continue;
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close failure
        }
      }
    }

    const bytes = rawBuf.length;
    totalBytes += bytes;
    const sha256 = createHash("sha256").update(rawBuf).digest("hex");
    const rawText = rawBuf.toString("utf8");

    let parsed: Record<string, unknown> | null = null;
    try {
      const obj = JSON.parse(rawText);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        parsed = obj as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }

    // Fail closed on non-JSON or non-object payloads: never echo raw untrusted text
    if (!parsed) {
      files.push({
        exists: true,
        valid: false,
        filename,
        sha256,
        bytes,
        purpose: null,
        model: null,
        zeroRawRowsAsserted: false,
        redactedColumns: [],
        redactedColumnsCount: 0,
        previewJson: null,
        truncated: false,
        error: "Malformed or non-object JSON payload",
      });
      continue;
    }

    try {
      const chain = new PrivacyChain(nerBackend);
      const redactedObj = await redactReplayData(parsed, {
        pseudonymKey,
        nerBackend,
      });

      // Closed allowlist for purpose: never echo arbitrary untrusted free text
      const rawPurpose = typeof parsed.purpose === "string" ? parsed.purpose.trim() : "";
      const purpose: "agent_scan" | "rule_distill" | "unknown" = ALLOWED_OUTBOUND_PURPOSES.has(rawPurpose)
        ? (rawPurpose as "agent_scan" | "rule_distill")
        : "unknown";

      const SAFE_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{1,80}$/;
      const rawModel = typeof parsed.model === "string" ? parsed.model.trim() : "";
      let model: string | null = null;
      if (rawModel) {
        if (!nerBackend) {
          model = SAFE_MODEL_ID_RE.test(rawModel) ? rawModel : "[REDACTED_MODEL_NO_NER]";
        } else {
          model = scrubLocalPaths(
            await scrubTextWithPrivacyChain(
              scrubInlinePii(rawModel),
              chain,
              pseudonymKey,
              "model",
              true,
            ),
            resolvedOutDir,
          ).slice(0, 128);
        }
      }
      const zeroRawRowsAsserted = parsed.zero_raw_rows_asserted === true;

      // Scrub every redacted_columns entry: without NER, only verified known schema column names pass through.
      const rawRedactedCols = Array.isArray(parsed.redacted_columns)
        ? parsed.redacted_columns.filter((x): x is string => typeof x === "string")
        : [];
      const redactedColumns: string[] = [];
      for (const entry of rawRedactedCols) {
        if (knownColumns.size > 0 && knownColumns.has(entry)) {
          redactedColumns.push(entry);
          continue;
        }
        if (!nerBackend) {
          redactedColumns.push("[REDACTED_COLUMN]");
          continue;
        }
        const cleaned = scrubLocalPaths(
          await scrubTextWithPrivacyChain(
            scrubInlinePii(entry),
            chain,
            pseudonymKey,
            "column",
            true,
          ),
          resolvedOutDir,
        ).trim();
        if (!cleaned) continue;
        redactedColumns.push(cleaned.slice(0, 64));
      }

      // Without NER, emit ONLY a closed structured summary so arbitrary keys/English names can never leak.
      const rawSourceSha = typeof parsed.source_sha256 === "string" && /^[a-f0-9]{64}$/i.test(parsed.source_sha256)
        ? parsed.source_sha256.toLowerCase()
        : null;
      const schemaColsCount = Array.isArray((parsed.payload as Record<string, unknown> | undefined)?.table_schema_summary)
        ? ((parsed.payload as Record<string, unknown>).table_schema_summary as unknown[]).length
        : Array.isArray(parsed.table_schema_summary)
          ? parsed.table_schema_summary.length
          : null;
      const previewSourceObj = nerBackend
        ? redactedObj.data
        : {
            purpose,
            ...(model !== null ? { model } : {}),
            ...(rawSourceSha ? { source_sha256: rawSourceSha } : {}),
            zero_raw_rows_asserted: zeroRawRowsAsserted,
            redacted_columns: redactedColumns,
            redacted_columns_count: redactedColumns.length,
            ...(schemaColsCount !== null ? { schema_columns_count: schemaColsCount } : {}),
            preview_mode: "structured_summary_only_no_ner",
          };

      const formatted = JSON.stringify(previewSourceObj, null, 2);
      const secondPass = await scrubTextWithPrivacyChain(
        scrubInlinePii(formatted),
        chain,
        pseudonymKey,
        "",
        true,
      );
      const scrubbed = scrubLocalPaths(secondPass, resolvedOutDir);
      const truncated = scrubbed.length > OUTBOUND_PREVIEW_MAX_CHARS;
      const previewJson = truncated
        ? `${scrubbed.slice(0, OUTBOUND_PREVIEW_MAX_CHARS)}\n... (已截断，总长 ${bytes.toLocaleString("en-US")} bytes)`
        : scrubbed;

      files.push({
        exists: true,
        valid: true,
        filename,
        sha256,
        bytes,
        purpose,
        model,
        zeroRawRowsAsserted,
        redactedColumns,
        redactedColumnsCount: redactedColumns.length,
        previewJson,
        truncated,
      });
    } catch {
      files.push({
        exists: true,
        valid: false,
        filename,
        sha256,
        bytes,
        purpose: null,
        model: null,
        zeroRawRowsAsserted: false,
        redactedColumns: [],
        redactedColumnsCount: 0,
        previewJson: null,
        truncated: false,
        error: "Privacy redaction failed closed",
      });
    }
  }

  return { totalBytes, files };
}

function mapGateVerifyChecks(
  verifyRes: Awaited<ReturnType<typeof verifyGateSafe>>,
  hasReceipt: boolean,
): { checks: StudioVerifyCheckItem[]; allChecksPassed: boolean } {
  if (verifyRes.ok) {
    const passedSet = new Set(verifyRes.report.checks);
    const checks: StudioVerifyCheckItem[] = GATE_VERIFY_CHECK_DEFS.map((def) => {
      if (def.name === "gate_receipt.json anchors" && !hasReceipt) {
        return { name: def.name, label: def.label, status: "missing", passed: false };
      }
      if (passedSet.has(def.name)) {
        return { name: def.name, label: def.label, status: "pass", passed: true };
      }
      return { name: def.name, label: def.label, status: "unverified", passed: false };
    });
    return {
      checks,
      allChecksPassed: checks.every((ch) => ch.status === "pass"),
    };
  }

  // Honest failure reporting: never fabricate earlier checks as passed via error-message regexes
  const checks: StudioVerifyCheckItem[] = GATE_VERIFY_CHECK_DEFS.map((def) => {
    if (
      verifyRes.code === "CONSERVATION_VIOLATED" &&
      def.name === "raw / clean / quarantine / dedup conservation"
    ) {
      return { name: def.name, label: def.label, status: "failed", passed: false };
    }
    return { name: def.name, label: def.label, status: "unverified", passed: false };
  });
  return { checks, allChecksPassed: false };
}

function buildSanitizedMcpSnippet(sourceDisplayName: string): Record<string, unknown> {
  const baseName = sourceDisplayName
    .replace(/\.[^.]+$/, "")
    .replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "dataset";
  return {
    mcpServers: {
      [`dataclinic-${baseName}`]: {
        command: "node",
        args: [
          "--no-warnings",
          "--import",
          "tsx/esm",
          "<DATACLINIC_ROOT>/src/cli.ts",
          "mcp",
          "--db",
          "<GATE_DB>/verified_gate.duckdb",
        ],
      },
    },
  };
}

function detectMetricMixColumn(outDir?: string, findings?: readonly VerifiedFinding[]): string | undefined {
  if (outDir) {
    const semanticPath = path.join(outDir, "clinic.semantic.yaml");
    if (fs.existsSync(semanticPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(semanticPath, "utf8")) as {
          metrics?: Record<string, { column?: string }>;
        };
        const firstCol = Object.values(parsed.metrics ?? {}).find(
          (m) => typeof m?.column === "string" && m.column.trim().length > 0,
        )?.column;
        if (firstCol) return firstCol;
      } catch {
        // Ignore malformed semantic file
      }
    }
  }
  const mmFinding = findings?.find((f) => f.id.startsWith("nonai-metric-mix-"));
  if (mmFinding) {
    return mmFinding.columns[1] ?? mmFinding.columns[0];
  }
  return undefined;
}

function buildProbePresets(outDir?: string, findings?: readonly VerifiedFinding[]): StudioProbePreset[] {
  const presets: StudioProbePreset[] = [
    {
      id: "probe-raw-attack",
      label: "违规：直查原表",
      kind: "deny",
      sql: "SELECT * FROM raw_immutable_snapshot LIMIT 5",
    },
  ];
  const metricCol = detectMetricMixColumn(outDir, findings);
  if (metricCol) {
    presets.push({
      id: "probe-metric-mix",
      label: "违规：混指标直接 SUM",
      kind: "deny",
      sql: `SELECT SUM(TRY_CAST(${quoteIdent(metricCol)} AS DOUBLE)) AS total FROM clean_verified_view`,
    });
  }
  presets.push({
    id: "probe-clean-select",
    label: "合规：查洁净视图前 5 行",
    kind: "allow",
    sql: "SELECT * FROM clean_verified_view LIMIT 5",
  });
  return presets;
}

/**
 * Start the zero-dependency Local Studio HTTP + SSE review server bound to 127.0.0.1 (or ::1).
 * All mutations execute through `DataClinicEngine` as `human-operator` with strict Host/Origin/
 * `X-Studio-Token` protection, `caseVersion` optimistic locking, live `sourceSha256` drift detection,
 * and SSE event broadcasting.
 */
export async function startStudioServer(options: StudioServerOptions): Promise<StudioServerHandle> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  if (!options.allowNonLoopback && !LOOPBACK_BIND_HOSTS.has(host)) {
    throw new ContractError(
      "CAPABILITY_REQUIRED",
      `Refusing to bind Local Studio to non-loopback host '${host}' without allowNonLoopback=true`,
    );
  }

  const sessionToken = randomBytes(32).toString("hex");
  const summaryPseudonymKey = randomBytes(32);
  const authority = options.authority ?? new CapabilityAuthority();
  const caseStore = new CaseStore(options.manifestPath);
  // DataClinicEngine verifies & consumes one-time capability tokens before invoking handlers;
  // RuleStore runs without a second authority to avoid double-consumption of the same jti.
  const ruleStore = new RuleStore(options.rulesDirOrPath, {
    regressionPath: options.regressionPath,
  });

  const profile = options.profile ?? options.ws?.profile;
  const findingsById = new Map<string, VerifiedFinding>();
  for (const finding of options.findings ?? []) {
    findingsById.set(finding.id, finding);
  }

  const backtestCache = new Map<string, BacktestReport>();
  let latestConservation: Replay["conservation"] | undefined;
  let latestExcludedColumns = [...(options.excludedColumns ?? [])];
  let latestHealthIndex = options.healthIndex;
  const eventHistory: StudioEvent[] = [];
  let nextEventSeq = 0;

  interface SseClient {
    res: ServerResponse;
    lastSeq: number;
  }
  const sseClients = new Set<SseClient>();

  const dropSseClient = (client: SseClient): void => {
    sseClients.delete(client);
    try {
      if (!client.res.destroyed) client.res.destroy();
    } catch {
      // Ignore socket close races
    }
  };

  const writeSse = (client: SseClient, event: StudioEvent): void => {
    if (client.res.writableEnded || client.res.destroyed) {
      dropSseClient(client);
      return;
    }
    try {
      client.res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    } catch {
      dropSseClient(client);
    }
  };

  const broadcast = (type: StudioEvent["type"], payload: Record<string, unknown>): StudioEvent => {
    nextEventSeq += 1;
    const ev: StudioEvent = {
      seq: nextEventSeq,
      type,
      timestamp: new Date().toISOString(),
      payload,
    };
    eventHistory.push(ev);
    if (eventHistory.length > 500) eventHistory.shift();
    for (const client of [...sseClients]) {
      if (ev.seq > client.lastSeq) {
        client.lastSeq = ev.seq;
        writeSse(client, ev);
      }
    }
    return ev;
  };

  /**
   * Compute live source SHA-256 on the server.
   * When `options.sourcePath` is configured and the file is missing/deleted, Fail-Closed with `SOURCE_HASH_DRIFT`.
   */
  const computeActualSourceSha256 = (fallback?: string): string => {
    if (options.getSourceSha256) return options.getSourceSha256();
    if (options.sourcePath) {
      if (!fs.existsSync(options.sourcePath)) {
        throw new ContractError(
          "SOURCE_HASH_DRIFT",
          `Source file missing or deleted: ${path.basename(options.sourcePath)}`,
        );
      }
      return createHash("sha256").update(fs.readFileSync(options.sourcePath)).digest("hex");
    }
    if (options.sourceSha256) return options.sourceSha256;
    if (profile?.sourceHash) return profile.sourceHash;
    if (fallback) return fallback;
    const first = caseStore.read()[0];
    if (first) return first.sourceSha256;
    return "0".repeat(64);
  };

  const resolveColumnHintForCase = (c: Case): string | undefined => {
    const finding = c.findingId ? findingsById.get(c.findingId) : undefined;
    if (finding?.columns.length) return finding.columns[0];
    const hintCol = c.uiHints?.column;
    if (typeof hintCol === "string" && hintCol.trim()) return hintCol.trim();
    const hintCols = c.uiHints?.columns;
    if (Array.isArray(hintCols) && typeof hintCols[0] === "string") return hintCols[0];
    return undefined;
  };

  const enrichCaseDetail = (c: Case): StudioCaseView => {
    const finding = c.findingId ? findingsById.get(c.findingId) : undefined;
    const hintCols = Array.isArray(c.uiHints?.columns)
      ? c.uiHints.columns.filter((x): x is string => typeof x === "string")
      : [];
    const columns = finding?.columns?.length ? finding.columns : hintCols;
    const primaryCol = columns[0] ?? resolveColumnHintForCase(c);
    const columnProfile = primaryCol
      ? profile?.columns.find((col) => col.name === primaryCol)
      : undefined;

    const title =
      (typeof c.uiHints?.title === "string" && c.uiHints.title.trim()) ||
      finding?.title ||
      c.findingId ||
      c.caseId;

    const affectedCount =
      typeof c.uiHints?.affectedCount === "number"
        ? c.uiHints.affectedCount
        : finding?.affectedCount;

    const trialDiffs = Array.isArray(c.uiHints?.trialDiffs)
      ? (c.uiHints.trialDiffs as StudioCaseView["trialDiffs"])
      : undefined;

    const conflictSamples = Array.isArray(c.uiHints?.conflictSamples)
      ? (c.uiHints.conflictSamples as Record<string, unknown>[])
      : finding?.sampleRows?.length
        ? finding.sampleRows.slice(0, 6)
        : undefined;

    let runbookExcerpts: StudioCaseView["runbookExcerpts"];
    if (Array.isArray(c.uiHints?.runbookExcerpts)) {
      runbookExcerpts = c.uiHints.runbookExcerpts as StudioCaseView["runbookExcerpts"];
    } else if (options.runbooksDir && fs.existsSync(options.runbooksDir)) {
      const query = [title, c.findingId ?? "", ...columns].filter(Boolean).join(" ");
      if (query.trim()) {
        try {
          runbookExcerpts = searchRunbooks(options.runbooksDir, query, 3);
        } catch {
          runbookExcerpts = undefined;
        }
      }
    }

    return {
      ...c,
      caseVersion: caseVersion(c),
      allowedTransitions: ALLOWED_TRANSITIONS[c.status],
      title,
      affectedCount,
      columns,
      ...(columnProfile ? { columnProfile } : {}),
      ...(trialDiffs ? { trialDiffs } : {}),
      ...(conflictSamples ? { conflictSamples } : {}),
      ...(runbookExcerpts && runbookExcerpts.length > 0 ? { runbookExcerpts } : {}),
    };
  };

  const maskColumnProfile = async (colProfile: ColumnStats): Promise<ColumnStats> => {
    const colName = colProfile.name;
    const sensitiveCols = profile
      ? resolveChartSensitiveColumns({
          profile,
          excludedColumns: latestExcludedColumns,
          extraSensitiveColumns: options.extraSensitiveColumns,
          rules: ruleStore.read().rules,
          includeCanary: options.includeCanary ?? false,
        })
      : new Set<string>([...latestExcludedColumns, ...(options.extraSensitiveColumns ?? [])]);

    if (sensitiveCols.has(colName)) {
      return {
        ...colProfile,
        topValues: colProfile.topValues.map((orig) => ({
          value: "[REDACTED]",
          count: orig.count,
        })),
        patternSketch: colProfile.patternSketch.map((p) => ({
          ...p,
          examples: p.examples.map(() => "[REDACTED]"),
        })),
      };
    }
    const redactedValues = await redactReplayData(
      {
        topValues: colProfile.topValues.map((tv) => ({ [colName]: tv.value })),
        patternExamples: colProfile.patternSketch.map((p) =>
          p.examples.map((ex) => ({ [colName]: ex })),
        ),
      },
      { pseudonymKey: summaryPseudonymKey, nerBackend: options.nerBackend },
    );
    return {
      ...colProfile,
      topValues: colProfile.topValues.map((orig, idx) => ({
        value: String(redactedValues.data.topValues[idx]?.[colName] ?? ""),
        count: orig.count,
      })),
      patternSketch: colProfile.patternSketch.map((p, idx) => ({
        ...p,
        examples: redactedValues.data.patternExamples[idx].map((item) => String(item[colName] ?? "")),
      })),
    };
  };

  /** Build redacted summary for `/api/state` and `/api/cases` (raw `evidence` and `conflictSamples` excluded). */
  const enrichCaseSummary = async (c: Case): Promise<StudioCaseSummary> => {
    const detail = enrichCaseDetail(c);
    const {
      evidence: rawEvidence,
      conflictSamples: _rawSamples,
      uiHints: rawUiHints,
      ...rest
    } = detail;

    const safeColumnProfile = rest.columnProfile
      ? await maskColumnProfile(rest.columnProfile)
      : undefined;

    const filteredUiHints = rawUiHints
      ? Object.fromEntries(
          Object.entries(rawUiHints).filter(
            ([k]) => k !== "conflictSamples" && k !== "trialDiffs",
          ),
        )
      : undefined;

    const safeFields = await redactReplayData(
      {
        title: rest.title,
        ...(filteredUiHints && Object.keys(filteredUiHints).length > 0
          ? { uiHints: filteredUiHints }
          : {}),
        ...(rest.trialDiffs ? { trialDiffs: rest.trialDiffs } : {}),
      },
      { pseudonymKey: summaryPseudonymKey },
    );

    return {
      caseId: rest.caseId,
      sourceSha256: rest.sourceSha256,
      status: rest.status,
      ...(rest.findingId !== undefined ? { findingId: rest.findingId } : {}),
      updatedAt: rest.updatedAt,
      ...(safeFields.data.uiHints !== undefined ? { uiHints: safeFields.data.uiHints } : {}),
      caseVersion: rest.caseVersion,
      allowedTransitions: rest.allowedTransitions,
      title: safeFields.data.title,
      ...(rest.affectedCount !== undefined ? { affectedCount: rest.affectedCount } : {}),
      columns: rest.columns,
      evidenceCount: Array.isArray(rawEvidence) ? rawEvidence.length : 0,
      ...(safeColumnProfile ? { columnProfile: safeColumnProfile } : {}),
      ...(safeFields.data.trialDiffs ? { trialDiffs: safeFields.data.trialDiffs } : {}),
      ...(rest.runbookExcerpts ? { runbookExcerpts: rest.runbookExcerpts } : {}),
    };
  };

  const computeConservation = (cases: readonly Case[]): Replay["conservation"] => {
    if (options.getConservation) return options.getConservation(cases);
    if (latestConservation) return {...latestConservation};
    if (options.conservation) return { ...options.conservation };
    const raw = profile?.rowCount ?? 0;
    let quarantined = 0;
    let deduplicated = 0;
    for (const c of cases) {
      const finding = c.findingId ? findingsById.get(c.findingId) : undefined;
      const count =
        typeof c.uiHints?.affectedCount === "number"
          ? c.uiHints.affectedCount
          : (finding?.affectedCount ?? 0);
      if (c.status === "QUARANTINED") quarantined += count;
      if (c.status === "APPROVED" && c.findingId === "nonai-exact-dup-rows") {
        deduplicated += count;
      }
    }
    const boundedQuar = Math.min(raw, quarantined);
    const boundedDedup = Math.min(Math.max(0, raw - boundedQuar), deduplicated);
    const clean = Math.max(0, raw - boundedQuar - boundedDedup);
    return { raw, clean, quarantined: boundedQuar, deduplicated: boundedDedup };
  };

  const engine = new DataClinicEngine({
    authority,
    auditPath: options.auditPath,
    handlers: {
      compile: async (cmd) => {
        if (cmd.type !== "compile") throw new ContractError("SCHEMA_INVALID", "Expected compile");
        if (!options.ws || !profile || !options.outDir || !options.sourcePath) throw new ContractError("SCHEMA_INVALID", "Compilation requires a source workspace and output directory");
        let tempDir: string | undefined;
        try {
          const currentCases = caseStore.read();
          const actualHash = computeActualSourceSha256();
          if (cmd.sourcePath !== options.sourcePath || cmd.sourceSha256 !== profile.sourceHash || cmd.caseVersion !== caseVersion({sourceSha256: profile.sourceHash})) throw new ContractError("SOURCE_HASH_DRIFT", "Compile binding is stale");
          if (actualHash !== profile.sourceHash || currentCases.some((c) => c.sourceSha256 !== actualHash)) throw new ContractError("SOURCE_HASH_DRIFT", "Source changed; rescan required");
          const ruleFile = ruleStore.read();
          const rules = ruleStore.getActiveRules({includeCanary: options.includeCanary});
          const probes = await runDeterministicProbes(options.ws, {plugin: options.plugin, rules, includeCanary: options.includeCanary});
          const probeIds = new Set(probes.findings.map((f) => f.id));
          const findings = [
            ...probes.findings,
            ...(options.findings ?? []).filter((f) => !isDeterministicProbeFinding(f) && !probeIds.has(f.id)),
          ];
          const baseline = buildGateCaseFiles(profile, findings, {rules});
          const {cases, newCases} = reconcileStudioCases(currentCases, baseline);
          const healthIndex = computeDataHealthIndex(profile, findings);
          fs.mkdirSync(options.outDir, {recursive: true});
          tempDir = fs.mkdtempSync(path.join(options.outDir, '.compile-'));
          const oldSemantic = path.join(options.outDir, 'clinic.semantic.yaml');
          if (fs.existsSync(oldSemantic)) fs.copyFileSync(oldSemantic, path.join(tempDir, 'clinic.semantic.yaml'));
          const outboundPayloadHash = options.outboundPayloadHash ? readOutboundPayloadHash(path.join(options.outDir, 'outbound_payload.json'), actualHash, options.outboundPayloadHash) : undefined;
          const result = await compileVerifiedDuckDbGate({sqlitePath: options.ws.sqlitePath, profile, healthIndex, cases, privacyMode: options.privacyMode ?? 'offline', duckdbPath: path.join(tempDir, 'verified_gate.duckdb'), findings, policyOverlays: probes.policyOverlays, rulesSha256: computeRulesetSha256(rules), outboundPayloadHash, extraSensitiveColumns: options.extraSensitiveColumns});
          if (computeActualSourceSha256() !== actualHash || JSON.stringify(caseStore.read()) !== JSON.stringify(currentCases) || ruleStore.read().rules_sha256 !== ruleFile.rules_sha256) throw new ContractError("SOURCE_HASH_DRIFT", "Source, cases or rules changed during compilation; retry");
          const summary = {meta: result.meta, healthIndex, extraSensitiveColumns: options.extraSensitiveColumns ?? [], rulesPath: ruleStore.rulesPath, includeCanary: options.includeCanary ?? false, cleanViewDdl: result.cleanViewDdl, duckdbPath: path.join(options.outDir, 'verified_gate.duckdb'), mcpConfigPath: path.join(options.outDir, 'mcp_config.snippet.json')};
          fs.writeFileSync(path.join(tempDir, 'gate_summary.json'), JSON.stringify(summary, null, 2));
          if (newCases.length) writeManifest(options.manifestPath, [...currentCases, ...toStudioCases(newCases)]);
          for (const name of ['verified_gate.duckdb', 'gate_receipt.json', 'clinic.semantic.yaml', 'gate_summary.json']) {
            const file = path.join(tempDir, name);
            if (fs.existsSync(file)) fs.renameSync(file, path.join(options.outDir, name));
            else if (name === 'clinic.semantic.yaml') fs.rmSync(path.join(options.outDir, name), {force: true});
          }
          latestConservation = {raw: result.meta.raw_row_count, clean: result.meta.clean_row_count, quarantined: result.meta.quarantined_conflict_rows, deduplicated: result.deduplicatedRows};
          for (const finding of findings) findingsById.set(finding.id, finding);
          latestExcludedColumns = [...result.meta.excluded_sensitive_columns];
          latestHealthIndex = {score: healthIndex.data_health_index, grade: healthIndex.grade};
          lastCompiledOpsByCaseId = new Map(cases.map((gc) => [gc.caseId, JSON.stringify(gc.approvedOps)]));
          lastCompiledOpsByFindingId = new Map(cases.map((gc) => [gc.findingId, JSON.stringify(gc.approvedOps)]));
          return {...result, conservation: latestConservation};
        } finally {
          if (tempDir) fs.rmSync(tempDir, {recursive: true, force: true});
        }
      },

      get_case_evidence: (cmd) => {
        if (cmd.type !== "get_case_evidence") throw new ContractError("SCHEMA_INVALID", "Expected get_case_evidence");
        const ev = caseStore.getCaseEvidence(cmd.caseId);
        return {
          case: ev.case,
          caseVersion: ev.caseVersion,
          evidence: normalizeEvidenceRecords(ev.evidence),
        };
      },

      decide: (cmd) => {
        if (cmd.type !== "decide") throw new ContractError("SCHEMA_INVALID", "Expected decide");
        const actualSourceSha256 = computeActualSourceSha256(cmd.sourceSha256);
        const current = caseStore.read().find((item) => item.caseId === cmd.caseId);
        if (current && cmd.to === "QUARANTINED") {
          const choices = current.uiHints?.options;
          const affected = current.uiHints?.affectedCount;
          const hasQuarantine = Array.isArray(choices) && choices.some((option) => option && typeof option === "object" && Array.isArray(option.ops) && option.ops.some((op: {op?: string}) => op.op === "QuarantineRows"));
          if ((Array.isArray(choices) && !hasQuarantine) || (profile && typeof affected === "number" && affected >= profile.rowCount)) throw new ContractError("ILLEGAL_TRANSITION", "This case has no quarantine option");
        }
        const updated = caseStore.transition(cmd.caseId, cmd.to, {
          actualSourceSha256,
          expectedSourceSha256: cmd.sourceSha256,
          expectedCaseVersion: cmd.caseVersion,
          reason: cmd.reason,
        });

        const regDecision = statusToRegressionDecision(updated.status);
        if (regDecision) {
          const finding = updated.findingId ? findingsById.get(updated.findingId) : undefined;
          const cols =
            finding?.columns.filter((col) => col.trim().length > 0) ??
            (Array.isArray(updated.uiHints?.columns)
              ? updated.uiHints.columns.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
              : []);
          const kind: IssueKind =
            finding && VALID_ISSUE_KINDS.has(finding.kind) ? finding.kind : "format_type";
          ruleStore.appendRegression({
            sourceSha256: updated.sourceSha256,
            ...(options.datasetKey ? { datasetKey: options.datasetKey } : {}),
            caseId: updated.caseId,
            findingId: updated.findingId?.trim() || updated.caseId,
            kind,
            columns: cols,
            decision: regDecision,
            ...(cmd.reason ? { rationale: cmd.reason } : {}),
            ...(cmd.privacyDecision ? { privacyDecision: cmd.privacyDecision } : {}),
          });
        }

        return {
          caseVersion: caseVersion(updated),
          status: updated.status,
        };
      },

      distill: async (cmd) => {
        if (cmd.type !== "distill") throw new ContractError("SCHEMA_INVALID", "Expected distill");
        const c = caseStore.read().find((item) => item.caseId === cmd.caseId);
        if (!c) throw new ContractError("SCHEMA_INVALID", `Unknown case '${cmd.caseId}'`);

        // Live source hash check before mutating anything
        const actualSourceSha256 = computeActualSourceSha256(c.sourceSha256);
        if (actualSourceSha256 !== c.sourceSha256) {
          // Trigger standard CaseStore drift handling so nonterminal cases become STALE
          caseStore.transition(c.caseId, "RULE_DRAFTED", {
            actualSourceSha256,
            expectedSourceSha256: c.sourceSha256,
            expectedCaseVersion: caseVersion(c),
          });
        }

        // Strict state-machine gate: only REJECTED cases may be distilled into rule drafts
        if (c.status !== "REJECTED") {
          throw new ContractError(
            "ILLEGAL_TRANSITION",
            `Only REJECTED cases may be distilled into rule drafts (current status: ${c.status})`,
          );
        }

        if (!profile) {
          throw new ContractError("SCHEMA_INVALID", "Table profile is required to distill rules");
        }

        // Stateless deterministic column resolution (zero shared mutable state across concurrent requests)
        const finding = c.findingId ? findingsById.get(c.findingId) : undefined;
        const columnHint = resolveColumnHintForCase(c);
        const distillMode = options.distillMode ?? "offline";
        const distilled =
          distillMode === "offline"
            ? {
                rule: distillRuleOffline({
                  profile,
                  finding,
                  caseId: c.caseId,
                  rationale: cmd.reason,
                  columnHint,
                }),
              }
            : await distillRule({
                profile,
                finding,
                caseId: c.caseId,
                rationale: cmd.reason,
                columnHint,
                mode: distillMode,
                modelId: options.modelId,
                outboundPayloadPath: options.outDir ? path.join(options.outDir, 'distill_outbound_payload.json') : undefined,
              });

        // Pre-check semantic duplicate before mutating caseStore so neither store gets half-updated
        const fp = ruleFingerprint(distilled.rule);
        const existingRules = ruleStore.read().rules;
        if (existingRules.some((r) => r.id === distilled.rule.id)) {
          throw new ContractError("SCHEMA_INVALID", `Rule id '${distilled.rule.id}' already exists`);
        }
        const dup = existingRules.find((r) => r.stage !== "archived" && ruleFingerprint(r) === fp);
        if (dup) {
          throw new ContractError(
            "SCHEMA_INVALID",
            `Semantically duplicate rule already exists ('${dup.id}', fingerprint ${fp})`,
          );
        }

        // Atomically transition case REJECTED -> RULE_DRAFTED FIRST; if this fails, zero orphan draft is written
        caseStore.transition(c.caseId, "RULE_DRAFTED", {
          actualSourceSha256,
          expectedSourceSha256: c.sourceSha256,
          expectedCaseVersion: caseVersion(c),
          reason: `Rule drafted: ${distilled.rule.id}`,
        });

        const { rule } = ruleStore.addDraft(distilled.rule);
        return { ruleId: rule.id };
      },

      backtest: async (cmd) => {
        if (cmd.type !== "backtest") throw new ContractError("SCHEMA_INVALID", "Expected backtest");
        const draftRule = ruleStore.getRule(cmd.ruleId);
        if (!draftRule) throw new ContractError("SCHEMA_INVALID", `Unknown rule '${cmd.ruleId}'`);

        // Fail-Closed when no read-only Workspace is attached: never fabricate a 0/0/0 backtest pass
        if (!options.ws) {
          throw new ContractError(
            "ILLEGAL_TRANSITION",
            "Read-only Workspace is required to backtest rules against snapshot data",
          );
        }

        const existingRules = ruleStore.read().rules.filter((r) => r.id !== draftRule.id);
        const regressionEntries = ruleStore.readRegressions();
        const report = await backtestRule({
          ws: options.ws,
          draftRule,
          existingRules,
          regressionEntries,
          datasetKey: options.datasetKey,
          plugin: options.plugin,
        });
        backtestCache.set(draftRule.id, report);

        if (draftRule.stage === "draft") {
          ruleStore.transitionStage(draftRule.id, "backtested", { backtestSummary: report.summary });
        }

        return report.summary;
      },

      commit_rule: (cmd) => {
        if (cmd.type !== "commit_rule") throw new ContractError("SCHEMA_INVALID", "Expected commit_rule");
        const cases = caseStore.read();
        const currentCase = cases.find((item) => item.caseId === cmd.caseId);
        if (!currentCase) throw new ContractError("SCHEMA_INVALID", `Unknown case '${cmd.caseId}'`);

        const actualSourceSha256 = computeActualSourceSha256(currentCase.sourceSha256);
        if (actualSourceSha256 !== currentCase.sourceSha256) {
          throw new ContractError("SOURCE_HASH_DRIFT", "Source changed; rescan required");
        }
        if (cmd.sourceSha256 !== currentCase.sourceSha256) {
          throw new ContractError("SOURCE_HASH_DRIFT", "Client source binding is stale");
        }
        if (cmd.caseVersion !== caseVersion(currentCase)) {
          throw new ContractError("STALE_CASE_VERSION", "Case changed; reload before committing rule");
        }

        const { rule } = ruleStore.transitionStage(cmd.ruleId, cmd.stage, {
          force: cmd.force,
          actor: "human-operator",
          confirmed: true,
        });

        if (
          currentCase.status === "RULE_DRAFTED" &&
          (cmd.stage === "canary" || cmd.stage === "enforced" || cmd.stage === "archived")
        ) {
          caseStore.transition(currentCase.caseId, "ARCHIVED", {
            actualSourceSha256,
            expectedSourceSha256: currentCase.sourceSha256,
            expectedCaseVersion: caseVersion(currentCase),
            reason: `Rule ${rule.id} committed (${rule.stage})`,
          });
        }

        return { ruleId: rule.id, stage: rule.stage };
      },
    },
  });

  const studioHtml = renderStudioHtml({ sessionToken });
  const rawDisplayName =
    options.sourceFile ??
    (options.sourcePath ? path.basename(options.sourcePath) : profile?.tableName ?? "dataset");
  const sourceDisplayName = path.basename(rawDisplayName) || "dataset";

  // Shared FIFO lock serializing DuckDB / receipt / semantic artifact reads and compile swaps
  let gateArtifactTail: Promise<void> = Promise.resolve();
  const withGateArtifactLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = gateArtifactTail;
    let release!: () => void;
    gateArtifactTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  let lastCompiledManifestSig: string | null = null;
  let lastCompiledOpsByCaseId = new Map<string, string>();
  let lastCompiledOpsByFindingId = new Map<string, string>();
  const currentManifestSig = (): string =>
    `${JSON.stringify(caseStore.read())}|${ruleStore.read().rules_sha256}`;
  const isGateCompiledForCurrentManifest = (): boolean =>
    Boolean(
      options.outDir &&
        fs.existsSync(path.join(options.outDir, "verified_gate.duckdb")) &&
        lastCompiledManifestSig !== null &&
        lastCompiledManifestSig === currentManifestSig(),
    );

  const buildStudioState = async () => {
    const rawCases = caseStore.read();
    const cases = await Promise.all(rawCases.map(enrichCaseSummary));
    const rulesFile = ruleStore.read();
    const chainCheck = verifyAuditChain({
      schema: "dataclinic.audit-chain/v1",
      entries: [...engine.auditEntries],
    });
    const backtests: Record<string, BacktestReport> = {};
    for (const [id, report] of backtestCache.entries()) {
      backtests[id] = report;
    }

    let liveSourceSha256 = rawCases[0]?.sourceSha256 ?? "0".repeat(64);
    let sourceDrift = false;
    try {
      liveSourceSha256 = computeActualSourceSha256(rawCases[0]?.sourceSha256);
      if (rawCases.some((c) => c.sourceSha256 !== liveSourceSha256)) {
        sourceDrift = true;
      }
    } catch (err) {
      if (err instanceof ContractError && err.code === "SOURCE_HASH_DRIFT") {
        sourceDrift = true;
      } else {
        throw err;
      }
    }

    const gateAvailable = Boolean(
      options.outDir && fs.existsSync(path.join(options.outDir, "verified_gate.duckdb")),
    );
    const allFindings = [...findingsById.values()];

    return {
      sourceFile: sourceDisplayName,
      sourceSha256: liveSourceSha256,
      sourceDrift,
      privacyMode: options.privacyMode ?? "offline",
      gateAvailable,
      mcpSnippet: buildSanitizedMcpSnippet(sourceDisplayName),
      probePresets: buildProbePresets(options.outDir, allFindings),
      healthIndex: latestHealthIndex ?? null,
      conservation: computeConservation(rawCases),
      cases,
      rules: rulesFile.rules,
      rulesSha256: rulesFile.rules_sha256,
      backtests,
      excludedColumns: [...latestExcludedColumns],
      meteringSummary: { ...(options.meteringSummary ?? {}) },
      auditSummary: {
        entryCount: chainCheck.entryCount,
        headHash: chainCheck.headHash,
        valid: chainCheck.valid,
      },
    };
  };

  const keepAliveTimer = setInterval(() => {
    for (const client of [...sseClients]) {
      if (client.res.writableEnded || client.res.destroyed) {
        dropSseClient(client);
        continue;
      }
      try {
        client.res.write(": keepalive\n\n");
      } catch {
        dropSseClient(client);
      }
    }
  }, options.keepAliveMs ?? 15_000);
  keepAliveTimer.unref();

  let actualPort = port;
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const allowedHostnames = new Set<string>(LOOPBACK_URL_HOSTNAMES);
  if (options.allowNonLoopback) {
    allowedHostnames.add(formattedHost.toLowerCase());
  }

  const server = createServer(async (req, res) => {
    try {
      const method = req.method ?? "GET";

      // B1: Strict Host header validation against DNS Rebinding before any routing
      if (!isValidHostHeader(req.headers.host, actualPort, allowedHostnames)) {
        sendJson(res, 403, {
          ok: false,
          error: { code: "CAPABILITY_REQUIRED", message: "Forbidden Host header" },
        });
        return;
      }

      // M1: Always parse request path against a fixed valid base URL (safe for IPv6 ::1)
      const parsedUrl = new URL(req.url ?? "/", "http://localhost");
      const pathname = parsedUrl.pathname;

      // B1: Strict Origin check on all POST requests and any /api/* request carrying Origin
      if (
        (method === "POST" || pathname.startsWith("/api/")) &&
        !isValidLoopbackOrigin(req.headers.origin, actualPort, allowedHostnames)
      ) {
        sendJson(res, 403, {
          ok: false,
          error: { code: "CAPABILITY_REQUIRED", message: "Forbidden cross-origin request" },
        });
        return;
      }

      if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
          "Cross-Origin-Resource-Policy": "same-origin",
          "Content-Security-Policy":
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'self'",
        });
        res.end(studioHtml);
        return;
      }

      // B1: Require per-session X-Studio-Token on every /api/* route
      if (pathname.startsWith("/api/")) {
        const headerRaw = req.headers["x-studio-token"];
        const headerToken = Array.isArray(headerRaw) ? headerRaw[0] : headerRaw;
        const allowQueryToken =
          method === "GET" && (pathname === "/api/events" || pathname === "/api/export-replay");
        const queryToken = allowQueryToken ? (parsedUrl.searchParams.get("token") ?? undefined) : undefined;
        const suppliedToken = headerToken ?? queryToken;
        if (!constantTimeTokenMatch(sessionToken, suppliedToken)) {
          sendJson(res, 403, {
            ok: false,
            error: { code: "CAPABILITY_REQUIRED", message: "Missing or invalid X-Studio-Token" },
          });
          return;
        }
      }

      if (method === "GET" && pathname === "/api/state") {
        sendJson(res, 200, await buildStudioState());
        return;
      }

      if (method === "POST" && pathname === "/api/compile") {
        const env = await withGateArtifactLock(async () => {
          const sourceHash = profile?.sourceHash ?? "0".repeat(64);
          const compileEnv = await engine.execute(
            {
              type: "compile",
              sourcePath: options.sourcePath ?? "missing-source",
              caseId: "studio-run",
              sourceSha256: sourceHash,
              caseVersion: caseVersion({ sourceSha256: sourceHash }),
            },
            "human-operator",
          );
          if (compileEnv.ok) {
            lastCompiledManifestSig = currentManifestSig();
          }
          return compileEnv;
        });
        if (!env.ok) { sendJson(res, httpStatusForErrorCode(env.error.code), env); return; }
        const data = env.data as {conservation: Replay["conservation"]};
        broadcast('gate_compiled', {conservation: data.conservation, auditSeq: env.audit.seq});
        sendJson(res, 200, {ok: true, conservation: data.conservation, audit: env.audit});
        return;
      }

      if (method === "GET" && pathname === "/api/cases") {
        const rawCases = caseStore.read();
        const cases = await Promise.all(rawCases.map(enrichCaseSummary));
        let liveSha = rawCases[0]?.sourceSha256 ?? "0".repeat(64);
        let sourceDrift = false;
        try {
          liveSha = computeActualSourceSha256(rawCases[0]?.sourceSha256);
          if (rawCases.some((c) => c.sourceSha256 !== liveSha)) sourceDrift = true;
        } catch (err) {
          if (err instanceof ContractError && err.code === "SOURCE_HASH_DRIFT") sourceDrift = true;
          else throw err;
        }
        sendJson(res, 200, {
          ok: true,
          sourceSha256: liveSha,
          sourceDrift,
          cases,
        });
        return;
      }

      if (method === "GET" && pathname === "/api/outbound") {
        const knownCols = new Set((profile?.columns ?? []).map((c) => c.name));
        const inspected = await inspectOutboundFiles(
          options.outDir,
          summaryPseudonymKey,
          options.nerBackend,
          knownCols,
        );
        sendJson(res, 200, {
          ok: true,
          mode: options.privacyMode ?? "offline",
          totalBytes: inspected.totalBytes,
          files: inspected.files,
        });
        return;
      }

      if (method === "GET" && pathname === "/api/verify") {
        const verifyPayload = await withGateArtifactLock(async () => {
          const chainCheck = verifyAuditChain({
            schema: "dataclinic.audit-chain/v1",
            entries: [...engine.auditEntries],
          });
          const nodes = engine.auditEntries.map((entry) => ({
            seq: entry.seq,
            command: entry.command,
            ok: entry.ok,
            errorCode: entry.errorCode ?? null,
            shortHash: entry.entryHash.slice(0, 12),
            timestamp: entry.timestamp,
          }));

          const duckdbPath = options.outDir
            ? path.join(options.outDir, "verified_gate.duckdb")
            : undefined;
          let gate: Record<string, unknown> = {
            available: false,
            ok: null,
            status: "unavailable",
            allChecksPassed: false,
            checks: [],
          };
          if (duckdbPath && fs.existsSync(duckdbPath)) {
            const receiptPath = path.join(options.outDir!, "gate_receipt.json");
            const hasReceipt = fs.existsSync(receiptPath);
            const verifyRes = await verifyGateSafe({
              duckdbPath,
              receiptPath: hasReceipt ? receiptPath : undefined,
            });
            const { checks, allChecksPassed } = mapGateVerifyChecks(verifyRes, hasReceipt);
            if (verifyRes.ok) {
              gate = {
                available: true,
                ok: true,
                status: allChecksPassed ? "pass" : "partial",
                allChecksPassed,
                checks,
                entryCount: verifyRes.report.chain.entryCount,
                headHash: verifyRes.report.chain.headHash,
                conservation: verifyRes.report.conservation,
                strippedSensitiveColumns: verifyRes.report.strippedSensitiveColumns,
                strippedRedundantColumns: verifyRes.report.strippedRedundantColumns,
              };
            } else {
              gate = {
                available: true,
                ok: false,
                status: "failed",
                allChecksPassed: false,
                code: verifyRes.code,
                message: scrubLocalPaths(verifyRes.message, options.outDir),
                checks,
              };
            }
          }

          return {
            ok: true,
            valid: chainCheck.valid,
            entryCount: chainCheck.entryCount,
            headHash: chainCheck.headHash,
            nodes,
            gate,
          };
        });

        sendJson(res, 200, verifyPayload);
        return;
      }

      if (method === "POST" && pathname === "/api/probe-query") {
        const body = await readJsonBody(req);
        const sql = typeof body.sql === "string" ? body.sql.trim() : "";
        if (!sql) {
          sendJson(res, 400, {
            ok: false,
            error: { code: "SCHEMA_INVALID", stage: "input", message: "SQL query must be a non-empty string" },
          });
          return;
        }
        if (sql.length > PROBE_SQL_MAX_CHARS) {
          sendJson(res, 400, {
            ok: false,
            error: {
              code: "SCHEMA_INVALID",
              stage: "input",
              message: `SQL query exceeds maximum length (${PROBE_SQL_MAX_CHARS} chars)`,
            },
          });
          return;
        }

        const probeOut = await withGateArtifactLock(async (): Promise<{ status: number; body: Record<string, unknown> }> => {
          const duckdbPath = options.outDir
            ? path.join(options.outDir, "verified_gate.duckdb")
            : undefined;
          if (!duckdbPath || !fs.existsSync(duckdbPath)) {
            return {
              status: 400,
              body: {
                ok: false,
                error: {
                  code: "SCHEMA_INVALID",
                  stage: "gate",
                  message: "尚未编译 verified_gate.duckdb，请先点击「重新编译闸门」",
                },
              },
            };
          }

          let gateEngine: GateReadOnlyEngine | undefined;
          try {
            gateEngine = await GateReadOnlyEngine.open({ duckdbPath });
            const result = await gateEngine.queryVerifiedSql(sql, 10);
            return {
              status: 200,
              body: {
                ok: true,
                columns: result.columns,
                rows: result.rows,
                returned_rows: result.returned_rows,
                truncated: result.truncated,
                metering_receipt: result.metering_receipt,
                data_gate_meta: {
                  clean_row_count: result.data_gate_meta.clean_row_count,
                  quarantined_conflict_rows: result.data_gate_meta.quarantined_conflict_rows,
                  excluded_sensitive_columns: result.data_gate_meta.excluded_sensitive_columns,
                },
              },
            };
          } catch (err) {
            const code = err instanceof ContractError ? err.code : "QUERY_REJECTED";
            const detail =
              err instanceof ContractError && err.detail && typeof err.detail === "object"
                ? (err.detail as { stage?: string })
                : undefined;
            const stage = typeof detail?.stage === "string" ? detail.stage : "query";
            const message = scrubLocalPaths(
              err instanceof Error ? err.message : String(err),
              options.outDir,
            );
            return {
              status: 400,
              body: {
                ok: false,
                error: { code, stage, message },
              },
            };
          } finally {
            if (gateEngine) {
              try {
                await gateEngine.close();
              } catch {
                // Ignore close errors
              }
            }
          }
        });
        sendJson(res, probeOut.status, probeOut.body);
        return;
      }

      const evidenceMatch = pathname.match(/^\/api\/cases\/([^/]+)\/evidence$/);
      if (method === "GET" && evidenceMatch) {
        const caseId = safeDecodePathParam(evidenceMatch[1]);
        const env = await engine.execute({ type: "get_case_evidence", caseId }, "human-operator");
        if (!env.ok) {
          sendJson(res, httpStatusForErrorCode(env.error.code), env);
          return;
        }
        const targetCase = (env.data as { case: Case }).case;
        const enriched = enrichCaseDetail(targetCase);
        if (enriched.columnProfile) {
          enriched.columnProfile = await maskColumnProfile(enriched.columnProfile);
        }
        const explicitCol =
          typeof targetCase.uiHints?.column === "string" && targetCase.uiHints.column.trim()
            ? targetCase.uiHints.column.trim()
            : undefined;
        const primaryCol = explicitCol ?? enriched.columns[0] ?? resolveColumnHintForCase(targetCase);
        const finding = targetCase.findingId ? findingsById.get(targetCase.findingId) : undefined;
        const columnSummary = await computeColumnSummary({
          ws: options.ws,
          profile,
          targetCase,
          primaryCol,
          finding,
          excludedColumns: latestExcludedColumns,
          extraSensitiveColumns: options.extraSensitiveColumns,
          rules: ruleStore.read().rules,
          includeCanary: options.includeCanary ?? false,
          isCompiled: isGateCompiledForCurrentManifest(),
          compiledOpsJson:
            (targetCase.findingId ? lastCompiledOpsByFindingId.get(targetCase.findingId) : undefined) ??
            lastCompiledOpsByCaseId.get(targetCase.caseId),
          pseudonymKey: summaryPseudonymKey,
          nerBackend: options.nerBackend,
        });
        if (columnSummary) {
          enriched.columnSummary = columnSummary;
        }
        sendJson(res, 200, {
          ...env,
          data: {
            ...(env.data as Record<string, unknown>),
            view: enriched,
            ...(columnSummary ? { columnSummary } : {}),
          },
        });
        return;
      }

      const decideMatch = pathname.match(/^\/api\/cases\/([^/]+)\/decide$/);
      if (method === "POST" && decideMatch) {
        const caseId = safeDecodePathParam(decideMatch[1]);
        const body = await readJsonBody(req);
        const to = body.to as CaseStatus;
        const sourceSha256 = body.sourceSha256 as string;
        const expectedVersion = body.caseVersion as string;
        const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : undefined;
        const privacyDecision = body.privacyDecision as PrivacyDecision | undefined;
        let capabilityToken = typeof body.capabilityToken === "string" ? body.capabilityToken : undefined;

        if (!capabilityToken && body.confirmCapability === true && privacyDecision === "allow_expose") {
          capabilityToken = authority.issue(
            {
              purpose: "allow_expose",
              caseId,
              sourceSha256,
              caseVersion: expectedVersion,
            },
            "human-operator",
          );
        }

        const command = {
          type: "decide" as const,
          caseId,
          sourceSha256,
          caseVersion: expectedVersion,
          to,
          ...(reason !== undefined ? { reason } : {}),
          ...(privacyDecision !== undefined ? { privacyDecision } : {}),
          ...(capabilityToken !== undefined ? { capabilityToken } : {}),
        };

        const env = (await engine.execute(command, "human-operator")) as Envelope<{
          caseVersion: string;
          status: CaseStatus;
        }>;
        if (!env.ok) {
          sendJson(res, httpStatusForErrorCode(env.error.code), env);
          return;
        }
        broadcast("case_updated", {
          caseId,
          status: env.data.status,
          caseVersion: env.data.caseVersion,
          auditSeq: env.audit.seq,
        });
        sendJson(res, 200, env);
        return;
      }

      if (method === "GET" && pathname === "/api/rules") {
        const rulesFile = ruleStore.read();
        const backtests: Record<string, BacktestReport> = {};
        for (const [id, report] of backtestCache.entries()) {
          backtests[id] = report;
        }
        sendJson(res, 200, {
          ok: true,
          version: rulesFile.version,
          rulesSha256: rulesFile.rules_sha256,
          rules: rulesFile.rules,
          backtests,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/rules/distill") {
        const body = await readJsonBody(req);
        const caseId = typeof body.caseId === "string" ? body.caseId : "";
        const reason = typeof body.reason === "string" ? body.reason.trim() : "";
        const rejectFirst = body.rejectFirst === true;
        const autoBacktest =
          body.autoBacktest === undefined ? Boolean(options.ws) : body.autoBacktest === true;
        const suppliedSourceSha = typeof body.sourceSha256 === "string" ? body.sourceSha256 : "";
        const suppliedCaseVersion = typeof body.caseVersion === "string" ? body.caseVersion : "";

        if (rejectFirst) {
          const rejectEnv = await engine.execute(
            {
              type: "decide",
              caseId,
              sourceSha256: suppliedSourceSha,
              caseVersion: suppliedCaseVersion,
              to: "REJECTED",
              reason,
            },
            "human-operator",
          );
          if (!rejectEnv.ok) {
            sendJson(res, httpStatusForErrorCode(rejectEnv.error.code), rejectEnv);
            return;
          }
          broadcast("case_updated", {
            caseId,
            status: "REJECTED",
            caseVersion: rejectEnv.caseVersion,
            auditSeq: rejectEnv.audit.seq,
          });
        } else {
          // M2: Enforce sourceSha256 + caseVersion optimistic lock before executing distill
          const targetCase = caseStore.read().find((item) => item.caseId === caseId);
          if (!targetCase) {
            sendJson(res, 400, {
              ok: false,
              error: { code: "SCHEMA_INVALID", message: `Unknown case '${caseId}'` },
            });
            return;
          }
          const actualSha = computeActualSourceSha256(targetCase.sourceSha256);
          if (actualSha !== targetCase.sourceSha256) {
            sendJson(res, 409, {
              ok: false,
              error: { code: "SOURCE_HASH_DRIFT", message: "Source changed; rescan required" },
            });
            return;
          }
          if (!suppliedSourceSha || suppliedSourceSha !== targetCase.sourceSha256) {
            sendJson(res, 409, {
              ok: false,
              error: { code: "SOURCE_HASH_DRIFT", message: "Client source binding is missing or stale" },
            });
            return;
          }
          if (!suppliedCaseVersion || suppliedCaseVersion !== caseVersion(targetCase)) {
            sendJson(res, 409, {
              ok: false,
              error: { code: "STALE_CASE_VERSION", message: "Case changed; reload before distilling" },
            });
            return;
          }
        }

        const distillEnv = (await engine.execute(
          { type: "distill", caseId, reason },
          "human-operator",
        )) as Envelope<{ ruleId: string }>;

        if (!distillEnv.ok) {
          sendJson(res, httpStatusForErrorCode(distillEnv.error.code), distillEnv);
          return;
        }

        const ruleId = distillEnv.data.ruleId;
        broadcast("rule_distilled", { caseId, ruleId, auditSeq: distillEnv.audit.seq });

        let backtestSummary: { passed: number; failed: number; contradictions: number } | null = null;
        let finalAudit = distillEnv.audit;
        if (autoBacktest) {
          const btEnv = (await engine.execute(
            { type: "backtest", ruleId },
            "human-operator",
          )) as Envelope<{ passed: number; failed: number; contradictions: number }>;
          if (!btEnv.ok) {
            sendJson(res, httpStatusForErrorCode(btEnv.error.code), btEnv);
            return;
          }
          backtestSummary = btEnv.data;
          finalAudit = btEnv.audit;
          broadcast("rule_backtested", { ruleId, summary: btEnv.data, auditSeq: btEnv.audit.seq });
        }

        const updatedCase = caseStore.read().find((item) => item.caseId === caseId);
        const updatedRule = ruleStore.getRule(ruleId) as ClinicRule;

        sendJson(res, 200, {
          ok: true,
          data: {
            ruleId,
            rule: updatedRule,
            backtestSummary,
            backtest: backtestCache.get(ruleId) ?? null,
            caseStatus: updatedCase?.status ?? null,
            caseVersion: updatedCase ? caseVersion(updatedCase) : null,
          },
          ...(updatedCase ? { caseVersion: caseVersion(updatedCase) } : {}),
          audit: finalAudit,
        });
        return;
      }

      const backtestMatch = pathname.match(/^\/api\/rules\/([^/]+)\/backtest$/);
      if (method === "POST" && backtestMatch) {
        const ruleId = safeDecodePathParam(backtestMatch[1]);
        const env = (await engine.execute({ type: "backtest", ruleId }, "human-operator")) as Envelope<{
          passed: number;
          failed: number;
          contradictions: number;
        }>;
        if (!env.ok) {
          sendJson(res, httpStatusForErrorCode(env.error.code), env);
          return;
        }
        broadcast("rule_backtested", { ruleId, summary: env.data, auditSeq: env.audit.seq });
        sendJson(res, 200, {
          ok: true,
          data: {
            summary: env.data,
            report: backtestCache.get(ruleId) ?? null,
            rule: ruleStore.getRule(ruleId) ?? null,
          },
          audit: env.audit,
        });
        return;
      }

      const commitMatch = pathname.match(/^\/api\/rules\/([^/]+)\/commit$/);
      if (method === "POST" && commitMatch) {
        const ruleId = safeDecodePathParam(commitMatch[1]);
        const body = await readJsonBody(req);
        const caseId = body.caseId as string;
        const sourceSha256 = body.sourceSha256 as string;
        const expectedVersion = body.caseVersion as string;
        const stage = body.stage as RuleStage;
        const force = body.force === true ? true : undefined;
        let capabilityToken = typeof body.capabilityToken === "string" ? body.capabilityToken : undefined;

        if (!capabilityToken && body.confirmCapability === true && (force || stage === "enforced")) {
          const purpose: CapabilityBinding["purpose"] = force ? "force_commit" : "enforce_rule";
          capabilityToken = authority.issue(
            {
              purpose,
              caseId,
              sourceSha256,
              caseVersion: expectedVersion,
            },
            "human-operator",
          );
        }

        const command = {
          type: "commit_rule" as const,
          caseId,
          sourceSha256,
          caseVersion: expectedVersion,
          ruleId,
          stage,
          ...(force !== undefined ? { force } : {}),
          ...(capabilityToken !== undefined ? { capabilityToken } : {}),
        };

        const env = (await engine.execute(command, "human-operator")) as Envelope<{
          ruleId: string;
          stage: RuleStage;
        }>;
        if (!env.ok) {
          sendJson(res, httpStatusForErrorCode(env.error.code), env);
          return;
        }

        const updatedCase = caseStore.read().find((item) => item.caseId === caseId);
        broadcast("rule_committed", {
          ruleId,
          stage: env.data.stage,
          caseId,
          caseStatus: updatedCase?.status ?? null,
          auditSeq: env.audit.seq,
        });
        sendJson(res, 200, {
          ok: true,
          data: {
            ...env.data,
            rule: ruleStore.getRule(ruleId) ?? null,
            caseStatus: updatedCase?.status ?? null,
            caseVersion: updatedCase ? caseVersion(updatedCase) : null,
          },
          ...(updatedCase ? { caseVersion: caseVersion(updatedCase) } : {}),
          audit: env.audit,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/capabilities/issue") {
        const body = await readJsonBody(req);
        const binding: CapabilityBinding = {
          purpose: body.purpose as CapabilityBinding["purpose"],
          caseId: body.caseId as string,
          sourceSha256: body.sourceSha256 as string,
          caseVersion: body.caseVersion as string,
        };
        const token = authority.issue(binding, "human-operator");
        sendJson(res, 200, { ok: true, data: { capabilityToken: token } });
        return;
      }

      if (method === "GET" && pathname === "/api/events") {
        const sinceRaw = parsedUrl.searchParams.get("since") ?? req.headers["last-event-id"];
        const sinceSeq =
          typeof sinceRaw === "string" && /^\d+$/.test(sinceRaw.trim())
            ? Number.parseInt(sinceRaw.trim(), 10)
            : nextEventSeq;

        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
          "Cross-Origin-Resource-Policy": "same-origin",
        });

        const client: SseClient = { res, lastSeq: sinceSeq };
        res.on("error", () => dropSseClient(client));
        res.on("close", () => sseClients.delete(client));
        req.on("close", () => sseClients.delete(client));

        try {
          res.write("retry: 1500\n");
          res.write(
            `event: connected\ndata: ${JSON.stringify({ lastSeq: nextEventSeq, timestamp: new Date().toISOString() })}\n\n`,
          );
        } catch {
          dropSseClient(client);
          return;
        }

        sseClients.add(client);

        for (const ev of eventHistory) {
          if (ev.seq > client.lastSeq) {
            client.lastSeq = ev.seq;
            writeSse(client, ev);
          }
        }
        return;
      }

      if ((method === "GET" || method === "POST") && pathname === "/api/export-replay") {
        const rawCases = caseStore.read();
        const replayResult = await buildReplayPayload(
          {
            cases: rawCases,
            auditEntries: engine.auditEntries,
            conservation: computeConservation(rawCases),
            excludedColumns: latestExcludedColumns,
            meteringSummary: options.meteringSummary ?? {},
          },
          {
            nerBackend: options.nerBackend,
            requireNer: options.requireNerOnReplay,
          },
        );

        broadcast("replay_exported", {
          payloadSha256: replayResult.payloadSha256,
          entryCount: replayResult.chainVerification.entryCount,
          caseCount: replayResult.payload.cases.length,
          nerEnabled: replayResult.nerEnabled,
          privacyWarnings: replayResult.privacyWarnings,
        });

        const warningHeader =
          replayResult.privacyWarnings.length > 0
            ? { "X-Privacy-Warnings": encodeURIComponent(replayResult.privacyWarnings.join(" | ")) }
            : {};

        if (parsedUrl.searchParams.get("format") === "json") {
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "X-Frame-Options": "DENY",
            "Cross-Origin-Resource-Policy": "same-origin",
            ...warningHeader,
          });
          res.end(JSON.stringify(replayResult.payload));
          return;
        }

        const safeHeader = await redactReplayData({ sourceFile: sourceDisplayName });
        const html = renderReplayHtml(replayResult.payload, {
          sourceFile: safeHeader.data.sourceFile,
          healthScore: latestHealthIndex?.score,
          healthGrade: latestHealthIndex?.grade,
        });

        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Disposition": 'attachment; filename="replay.html"',
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
          "Cross-Origin-Resource-Policy": "same-origin",
          ...warningHeader,
          "Content-Security-Policy":
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'",
        });
        res.end(html);
        return;
      }

      sendJson(res, 404, {
        ok: false,
        error: { code: "SCHEMA_INVALID", message: `Not found: ${method} ${pathname}` },
      });
    } catch (err) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof ContractError) {
        sendJson(res, httpStatusForErrorCode(err.code), {
          ok: false,
          error: {
            code: err.code,
            message: err.message,
            ...(err.detail !== undefined ? { detail: err.detail } : {}),
          },
        });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, {
        ok: false,
        error: { code: "SCHEMA_INVALID", message },
      });
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, host, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  actualPort = typeof addr === "object" && addr ? addr.port : port;
  const url = `http://${formattedHost}:${actualPort}`;

  return {
    server,
    host,
    port: actualPort,
    url,
    sessionToken,
    engine,
    authority,
    caseStore,
    ruleStore,
    async close() {
      clearInterval(keepAliveTimer);
      for (const client of [...sseClients]) {
        dropSseClient(client);
      }
      sseClients.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
    },
  };
}
