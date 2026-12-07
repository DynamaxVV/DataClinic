import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { assertCompileReadiness } from "../../cases/state-machine.js";
import { CaseStore, writeManifest } from "../../cases/store.js";
import { computeDatasetKey, quoteIdent } from "../../csv-loader.js";
import {
  DEFAULT_SENTINEL_TOKENS,
  buildMapDictionarySqlExpr,
  buildNormalizeSqlExpr,
  previewRepairOpsWithSavepoint,
} from "../../dsl.js";
import { exportDeliveryPack, type DeliveryExportFormat } from "../../export/index.js";
import { compileVerifiedDuckDbGate } from "../../gate/duckdb-compiler.js";
import {
  HEALTH_INDEX_COMPLIANCE_NOTICE,
  computeDataHealthIndex,
  computePostGovernanceHealthIndex,
} from "../../health-index.js";
import {
  SUPPORTED_TABLE_EXTENSIONS,
  inspectTableSource,
  isSupportedTableExtension,
} from "../../ingest/formats.js";
import { createWorkspace } from "../../ingest/workspace.js";
import {
  isDeterministicProbeFinding,
  type AgentPrivacyExclusion,
  type AgentScanOptions,
  type AgentScanResult,
} from "../../inspect/agent-scan.js";
import {
  PROBE_SENTINEL_TOKENS,
  buildPlainDecimalWhere,
  buildSciNotationWhere,
  runDeterministicProbes,
  type ProbePolicyOverlays,
} from "../../inspect/probes.js";
import { discoverCrossTableRelations } from "../../inspect/cross-table.js";
import {
  buildReadyMcpClientFormats,
  buildReadyMcpConfigSnippet,
  buildSanitizedMcpConfigSnippet,
} from "../../mcp/config-snippet.js";
import {
  DEFAULT_GATEWAY_SEAM_SETTINGS,
  sanitizeGatewaySeamSettings,
  validateAndSanitizeGatewaySeamSettings,
  validateGatewaySeamUpdate,
  type GatewaySeamSettingsInput,
  type GatewaySeamState,
} from "../../mcp/billing.js";
import { GateMeteringLedger } from "../../mcp/metering.js";
import { GateReadOnlyEngine } from "../../mcp/read-only-server.js";
import { mergeFindings } from "../../merger.js";
import { detectSensitiveColumns, scrubInlinePii } from "../../redaction.js";
import { writeReportArtifacts } from "../../reporter.js";
import { computeRulesetSha256 } from "../../rules/schema.js";
import {
  buildGateCaseFiles,
  collectApprovedRepairOps,
  reconcileStudioCases,
  toStudioCases,
} from "../../state-machine.js";
import { readOutboundPayloadHash } from "../../strategies/shared.js";
import { createSingleAgentStrategy } from "../../strategies/single-agent.js";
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
  assertCompliantLlmConfig,
  assertCompliantModelName,
  buildLlmRequestHeaders,
  isLoopbackOrPrivateHost,
  resolveApiKey,
  resolveBaseUrl,
} from "../../llm.js";
import {
  PrivacyChain,
  columnKind,
  columnRules,
  createLocalAstrLinkNer,
  detectAutoFreeTextColumns,
  freeTextColumn,
  isMaskedValue,
  isNonPiiColumn,
  isPrivacySentinel,
  mergeSpans,
  pseudonym,
  pseudonymWithDigest,
  resolveAstrLinkModelDir,
  summarizePrivacyAudit,
  valueRules,
  type LocalNerBackend,
  type LocalNerRuntime,
  type PrivacyAuditSummary,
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
  BaselineDelta,
  ColumnStats,
  DiagnosticPlugin,
  DiagnosticReport,
  EvidenceTier,
  GateCaseFile,
  IssueKind,
  RepairOp,
  RunMetrics,
  Selector,
  Severity,
  TableProfile,
  TraceWriter,
  VerifiedFinding,
  Workspace,
  PrivacyMode,
} from "../../types.js";
import { renderStudioHtml } from "./template.js";

export interface StudioHealthSubMetrics {
  metadata_alignment: number;
  schema_completeness: number;
  format_consistency: number;
  topology_integrity: number;
}

export interface StudioHealthDimension {
  key?: string;
  label: string;
  score: number;
  weight?: number;
}

export interface StudioHealthAfterEstimate {
  score: number;
  grade: string;
  lift: number;
}

export interface StudioHealthSummary {
  score: number;
  grade: string;
  subMetrics?: StudioHealthSubMetrics;
  dimensions?: StudioHealthDimension[];
  afterEstimate?: StudioHealthAfterEstimate;
  potentialAfterAllResolved?: { score: number; grade: string; lift: number };
  complianceNotice?: string;
}

export interface StudioNerStatus {
  available: boolean;
  modelDirPresent: boolean;
  engine: "onnx-local" | "regex-fallback";
}

export interface StudioTrialDiffItem {
  rowId?: string | number;
  rawRowId?: number;
  column?: string;
  before?: unknown;
  after?: unknown;
  reason?: string;
  rowCells?: Record<string, unknown>;
}

export interface StudioTamperDrillStep {
  step: string;
  status: "pass" | "blocked" | "fail";
  detail: string;
}

export interface StudioTamperDrillResult {
  intactBefore: boolean;
  tamperedDetected: boolean;
  dataTamperDetected: boolean;
  originalHeadHash: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  tamperTarget?: { table: string; column: string; rowId: number | null };
  beforeContentHashes?: Record<string, string>;
  steps: StudioTamperDrillStep[];
}

export interface StudioNerSandboxEntity {
  kind: string;
  detector: string;
  start: number;
  end: number;
  maskedToken: string;
  suspected: boolean;
  confidence?: number;
}

export interface StudioNerSandboxStats {
  totalSpans: number;
  byKind: Record<string, number>;
  byDetector: Record<string, number>;
}

export interface StudioNerSandboxResult {
  maskedText: string;
  redactedText?: string;
  entities: StudioNerSandboxEntity[];
  stats: StudioNerSandboxStats;
  engine: "onnx-local" | "regex-fallback";
  nerLoaded: boolean;
  warnings: string[];
  latencyMs: number;
  sourceColumn?: string;
  sourceRowId?: number;
  detectorCounts?: Record<string, number>;
}

export interface StudioBatchRecheckItem {
  label: string;
  sheetName: string | null;
  rowCount: number;
  healthScore: number;
  grade: string;
  findingCount: number;
  status: "pass" | "warn" | "fail";
}

export interface StudioBatchRecheckSummary {
  total: number;
  passed: number;
  warned: number;
  failed: number;
}

export interface StudioCrossPeriodRecheck {
  targetFile: string;
  rowCount: number;
  activeRulesCount: number;
  beforeFindingCount: number;
  afterFindingCount: number;
  beforeAffectedRows: number;
  afterAffectedRows: number;
  eliminatedFalsePositiveRows: number;
  eliminatedFindings: Array<{ findingId: string; title: string; beforeRows: number; afterRows: number }>;
  elapsedMs: number;
  outboundBytes: number;
  tokensUsed: number;
}

export interface StudioBatchRecheckResult {
  items: StudioBatchRecheckItem[];
  summary: StudioBatchRecheckSummary;
  crossPeriod?: StudioCrossPeriodRecheck;
}

export type StudioDeliveryExportFormat = "xlsx" | "csv" | "both" | "replay" | "all";

export interface StudioDeliveryFileItem {
  kind: "xlsx" | "csv" | "replay";
  fileName: string;
  sizeBytes: number;
  downloadUrl: string;
}

export interface StudioPurificationManifest {
  excludedColumns: string[];
  allowedExposedColumns: string[];
  freeTextNerApplied: boolean;
  freeTextNerStatus: string;
  quarantinedRowCount: number;
  escapeFormulas: boolean;
  staticBoundaryNote: string;
}

export interface StudioDeliveryExportResult {
  files: StudioDeliveryFileItem[];
  conservation: Replay["conservation"];
  replaySha256: string | null;
  healthBefore: { score: number; grade: string } | null;
  healthAfter: { score: number; grade: string } | null;
  privacyWarnings: string[];
  purificationManifest?: StudioPurificationManifest;
}

export interface StudioColumnMatrixItem {
  name: string;
  inferredType: ColumnStats["inferredType"];
  nullCount: number;
  emptyCount: number;
  missingPct: number;
  distinctCount: number;
  uniqueRatio: number;
  isSensitive: boolean;
  privacyDisposition: "excluded" | "allowed_exposed" | "free_text_ner" | "safe";
  privacyReasons: string[];
  directCaseIds: string[];
  pendingCaseCount: number;
  resolvedCaseCount: number;
  topValues: Array<{ value: string; count: number }>;
  patternSketch: Array<{ pattern: string; count: number; ratio: number; examples: string[] }>;
  samplePreview: Array<{ rowId: number; value: string; redacted: boolean }>;
}

export interface StudioTablePreview {
  columns: string[];
  excludedColumns: string[];
  freeTextColumns: string[];
  rawRedactedRows: Array<Record<string, unknown>>;
  cleanColumns: string[];
  cleanPreviewRows: Array<Record<string, unknown>>;
}

export interface StudioDeliveryReadiness {
  gateAvailable: boolean;
  gateMatchesCurrentManifest: boolean;
  excludedColumns: string[];
  allowedExposedColumns: string[];
  quarantinedRows: number;
  nerAvailable: boolean;
  nerEngine: "onnx-local" | "regex-fallback";
  escapeFormulasDefault: boolean;
}

export interface StudioAstGateStep {
  id: "parse" | "allowlist" | "semantic" | "execution" | "output";
  label: string;
  status: "pass" | "blocked" | "skipped";
}

export interface StudioDemoDatasetPreset {
  id: string;
  label: string;
  fileName: string;
  path: string;
  format: string;
  source: "examples" | "competition";
  sizeBytes: number;
}

export interface StudioDemoSqlProbe {
  id: string;
  category: "safe" | "pii" | "raw_or_mix" | "dml";
  label: string;
  sql: string;
  expectBlocked: boolean;
  description: string;
}

export interface StudioDemoPresetsResult {
  datasets: StudioDemoDatasetPreset[];
  sqlProbes: StudioDemoSqlProbe[];
}

export interface StudioTaskLogEntry {
  seq: number;
  time: string;
  message: string;
}

export interface StudioTaskDiagnostic {
  schema: "dataclinic.studio.task-diagnostic/v1";
  at: string;
  taskId: string | null;
  code: string;
  category: string;
  title: string;
  message: string;
  hint: string;
  details?: Record<string, unknown>;
}

export interface StudioTaskProgress {
  active: boolean;
  taskId: string | null;
  kind: "scan" | "restore" | "compile" | "recheck" | null;
  status: "idle" | "running" | "done" | "error" | "cancelled";
  stepIndex: number;
  stepTotal: number;
  percent: number;
  stageLabel: string;
  detailLabel: string;
  startedAt: string | null;
  updatedAt: string | null;
  elapsedMs: number;
  logs: StudioTaskLogEntry[];
  diagnostic: StudioTaskDiagnostic | null;
}

export interface StudioEvent {
  seq: number;
  type:
    | "case_updated"
    | "rule_distilled"
    | "rule_backtested"
    | "rule_committed"
    | "rule_archived"
    | "replay_exported"
    | "gate_compiled"
    | "runs_changed"
    | "session_changed";
  timestamp: string;
  payload: Record<string, unknown>;
}

/** Redacted summary view returned by `/api/state` and `/api/cases` (raw `evidence` omitted). */
export interface StudioCaseSummary extends Omit<Case, "evidence"> {
  caseVersion: string;
  allowedTransitions: readonly CaseStatus[];
  canApprove: boolean;
  canQuarantine: boolean;
  title: string;
  affectedCount?: number;
  columns: string[];
  evidenceTier?: EvidenceTier;
  issueKind?: IssueKind;
  severity?: Severity;
  evidenceCount: number;
  columnProfile?: ColumnStats;
  trialDiffs: StudioTrialDiffItem[];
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
  auditSummary?: PrivacyAuditSummary;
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
  canApprove: boolean;
  canQuarantine: boolean;
  title: string;
  affectedCount?: number;
  columns: string[];
  evidenceTier?: EvidenceTier;
  issueKind?: IssueKind;
  severity?: Severity;
  rootCause?: string;
  suggestion?: string;
  selectorSql?: string;
  recommendedOps?: Array<{ op: string; summary: string; params: Record<string, unknown> }>;
  conservationImpact?: {
    approve: { cleanDelta: number; quarantinedDelta: number; deduplicatedDelta: number };
    quarantine: { cleanDelta: number; quarantinedDelta: number; deduplicatedDelta: number };
  };
  conflictDiffColumns?: string[];
  counterExampleRows?: Record<string, unknown>[];
  baselineDelta?: BaselineDelta;
  columnProfile?: ColumnStats;
  columnSummary?: StudioColumnSummary;
  trialDiffs?: StudioTrialDiffItem[];
  conflictSamples?: Record<string, unknown>[];
  normalSamples?: Record<string, unknown>[];
  rawUnmasked?: boolean;
  runbookExcerpts?: Array<{ file: string; line: number; text: string; score?: number }>;
}

export interface StudioServerOptions {
  /** Path to cases_manifest.json managed by CaseStore (optional for Workbench launcher mode). */
  manifestPath?: string;
  /** Path to clinic.rules.json or its containing domain directory (optional for Workbench launcher mode). */
  rulesDirOrPath?: string;
  /** Directory storing run folders for Workbench launcher & recent runs (defaults to path.resolve('runs')). */
  runsDir?: string;
  /** Maximum uploaded file size in bytes for POST /api/sources/upload (defaults to 50 MiB). */
  maxUploadBytes?: number;
  /** Optional repository root override for ready-to-paste MCP config snippet generation. */
  repoRoot?: string;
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
  /** Whether Studio owns closing the initial `ws` on session switch or server shutdown (default false). */
  ownsInitialWorkspace?: boolean;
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
  /** Optional external/local LLM OpenAI-compatible base URL override (validated by assertCompliantLlmConfig). */
  llmEndpoint?: string;
  /** Optional external/local LLM API key override (held in memory, never returned in plaintext). */
  llmApiKey?: string;
  /** Optional connectivity probe override for `/api/settings/llm/test`. */
  llmConnectivityProbe?: (input: {
    endpoint: string;
    apiKey: string;
    modelId: string;
    mode: PrivacyMode;
    allowCustomEndpoint?: boolean;
  }) => Promise<{
    reachable: boolean;
    status?: number;
    latencyMs: number;
    discoveredModels?: string[];
    message?: string;
  }>;
  /** Optional model list discovery probe override for `/api/settings/llm/models`. */
  llmModelsProbe?: (input: {
    endpoint: string;
    apiKey: string;
    mode: PrivacyMode;
    allowCustomEndpoint?: boolean;
  }) => Promise<{
    reachable: boolean;
    status?: number;
    latencyMs: number;
    models: string[];
    message?: string;
  }>;
  /** Optional agent transport override; the normal outbound privacy checks still run first. */
  agentRunner?: AgentScanOptions["agentRunner"];
  outDir?: string;
  outboundPayloadHash?: string;
  privacyMode?: PrivacyMode;
  includeCanary?: boolean;
  /** Optional local NER backend used during replay export. */
  nerBackend?: LocalNerBackend;
  /** Disable automatic lazy loading of local AstrLink ONNX NER (forces regex-fallback unless `nerBackend` is provided). */
  disableAutoNer?: boolean;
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
  /** Optional local file open/reveal implementation hook for testing `/api/session/open-source`. */
  openLocalFileImpl?: (filePath: string, action: "open" | "reveal") => Promise<void> | void;
  /** Optional SSE keepalive interval in ms (default 15000). */
  keepAliveMs?: number;
}

export interface StudioActiveSessionInfo {
  runId: string | null;
  outDir?: string;
  sourceFile: string;
  sourceFormat: string | null;
  sheetName: string | null;
  availableSheets: string[];
  distillMode: "offline" | "redacted" | "local-llm";
  modelId: string;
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
  getActiveSession(): StudioActiveSessionInfo | null;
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

const NON_OVERRIDABLE_UNREADY_STATUSES: ReadonlySet<CaseStatus> = new Set([
  "DETECTED",
  "TRIALED",
]);

const OVERRIDABLE_PENDING_STATUSES: ReadonlySet<CaseStatus> = new Set([
  "AWAITING_HUMAN",
  "RULE_DRAFTED",
]);

function getPendingCaseIds(cases: readonly Case[]): string[] {
  return cases
    .filter((c) => OVERRIDABLE_PENDING_STATUSES.has(c.status))
    .map((c) => c.caseId);
}

function preserveSheetName(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.length > 0 && raw.trim().length > 0 ? raw : undefined;
}

const DEFAULT_SENTINEL_LOWER = new Set(
  DEFAULT_SENTINEL_TOKENS.map((t) => t.trim().toLowerCase()),
);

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

function resolveDecisionOpsAndChoice(
  updated: Case,
  finding: VerifiedFinding | undefined,
  primaryCol: string,
  liveOptions?: ReadonlyArray<{ key?: string; ops?: RepairOp[] }>,
): { ops: RepairOp[]; choiceKey: string | undefined } {
  const hints = updated.uiHints;
  const hasLiveOptions = Array.isArray(liveOptions) && liveOptions.length > 0;
  const uiHintOptions: ReadonlyArray<{ key?: string; ops?: RepairOp[] }> = Array.isArray(hints?.options)
    ? (hints.options as Array<{ key?: string; ops?: RepairOp[] }>)
    : [];
  const options: ReadonlyArray<{ key?: string; ops?: RepairOp[] }> = hasLiveOptions
    ? liveOptions
    : uiHintOptions;
  const hintApprovedOps = Array.isArray(hints?.approvedOps)
    ? (hints.approvedOps as RepairOp[])
    : [];
  const hintSelectedKey =
    typeof hints?.selectedOptionKey === "string" && hints.selectedOptionKey.trim()
      ? hints.selectedOptionKey.trim()
      : undefined;

  if (updated.status === "REJECTED") {
    return { ops: [], choiceKey: "REJECT" };
  }

  if (updated.status === "QUARANTINED") {
    if (hintSelectedKey === "CUSTOM" && hintApprovedOps.some((op) => op.op === "QuarantineRows")) {
      return { ops: hintApprovedOps, choiceKey: "CUSTOM" };
    }
    if (hasLiveOptions) {
      const liveQOpt = options.find(
        (o) => Array.isArray(o.ops) && o.ops.some((op) => op.op === "QuarantineRows"),
      );
      if (liveQOpt?.ops) {
        return { ops: liveQOpt.ops, choiceKey: liveQOpt.key ?? hintSelectedKey ?? "Q" };
      }
    }
    if (hintApprovedOps.some((op) => op.op === "QuarantineRows")) {
      return { ops: hintApprovedOps, choiceKey: hintSelectedKey ?? "Q" };
    }
    const qOpt = options.find(
      (o) => Array.isArray(o.ops) && o.ops.some((op) => op.op === "QuarantineRows"),
    );
    if (qOpt?.ops) {
      return { ops: qOpt.ops, choiceKey: qOpt.key ?? hintSelectedKey ?? "Q" };
    }
    const fallback = resolveEffectiveOpsForCase(updated, finding, primaryCol, false).ops;
    return { ops: fallback, choiceKey: hintSelectedKey ?? "Q" };
  }

  if (updated.status === "APPROVED" || updated.status === "AUTO_APPROVED") {
    if (hintSelectedKey === "CUSTOM" && hintApprovedOps.length > 0) {
      return { ops: hintApprovedOps, choiceKey: "CUSTOM" };
    }
    if (hintSelectedKey && hintSelectedKey !== "SKIP") {
      const matched = options.find(
        (o) =>
          o.key === hintSelectedKey &&
          Array.isArray(o.ops) &&
          o.ops.length > 0 &&
          o.ops.every((op) => op.op !== "QuarantineRows"),
      );
      if (matched?.ops) {
        return { ops: matched.ops, choiceKey: matched.key };
      }
    }
    if (hasLiveOptions) {
      const firstLiveRepair = options.find(
        (o) =>
          Array.isArray(o.ops) &&
          o.ops.length > 0 &&
          o.ops.every((op) => op.op !== "QuarantineRows"),
      );
      if (firstLiveRepair?.ops) {
        return { ops: firstLiveRepair.ops, choiceKey: firstLiveRepair.key ?? hintSelectedKey ?? "A" };
      }
    }
    if (hintApprovedOps.length > 0 && hintApprovedOps.every((op) => op.op !== "QuarantineRows")) {
      return { ops: hintApprovedOps, choiceKey: hintSelectedKey ?? "A" };
    }
    const firstRepair = options.find(
      (o) =>
        Array.isArray(o.ops) &&
        o.ops.length > 0 &&
        o.ops.every((op) => op.op !== "QuarantineRows"),
    );
    if (firstRepair?.ops) {
      return { ops: firstRepair.ops, choiceKey: firstRepair.key ?? hintSelectedKey ?? "A" };
    }
    const fallback = resolveEffectiveOpsForCase(updated, finding, primaryCol, false).ops;
    return { ops: fallback, choiceKey: hintSelectedKey ?? (fallback.length > 0 ? "A" : undefined) };
  }

  return { ops: [], choiceKey: hintSelectedKey };
}

function buildStudioRegressionInput(params: {
  updated: Case;
  finding?: VerifiedFinding;
  reason?: string;
  explicitPrivacyDecision?: PrivacyDecision;
  datasetKey?: string;
  liveOptions?: ReadonlyArray<{ key?: string; ops?: RepairOp[] }>;
}): GoldenRegressionInput | null {
  const { updated, finding, reason, explicitPrivacyDecision, liveOptions } = params;
  const baseDecision = statusToRegressionDecision(updated.status);
  if (!baseDecision) return null;

  const findingId = updated.findingId?.trim() || updated.caseId;
  const cols =
    finding?.columns.filter((col) => col.trim().length > 0) ??
    (Array.isArray(updated.uiHints?.columns)
      ? updated.uiHints.columns.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : typeof updated.uiHints?.column === "string" && updated.uiHints.column.trim()
        ? [updated.uiHints.column.trim()]
        : []);
  const primaryCol = cols[0] ?? "";
  const { ops: effectiveOps, choiceKey } = resolveDecisionOpsAndChoice(
    updated,
    finding,
    primaryCol,
    liveOptions,
  );

  const decision: GoldenRegressionInput["decision"] =
    baseDecision === "approved" && effectiveOps.some((op) => op.op === "DeduplicateExactRows")
      ? "deduplicated"
      : baseDecision;
  const isRejectedOrSkipped = decision === "rejected" || decision === "skipped";

  const kind: IssueKind =
    finding && VALID_ISSUE_KINDS.has(finding.kind)
      ? finding.kind
      : typeof updated.uiHints?.kind === "string" &&
          VALID_ISSUE_KINDS.has(updated.uiHints.kind as IssueKind)
        ? (updated.uiHints.kind as IssueKind)
        : "format_type";

  const rationale = reason?.trim() ?? "";
  // Preserve datasetKey verbatim (including trailing spaces in `:sheet:<sheetName>`) so backtest scoping matches exact keys.
  const datasetKey =
    typeof params.datasetKey === "string" &&
    params.datasetKey.length > 0 &&
    params.datasetKey.trim().length > 0
      ? params.datasetKey
      : undefined;

  // 1. Sentinel tokens (`preservedTokens` / `treatedAsSentinel`)
  const preservedTokens: string[] = [];
  const treatedAsSentinel: string[] = [];
  for (const op of effectiveOps) {
    if (op.op === "NormalizeColumnFormat" && op.rule === "sentinel_to_null") {
      if (op.sentinelValues?.length) treatedAsSentinel.push(...op.sentinelValues);
      if (op.excludeSentinels?.length) preservedTokens.push(...op.excludeSentinels);
    }
  }
  const isSentinelFinding =
    findingId.startsWith("nonai-sentinel-") ||
    findingId === "nonai-all-sentinel-empty-col" ||
    findingId.startsWith("nonai-zero-sentinel-");
  if (isSentinelFinding) {
    const colSet = new Set(cols);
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
          : findingId.startsWith("nonai-zero-sentinel-")
            ? ["0"]
            : [];
    if (isRejectedOrSkipped) {
      preservedTokens.push(...extracted);
    } else if (decision === "approved" && treatedAsSentinel.length === 0) {
      treatedAsSentinel.push(...extracted);
    }
  }
  const finalPreserved = dedupeNonEmpty(preservedTokens);
  const finalTreated = dedupeNonEmpty(treatedAsSentinel);

  // 2. Numeric verdict (`numericVerdict`) — negation-aware
  let numericVerdict: GoldenRegressionInput["numericVerdict"];
  if (primaryCol) {
    const nv: NonNullable<GoldenRegressionInput["numericVerdict"]> = { column: primaryCol };
    const disallowZeroRe =
      /(?:不允许为?\s*0|不得为?\s*0|不能为?\s*0|禁止为?\s*0|不为?\s*0|不能等于\s*0|不允许为?\s*零|不得为?\s*零|不能为?\s*零|disallow\s*zero|disallowZero)/i;
    const allowZeroRe =
      /(?:允许为?\s*0|允许为?\s*零|0\s*元?\s*(?:表示|代表|是)?\s*(?:免费|有效|合法|正常)|allowZero)/i;
    if (disallowZeroRe.test(rationale)) {
      nv.allowZero = false;
    } else if (
      (findingId.startsWith("nonai-zero-sentinel-") && isRejectedOrSkipped) ||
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
      (findingId.startsWith("nonai-sci-notation-") && isRejectedOrSkipped) ||
      allowSciRe.test(rationale)
    ) {
      nv.allowSciNotation = true;
    }

    if (isRejectedOrSkipped && rationale) {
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

  // 3. Privacy decision (`privacyDecision`) — explicit command decision wins, else negation-aware rationale cues
  let privacyDecision: PrivacyDecision | undefined = explicitPrivacyDecision;
  if (!privacyDecision && cols.length > 0 && rationale) {
    const denyExposeRe =
      /(?:不要放开|不得放开|禁止放开|不能放开|不可放开|不允许放开|禁止暴露|不得暴露|不要暴露|不能暴露|不允许暴露|禁止展示|不得展示|禁止公开|不得公开|不可公开|强制排除|必须脱敏|force_exclude)/i;
    const allowExposeRe =
      /(?:放开|豁免脱敏|保留原值|允许展示|允许公开|允许暴露|不是敏感|不脱敏|allow_expose)/i;
    if (
      denyExposeRe.test(rationale) ||
      /(?:假名|hmac|pseudonym|掩码|部分脱敏|部分掩码|局部脱敏|保留号段|保留区划|保留域名|mask_partial|脱敏|屏蔽|剥离.*敏感|敏感列|隐私|放开.*原值|允许展示|允许公开|允许暴露|allow_expose)/i.test(
        rationale,
      )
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
  }

  // 4. Conflict routing (`conflictRoute`)
  let conflictRoute: GoldenRegressionInput["conflictRoute"];
  const isConflictLike =
    kind === "entity_topology" ||
    kind === "constraint_ref" ||
    findingId.startsWith("nonai-dup-pk-") ||
    findingId.startsWith("nonai-exact-dup-rows") ||
    findingId.startsWith("nonai-time-inversion-");
  if (isConflictLike) {
    if (decision === "quarantined") {
      conflictRoute = "quarantine";
    } else if (decision === "deduplicated") {
      conflictRoute = "deduplicate_exact";
    } else if (isRejectedOrSkipped) {
      conflictRoute = /(?:人工|复核|待裁|挂起|hold)/i.test(rationale) ? "hold_for_human" : "skip";
    }
  }

  // 5. Metric mix protection (`metricMixProtected`)
  let metricMixProtected: GoldenRegressionInput["metricMixProtected"];
  if (
    (findingId.startsWith("nonai-metric-mix-") || findingId.startsWith("rule-metric-mix-")) &&
    cols.length >= 2
  ) {
    metricMixProtected = {
      dimensionColumn: cols[0],
      valueColumn: cols[1],
      requireFilterOnAggregate: !isRejectedOrSkipped,
    };
  }

  return {
    recordedAt: updated.updatedAt,
    sourceSha256: updated.sourceSha256,
    ...(datasetKey ? { datasetKey } : {}),
    caseId: updated.caseId,
    findingId,
    kind,
    columns: cols,
    decision,
    ...(choiceKey !== undefined ? { choiceKey } : {}),
    ...(rationale ? { rationale } : {}),
    ...(finalPreserved.length > 0 ? { preservedTokens: finalPreserved } : {}),
    ...(finalTreated.length > 0 ? { treatedAsSentinel: finalTreated } : {}),
    ...(numericVerdict ? { numericVerdict } : {}),
    ...(privacyDecision ? { privacyDecision } : {}),
    ...(conflictRoute ? { conflictRoute } : {}),
    ...(metricMixProtected ? { metricMixProtected } : {}),
  };
}

function buildHealthDimensions(
  subMetrics: StudioHealthSubMetrics,
): Array<{ key: string; label: string; score: number; weight: number }> {
  return [
    { key: "metadata_alignment", label: "元数据对齐", score: subMetrics.metadata_alignment, weight: 0.2 },
    { key: "schema_completeness", label: "模式完整性", score: subMetrics.schema_completeness, weight: 0.3 },
    { key: "format_consistency", label: "格式一致性", score: subMetrics.format_consistency, weight: 0.2 },
    { key: "topology_integrity", label: "拓扑与约束", score: subMetrics.topology_integrity, weight: 0.3 },
  ];
}

function formatUpgradedHealthSummary(
  computed: ReturnType<typeof computePostGovernanceHealthIndex>,
): StudioHealthSummary {
  const subMetrics: StudioHealthSubMetrics = {
    metadata_alignment: computed.sub_metrics.metadata_alignment,
    schema_completeness: computed.sub_metrics.schema_completeness,
    format_consistency: computed.sub_metrics.format_consistency,
    topology_integrity: computed.sub_metrics.topology_integrity,
  };
  const beforeScore = computed.data_health_index;
  const afterScore = computed.after_governance_estimate?.score ?? beforeScore;
  const afterGrade = computed.after_governance_estimate?.grade ?? computed.grade;
  const lift = Number((afterScore - beforeScore).toFixed(1));
  return {
    score: beforeScore,
    grade: computed.grade,
    subMetrics,
    dimensions: buildHealthDimensions(subMetrics),
    afterEstimate: {
      score: afterScore,
      grade: afterGrade,
      lift,
    },
    complianceNotice: HEALTH_INDEX_COMPLIANCE_NOTICE,
  };
}

function normalizeFallbackHealthSummary(raw: StudioHealthSummary): StudioHealthSummary {
  const baseScore = Number.isFinite(raw.score) ? raw.score : 0;
  const subMetrics: StudioHealthSubMetrics = raw.subMetrics
    ? { ...raw.subMetrics }
    : {
        metadata_alignment:
          raw.dimensions?.find((d) => d.key === "metadata_alignment")?.score ?? baseScore,
        schema_completeness:
          raw.dimensions?.find((d) => d.key === "schema_completeness")?.score ?? baseScore,
        format_consistency:
          raw.dimensions?.find((d) => d.key === "format_consistency")?.score ?? baseScore,
        topology_integrity:
          raw.dimensions?.find((d) => d.key === "topology_integrity")?.score ?? baseScore,
      };
  const afterEstimate: StudioHealthAfterEstimate = raw.afterEstimate
    ? { ...raw.afterEstimate }
    : { score: baseScore, grade: raw.grade, lift: 0 };
  return {
    score: baseScore,
    grade: raw.grade,
    subMetrics,
    dimensions: buildHealthDimensions(subMetrics),
    afterEstimate,
    complianceNotice: raw.complianceNotice ?? HEALTH_INDEX_COMPLIANCE_NOTICE,
  };
}

function projectStudioCasesToGateForHealth(
  profile: TableProfile,
  findings: VerifiedFinding[],
  rawCases: readonly Case[],
  activeRules: readonly ClinicRule[],
): GateCaseFile[] {
  const baseline = buildGateCaseFiles(profile, findings, { rules: activeRules });
  const baselineByFinding = new Map(baseline.map((b) => [b.findingId, b]));
  const findingById = new Map(findings.map((f) => [f.id, f]));
  const projected: GateCaseFile[] = [];

  for (const c of rawCases) {
    const findingId = c.findingId?.trim() ?? "";
    const base = findingId ? baselineByFinding.get(findingId) : undefined;
    const finding = findingId ? findingById.get(findingId) : undefined;
    const primaryCol =
      finding?.columns[0] ??
      (typeof c.uiHints?.column === "string" ? c.uiHints.column : undefined) ??
      (Array.isArray(c.uiHints?.columns) && typeof c.uiHints.columns[0] === "string"
        ? c.uiHints.columns[0]
        : "");

    let mappedStatus: GateCaseFile["status"];
    let effectiveStatusForOps: CaseStatus = c.status;
    if (c.status === "AUTO_APPROVED") {
      mappedStatus = "approved_auto";
    } else if (c.status === "APPROVED") {
      mappedStatus = "approved_human";
    } else if (c.status === "QUARANTINED") {
      mappedStatus = "quarantined";
    } else if (c.status === "COMPILED") {
      const priorOps = Array.isArray(c.uiHints?.approvedOps)
        ? (c.uiHints.approvedOps as RepairOp[])
        : [];
      const wasQuarantined = priorOps.some((op) => op.op === "QuarantineRows");
      mappedStatus = wasQuarantined ? "quarantined" : "approved_human";
      effectiveStatusForOps = wasQuarantined ? "QUARANTINED" : "APPROVED";
    } else if (c.status === "REJECTED" || c.status === "ARCHIVED") {
      mappedStatus = "skipped";
    } else {
      mappedStatus = "pending_review";
    }

    let approvedOps: RepairOp[] = [];
    if (
      mappedStatus === "approved_auto" ||
      mappedStatus === "approved_human" ||
      mappedStatus === "quarantined"
    ) {
      const pseudoCase: Case = { ...c, status: effectiveStatusForOps };
      const resolved = resolveDecisionOpsAndChoice(pseudoCase, finding, primaryCol, base?.options);
      approvedOps = resolved.ops;
      if (approvedOps.length === 0 && base) {
        if (mappedStatus === "quarantined") {
          approvedOps =
            base.options.find((o) => o.ops.some((op) => op.op === "QuarantineRows"))?.ops ?? [];
        } else {
          approvedOps =
            base.options.find((o) => o.ops.length > 0 && o.ops.every((op) => op.op !== "QuarantineRows"))
              ?.ops ?? [];
        }
      }
    }

    if (base) {
      projected.push({
        ...base,
        caseId: c.caseId,
        status: mappedStatus,
        approvedOps,
      });
    } else if (finding) {
      projected.push({
        caseId: c.caseId,
        findingId: finding.id,
        sourceSha256: c.sourceSha256,
        kind: finding.kind,
        severity: finding.severity,
        routingGate: "hold_for_human",
        status: mappedStatus,
        title: finding.title,
        columns: finding.columns,
        affectedCount: finding.affectedCount,
        options: [],
        selectedOptionKey: null,
        approvedOps,
        actor: "human-operator",
        updatedAt: c.updatedAt,
      });
    } else if (approvedOps.length > 0) {
      const hintKind =
        typeof c.uiHints?.kind === "string" && VALID_ISSUE_KINDS.has(c.uiHints.kind as IssueKind)
          ? (c.uiHints.kind as IssueKind)
          : "format_type";
      projected.push({
        caseId: c.caseId,
        findingId: findingId || c.caseId,
        sourceSha256: c.sourceSha256,
        kind: hintKind,
        severity: "medium",
        routingGate: "hold_for_human",
        status: mappedStatus,
        title: typeof c.uiHints?.title === "string" ? c.uiHints.title : c.caseId,
        columns: primaryCol ? [primaryCol] : [],
        affectedCount: typeof c.uiHints?.affectedCount === "number" ? c.uiHints.affectedCount : 0,
        options: [],
        selectedOptionKey: null,
        approvedOps,
        actor: "human-operator",
        updatedAt: c.updatedAt,
      });
    }
  }
  return projected;
}

const SAFE_DELIVERY_FILE_RE = /^[A-Za-z0-9._-]+\.(xlsx|csv|html)$/;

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

function scrubLocalPathsMulti(text: string, roots: readonly (string | undefined)[]): string {
  let out = text;
  for (const root of roots) {
    if (root) out = scrubLocalPaths(out, root);
  }
  return scrubLocalPaths(out);
}

function scrubErrorValue(val: unknown, roots: readonly (string | undefined)[], depth = 0): unknown {
  if (depth > 16 || val === null || val === undefined) return val;
  if (typeof val === "string") return scrubLocalPathsMulti(val, roots);
  if (Array.isArray(val)) return val.map((item) => scrubErrorValue(item, roots, depth + 1));
  if (typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      const safeKey = scrubLocalPathsMulti(k, roots);
      out[safeKey] = scrubErrorValue(v, roots, depth + 1);
    }
    return out;
  }
  return val;
}

function scrubErrorEnvelope<T>(env: Envelope<T>, ...roots: (string | undefined)[]): Envelope<T> {
  if (env.ok) return env;
  return {
    ...env,
    error: {
      ...env.error,
      message: scrubLocalPathsMulti(env.error.message, roots),
      ...(env.error.detail !== undefined
        ? { detail: scrubErrorValue(env.error.detail, roots) }
        : {}),
    },
  };
}

const FALLBACK_CN_NAME_STOPWORDS = new Set([
  "未知",
  "暂无",
  "未填",
  "未填写",
  "空缺",
  "电话",
  "手机",
  "号码",
  "邮箱",
  "地址",
  "信息",
  "资料",
  "先生",
  "女士",
  "部门",
  "单位",
  "公司",
  "不详",
  "无名",
  "本人",
  "客户",
  "人员",
]);

const FALLBACK_CN_LABELED_NAME_RE =
  /(?:联系人|姓名|客户|负责人|收件人|患者|法定代表人)[：:\s]*([\u4e00-\u9fa5·]{2,4})/g;

const FALLBACK_CN_TRAILING_CUE_RE = /(?:电话|手机|号码|邮箱|地址|联系|先生|女士|同学|老师)$/;

function detectFallbackLabeledChineseNames(
  text: string,
): Array<{ start: number; end: number; kind: "NAME"; by: "regex-fallback"; suspected: true }> {
  const spans: Array<{ start: number; end: number; kind: "NAME"; by: "regex-fallback"; suspected: true }> = [];
  FALLBACK_CN_LABELED_NAME_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FALLBACK_CN_LABELED_NAME_RE.exec(text)) !== null) {
    const captured = match[1];
    if (!captured) continue;
    let name = captured;
    const trimmedSuffix = name.replace(FALLBACK_CN_TRAILING_CUE_RE, "");
    if (trimmedSuffix !== name && trimmedSuffix.length >= 2) {
      name = trimmedSuffix;
    } else if (
      name.length === 4 &&
      /[电手号邮地联]$/.test(name) &&
      /^(?:话|机|码|箱|址|系)/.test(text.slice(match.index + match[0].length))
    ) {
      name = name.slice(0, 3);
    }
    if (name.length < 2 || FALLBACK_CN_NAME_STOPWORDS.has(name)) continue;
    const start = match.index + match[0].length - captured.length;
    const end = start + name.length;
    spans.push({ start, end, kind: "NAME", by: "regex-fallback", suspected: true });
  }
  return spans;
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
  casePrivacyDecisions?: Record<string, PrivacyDecision>;
}): Set<string> {
  const { profile, excludedColumns, extraSensitiveColumns, rules, includeCanary, casePrivacyDecisions } = params;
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

  for (const [column, decision] of Object.entries(casePrivacyDecisions ?? {})) {
    if (decision === "allow_expose") {
      if (!excludedColumns.includes(column)) sensitive.delete(column);
    } else {
      sensitive.add(column);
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

function collectStudioCasePrivacyDecisions(cases: readonly Case[]): Record<string, PrivacyDecision> {
  const decisions: Record<string, PrivacyDecision> = {};
  for (const c of cases) {
    if (c.status !== "APPROVED" && c.status !== "COMPILED" && c.status !== "QUARANTINED") continue;
    const hints = c.uiHints;
    const options = Array.isArray(hints?.options) ? hints.options : [];
    const selectedKey = typeof hints?.selectedOptionKey === "string" ? hints.selectedOptionKey : undefined;
    const selected = options.find((option) => {
      if (!option || typeof option !== "object") return false;
      const item = option as { key?: unknown; privacyColumn?: unknown; privacyDecision?: unknown };
      return (
        item.key === selectedKey &&
        typeof item.privacyColumn === "string" &&
        (item.privacyDecision === "allow_expose" || item.privacyDecision === "force_exclude")
      );
    }) as { privacyColumn?: string; privacyDecision?: PrivacyDecision } | undefined;
    if (selected?.privacyColumn && selected.privacyDecision) {
      decisions[selected.privacyColumn] = selected.privacyDecision;
    }
  }
  return decisions;
}

function computeCaseActionFlags(params: {
  targetCase: Case;
  profile?: TableProfile;
  finding?: VerifiedFinding;
  activeRules?: readonly ClinicRule[];
}): { canApprove: boolean; canQuarantine: boolean } {
  const { targetCase, profile, finding, activeRules } = params;
  if (targetCase.uiHints?.privacyReview) {
    return { canApprove: true, canQuarantine: true };
  }
  const liveOptions =
    profile && finding
      ? buildGateCaseFiles(profile, [finding], { rules: activeRules })[0]?.options
      : undefined;
  const rawOptions = Array.isArray(liveOptions)
    ? liveOptions
    : Array.isArray(targetCase.uiHints?.options)
      ? (targetCase.uiHints.options as Array<{ key?: string; ops?: Array<{ op?: string }> }>)
      : undefined;

  const hasQuarantineOption =
    Array.isArray(rawOptions) &&
    rawOptions.some(
      (option) =>
        option &&
        typeof option === "object" &&
        Array.isArray(option.ops) &&
        option.ops.some((op) => op?.op === "QuarantineRows"),
    );
  const hasNonQuarantineOption =
    Array.isArray(rawOptions) &&
    rawOptions.some(
      (option) =>
        option &&
        typeof option === "object" &&
        option.key !== "SKIP" &&
        Array.isArray(option.ops) &&
        option.ops.length > 0 &&
        !option.ops.some((op) => op?.op === "QuarantineRows"),
    );

  const affected =
    typeof targetCase.uiHints?.affectedCount === "number"
      ? targetCase.uiHints.affectedCount
      : finding?.affectedCount;

  const canQuarantine =
    !(Array.isArray(rawOptions) && !hasQuarantineOption) &&
    !(profile && typeof affected === "number" && affected >= profile.rowCount);
  const canApprove = !(
    Array.isArray(rawOptions) &&
    rawOptions.length > 0 &&
    hasQuarantineOption &&
    !hasNonQuarantineOption
  );

  return { canApprove, canQuarantine };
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

      let auditSummary: PrivacyAuditSummary | undefined;
      if (filename === "outbound_payload.json") {
        const auditPath = path.resolve(resolvedOutDir, "outbound_audit.json");
        if (path.dirname(auditPath) === resolvedOutDir) {
          let auditFd: number | undefined;
          try {
            auditFd = fs.openSync(auditPath, openFlags);
            const auditStat = fs.fstatSync(auditFd);
            if (auditStat.isFile() && auditStat.size <= OUTBOUND_MAX_FILE_BYTES) {
              const rawAudit = JSON.parse(fs.readFileSync(auditFd, "utf8")) as unknown;
              if (Array.isArray(rawAudit)) {
                const validItems = rawAudit.filter(
                  (x): x is { kind: string; by: "column-rules" | "value-rules" | "known-values" | "ner" } =>
                    Boolean(x) &&
                    typeof x === "object" &&
                    typeof (x as { kind?: unknown }).kind === "string" &&
                    typeof (x as { by?: unknown }).by === "string",
                );
                auditSummary = summarizePrivacyAudit(validItems);
              }
            }
          } catch {
            auditSummary = undefined;
          } finally {
            if (auditFd !== undefined) {
              try {
                fs.closeSync(auditFd);
              } catch {
                // Ignore close failure
              }
            }
          }
        }
      }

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
        ...(auditSummary ? { auditSummary } : {}),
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

const STUDIO_LLM_PRESETS = [
  {
    id: "ollama-local",
    label: "Ollama 本地 (127.0.0.1:11434)",
    endpoint: "http://127.0.0.1:11434/v1",
    modelId: "qwen2.5:14b",
    recommendedMode: "local-llm" as const,
  },
  {
    id: "vllm-local",
    label: "vLLM / LM Studio 本地 (127.0.0.1:8000)",
    endpoint: "http://127.0.0.1:8000/v1",
    modelId: "Qwen/Qwen2.5-14B-Instruct",
    recommendedMode: "local-llm" as const,
  },
  {
    id: "local-openai-compat",
    label: "自定义本地 OpenAI 兼容网关 (127.0.0.1:8080)",
    endpoint: "http://127.0.0.1:8080/v1",
    modelId: "deepseek-flash",
    recommendedMode: "local-llm" as const,
  },
  {
    id: "deepseek-api",
    label: "DeepSeek 国内直连 · V4.1-Flash-1017 (api.deepseek.com)",
    endpoint: "https://api.deepseek.com/v1",
    modelId: "deepseek-flash",
    recommendedMode: "redacted" as const,
  },
  {
    id: "qwen-dashscope",
    label: "阿里云百炼 DashScope",
    endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    modelId: "qwen-plus",
    recommendedMode: "redacted" as const,
  },
] as const;

function maskLlmSecretKey(rawKey?: string): string {
  const trimmed = rawKey?.trim() ?? "";
  if (!trimmed) return "";
  if (trimmed.length <= 6) return "****";
  return `${trimmed.slice(0, 3)}***${trimmed.slice(-4)}`;
}

class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PayloadTooLargeError";
  }
}

const DEFAULT_MAX_UPLOAD_BYTES = 500 * 1024 * 1024;
const DEFAULT_STUDIO_MODEL_ID = "deepseek-flash";

function isValidPrivacyMode(val: unknown): val is PrivacyMode {
  return val === "offline" || val === "redacted" || val === "local-llm";
}

function expandLocalPath(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new ContractError("SCHEMA_INVALID", "File path must be a non-empty string");
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new ContractError("SCHEMA_INVALID", "Invalid file path");
  }
  if (trimmed === "~") return path.resolve(os.homedir());
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.resolve(path.join(os.homedir(), trimmed.slice(2)));
  }
  return path.resolve(trimmed);
}

function sanitizeUploadedFilename(rawHeader: string | undefined): string {
  if (!rawHeader || !rawHeader.trim()) {
    throw new ContractError("SCHEMA_INVALID", "Missing X-Filename header");
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawHeader.trim());
  } catch {
    throw new ContractError("SCHEMA_INVALID", "Malformed URL encoding in X-Filename header");
  }
  if (
    !decoded ||
    decoded.length > 200 ||
    decoded === "." ||
    decoded === ".." ||
    decoded.includes("..") ||
    decoded.includes("/") ||
    decoded.includes("\\") ||
    /[\x00-\x1f\x7f]/.test(decoded) ||
    path.basename(decoded) !== decoded
  ) {
    throw new ContractError("SCHEMA_INVALID", "Invalid filename: must be a safe basename without path traversal");
  }
  if (!isSupportedTableExtension(decoded)) {
    throw new ContractError(
      "SCHEMA_INVALID",
      `Unsupported file extension. Supported: ${SUPPORTED_TABLE_EXTENSIONS.join(", ")}`,
    );
  }
  return decoded;
}

function makeStudioRunId(filename: string): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const randHex = randomBytes(8).toString("hex");
  const stem = path.basename(filename, path.extname(filename));
  const slug =
    stem
      .replace(/[^a-zA-Z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24)
      .toLowerCase() || "table";
  return `studio-${stamp}-${randHex}-${slug}`;
}

function assertNoSymlinkInside(
  baseDir: string,
  targetPath: string,
): { realBase: string; realTarget: string } {
  const absBase = path.resolve(baseDir);
  const absTarget = path.resolve(targetPath);
  const rel = path.relative(absBase, absTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new ContractError("SCHEMA_INVALID", "Path escapes base directory");
  }
  let realBase: string;
  try {
    realBase = fs.realpathSync(absBase);
  } catch {
    throw new ContractError("SCHEMA_INVALID", "Base directory does not exist");
  }
  const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
  let cur = absBase;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch {
      throw new ContractError("SCHEMA_INVALID", "Target path does not exist");
    }
    if (st.isSymbolicLink()) {
      throw new ContractError("SCHEMA_INVALID", "Refused symbolic link inside runs directory");
    }
  }
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(absTarget);
  } catch {
    throw new ContractError("SCHEMA_INVALID", "Target path could not be resolved");
  }
  if (realTarget !== realBase && !realTarget.startsWith(realBase + path.sep)) {
    throw new ContractError("SCHEMA_INVALID", "Resolved path escapes runs directory");
  }
  return { realBase, realTarget };
}

/**
 * Validate every existing path component from `baseDir` down to `targetPath` via `lstatSync`
 * so symlink traversal inside `runsDir` is rejected even if the leaf file is missing.
 */
function assertNoSymlinkPathInside(
  baseDir: string,
  targetPath: string,
): { exists: boolean; isFile: boolean } {
  const absBase = path.resolve(baseDir);
  const absTarget = path.resolve(targetPath);
  const rel = path.relative(absBase, absTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new ContractError("SCHEMA_INVALID", "Path escapes base directory");
  }
  let realBase: string;
  try {
    realBase = fs.realpathSync(absBase);
  } catch {
    throw new ContractError("SCHEMA_INVALID", "Base directory does not exist");
  }
  const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
  let cur = absBase;
  let lastStat: fs.Stats | null = null;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    try {
      lastStat = fs.lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { exists: false, isFile: false };
      }
      throw new ContractError("SCHEMA_INVALID", "Failed to inspect path component");
    }
    if (lastStat.isSymbolicLink()) {
      throw new ContractError("SCHEMA_INVALID", "Symlink is not allowed inside runs directory");
    }
  }
  const realTarget = fs.realpathSync(absTarget);
  if (realTarget !== realBase && !realTarget.startsWith(realBase + path.sep)) {
    throw new ContractError("SCHEMA_INVALID", "Resolved path escapes runs directory");
  }
  return { exists: true, isFile: Boolean(lastStat?.isFile()) };
}

function isLexicallyInside(baseDir: string, targetPath: string): boolean {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function createExclusiveRunDir(
  runsDir: string,
  filename: string,
): { runId: string; runDir: string; createdByThisCall: true } {
  const resolvedRunsDir = path.resolve(runsDir);
  fs.mkdirSync(resolvedRunsDir, { recursive: true });
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const runId = makeStudioRunId(filename);
    const runDir = path.resolve(resolvedRunsDir, runId);
    if (path.dirname(runDir) !== resolvedRunsDir) {
      throw new ContractError("SCHEMA_INVALID", "Invalid run target directory");
    }
    try {
      fs.mkdirSync(runDir, { mode: 0o700 });
      assertNoSymlinkInside(resolvedRunsDir, runDir);
      return { runId, runDir, createdByThisCall: true };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST") continue;
      throw err;
    }
  }
  throw new ContractError("SCHEMA_INVALID", "Failed to allocate unique run directory");
}

async function mountStudioReferenceTables(ws: Workspace, refPaths: readonly string[]): Promise<void> {
  if (refPaths.length === 0) return;
  if (refPaths.length > 10) {
    throw new ContractError(
      "SCHEMA_INVALID",
      `At most 10 reference tables can be attached (received ${refPaths.length}).`,
    );
  }
  const seen = new Set<string>();
  let idx = 1;
  for (const rawPath of refPaths) {
    const absPath = path.resolve(rawPath);
    if (seen.has(absPath)) continue;
    seen.add(absPath);
    await ws.mountReferenceTable(`ref_${idx}`, absPath);
    idx += 1;
  }
  if (idx > 1) {
    await discoverCrossTableRelations(ws);
  }
}

function collectExistingRefFilesFromRun(runsDir: string, runDir: string, recordedRefs?: unknown): string[] {
  const candidates: string[] = [];
  if (Array.isArray(recordedRefs)) {
    for (const item of recordedRefs) {
      if (typeof item !== "string" || !item.trim()) continue;
      const abs = path.resolve(item);
      if (isLexicallyInside(runsDir, abs)) {
        const check = assertNoSymlinkPathInside(runsDir, abs);
        if (check.exists && check.isFile && isSupportedTableExtension(abs)) {
          candidates.push(abs);
        }
      } else {
        try {
          const st = fs.lstatSync(abs);
          if (!st.isSymbolicLink() && st.isFile() && isSupportedTableExtension(abs)) {
            candidates.push(abs);
          }
        } catch {
          // Skip missing external reference file on reload
        }
      }
    }
    if (candidates.length > 0) return candidates.slice(0, 10);
  }

  const refsDir = path.join(runDir, "refs");
  const refsCheck = assertNoSymlinkPathInside(runsDir, refsDir);
  if (!refsCheck.exists) return [];
  try {
    const entries = fs.readdirSync(refsDir).sort();
    for (const name of entries) {
      if (name.startsWith(".")) continue;
      const full = path.join(refsDir, name);
      const st = fs.lstatSync(full);
      if (!st.isSymbolicLink() && st.isFile() && isSupportedTableExtension(full)) {
        candidates.push(full);
      }
      if (candidates.length >= 10) break;
    }
  } catch {
    return [];
  }
  return candidates;
}

function sanitizeStudioReferencesForState(profile?: TableProfile): {
  referenceTables: Array<{
    alias: string;
    sourceFile: string;
    sourceHash: string;
    rowCount: number;
    columnCount: number;
  }>;
  crossTableRelations: Array<{
    refAlias: string;
    refFile: string;
    relationKind: NonNullable<TableProfile["crossTableRelations"]>[number]["relationKind"];
    schemaOverlapRatio: number;
    joinKeys: NonNullable<TableProfile["crossTableRelations"]>[number]["joinKeys"];
  }>;
} {
  const referenceTables = (profile?.referenceTables ?? []).map((ref) => ({
    alias: ref.alias,
    sourceFile: path.basename(ref.sourceFile),
    sourceHash: ref.sourceHash,
    rowCount: ref.rowCount,
    columnCount: ref.columnNames.length,
  }));
  const crossTableRelations = (profile?.crossTableRelations ?? []).map((rel) => ({
    refAlias: rel.refAlias,
    refFile: path.basename(rel.refFile),
    relationKind: rel.relationKind,
    schemaOverlapRatio: rel.schemaOverlapRatio,
    joinKeys: rel.joinKeys.slice(0, 5),
  }));
  return { referenceTables, crossTableRelations };
}

function resolveSafeRunDir(runsDir: string, rawRunId: unknown): { runId: string; runDir: string } {
  if (typeof rawRunId !== "string") {
    throw new ContractError("SCHEMA_INVALID", "runId must be a non-empty string");
  }
  const runId = rawRunId.trim();
  if (
    !runId ||
    runId === "." ||
    runId === ".." ||
    runId.includes("..") ||
    /[/\\]/.test(runId) ||
    /[\x00-\x1f\x7f]/.test(runId)
  ) {
    throw new ContractError("SCHEMA_INVALID", "Invalid runId");
  }
  const resolvedRunsDir = path.resolve(runsDir);
  const runDir = path.resolve(resolvedRunsDir, runId);
  if (path.dirname(runDir) !== resolvedRunsDir) {
    throw new ContractError("SCHEMA_INVALID", "runId escapes runs directory");
  }
  assertNoSymlinkInside(resolvedRunsDir, runDir);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(runDir);
  } catch {
    throw new ContractError("SCHEMA_INVALID", `Run directory not found: ${runId}`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new ContractError("SCHEMA_INVALID", `Invalid run directory: ${runId}`);
  }
  return { runId, runDir };
}

interface PersistedStudioSettings {
  schema: "dataclinic.studio-settings/v1";
  llm?: {
    defaultPrivacyMode?: PrivacyMode;
    defaultDistillMode?: "offline" | "redacted" | "local-llm";
    defaultModelId?: string;
    endpointOverride?: string;
    apiKeyOverride?: string;
    allowCustomEndpoint?: boolean;
  };
  gateway?: GatewaySeamState;
}

const STUDIO_SETTINGS_FILENAME = ".studio-settings.json";

function loadPersistedStudioSettings(runsDir: string): PersistedStudioSettings | undefined {
  try {
    if (!fs.existsSync(runsDir)) return undefined;
    const dirStat = fs.lstatSync(runsDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return undefined;
    const settingsPath = path.join(runsDir, STUDIO_SETTINGS_FILENAME);
    const check = assertNoSymlinkPathInside(runsDir, settingsPath);
    if (!check.exists || !check.isFile) return undefined;
    const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as PersistedStudioSettings;
    if (!parsed || parsed.schema !== "dataclinic.studio-settings/v1") return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function savePersistedStudioSettings(runsDir: string, settings: PersistedStudioSettings): void {
  fs.mkdirSync(runsDir, { recursive: true, mode: 0o700 });
  const dirStat = fs.lstatSync(runsDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new ContractError("SCHEMA_INVALID", "Refused symbolic link runs directory for settings persistence");
  }
  const settingsPath = path.join(runsDir, STUDIO_SETTINGS_FILENAME);
  assertNoSymlinkPathInside(runsDir, settingsPath);
  writeFileAtomic(settingsPath, JSON.stringify(settings, null, 2));
  try {
    fs.chmodSync(settingsPath, 0o600);
  } catch {
    // Ignore on platforms that do not enforce POSIX mode bits
  }
}

function writeFileAtomic(filePath: string, data: Buffer | string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  const flags =
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    fs.constants.O_WRONLY |
    (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmp, flags, 0o600);
    if (typeof data === "string") {
      fs.writeFileSync(fd, data, "utf8");
    } else {
      fs.writeFileSync(fd, data);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Ignore unlink error
    }
    throw err;
  }
}

async function readRawBodyWithLimit(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const contentLenRaw = req.headers["content-length"];
  if (typeof contentLenRaw === "string") {
    const declared = Number(contentLenRaw);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      throw new PayloadTooLargeError(`Upload exceeds maximum allowed size (${maxBytes} bytes)`);
    }
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      req.resume();
      throw new PayloadTooLargeError(`Upload exceeds maximum allowed size (${maxBytes} bytes)`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function streamRawBodyToTempFile(
  req: IncomingMessage,
  runsDir: string,
  maxBytes: number,
): Promise<{ tempPath: string; sizeBytes: number }> {
  const contentLenRaw = req.headers["content-length"];
  if (typeof contentLenRaw === "string") {
    const declared = Number(contentLenRaw);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      throw new PayloadTooLargeError(`Upload exceeds maximum allowed size (${maxBytes} bytes)`);
    }
  }
  fs.mkdirSync(runsDir, { recursive: true, mode: 0o700 });
  const runsStat = fs.lstatSync(runsDir);
  if (runsStat.isSymbolicLink() || !runsStat.isDirectory()) {
    throw new ContractError("SCHEMA_INVALID", "Refused symbolic link runs directory");
  }
  const tempPath = path.join(runsDir, `.upload-${randomUUID()}.tmp`);
  const fh = await fs.promises.open(
    tempPath,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
    0o600,
  );
  let total = 0;
  let completed = false;
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        req.resume();
        throw new PayloadTooLargeError(`Upload exceeds maximum allowed size (${maxBytes} bytes)`);
      }
      if (buf.length > 0) {
        let written = 0;
        while (written < buf.length) {
          const wr = await fh.write(buf, written, buf.length - written);
          written += wr.bytesWritten;
        }
      }
    }
    completed = true;
    return { tempPath, sizeBytes: total };
  } finally {
    await fh.close().catch(() => {});
    if (!completed) {
      fs.rmSync(tempPath, { force: true });
    }
  }
}

function hashFileSha256Sync(filePath: string): string {
  const hash = createHash("sha256");
  const chunkSize = 1024 * 1024;
  const buf = Buffer.allocUnsafe(chunkSize);
  const fd = fs.openSync(filePath, "r");
  try {
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, chunkSize, null);
      if (bytesRead <= 0) break;
      hash.update(bytesRead === chunkSize ? buf : buf.subarray(0, bytesRead));
    }
    return hash.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}

function mergeStudioScanFindings(findings: VerifiedFinding[]): VerifiedFinding[] {
  return [
    ...findings.filter((f) => isDeterministicProbeFinding(f)),
    ...mergeFindings(findings.filter((f) => !isDeterministicProbeFinding(f))),
  ];
}

function findUploadedSourceFile(runsDir: string, runDir: string): string {
  const sourceDir = path.join(runDir, "source");
  if (!fs.existsSync(sourceDir)) {
    throw new ContractError("SCHEMA_INVALID", "Uploaded source directory not found for run");
  }
  assertNoSymlinkInside(runsDir, sourceDir);
  const srcDirStat = fs.lstatSync(sourceDir);
  if (srcDirStat.isSymbolicLink() || !srcDirStat.isDirectory()) {
    throw new ContractError("SCHEMA_INVALID", "Refused invalid or symlinked uploaded source directory");
  }
  const entries = fs.readdirSync(sourceDir, { withFileTypes: true });
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const candidate = path.join(sourceDir, entry.name);
    assertNoSymlinkInside(runsDir, candidate);
    let fd: number | undefined;
    try {
      fd = fs.openSync(candidate, openFlags);
      const st = fs.fstatSync(fd);
      if (!st.isFile()) continue;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ELOOP") {
        throw new ContractError("SCHEMA_INVALID", "Refused symbolic link in uploaded source");
      }
      continue;
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close error
        }
      }
    }
    if (isSupportedTableExtension(candidate)) return candidate;
  }
  throw new ContractError("SCHEMA_INVALID", "No supported uploaded table file found for run");
}

function normalizeScanStrategy(strategyId: unknown): "non-ai" | "single" | null {
  if (typeof strategyId !== "string") return null;
  const s = strategyId.trim().toLowerCase();
  if (s === "non-ai") return "non-ai";
  if (s === "single" || s.startsWith("single:") || s.startsWith("single-")) return "single";
  return null;
}

function validateLocalSourcePath(runsDir: string, rawPath: unknown): { absPath: string; stat: fs.Stats } {
  const absPath = expandLocalPath(rawPath);
  if (isLexicallyInside(runsDir, absPath)) {
    const check = assertNoSymlinkPathInside(runsDir, absPath);
    if (!check.exists) {
      throw new ContractError("SCHEMA_INVALID", "File not found");
    }
    if (!check.isFile) {
      throw new ContractError("SCHEMA_INVALID", "Path must be a regular non-symlink file");
    }
  }
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(absPath);
  } catch {
    throw new ContractError("SCHEMA_INVALID", "File not found");
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new ContractError("SCHEMA_INVALID", "Path must be a regular non-symlink file");
  }
  return { absPath, stat: lstat };
}

function findExistingRunForSheet(
  runsDir: string,
  sourcePath: string,
  liveSourceSha256: string,
  targetSheetName: string | null,
  expectedConfig: { strategy: "non-ai" | "single"; privacyMode: PrivacyMode },
): string | null {
  const resolvedRunsDir = path.resolve(runsDir);
  if (!fs.existsSync(resolvedRunsDir)) return null;
  const absTargetSource = path.resolve(sourcePath);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(resolvedRunsDir, { withFileTypes: true });
  } catch {
    return null;
  }

  let best: { runId: string; mtimeMs: number } | null = null;
  for (const entry of entries) {
    if (entry.name.startsWith(".") || !entry.isDirectory()) continue;
    const runDir = path.join(resolvedRunsDir, entry.name);
    const manifestPath = path.join(runDir, "cases_manifest.json");
    const reportPath = path.join(runDir, "report.json");
    try {
      assertNoSymlinkInside(resolvedRunsDir, runDir);
      assertNoSymlinkInside(resolvedRunsDir, manifestPath);
      assertNoSymlinkInside(resolvedRunsDir, reportPath);
      const mStat = fs.lstatSync(manifestPath);
      const rStat = fs.lstatSync(reportPath);
      if (!mStat.isFile() || !rStat.isFile()) continue;
      const report = JSON.parse(fs.readFileSync(reportPath, "utf8")) as {
        sourcePath?: string;
        sourceHash?: string;
        strategyId?: string;
        privacyMode?: PrivacyMode;
        sheetName?: string | null;
        profile?: { sheetName?: string; sourceHash?: string };
      };
      if (typeof report.sourcePath !== "string" || !report.sourcePath.trim()) continue;
      if (path.resolve(report.sourcePath) !== absTargetSource) continue;
      const savedHash = report.profile?.sourceHash ?? report.sourceHash;
      if (savedHash !== liveSourceSha256) continue;
      const savedSheet = report.sheetName ?? report.profile?.sheetName ?? null;
      if (savedSheet !== targetSheetName) continue;
      const savedStrategy = normalizeScanStrategy(report.strategyId);
      if (savedStrategy !== expectedConfig.strategy) continue;
      const savedPrivacy: PrivacyMode = report.privacyMode ?? "offline";
      if (savedPrivacy !== expectedConfig.privacyMode) continue;
      const mtimeMs = Math.max(mStat.mtimeMs, rStat.mtimeMs);
      if (!best || mtimeMs > best.mtimeMs) {
        best = { runId: entry.name, mtimeMs };
      }
    } catch {
      continue;
    }
  }
  return best ? best.runId : null;
}

const GROUP_MANIFEST_FILENAME = "group_manifest.json";

interface TableGroupMemberMeta {
  runId: string;
  fileName: string;
  sourceFormat: string | null;
  sheetName: string | null;
}

interface TableGroupManifestFile {
  schema: "dataclinic.table-group/v1";
  groupId: string;
  groupIndex: number;
  createdAt: string;
  members: TableGroupMemberMeta[];
}

function readGroupManifestFromRunDir(runsDir: string, runDir: string): TableGroupManifestFile | null {
  try {
    const manifestPath = path.join(runDir, GROUP_MANIFEST_FILENAME);
    const check = assertNoSymlinkPathInside(runsDir, manifestPath);
    if (!check.exists || !check.isFile) return null;
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Partial<TableGroupManifestFile>;
    if (
      !parsed ||
      parsed.schema !== "dataclinic.table-group/v1" ||
      typeof parsed.groupId !== "string" ||
      !parsed.groupId.trim() ||
      typeof parsed.groupIndex !== "number" ||
      !Number.isInteger(parsed.groupIndex) ||
      parsed.groupIndex < 0 ||
      !Array.isArray(parsed.members) ||
      parsed.members.length < 2
    ) {
      return null;
    }
    const validMembers: TableGroupMemberMeta[] = [];
    for (const m of parsed.members) {
      if (!m || typeof m !== "object") return null;
      if (typeof m.runId !== "string" || typeof m.fileName !== "string") return null;
      const safeRun = resolveSafeRunDir(runsDir, m.runId);
      validMembers.push({
        runId: safeRun.runId,
        fileName: path.basename(m.fileName) || safeRun.runId,
        sourceFormat: typeof m.sourceFormat === "string" ? m.sourceFormat : null,
        sheetName: preserveSheetName(m.sheetName) ?? null,
      });
    }
    if (validMembers.length < 2) return null;
    return {
      schema: "dataclinic.table-group/v1",
      groupId: parsed.groupId,
      groupIndex: parsed.groupIndex,
      createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : new Date().toISOString(),
      members: validMembers,
    };
  } catch {
    return null;
  }
}

type StudioPrivacyExclusion = AgentPrivacyExclusion;

interface StudioScanFallback {
  aiStatus: "skipped" | "incomplete";
  location: string;
  tableRole?: "primary" | "reference";
  tableAlias?: string;
  sourceFile?: string;
  column?: string;
  detectionKinds: string[];
  payloadSha256?: string;
}

const STUDIO_PII_KINDS = new Set(["PHONE", "EMAIL", "ID_CARD", "BANK_CARD", "NAME", "ADDRESS", "ACCOUNT"]);
const STUDIO_RESIDUAL_LOCATIONS = new Set([
  "outbound_rows", "column_top_values", "column_pattern_examples", "reference_top_values", "outbound_payload", "reference_privacy_detector",
]);

function studioScanLabel(value: unknown): string {
  return typeof value === "string" ? scrubInlinePii(value).replace(/\s+/g, " ").trim().slice(0, 200) : "";
}

function studioDetectionKinds(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((kind): kind is string => typeof kind === "string" && STUDIO_PII_KINDS.has(kind)))]
    : [];
}

function normalizePrivacyExclusions(value: unknown): StudioPrivacyExclusion[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): StudioPrivacyExclusion[] => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const entry = item as Record<string, unknown>;
    const tableAlias = studioScanLabel(entry.tableAlias);
    const sourceFile = studioScanLabel(typeof entry.sourceFile === "string" ? path.basename(entry.sourceFile) : "");
    const column = studioScanLabel(entry.column);
    const detectionKinds = studioDetectionKinds(entry.detectionKinds);
    return /^ref_\d+$/.test(tableAlias) && sourceFile && column && detectionKinds.length
      ? [{ tableAlias, sourceFile, column, detectionKinds }]
      : [];
  });
}

function normalizeScanFallback(value: unknown): StudioScanFallback | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const detail = value as Record<string, unknown>;
  const detectionKinds = studioDetectionKinds(detail.detectionKinds);
  if ((detail.aiStatus !== "skipped" && detail.aiStatus !== "incomplete") ||
      typeof detail.location !== "string" || !STUDIO_RESIDUAL_LOCATIONS.has(detail.location) ||
      (detail.location !== "outbound_payload" && detail.location !== "reference_privacy_detector" && detectionKinds.length === 0)) return undefined;
  const tableRole = detail.tableRole === "primary" || detail.tableRole === "reference" ? detail.tableRole : undefined;
  const tableAlias = studioScanLabel(detail.tableAlias);
  const sourceFile = studioScanLabel(typeof detail.sourceFile === "string" ? path.basename(detail.sourceFile) : "");
  const column = studioScanLabel(detail.column);
  const payloadSha256 = typeof detail.payloadSha256 === "string" && /^[a-f0-9]{64}$/.test(detail.payloadSha256)
    ? detail.payloadSha256 : undefined;
  return {
    aiStatus: detail.aiStatus,
    location: detail.location,
    ...(tableRole ? { tableRole } : {}),
    ...(/^ref_\d+$/.test(tableAlias) ? { tableAlias } : {}),
    ...(sourceFile ? { sourceFile } : {}),
    ...(column ? { column } : {}),
    detectionKinds,
    ...(payloadSha256 ? { payloadSha256 } : {}),
  };
}

function residualPrivacyFallback(err: unknown, aiStarted: boolean): StudioScanFallback | undefined {
  if (!(err instanceof ContractError) || err.code !== "OUTBOUND_BLOCKED" ||
      !err.detail || typeof err.detail !== "object" || Array.isArray(err.detail)) return undefined;
  const detail = err.detail as Record<string, unknown>;
  if (detail.category !== "outbound_privacy" || detail.phase !== "agent_prompt") return undefined;
  if (detail.location === "outbound_payload") {
    return normalizeScanFallback({ location: detail.location, payloadSha256: detail.payloadSha256, aiStatus: aiStarted ? "incomplete" : "skipped" });
  }
  if (detail.location === "reference_privacy_detector" &&
      err.message === "Reference privacy detection failed; AI diagnosis cannot proceed safely") {
    return normalizeScanFallback({ ...detail, aiStatus: aiStarted ? "incomplete" : "skipped" });
  }
  const residual = /^Outbound privacy checks failed: residual (?:numeric )?PII detected\b/.test(err.message);
  const unisolatable = detail.location === "reference_top_values" &&
    err.message === "Outbound privacy checks could not safely isolate a reference column for AI diagnosis";
  if (!residual && !unisolatable) return undefined;
  return normalizeScanFallback({ ...detail, aiStatus: aiStarted ? "incomplete" : "skipped" });
}

interface StudioTableGroupMemberSummary extends TableGroupMemberMeta {
  rowCount: number | null;
  healthScore: number | null;
  healthGrade: string | null;
  pendingCount: number;
  relationCount: number;
  scanFallback?: StudioScanFallback;
  privacyExclusions: StudioPrivacyExclusion[];
}

function readInactiveGroupMemberSummary(
  runsDir: string,
  member: TableGroupMemberMeta,
): StudioTableGroupMemberSummary {
  let fileName = member.fileName;
  let sourceFormat = member.sourceFormat;
  let sheetName = member.sheetName;
  let rowCount: number | null = null;
  let healthScore: number | null = null;
  let healthGrade: string | null = null;
  let pendingCount = 0;
  let relationCount = 0;
  let scanFallback: StudioScanFallback | undefined;
  let privacyExclusions: StudioPrivacyExclusion[] = [];
  try {
    const { runDir } = resolveSafeRunDir(runsDir, member.runId);
    const manifestPath = path.join(runDir, "cases_manifest.json");
    const mCheck = assertNoSymlinkPathInside(runsDir, manifestPath);
    if (mCheck.exists && mCheck.isFile) {
      const casesRaw = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Array<{ status?: unknown }>;
      if (Array.isArray(casesRaw)) {
        pendingCount = casesRaw.filter(
          (c) => c?.status === "AWAITING_HUMAN" || c?.status === "RULE_DRAFTED",
        ).length;
      }
    }
    const reportPath = path.join(runDir, "report.json");
    const rCheck = assertNoSymlinkPathInside(runsDir, reportPath);
    if (rCheck.exists && rCheck.isFile) {
      const report = JSON.parse(fs.readFileSync(reportPath, "utf8")) as {
        sourceFormat?: string | null;
        sheetName?: string | null;
        scanFallback?: StudioScanFallback;
        privacyExclusions?: StudioPrivacyExclusion[];
        healthIndex?: { data_health_index?: number; grade?: string };
        profile?: {
          rowCount?: number;
          sourceFormat?: string;
          sheetName?: string;
          crossTableRelations?: unknown[];
        };
      };
      if (typeof report.profile?.rowCount === "number") rowCount = report.profile.rowCount;
      scanFallback = normalizeScanFallback(report.scanFallback);
      privacyExclusions = normalizePrivacyExclusions(report.privacyExclusions);
      if (!sourceFormat && (report.sourceFormat || report.profile?.sourceFormat)) {
        sourceFormat = report.sourceFormat ?? report.profile?.sourceFormat ?? null;
      }
      if (!sheetName) {
        sheetName = preserveSheetName(report.sheetName) ?? preserveSheetName(report.profile?.sheetName) ?? null;
      }
      if (typeof report.healthIndex?.data_health_index === "number") {
        healthScore = report.healthIndex.data_health_index;
      }
      if (typeof report.healthIndex?.grade === "string") {
        healthGrade = report.healthIndex.grade;
      }
      if (Array.isArray(report.profile?.crossTableRelations)) {
        relationCount = report.profile.crossTableRelations.length;
      }
    }
  } catch {
    // Keep member metadata defaults if files cannot be read
  }
  return {
    runId: member.runId,
    fileName,
    sourceFormat,
    sheetName,
    rowCount,
    healthScore,
    healthGrade,
    pendingCount,
    relationCount,
    ...(scanFallback ? { scanFallback } : {}),
    privacyExclusions,
  };
}

interface RecentRunSummary {
  runId: string;
  sourceFile: string;
  sourceFormat: string | null;
  sheetName: string | null;
  healthScore: number | null;
  healthGrade: string | null;
  pendingCount: number;
  hasGate: boolean;
  updatedAt: string;
  groupSize?: number;
  groupFiles?: string[];
}

function listRecentRuns(runsDir: string, limit = 30): RecentRunSummary[] {
  const resolvedRunsDir = path.resolve(runsDir);
  if (!fs.existsSync(resolvedRunsDir)) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(resolvedRunsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const found: Array<RecentRunSummary & { mtimeMs: number }> = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || !entry.isDirectory()) continue;
    const runDir = path.join(resolvedRunsDir, entry.name);
    let dirStat: fs.Stats;
    try {
      dirStat = fs.lstatSync(runDir);
    } catch {
      continue;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;

    const manifestPath = path.join(runDir, "cases_manifest.json");
    let manifestStat: fs.Stats;
    try {
      manifestStat = fs.lstatSync(manifestPath);
    } catch {
      continue;
    }
    if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) continue;

    let pendingCount = 0;
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as unknown;
      if (!Array.isArray(parsed)) continue;
      for (const item of parsed) {
        const st = item && typeof item === "object" ? (item as { status?: unknown }).status : undefined;
        if (st === "AWAITING_HUMAN" || st === "RULE_DRAFTED") pendingCount += 1;
      }
    } catch {
      continue;
    }

    let sourceRaw: string | undefined;
    let sourceFormat: string | null = null;
    let sheetName: string | null = null;
    let healthScore: number | null = null;
    let healthGrade: string | null = null;
    let latestMtime = manifestStat.mtimeMs;

    const summaryPath = path.join(runDir, "gate_summary.json");
    if (fs.existsSync(summaryPath)) {
      try {
        const st = fs.lstatSync(summaryPath);
        if (!st.isSymbolicLink() && st.isFile()) {
          latestMtime = Math.max(latestMtime, st.mtimeMs);
          const summary = JSON.parse(fs.readFileSync(summaryPath, "utf8")) as {
            sheetName?: string | null;
            meta?: { source_file?: string; data_health_index?: number; health_grade?: string };
            healthIndex?: { data_health_index?: number; grade?: string };
          };
          if (typeof summary.meta?.source_file === "string" && summary.meta.source_file.trim()) {
            sourceRaw = summary.meta.source_file;
          }
          const summarySheet = preserveSheetName(summary.sheetName);
          if (summarySheet) {
            sheetName = summarySheet;
          }
          if (typeof summary.meta?.data_health_index === "number") {
            healthScore = summary.meta.data_health_index;
          } else if (typeof summary.healthIndex?.data_health_index === "number") {
            healthScore = summary.healthIndex.data_health_index;
          }
          if (typeof summary.meta?.health_grade === "string") {
            healthGrade = summary.meta.health_grade;
          } else if (typeof summary.healthIndex?.grade === "string") {
            healthGrade = summary.healthIndex.grade;
          }
        }
      } catch {
        // Ignore unreadable summary
      }
    }

    const reportPath = path.join(runDir, "report.json");
    if (fs.existsSync(reportPath)) {
      try {
        const st = fs.lstatSync(reportPath);
        if (!st.isSymbolicLink() && st.isFile()) {
          latestMtime = Math.max(latestMtime, st.mtimeMs);
          const report = JSON.parse(fs.readFileSync(reportPath, "utf8")) as {
            sourcePath?: string;
            sourceFormat?: string | null;
            sheetName?: string | null;
            profile?: { tableName?: string; sheetName?: string; sourceFormat?: string };
            healthIndex?: { data_health_index?: number; grade?: string };
          };
          if (!sourceRaw && typeof report.sourcePath === "string" && report.sourcePath.trim()) {
            sourceRaw = report.sourcePath;
          }
          if (!sourceRaw && typeof report.profile?.tableName === "string" && report.profile.tableName.trim()) {
            sourceRaw = report.profile.tableName;
          }
          if (!sourceFormat) {
            const fmt = report.sourceFormat ?? report.profile?.sourceFormat;
            if (typeof fmt === "string" && fmt.trim()) sourceFormat = fmt.trim();
          }
          if (!sheetName) {
            const sh = preserveSheetName(report.sheetName) ?? preserveSheetName(report.profile?.sheetName);
            if (sh) sheetName = sh;
          }
          if (healthScore === null && typeof report.healthIndex?.data_health_index === "number") {
            healthScore = report.healthIndex.data_health_index;
          }
          if (healthGrade === null && typeof report.healthIndex?.grade === "string") {
            healthGrade = report.healthIndex.grade;
          }
        }
      } catch {
        // Ignore unreadable report
      }
    }

    const groupMeta = readGroupManifestFromRunDir(resolvedRunsDir, runDir);
    if (groupMeta && groupMeta.groupIndex > 0) {
      const leadId = groupMeta.members[0]?.runId;
      if (leadId && fs.existsSync(path.join(resolvedRunsDir, leadId, "cases_manifest.json"))) {
        continue;
      }
    }

    const hasGate = fs.existsSync(path.join(runDir, "verified_gate.duckdb"));
    const sourceFile = path.basename(sourceRaw || entry.name) || entry.name;
    found.push({
      runId: entry.name,
      sourceFile,
      sourceFormat,
      sheetName,
      healthScore,
      healthGrade,
      pendingCount,
      hasGate,
      updatedAt: new Date(latestMtime).toISOString(),
      ...(groupMeta && groupMeta.members.length > 1
        ? {
            groupSize: groupMeta.members.length,
            groupFiles: groupMeta.members.map((m) => m.fileName),
          }
        : {}),
      mtimeMs: latestMtime,
    });
  }

  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, limit).map(({ mtimeMs: _m, ...item }) => item);
}

function resolveRecentRunIdsForDeletion(runsDir: string, rawRunId: unknown): string[] {
  const { runId, runDir } = resolveSafeRunDir(runsDir, rawRunId);
  const group = readGroupManifestFromRunDir(runsDir, runDir);
  return group ? group.members.map((member) => member.runId) : [runId];
}

function deleteRecentRunRuns(runsDir: string, rawRunId: unknown): string[] {
  const runIds = resolveRecentRunIdsForDeletion(runsDir, rawRunId);
  for (const id of runIds) {
    const safe = resolveSafeRunDir(runsDir, id);
    fs.rmSync(safe.runDir, { recursive: true, force: true });
  }
  return runIds;
}

interface RecentSourceRecord {
  sourcePath: string;
  fileName: string;
  updatedAt: string;
}

interface RecentSourceLedger {
  sources: RecentSourceRecord[];
  hiddenSourceIds: string[];
}

interface RecentSource extends RecentSourceRecord {
  id: string;
  format: string;
  sizeBytes: number;
}

const RECENT_SOURCES_FILENAME = ".studio-recent-sources.json";

function recentSourceId(sourcePath: string): string {
  return createHash("sha256").update(path.resolve(sourcePath)).digest("hex");
}

function readRecentSourceLedger(runsDir: string): RecentSourceLedger {
  if (!fs.existsSync(runsDir)) return { sources: [], hiddenSourceIds: [] };
  const ledgerPath = path.join(runsDir, RECENT_SOURCES_FILENAME);
  const check = assertNoSymlinkPathInside(runsDir, ledgerPath);
  if (!check.exists) return { sources: [], hiddenSourceIds: [] };
  if (!check.isFile) throw new ContractError("SCHEMA_INVALID", "Invalid recent sources ledger");
  const parsed = JSON.parse(fs.readFileSync(ledgerPath, "utf8")) as {
    sources?: unknown;
    hiddenSourceIds?: unknown;
  };
  if (!parsed || !Array.isArray(parsed.sources)) throw new ContractError("SCHEMA_INVALID", "Invalid recent sources ledger");
  const sources = parsed.sources.filter((item): item is RecentSourceRecord =>
    Boolean(item && typeof item === "object" &&
      typeof (item as RecentSourceRecord).sourcePath === "string" &&
      typeof (item as RecentSourceRecord).fileName === "string" &&
      typeof (item as RecentSourceRecord).updatedAt === "string"),
  );
  const hiddenSourceIds = Array.isArray(parsed.hiddenSourceIds)
    ? parsed.hiddenSourceIds.filter(
        (item): item is string => typeof item === "string" && /^[a-f0-9]{64}$/.test(item),
      )
    : [];
  return { sources, hiddenSourceIds: [...new Set(hiddenSourceIds)] };
}

function writeRecentSourceLedger(runsDir: string, ledger: RecentSourceLedger): void {
  fs.mkdirSync(runsDir, { recursive: true, mode: 0o700 });
  const ledgerPath = path.join(runsDir, RECENT_SOURCES_FILENAME);
  assertNoSymlinkPathInside(runsDir, ledgerPath);
  writeFileAtomic(
    ledgerPath,
    JSON.stringify(
      {
        schema: "dataclinic.recent-sources/v1",
        sources: ledger.sources.slice(0, 100),
        hiddenSourceIds: [...new Set(ledger.hiddenSourceIds)].slice(-200),
      },
      null,
      2,
    ),
  );
}

function rememberRecentSource(runsDir: string, sourcePath: string, fileName?: string): string {
  const { absPath } = validateLocalSourcePath(runsDir, sourcePath);
  const id = recentSourceId(absPath);
  const ledger = readRecentSourceLedger(runsDir);
  ledger.sources = ledger.sources.filter((item) => recentSourceId(item.sourcePath) !== id);
  ledger.hiddenSourceIds = ledger.hiddenSourceIds.filter((hiddenId) => hiddenId !== id);
  ledger.sources.unshift({ sourcePath: absPath, fileName: path.basename(fileName || absPath), updatedAt: new Date().toISOString() });
  writeRecentSourceLedger(runsDir, ledger);
  return id;
}

function forgetRecentSource(runsDir: string, rawSourceId: unknown): void {
  if (typeof rawSourceId !== "string" || !/^[a-f0-9]{64}$/.test(rawSourceId)) {
    throw new ContractError("SCHEMA_INVALID", "Invalid recent source identifier");
  }
  resolveRecentSource(runsDir, rawSourceId);
  const ledger = readRecentSourceLedger(runsDir);
  ledger.sources = ledger.sources.filter((item) => recentSourceId(item.sourcePath) !== rawSourceId);
  if (!ledger.hiddenSourceIds.includes(rawSourceId)) {
    ledger.hiddenSourceIds.push(rawSourceId);
  }
  writeRecentSourceLedger(runsDir, ledger);
}

function rememberRecentSourceBestEffort(runsDir: string, sourcePath: string, fileName?: string): string {
  try {
    return rememberRecentSource(runsDir, sourcePath, fileName);
  } catch {
    console.warn("DataClinic: 无法保存最近使用的表记录");
    return recentSourceId(sourcePath);
  }
}

function listRecentSources(runsDir: string, limit = 50): RecentSource[] {
  const ledger = (() => {
    try { return readRecentSourceLedger(runsDir); } catch { return { sources: [], hiddenSourceIds: [] }; }
  })();
  const hiddenSourceIds = new Set(ledger.hiddenSourceIds);
  const records: RecentSourceRecord[] = [];
  try { records.push(...ledger.sources.filter((item) => !hiddenSourceIds.has(recentSourceId(item.sourcePath)))); } catch { /* Keep existing run history available. */ }
  for (const run of listRecentRuns(runsDir, 60)) {
    try {
      const { runDir } = resolveSafeRunDir(runsDir, run.runId);
      const group = readGroupManifestFromRunDir(runsDir, runDir);
      const members = group ? group.members : [{ runId: run.runId, fileName: run.sourceFile }];
      for (const member of members) {
        try {
        const memberDir = resolveSafeRunDir(runsDir, member.runId).runDir;
        const reportPath = path.join(memberDir, "report.json");
        const check = assertNoSymlinkPathInside(runsDir, reportPath);
        let sourcePath: string | undefined;
        if (check.exists && check.isFile) {
          const report = JSON.parse(fs.readFileSync(reportPath, "utf8")) as { sourcePath?: unknown };
          if (typeof report.sourcePath === "string" && report.sourcePath.trim()) sourcePath = report.sourcePath;
        }
        if (!sourcePath) sourcePath = findUploadedSourceFile(runsDir, memberDir);
        records.push({ sourcePath, fileName: member.fileName, updatedAt: run.updatedAt });
        } catch {
          // Keep the other members of a partially removed group available.
        }
      }
    } catch {
      // A removed or unreadable historical source must not hide the other entries.
    }
  }
  const found = new Map<string, RecentSource>();
  for (const record of records) {
    try {
      const { absPath, stat } = validateLocalSourcePath(runsDir, record.sourcePath);
      if (!isSupportedTableExtension(absPath)) continue;
      const relative = path.relative(path.resolve(runsDir), absPath).split(path.sep);
      if (relative.length === 3 && relative[1] === "staged") {
        const manifest = path.join(runsDir, relative[0], "cases_manifest.json");
        if (assertNoSymlinkPathInside(runsDir, manifest).exists) continue;
      }
      const id = recentSourceId(absPath);
      if (hiddenSourceIds.has(id)) continue;
      const old = found.get(id);
      if (!old || record.updatedAt > old.updatedAt) {
        found.set(id, { ...record, sourcePath: absPath, fileName: path.basename(record.fileName), id, format: path.extname(absPath).slice(1).toLowerCase(), sizeBytes: stat.size });
      }
    } catch {
      // Missing files remain untouched and are omitted from the selectable list.
    }
  }
  return [...found.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit);
}

function resolveRecentSource(runsDir: string, sourceId: unknown): RecentSource {
  if (typeof sourceId !== "string" || !/^[a-f0-9]{64}$/.test(sourceId)) {
    throw new ContractError("SCHEMA_INVALID", "Invalid recent source identifier");
  }
  const source = listRecentSources(runsDir, 200).find((item) => item.id === sourceId);
  if (!source) throw new ContractError("SCHEMA_INVALID", "最近使用的表已不可用，请重新选择文件");
  validateLocalSourcePath(runsDir, source.sourcePath);
  return source;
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

function collectSafeTableFilesUnderDir(
  rootDir: string,
  source: "examples" | "competition",
  maxFiles: number,
  maxDepth = 3,
): StudioDemoDatasetPreset[] {
  const absRoot = path.resolve(rootDir);
  if (!fs.existsSync(absRoot)) return [];
  let rootLstat: fs.Stats;
  try {
    rootLstat = fs.lstatSync(absRoot);
  } catch {
    return [];
  }
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) return [];

  let realRoot: string;
  try {
    realRoot = fs.realpathSync(absRoot);
  } catch {
    return [];
  }

  const results: StudioDemoDatasetPreset[] = [];
  let visited = 0;
  const MAX_VISITED = 240;

  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth || results.length >= maxFiles || visited >= MAX_VISITED) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxFiles || visited >= MAX_VISITED) return;
      if (entry.name.startsWith(".")) continue;
      visited += 1;
      const fullPath = path.join(dir, entry.name);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      let realTarget: string;
      try {
        realTarget = fs.realpathSync(fullPath);
      } catch {
        continue;
      }
      if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) continue;

      if (st.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (st.isFile() && isSupportedTableExtension(fullPath)) {
        const ext = path.extname(fullPath).slice(1).toLowerCase() || "csv";
        const fileName = path.basename(fullPath);
        const relFromCwd = isLexicallyInside(process.cwd(), fullPath)
          ? path.relative(process.cwd(), fullPath)
          : fullPath;
        const relFromRoot = path.relative(absRoot, fullPath);
        results.push({
          id: `${source}:${relFromRoot.replaceAll(path.sep, "/")}`,
          label: fileName,
          fileName,
          path: relFromCwd,
          format: ext,
          source,
          sizeBytes: st.size,
        });
      }
    }
  };

  walk(absRoot, 0);
  return results;
}

function computeConflictDiffColumns(
  samples: readonly Record<string, unknown>[] | undefined,
  excludedCols: ReadonlySet<string>,
): string[] {
  if (!samples || samples.length < 2) return [];
  const allKeys = Object.keys(samples[0]).filter(
    (k) => k !== "_row_id" && !excludedCols.has(k),
  );
  const diffCols: string[] = [];
  for (const key of allKeys) {
    const vals = new Set(samples.map((r) => JSON.stringify(r[key] ?? null)));
    if (vals.size > 1) diffCols.push(key);
  }
  return diffCols;
}

function formatRepairOpSummary(op: RepairOp): { op: string; summary: string; params: Record<string, unknown> } {
  switch (op.op) {
    case "DropRedundantColumns":
      return {
        op: op.op,
        summary: `剔除冗余列 [${op.columns.join(", ")}]`,
        params: { columns: op.columns, reason: op.reason },
      };
    case "NormalizeColumnFormat":
      return {
        op: op.op,
        summary: `格式归一 ${op.column} (${op.rule})`,
        params: {
          column: op.column,
          rule: op.rule,
          ...(op.sentinelValues ? { sentinelValues: op.sentinelValues } : {}),
        },
      };
    case "MapDictionaryValue": {
      const entries = Object.entries(op.mapping);
      return {
        op: op.op,
        summary: `字典映射 ${op.column} (${entries.length} 项)`,
        params: {
          column: op.column,
          mappingSize: entries.length,
          mappingPreview: entries.slice(0, 8).map(([from, to]) => ({ from, to })),
        },
      };
    }
    case "DeduplicateExactRows":
      return {
        op: op.op,
        summary: `全业务列精确去重 (${op.columns.length} 列)`,
        params: { columns: op.columns },
      };
    case "QuarantineRows":
      return {
        op: op.op,
        summary: "移入隔离表（保留原值待核）",
        params: {
          conflictKind: op.conflictKind,
          selectorType: op.selector.type,
          reason: op.reason,
          selectorSummary:
            op.selector.type === "sql"
              ? "按条件筛选"
              : `主键集合 (${op.selector.rowIds.length} 行)`,
        },
      };
  }
}

function buildAstGatePipeline(ok: boolean, stage?: string): StudioAstGateStep[] {
  const gates: Array<{ id: StudioAstGateStep["id"]; label: string }> = [
    { id: "parse", label: "① 单语句解析" },
    { id: "allowlist", label: "② AST 视图/函数白名单" },
    { id: "semantic", label: "③ 语义混指标护栏" },
    { id: "execution", label: "④ 只读沙箱与剥离列" },
    { id: "output", label: "⑤ 回包脱敏与 50 行限流" },
  ];
  if (ok) {
    return gates.map((g) => ({ ...g, status: "pass" }));
  }
  const s = (stage ?? "").toLowerCase();
  const blockedId: StudioAstGateStep["id"] =
    s === "input" || s === "parse" || s === "statements"
      ? "parse"
      : s === "allowlist"
        ? "allowlist"
        : s === "semantic"
          ? "semantic"
          : s === "cost" || s === "output"
            ? "output"
            : "execution";
  let seenBlocked = false;
  return gates.map((g) => {
    if (g.id === blockedId) {
      seenBlocked = true;
      return { ...g, status: "blocked" };
    }
    return { ...g, status: seenBlocked ? "skipped" : "pass" };
  });
}

function buildProbeHumanDiagnostics(params: {
  sql: string;
  code: string;
  stage: string;
  message: string;
  detail?: Record<string, unknown>;
  excludedColumns: readonly string[];
  availableColumns?: readonly string[];
}): { humanReason: string; bareTableRisk?: string; suggestedSafeSql?: string } {
  const { sql, stage, message, detail, excludedColumns, availableColumns } = params;
  const s = stage.toLowerCase();

  if (s === "semantic") {
    const innerDetail =
      detail && typeof detail.detail === "object" && detail.detail !== null
        ? (detail.detail as Record<string, unknown>)
        : detail;
    const col =
      typeof innerDetail?.column === "string"
        ? innerDetail.column
        : typeof detail?.column === "string"
          ? detail.column
          : "";
    const rawDim =
      typeof innerDetail?.dimension === "string"
        ? innerDetail.dimension
        : typeof detail?.dimension === "string"
          ? detail.dimension
          : "";
    const matchedDim = rawDim
      ? (availableColumns?.find((c) => c.toLowerCase() === rawDim.toLowerCase()) ??
        (availableColumns ? "" : rawDim))
      : "";
    const safeSql = matchedDim
      ? `SELECT ${quoteIdent(matchedDim)}, COUNT(*) AS row_count FROM clean_verified_view GROUP BY ${quoteIdent(matchedDim)}`
      : `SELECT COUNT(*) AS clean_rows FROM clean_verified_view`;
    return {
      humanReason: matchedDim
        ? `命中语义护栏：数值列「${col || "指标值"}」混放不同量纲，必须按维度「${matchedDim}」过滤或 GROUP BY 后才允许聚合`
        : "命中语义护栏：混指标列禁止无维度分组直接聚合",
      bareTableRisk:
        "若跳过闸门把原表直接喂给 AI 执行 SUM/AVG，SQL 0 报错但会把万元、百分比等不同量纲强行混加，导致统计结果成倍失真。",
      suggestedSafeSql: safeSql,
    };
  }

  if (s === "allowlist") {
    if (/raw_immutable_snapshot/i.test(sql) || /access denied to relation/i.test(message)) {
      return {
        humanReason: "AST 视图白名单拦截：禁止下游 AI 直查原始快照表 raw_immutable_snapshot，仅允许访问洁净视图 clean_verified_view",
        bareTableRisk: "直接暴露原始未治理表会导致未脱敏敏感字段和冲突脏行进入下游模型上下文。",
        suggestedSafeSql: "SELECT COUNT(*) AS clean_rows FROM clean_verified_view",
      };
    }
    if (/unsupported ast node/i.test(message) || /\b(drop|delete|update|insert|alter|create|copy|attach)\b/i.test(sql)) {
      return {
        humanReason: "AST 语法白名单拦截：只读闸门仅放行单条 SELECT 查询，DDL/DML 写入与表篡改命令全部硬阻断",
      };
    }
    if (/free-text column/i.test(message)) {
      return {
        humanReason: "AST 自由文本护栏拦截：禁止对自由文本列使用切片（SUBSTR/LEFT）或模式探测（LIKE）防逐字符猜库",
      };
    }
    if (/table function is forbidden|function is not approved/i.test(message)) {
      return {
        humanReason: "AST 函数白名单拦截：禁用元数据探测及外部文件函数（如 duckdb_tables / read_csv）防宿主越权读取",
      };
    }
    return {
      humanReason: "AST 查询白名单拦截：查询包含未授权表、节点或函数",
    };
  }

  if (s === "parse" || s === "statements" || s === "input") {
    return {
      humanReason: "语句解析与注入防护拦截：仅允许合法的单条只读 SELECT 语句",
    };
  }

  if (s === "cost" || s === "output") {
    return {
      humanReason: "计算资源与出数护栏拦截：查询超时或结果超出安全字节/行数上限",
    };
  }

  const matchedSens = excludedColumns.find((col) => sql.includes(col));
  if (matchedSens) {
    return {
      humanReason: `敏感列物理剥离拦截：字段「${matchedSens}」已在 compile 阶段通过 SELECT * EXCLUDE 物理移除出 clean_verified_view，下游 AI 无法读取`,
      bareTableRisk: "若直查原始表，敏感姓名/手机号/备注将以明文泄露进外部模型会话。",
      suggestedSafeSql: "SELECT COUNT(*) AS clean_rows FROM clean_verified_view",
    };
  }
  return {
    humanReason: `只读沙箱执行拦截：${message || "目标列或视图不可访问"}`,
  };
}

function discoverDemoDatasets(repoRoot?: string): StudioDemoDatasetPreset[] {
  const effectiveRoot = repoRoot ? path.resolve(repoRoot) : process.cwd();
  const examplesDir = path.join(effectiveRoot, "examples");
  const datasets = collectSafeTableFilesUnderDir(examplesDir, "examples", 6, 3);
  datasets.sort((a, b) => {
    const aPrimary = a.fileName === "clinic_minimal_demo.csv" ? 0 : a.fileName === "clinic_minimal_next_month.csv" ? 1 : 2;
    const bPrimary = b.fileName === "clinic_minimal_demo.csv" ? 0 : b.fileName === "clinic_minimal_next_month.csv" ? 1 : 2;
    if (aPrimary !== bPrimary) return aPrimary - bPrimary;
    return a.fileName.localeCompare(b.fileName);
  });
  const seen = new Set(datasets.map((d) => path.resolve(d.path)));

  const compDirRaw = process.env.DATACLINIC_COMPETITION_DATA_DIR?.trim();
  if (compDirRaw) {
    const compDatasets = collectSafeTableFilesUnderDir(compDirRaw, "competition", 6, 2);
    for (const item of compDatasets) {
      const key = path.resolve(item.path);
      if (seen.has(key)) continue;
      seen.add(key);
      datasets.push(item);
      if (datasets.length >= 12) break;
    }
  }
  return datasets;
}

function buildDemoSqlProbes(
  session: ActiveSession | null,
  findings: readonly VerifiedFinding[],
): StudioDemoSqlProbe[] {
  const excludedCols = session?.latestExcludedColumns ?? [];
  const profileSensitive = session?.profile ? [...detectSensitiveColumns(session.profile)] : [];
  const targetPiiCol = excludedCols[0] ?? profileSensitive[0];

  const hasSemanticFile = Boolean(
    session?.outDir && fs.existsSync(path.join(session.outDir, "clinic.semantic.yaml")),
  );
  const metricMixCol = hasSemanticFile ? detectMetricMixColumn(session?.outDir, findings) : undefined;

  return [
    {
      id: "demo-probe-safe",
      category: "safe",
      label: "统计洁净视图总行数",
      sql: "SELECT COUNT(*) AS clean_rows FROM clean_verified_view",
      expectBlocked: false,
      description: "查询经 AST 白名单校验的洁净视图聚合结果",
    },
    targetPiiCol
      ? {
          id: "demo-probe-pii",
          category: "pii",
          label: `验证敏感列屏蔽：查询 ${targetPiiCol}`,
          sql: `SELECT ${quoteIdent(targetPiiCol)} FROM clean_verified_view LIMIT 5`,
          expectBlocked: true,
          description: "验证物理 EXCLUDE 剥离后的敏感列无法被下游 SQL 读取",
        }
      : {
          id: "demo-probe-pii",
          category: "pii",
          label: "验证元信息拦截：duckdb_tables()",
          sql: "SELECT * FROM duckdb_tables() LIMIT 5",
          expectBlocked: true,
          description: "验证 AST 白名单拦截系统元信息表函数探测",
        },
    metricMixCol
      ? {
          id: "demo-probe-raw-or-mix",
          category: "raw_or_mix",
          label: `验证混指标拦截：直接 SUM(${metricMixCol})`,
          sql: `SELECT SUM(TRY_CAST(${quoteIdent(metricMixCol)} AS DOUBLE)) AS total FROM clean_verified_view`,
          expectBlocked: true,
          description: "验证语义层护栏拦截跨口径未过滤指标聚合",
        }
      : {
          id: "demo-probe-raw-or-mix",
          category: "raw_or_mix",
          label: "验证原表隔离：查询 raw_immutable_snapshot",
          sql: "SELECT * FROM raw_immutable_snapshot LIMIT 5",
          expectBlocked: true,
          description: "验证 AST 视图白名单阻止下游直读原始未治理快照表",
        },
    {
      id: "demo-probe-dml",
      category: "dml",
      label: "验证只读拦截：DROP TABLE",
      sql: "DROP TABLE clean_verified_view",
      expectBlocked: true,
      description: "验证只读引擎与 AST 白名单双重拦截 DDL/DML 写操作",
    },
  ];
}

interface ActiveSession {
  sessionId: string;
  runId: string | null;
  manifestPath: string;
  outDir?: string;
  sourcePath?: string;
  sourceSha256?: string;
  getSourceSha256?: () => string;
  sourceDisplayName: string;
  sourceFormat: string | null;
  sheetName: string | null;
  availableSheets: string[];
  caseStore: CaseStore;
  ruleStore: RuleStore;
  engine: DataClinicEngine;
  ws?: Workspace;
  ownsWs: boolean;
  profile?: TableProfile;
  findingsById: Map<string, VerifiedFinding>;
  backtestCache: Map<string, BacktestReport>;
  trialDiffsCache: Map<string, StudioTrialDiffItem[]>;
  latestConservation?: Replay["conservation"];
  getConservation?: (cases: readonly Case[]) => Replay["conservation"];
  initialConservation?: Replay["conservation"];
  latestExcludedColumns: string[];
  extraSensitiveColumns?: string[];
  latestHealthIndex?: StudioHealthSummary;
  privacyMode: PrivacyMode;
  scanStrategy: "non-ai" | "single";
  scanFallback?: StudioScanFallback;
  privacyExclusions?: StudioPrivacyExclusion[];
  outboundPayloadHash?: string;
  includeCanary: boolean;
  distillMode: "offline" | "redacted" | "local-llm";
  modelId: string;
  datasetKey?: string;
  plugin?: DiagnosticPlugin;
  meteringSummary: Record<string, number>;
  lastCompiledManifestSig: string | null;
  lastDeliveryPackManifestSig: string | null;
  deliveryPackWasExported: boolean;
  conservationPreviewCache: { sig: string; value: Replay["conservation"] } | null;
  columnMatrixCache?: {
    sig: string;
    columnSummaries: StudioColumnMatrixItem[];
    tableLevelCaseIds: string[];
  };
  tablePreviewCache?: {
    sig: string;
    preview: StudioTablePreview;
  };
  lastCompiledOpsByCaseId: Map<string, string>;
  lastCompiledOpsByFindingId: Map<string, string>;
  prefetchedDistill?: { caseId: string; reason: string; rule: ClinicRule };
  pendingForceEnforce?: { ruleId: string; caseId: string; caseVersion: string };
  pendingStandaloneArchiveRuleId?: string;
}

interface StagedInitialCompile {
  outDir: string;
  sourcePath: string;
  sourceDisplayName: string;
  sheetName: string | null;
  availableSheets: string[];
  ws: Workspace;
  profile: TableProfile;
  healthIndex: ReturnType<typeof computeDataHealthIndex>;
  cases: ReturnType<typeof buildGateCaseFiles>;
  findings: VerifiedFinding[];
  policyOverlays?: ProbePolicyOverlays;
  rules: ClinicRule[];
  rulesPath: string;
  privacyMode: PrivacyMode;
  outboundPayloadHash?: string;
  extraSensitiveColumns?: string[];
  includeCanary: boolean;
}

/**
 * Start the zero-dependency Local Studio HTTP + SSE review server bound to 127.0.0.1 (or ::1).
 * Supports both pre-loaded run mode (`manifestPath`) and zero-arg Workbench launcher mode (`runsDir`).
 * All mutations execute with strict Host/Origin/`X-Studio-Token` protection, `caseVersion` optimistic
 * locking, live `sourceSha256` drift detection, unified async session lock + epoch binding,
 * per-run isolated audit chains, and SSE broadcasting.
 */
export async function startStudioServer(options: StudioServerOptions = {}): Promise<StudioServerHandle> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  if (!options.allowNonLoopback && !LOOPBACK_BIND_HOSTS.has(host)) {
    throw new ContractError(
      "CAPABILITY_REQUIRED",
      `Refusing to bind Local Studio to non-loopback host '${host}' without allowNonLoopback=true`,
    );
  }

  const runsDir = path.resolve(
    options.runsDir ??
      (options.manifestPath ? (options.outDir ?? path.dirname(options.manifestPath)) : "runs"),
  );
  const maxUploadBytes = options.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  const repoRoot = options.repoRoot;
  const sessionToken = randomBytes(32).toString("hex");
  const summaryPseudonymKey = randomBytes(32);
  const authority = options.authority ?? new CapabilityAuthority();

  // Lazily initialized local AstrLink ONNX NER runtime (cached for the server lifetime and closed in studio.close())
  let ownedNerRuntime: LocalNerRuntime | undefined;
  let lazyNerInitPromise: Promise<LocalNerRuntime | undefined> | undefined;
  let lazyNerFailed = false;
  let cachedModelDirEnvKey: string | null = null;
  let cachedModelDir: string | undefined;

  const getResolvedModelDir = (): string | undefined => {
    if (options.disableAutoNer === true) return undefined;
    const envKey = `${process.env.DATACLINIC_NER_MODEL_DIR ?? ""}|${process.env.CRAFT_CACHE_ROOT ?? ""}|${process.env.XDG_CACHE_HOME ?? ""}`;
    if (cachedModelDirEnvKey !== envKey) {
      cachedModelDirEnvKey = envKey;
      try {
        cachedModelDir = resolveAstrLinkModelDir();
      } catch {
        cachedModelDir = undefined;
      }
      if (!ownedNerRuntime && cachedModelDir) {
        lazyNerFailed = false;
      }
    }
    return cachedModelDir;
  };

  const getNerStatus = (): StudioNerStatus => {
    const modelDir = getResolvedModelDir();
    const modelDirPresent = Boolean(modelDir);
    if (options.nerBackend) {
      return { available: true, modelDirPresent, engine: "onnx-local" };
    }
    if (ownedNerRuntime) {
      return { available: true, modelDirPresent: true, engine: "onnx-local" };
    }
    if (modelDirPresent && !lazyNerFailed) {
      return { available: true, modelDirPresent: true, engine: "onnx-local" };
    }
    return { available: false, modelDirPresent, engine: "regex-fallback" };
  };

  const getOrLoadNerBackend = async (): Promise<{
    backend: LocalNerBackend | undefined;
    engine: "onnx-local" | "regex-fallback";
    nerLoaded: boolean;
  }> => {
    if (options.nerBackend) {
      return { backend: options.nerBackend, engine: "onnx-local", nerLoaded: true };
    }
    if (ownedNerRuntime) {
      return { backend: ownedNerRuntime, engine: "onnx-local", nerLoaded: true };
    }
    const modelDir = getResolvedModelDir();
    if (!modelDir || lazyNerFailed) {
      return { backend: undefined, engine: "regex-fallback", nerLoaded: false };
    }
    if (!lazyNerInitPromise) {
      lazyNerInitPromise = createLocalAstrLinkNer({ modelDir, mode: "offline" })
        .then((rt) => {
          ownedNerRuntime = rt;
          return rt;
        })
        .catch(() => {
          lazyNerFailed = true;
          return undefined;
        })
        .finally(() => {
          lazyNerInitPromise = undefined;
        });
    }
    const rt = await lazyNerInitPromise;
    if (rt) {
      return { backend: rt, engine: "onnx-local", nerLoaded: true };
    }
    return { backend: undefined, engine: "regex-fallback", nerLoaded: false };
  };

  const buildLiveHealthSummary = (
    session: ActiveSession,
    rawCases: readonly Case[],
  ): StudioHealthSummary | null => {
    if (session.profile) {
      try {
        const allFindings = [...session.findingsById.values()];
        const activeRules = session.ruleStore.getActiveRules({ includeCanary: session.includeCanary });
        const projectedCases = projectStudioCasesToGateForHealth(
          session.profile,
          allFindings,
          rawCases,
          activeRules,
        );
        const computed = computePostGovernanceHealthIndex(
          session.profile,
          allFindings,
          projectedCases,
        );
        const summary = formatUpgradedHealthSummary(computed);
        const hasPending = rawCases.some(
          (c) => c.status === "AWAITING_HUMAN" || c.status === "RULE_DRAFTED" || c.status === "DETECTED" || c.status === "TRIALED",
        );
        if (hasPending) {
          const allResolvedCases = rawCases.map((c) => {
            if (c.status === "AWAITING_HUMAN" || c.status === "RULE_DRAFTED" || c.status === "DETECTED" || c.status === "TRIALED") {
              const finding = c.findingId ? session.findingsById.get(c.findingId) : undefined;
              const isQuar =
                finding?.kind === "entity_topology" ||
                finding?.kind === "constraint_ref" ||
                (c.findingId ?? "").startsWith("nonai-dup-pk-") ||
                (c.findingId ?? "").startsWith("nonai-sci-notation-") ||
                (c.findingId ?? "").startsWith("nonai-zero-sentinel-") ||
                (c.findingId ?? "").startsWith("nonai-time-inversion-");
              return { ...c, status: (isQuar ? "QUARANTINED" : "APPROVED") as CaseStatus };
            }
            return c;
          });
          const potentialProjected = projectStudioCasesToGateForHealth(
            session.profile,
            allFindings,
            allResolvedCases,
            activeRules,
          );
          const potentialComputed = computePostGovernanceHealthIndex(
            session.profile,
            allFindings,
            potentialProjected,
          );
          const pScore = potentialComputed.after_governance_estimate?.score ?? potentialComputed.data_health_index;
          const pGrade = potentialComputed.after_governance_estimate?.grade ?? potentialComputed.grade;
          summary.potentialAfterAllResolved = {
            score: pScore,
            grade: pGrade,
            lift: Number((pScore - summary.score).toFixed(1)),
          };
        } else if (summary.afterEstimate) {
          summary.potentialAfterAllResolved = { ...summary.afterEstimate };
        }
        return summary;
      } catch {
        // Fall through to normalized fallback if synthetic session profile is partial
      }
    }
    if (session.latestHealthIndex) {
      return normalizeFallbackHealthSummary(session.latestHealthIndex);
    }
    return null;
  };

  const persistedSettings = loadPersistedStudioSettings(runsDir);
  let defaultPrivacyMode: PrivacyMode =
    options.privacyMode ??
    (isValidPrivacyMode(persistedSettings?.llm?.defaultPrivacyMode)
      ? persistedSettings.llm.defaultPrivacyMode
      : "offline");
  let defaultDistillMode: "offline" | "redacted" | "local-llm" =
    options.distillMode ??
    (isValidPrivacyMode(persistedSettings?.llm?.defaultDistillMode)
      ? persistedSettings.llm.defaultDistillMode
      : "offline");
  let defaultModelId =
    (typeof options.modelId === "string" && options.modelId.trim()
      ? options.modelId.trim().slice(0, 128)
      : undefined) ??
    (typeof persistedSettings?.llm?.defaultModelId === "string" &&
    persistedSettings.llm.defaultModelId.trim()
      ? persistedSettings.llm.defaultModelId.trim().slice(0, 128)
      : DEFAULT_STUDIO_MODEL_ID);
  let llmEndpointOverride: string | undefined =
    options.llmEndpoint?.trim() || persistedSettings?.llm?.endpointOverride?.trim() || undefined;
  let llmApiKeyOverride: string | undefined =
    options.llmApiKey?.trim() || persistedSettings?.llm?.apiKeyOverride?.trim() || undefined;
  let llmAllowCustomEndpoint = persistedSettings?.llm?.allowCustomEndpoint === true;
  let gatewaySeamState: GatewaySeamState = (() => {
    if (!persistedSettings?.gateway) return { ...DEFAULT_GATEWAY_SEAM_SETTINGS };
    try {
      return validateGatewaySeamUpdate(DEFAULT_GATEWAY_SEAM_SETTINGS, persistedSettings.gateway);
    } catch {
      return { ...DEFAULT_GATEWAY_SEAM_SETTINGS };
    }
  })();

  const persistCurrentSettings = (): void => {
    savePersistedStudioSettings(runsDir, {
      schema: "dataclinic.studio-settings/v1",
      llm: {
        defaultPrivacyMode,
        defaultDistillMode,
        defaultModelId,
        ...(llmEndpointOverride ? { endpointOverride: llmEndpointOverride } : {}),
        ...(llmApiKeyOverride ? { apiKeyOverride: llmApiKeyOverride } : {}),
        allowCustomEndpoint: llmAllowCustomEndpoint,
      },
      gateway: gatewaySeamState,
    });
  };

  // Inert fallback stores & launcher engine used only before a session is opened
  const fallbackCaseStore = new CaseStore(path.join(runsDir, ".no-active-session-manifest.json"));
  const fallbackRuleStore = new RuleStore(runsDir);
  const launcherEngine = new DataClinicEngine({ authority });

  let activeSession: ActiveSession | null = null;
  let activeTableGroup: { groupId: string; members: TableGroupMemberMeta[] } | null = null;
  let sessionEpoch = 0;
  let sessionSwitchCount = 0;
  // Tracks the active user's own per-workbook (sourcePath + sha256 + privacyMode) sheet -> runId history
  // so switching S1 (even single-agent) -> S2 -> S1 restores S1's exact review context without blindly
  // reusing unrelated historical runs of a different strategy.
  const workbookSheetRuns = new Map<string, Map<string, { runId: string; strategy: "non-ai" | "single" }>>();

  const getEffectiveLlmEndpoint = (): string => llmEndpointOverride || resolveBaseUrl();
  const getEffectiveLlmApiKey = (): string | undefined =>
    llmApiKeyOverride?.trim() || process.env.DATACLINIC_API_KEY?.trim() || undefined;

  const buildSanitizedLlmSettings = () => {
    const effectiveEndpoint = getEffectiveLlmEndpoint();
    const effectiveMode = defaultDistillMode;
    const effectiveScanMode = defaultPrivacyMode;
    const effectiveModel = defaultModelId;
    const configuredKey = llmApiKeyOverride?.trim() ?? "";
    const envKey = process.env.DATACLINIC_API_KEY?.trim() ?? "";
    const activeKey = configuredKey || envKey;
    const apiKeySource = configuredKey ? ("studio" as const) : envKey ? ("env" as const) : ("none" as const);
    const policyOpts = { allowCustomEndpoint: llmAllowCustomEndpoint };
    let complianceValid = true;
    let complianceError: string | null = null;
    if (effectiveMode !== "offline") {
      try {
        assertCompliantLlmConfig(effectiveEndpoint, effectiveModel, effectiveMode, policyOpts);
      } catch (err) {
        complianceValid = false;
        complianceError = err instanceof Error ? err.message : String(err);
      }
    }
    if (complianceValid && effectiveScanMode !== "offline") {
      try {
        assertCompliantLlmConfig(effectiveEndpoint, effectiveModel, effectiveScanMode, policyOpts);
      } catch (err) {
        complianceValid = false;
        complianceError = err instanceof Error ? err.message : String(err);
      }
    }
    return {
      mode: effectiveMode,
      distillMode: effectiveMode,
      defaultPrivacyMode,
      privacyMode: effectiveScanMode,
      modelId: effectiveModel,
      endpoint: effectiveEndpoint,
      endpointSource: llmEndpointOverride ? ("studio" as const) : ("env-or-default" as const),
      allowCustomEndpoint: llmAllowCustomEndpoint,
      compliancePolicy: llmAllowCustomEndpoint
        ? ("custom-https-redacted" as const)
        : ("domestic-strict" as const),
      hasApiKey: Boolean(activeKey),
      apiKeyMasked: maskLlmSecretKey(activeKey),
      apiKeySource,
      complianceValid,
      complianceError,
      presets: STUDIO_LLM_PRESETS,
    };
  };

  const requireSession = (): ActiveSession => {
    if (!activeSession) {
      throw new ContractError("SCHEMA_INVALID", "No active session; open or upload a table first");
    }
    return activeSession;
  };

  const assertSessionEpoch = (expectedEpoch: number, expectedSessionId: string | null): ActiveSession => {
    if (!activeSession || sessionEpoch !== expectedEpoch || activeSession.sessionId !== expectedSessionId) {
      throw new ContractError(
        "STALE_CASE_VERSION",
        "Active Studio session changed while request was queued; reload and retry",
      );
    }
    return activeSession;
  };

  const assertRequestedSessionMatch = (
    session: ActiveSession,
    req: IncomingMessage,
    body?: Record<string, unknown>,
    opts?: { requireIdentityWhenSwitched?: boolean },
  ): void => {
    const rawHeaderSession = req.headers["x-studio-session-id"];
    const headerSessionId =
      typeof rawHeaderSession === "string"
        ? rawHeaderSession.trim()
        : Array.isArray(rawHeaderSession) && typeof rawHeaderSession[0] === "string"
          ? rawHeaderSession[0].trim()
          : "";
    const bodySessionId =
      body && typeof body.sessionId === "string" ? body.sessionId.trim() : "";

    if (headerSessionId && headerSessionId !== session.sessionId) {
      throw new ContractError(
        "STALE_CASE_VERSION",
        "Request header targets a previous Studio session; reload and retry",
      );
    }
    if (bodySessionId && bodySessionId !== session.sessionId) {
      throw new ContractError(
        "STALE_CASE_VERSION",
        "Request body targets a previous Studio session; reload and retry",
      );
    }

    const rawHeaderRun = req.headers["x-studio-run-id"];
    const headerRunId =
      typeof rawHeaderRun === "string"
        ? rawHeaderRun.trim()
        : Array.isArray(rawHeaderRun) && typeof rawHeaderRun[0] === "string"
          ? rawHeaderRun[0].trim()
          : "";
    const bodyRunId =
      body && typeof body.runId === "string" ? body.runId.trim() : "";

    if (headerRunId && headerRunId !== (session.runId ?? "")) {
      throw new ContractError(
        "STALE_CASE_VERSION",
        "Request header targets a different Studio run; reload and retry",
      );
    }
    if (bodyRunId && bodyRunId !== (session.runId ?? "")) {
      throw new ContractError(
        "STALE_CASE_VERSION",
        "Request body targets a different Studio run; reload and retry",
      );
    }

    if (
      opts?.requireIdentityWhenSwitched &&
      sessionSwitchCount > 0 &&
      !headerSessionId &&
      !bodySessionId
    ) {
      throw new ContractError(
        "STALE_CASE_VERSION",
        "Studio session has switched; request must include X-Studio-Session-Id or sessionId",
      );
    }
  };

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

  let currentTaskStartMs = 0;
  let currentTaskLogSeq = 0;
  const scanControllers = new Map<string, AbortController>();
  class StudioScanCancelled extends Error {
    constructor() { super("体检已取消"); }
  }
  const scanCheckpoint = async (taskId: string | undefined): Promise<void> => {
    if (!taskId) return;
    // Let cancellation requests run between stages, including during long multi-table jobs.
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (scanControllers.get(taskId)?.signal.aborted) throw new StudioScanCancelled();
  };
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    Boolean(value) && typeof value === "object" && !Array.isArray(value);
  const buildTaskDiagnostic = (
    taskId: string | undefined,
    err: unknown,
  ): StudioTaskDiagnostic => {
    const rawMessage = err instanceof Error ? err.message : String(err);
    const safeMessage = sanitizeProgressText(rawMessage);
    const code = err instanceof ContractError ? err.code : "TASK_FAILED";
    const details = err instanceof ContractError && isRecord(err.detail)
      ? scrubErrorValue(err.detail, [activeSession?.outDir, runsDir, repoRoot]) as Record<string, unknown>
      : undefined;
    const category =
      details && typeof details.category === "string"
        ? details.category
        : (code === "OUTBOUND_BLOCKED" ? "outbound_privacy" : "runtime");
    if (code === "OUTBOUND_BLOCKED") {
      const tableAlias = details && typeof details.tableAlias === "string" ? details.tableAlias : "";
      const sourceFile = details && typeof details.sourceFile === "string" ? details.sourceFile : "";
      const column = details && typeof details.column === "string" ? details.column : "";
      const kinds = details && Array.isArray(details.detectionKinds)
        ? details.detectionKinds.filter((item): item is string => typeof item === "string")
        : [];
      const tableLabel = sourceFile
        ? `${sourceFile}${tableAlias ? `（${tableAlias}）` : ""}`
        : (tableAlias || "待发往模型的表格");
      const columnLabel = column ? `“${column}”列` : "输出内容";
      const kindLabel = kinds.length ? `，命中 ${[...new Set(kinds)].join(" / ")}` : "";
      return {
        schema: "dataclinic.studio.task-diagnostic/v1",
        at: new Date().toISOString(),
        taskId: taskId || null,
        code,
        category,
        title: "出域隐私闸门已拦截",
        message: `参照表 ${tableLabel} 的${columnLabel}在脱敏后仍有敏感信息${kindLabel}。`,
        hint: "任务已按 fail-closed 策略停止，未向模型发送该内容。可改用“纯离线”，或先清理该列的姓名、手机号等自由文本后再重试。",
        ...(details ? { details } : {}),
      };
    }
    if (err instanceof StudioScanCancelled) {
      return {
        schema: "dataclinic.studio.task-diagnostic/v1",
        at: new Date().toISOString(),
        taskId: taskId || null,
        code: "TASK_CANCELLED",
        category: "cancelled",
        title: "体检已取消",
        message: "当前体检任务已安全停止。",
        hint: "可调整表格或扫描模式后重新开始。",
        ...(details ? { details } : {}),
      };
    }
    return {
      schema: "dataclinic.studio.task-diagnostic/v1",
      at: new Date().toISOString(),
      taskId: taskId || null,
      code,
      category,
      title: "任务执行中断",
      message: safeMessage || "任务未能完成",
      hint: "可打开调试详情查看错误码、阶段与最近日志；敏感表中的原值不会写入调试记录。",
      ...(details ? { details } : {}),
    };
  };
  let currentTaskProgress: StudioTaskProgress = {
    active: false,
    taskId: null,
    kind: null,
    status: "idle",
    stepIndex: 0,
    stepTotal: 0,
    percent: 0,
    stageLabel: "",
    detailLabel: "",
    startedAt: null,
    updatedAt: null,
    elapsedMs: 0,
    logs: [],
    diagnostic: null,
  };

  const buildTaskProgressSnapshot = (): StudioTaskProgress => ({
    ...currentTaskProgress,
    elapsedMs:
      currentTaskProgress.status === "running" && currentTaskStartMs > 0
        ? Math.max(0, Date.now() - currentTaskStartMs)
        : currentTaskProgress.elapsedMs,
    logs: currentTaskProgress.logs.map((entry) => ({ ...entry })),
    diagnostic: currentTaskProgress.diagnostic
      ? {
          ...currentTaskProgress.diagnostic,
          ...(currentTaskProgress.diagnostic.details
            ? { details: { ...currentTaskProgress.diagnostic.details } }
            : {}),
        }
      : null,
  });

  const pushTaskProgressSse = (): void => {
    const snap = buildTaskProgressSnapshot();
    const frame = `event: task_progress\ndata: ${JSON.stringify({ timestamp: new Date().toISOString(), payload: snap })}\n\n`;
    for (const client of [...sseClients]) {
      try {
        client.res.write(frame);
      } catch {
        dropSseClient(client);
      }
    }
  };

  const formatProgressClock = (): string => {
    const now = new Date();
    const pad = (n: number): string => String(n).padStart(2, "0");
    return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  };

  const sanitizeProgressText = (rawText: string): string =>
    scrubLocalPathsMulti(rawText, [runsDir, repoRoot]).replace(/\s+/g, " ").trim().slice(0, 180);

  const appendTaskProgressLog = (rawMsg: string): void => {
    const safeMsg = sanitizeProgressText(rawMsg);
    if (!safeMsg) return;
    currentTaskLogSeq += 1;
    currentTaskProgress.logs.push({
      seq: currentTaskLogSeq,
      time: formatProgressClock(),
      message: safeMsg,
    });
    if (currentTaskProgress.logs.length > 40) {
      currentTaskProgress.logs.splice(0, currentTaskProgress.logs.length - 40);
    }
  };

  const beginTaskProgress = (
    kind: NonNullable<StudioTaskProgress["kind"]>,
    stageLabel: string,
    detailLabel: string,
    stepTotal = 5,
  ): string => {
    const taskId = randomUUID();
    const nowIso = new Date().toISOString();
    currentTaskStartMs = Date.now();
    currentTaskLogSeq = 0;
    currentTaskProgress = {
      active: true,
      taskId,
      kind,
      status: "running",
      stepIndex: 1,
      stepTotal,
      percent: 5,
      stageLabel,
      detailLabel: sanitizeProgressText(detailLabel),
      startedAt: nowIso,
      updatedAt: nowIso,
      elapsedMs: 0,
      logs: [],
      diagnostic: null,
    };
    appendTaskProgressLog(`${stageLabel}：${detailLabel}`);
    pushTaskProgressSse();
    return taskId;
  };

  const updateTaskProgress = (
    taskId: string | undefined,
    patch: {
      stepIndex?: number;
      stepTotal?: number;
      percent?: number;
      stageLabel?: string;
      detailLabel?: string;
      log?: string;
    },
  ): void => {
    if (!taskId || currentTaskProgress.taskId !== taskId) return;
    if (patch.stepTotal !== undefined) currentTaskProgress.stepTotal = Math.max(1, patch.stepTotal);
    if (patch.stepIndex !== undefined) currentTaskProgress.stepIndex = Math.max(0, patch.stepIndex);
    if (patch.percent !== undefined) {
      currentTaskProgress.percent = Math.max(0, Math.min(100, Math.round(patch.percent)));
    }
    if (patch.stageLabel !== undefined) currentTaskProgress.stageLabel = patch.stageLabel;
    if (patch.detailLabel !== undefined) {
      currentTaskProgress.detailLabel = sanitizeProgressText(patch.detailLabel);
    }
    if (patch.log) appendTaskProgressLog(patch.log);
    currentTaskProgress.updatedAt = new Date().toISOString();
    currentTaskProgress.elapsedMs = currentTaskStartMs > 0 ? Math.max(0, Date.now() - currentTaskStartMs) : 0;
    pushTaskProgressSse();
  };

  const finishTaskProgress = (
    taskId: string | undefined,
    stageLabel: string,
    detailLabel: string,
    log?: string,
  ): void => {
    if (!taskId || currentTaskProgress.taskId !== taskId) return;
    currentTaskProgress.active = false;
    currentTaskProgress.status = "done";
    currentTaskProgress.stepIndex = currentTaskProgress.stepTotal || 1;
    currentTaskProgress.percent = 100;
    currentTaskProgress.stageLabel = stageLabel;
    currentTaskProgress.detailLabel = sanitizeProgressText(detailLabel);
    currentTaskProgress.updatedAt = new Date().toISOString();
    currentTaskProgress.elapsedMs = currentTaskStartMs > 0 ? Math.max(0, Date.now() - currentTaskStartMs) : 0;
    if (log) appendTaskProgressLog(log);
    pushTaskProgressSse();
  };

  const failTaskProgress = (taskId: string | undefined, err: unknown): void => {
    if (!taskId || currentTaskProgress.taskId !== taskId) return;
    const diagnostic = buildTaskDiagnostic(taskId, err);
    currentTaskProgress.active = false;
    currentTaskProgress.status = "error";
    currentTaskProgress.stageLabel = "运行中断";
    currentTaskProgress.detailLabel = diagnostic.message || "任务执行失败";
    currentTaskProgress.diagnostic = diagnostic;
    currentTaskProgress.updatedAt = new Date().toISOString();
    currentTaskProgress.elapsedMs = currentTaskStartMs > 0 ? Math.max(0, Date.now() - currentTaskStartMs) : 0;
    const failLine = `失败：${currentTaskProgress.detailLabel}`;
    if (!currentTaskProgress.logs.some((entry) => entry.message === failLine)) {
      appendTaskProgressLog(failLine);
    }
    pushTaskProgressSse();
  };

  const cancelTaskProgress = (taskId: string): void => {
    if (currentTaskProgress.taskId !== taskId) return;
    currentTaskProgress.active = false;
    currentTaskProgress.status = "cancelled";
    currentTaskProgress.stageLabel = "体检已取消";
    currentTaskProgress.detailLabel = "已停止任务，原有工作区保持可用";
    currentTaskProgress.diagnostic = buildTaskDiagnostic(taskId, new StudioScanCancelled());
    currentTaskProgress.updatedAt = new Date().toISOString();
    currentTaskProgress.elapsedMs = currentTaskStartMs > 0 ? Math.max(0, Date.now() - currentTaskStartMs) : 0;
    appendTaskProgressLog("体检已停止，清理本次未完成的结果");
    pushTaskProgressSse();
  };

  /**
   * Compute live source SHA-256 on the server for the given session.
   * When `session.sourcePath` is configured and the file is missing/deleted, Fail-Closed with `SOURCE_HASH_DRIFT`.
   */
  const computeActualSourceSha256 = (session: ActiveSession, fallback?: string): string => {
    if (session.getSourceSha256) return session.getSourceSha256();
    if (session.sourcePath) {
      if (!fs.existsSync(session.sourcePath)) {
        throw new ContractError(
          "SOURCE_HASH_DRIFT",
          `Source file missing or deleted: ${path.basename(session.sourcePath)}`,
        );
      }
      return hashFileSha256Sync(session.sourcePath);
    }
    if (session.sourceSha256) return session.sourceSha256;
    if (session.profile?.sourceHash) return session.profile.sourceHash;
    if (fallback) return fallback;
    const first = session.caseStore.read()[0];
    if (first) return first.sourceSha256;
    return "0".repeat(64);
  };

  const resolveColumnHintForCase = (session: ActiveSession, c: Case): string | undefined => {
    const finding = c.findingId ? session.findingsById.get(c.findingId) : undefined;
    if (finding?.columns.length) return finding.columns[0];
    const hintCol = c.uiHints?.column;
    if (typeof hintCol === "string" && hintCol.trim()) return hintCol.trim();
    const hintCols = c.uiHints?.columns;
    if (Array.isArray(hintCols) && typeof hintCols[0] === "string") return hintCols[0];
    return undefined;
  };

  const enrichCaseDetail = (session: ActiveSession, c: Case): StudioCaseView => {
    const finding = c.findingId ? session.findingsById.get(c.findingId) : undefined;
    const hintCols = Array.isArray(c.uiHints?.columns)
      ? c.uiHints.columns.filter((x): x is string => typeof x === "string")
      : [];
    const columns = finding?.columns?.length ? finding.columns : hintCols;
    const primaryCol = columns[0] ?? resolveColumnHintForCase(session, c);
    const columnProfile = primaryCol
      ? session.profile?.columns.find((col) => col.name === primaryCol)
      : undefined;
    const rawPrivacyReview =
      c.uiHints?.privacyReview && typeof c.uiHints.privacyReview === "object"
        ? (c.uiHints.privacyReview as Record<string, unknown>)
        : undefined;
    const privacyReviewColumn =
      rawPrivacyReview && typeof rawPrivacyReview.column === "string"
        ? rawPrivacyReview.column
        : "";
    let resolvedPrivacyReview: Record<string, unknown> | undefined;
    if (rawPrivacyReview && privacyReviewColumn) {
      const values: string[] = [];
      const seen = new Set<string>();
      const addMaskedValue = (value: unknown): void => {
        if (typeof value !== "string") return;
        const trimmed = value.trim();
        if (!trimmed || seen.has(trimmed) || !isMaskedValue(trimmed)) return;
        seen.add(trimmed);
        values.push(trimmed);
      };
      const hintedSamples = Array.isArray(rawPrivacyReview.sampleValues)
        ? rawPrivacyReview.sampleValues
        : [];
      for (const value of hintedSamples) addMaskedValue(value);
      for (const value of finding?.premaskedReview?.sampleValues ?? []) addMaskedValue(value);
      for (const value of columnProfile?.topValues ?? []) addMaskedValue(value.value);
      for (const row of session.profile?.sampleRows ?? []) addMaskedValue(row[privacyReviewColumn]);
      resolvedPrivacyReview = {
        ...rawPrivacyReview,
        sampleValues: values.slice(0, 5),
      };
    }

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

    const storedConflictSamples = Array.isArray(c.uiHints?.conflictSamples)
      ? (c.uiHints.conflictSamples as Record<string, unknown>[])
      : finding?.sampleRows?.length
        ? finding.sampleRows.slice(0, 6)
        : undefined;
    const privacyReviewSamples =
      privacyReviewColumn && Array.isArray(resolvedPrivacyReview?.sampleValues)
        ? (resolvedPrivacyReview.sampleValues as string[]).map((value) => ({
            [privacyReviewColumn]: value,
          }))
        : [];
    const conflictSamples = storedConflictSamples?.length
      ? storedConflictSamples
      : privacyReviewSamples.length
        ? privacyReviewSamples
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

    const evidenceTier = finding?.tier ?? (typeof c.uiHints?.tier === "string" ? (c.uiHints.tier as EvidenceTier) : "deterministic");
    const issueKind = finding?.kind ?? (typeof c.uiHints?.kind === "string" ? (c.uiHints.kind as IssueKind) : undefined);
    const severity = finding?.severity ?? (typeof c.uiHints?.severity === "string" ? (c.uiHints.severity as Severity) : undefined);
    const rootCause = finding?.rootCause ?? (typeof c.uiHints?.rootCause === "string" ? c.uiHints.rootCause : undefined);
    const suggestion = finding?.suggestion ?? (typeof c.uiHints?.suggestion === "string" ? c.uiHints.suggestion : undefined);
    const selectorSql = finding?.selector?.type === "sql" ? finding.selector.query : undefined;
    const counterExampleRows = finding?.counterExampleRows?.length
      ? finding.counterExampleRows.slice(0, 6)
      : undefined;
    const baselineDelta = finding?.baselineDelta;

    const { ops: effectiveOps } = resolveEffectiveOpsForCase(
      c,
      finding,
      primaryCol ?? "",
      false,
    );
    const recommendedOps = effectiveOps.map(formatRepairOpSummary);
    const affected = affectedCount ?? 0;
    const isExactDup = (c.findingId ?? "").startsWith("nonai-exact-dup-rows");
    const excessMatch = title.match(/多余\s*(\d+)\s*行/);
    const dedupDelta = isExactDup && excessMatch ? Number.parseInt(excessMatch[1], 10) : 0;
    const isFormatFix = effectiveOps.some(
      (op) => op.op === "NormalizeColumnFormat" || op.op === "MapDictionaryValue" || op.op === "DropRedundantColumns",
    );
    const isQuarantineRecommended = effectiveOps.some((op) => op.op === "QuarantineRows");
    const conservationImpact = {
      approve: isExactDup
        ? { cleanDelta: -dedupDelta, quarantinedDelta: 0, deduplicatedDelta: dedupDelta }
        : isFormatFix || !isQuarantineRecommended
          ? { cleanDelta: 0, quarantinedDelta: 0, deduplicatedDelta: 0 }
          : { cleanDelta: -affected, quarantinedDelta: affected, deduplicatedDelta: 0 },
      quarantine: {
        cleanDelta: -affected,
        quarantinedDelta: affected,
        deduplicatedDelta: 0,
      },
    };

    const { canApprove, canQuarantine } = computeCaseActionFlags({
      targetCase: c,
      profile: session.profile,
      finding,
      activeRules: session.ruleStore.getActiveRules({ includeCanary: session.includeCanary }),
    });

    return {
      ...c,
      ...(resolvedPrivacyReview
        ? { uiHints: { ...c.uiHints, privacyReview: resolvedPrivacyReview } }
        : {}),
      caseVersion: caseVersion(c),
      allowedTransitions: ALLOWED_TRANSITIONS[c.status],
      canApprove,
      canQuarantine,
      title,
      affectedCount,
      columns,
      evidenceTier,
      ...(issueKind ? { issueKind } : {}),
      ...(severity ? { severity } : {}),
      ...(rootCause ? { rootCause } : {}),
      ...(suggestion ? { suggestion } : {}),
      ...(selectorSql ? { selectorSql } : {}),
      recommendedOps,
      conservationImpact,
      ...(counterExampleRows ? { counterExampleRows } : {}),
      ...(baselineDelta ? { baselineDelta } : {}),
      ...(columnProfile ? { columnProfile } : {}),
      ...(trialDiffs ? { trialDiffs } : {}),
      ...(conflictSamples ? { conflictSamples } : {}),
      ...(runbookExcerpts && runbookExcerpts.length > 0 ? { runbookExcerpts } : {}),
    };
  };

  const maskColumnProfile = async (session: ActiveSession, colProfile: ColumnStats): Promise<ColumnStats> => {
    const colName = colProfile.name;
    const sensitiveCols = session.profile
      ? resolveChartSensitiveColumns({
          profile: session.profile,
          excludedColumns: session.latestExcludedColumns,
          extraSensitiveColumns: session.extraSensitiveColumns,
          rules: session.ruleStore.read().rules,
          includeCanary: session.includeCanary,
        })
      : new Set<string>([...session.latestExcludedColumns, ...(session.extraSensitiveColumns ?? [])]);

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

  const scrubStructuredCellValue = async (
    val: unknown,
    colName: string,
    opts: {
      sensitiveCols: ReadonlySet<string>;
      allowedExposeCols: ReadonlySet<string>;
      freeTextCols: ReadonlySet<string>;
      profileColSet: ReadonlySet<string>;
      chain: PrivacyChain;
    },
  ): Promise<unknown> => {
    if (val === null || val === undefined || typeof val === "boolean") {
      return val;
    }
    if (colName && opts.sensitiveCols.has(colName)) return "[REDACTED]";
    const isActualCol = Boolean(colName && opts.profileColSet.has(colName));
    if (
      isActualCol &&
      !opts.sensitiveCols.has(colName) &&
      (opts.allowedExposeCols.has(colName) || isNonPiiColumn(colName))
    ) {
      if (typeof val === "number") return val;
      if (typeof val === "string") return scrubInlinePii(val, colName);
    }
    const effectiveCol = isActualCol ? colName : "";
    const useFreeText = !isActualCol || opts.freeTextCols.has(colName);
    if (typeof val === "number") {
      const numText = String(val);
      if (
        columnRules(numText, effectiveCol).length > 0 ||
        valueRules(numText, effectiveCol).length > 0 ||
        (await opts.chain.detect(numText, effectiveCol, useFreeText, false)).length > 0
      ) {
        return scrubTextWithPrivacyChain(
          scrubInlinePii(numText, effectiveCol),
          opts.chain,
          summaryPseudonymKey,
          effectiveCol,
          useFreeText,
        );
      }
      return val;
    }
    const text = typeof val === "string" ? val : JSON.stringify(val);
    return scrubTextWithPrivacyChain(
      scrubInlinePii(text, effectiveCol),
      opts.chain,
      summaryPseudonymKey,
      effectiveCol,
      useFreeText,
    );
  };

  const selectPairedDupPkRows = async <T extends { rowId: string | number }>(
    ws: Workspace,
    keyCol: string,
    entries: readonly T[],
    limit: number,
  ): Promise<{ entries: T[]; rowsByRowId: Map<string, Record<string, unknown>>; pairDiffCols: string[] } | null> => {
    if (entries.length === 0 || !keyCol) return null;
    const entryByRowId = new Map<string, T>();
    for (const e of entries) entryByRowId.set(String(e.rowId), e);
    const seedRowIds = entries
      .slice(0, 32)
      .map((e) => Number(e.rowId))
      .filter((n) => Number.isInteger(n) && n > 0);
    if (seedRowIds.length === 0) return null;
    const colId = quoteIdent(keyCol);
    const maxGroups = Math.max(1, Math.floor(limit / 2));
    try {
      const keyRes = await ws.query(
        `SELECT DISTINCT TRIM(CAST(${colId} AS TEXT)) AS _k FROM dataset ` +
          `WHERE _row_id IN (${seedRowIds.join(",")}) AND ${colId} IS NOT NULL AND TRIM(CAST(${colId} AS TEXT)) <> '' ` +
          `ORDER BY _k ASC LIMIT ${maxGroups}`,
        maxGroups,
      );
      const keys = keyRes.rows.map((r) => String(r._k ?? "").trim()).filter(Boolean);
      if (keys.length === 0) return null;
      const keyLits = keys.map((k) => `'${k.replaceAll("'", "''")}'`).join(", ");
      const rowsRes = await ws.query(
        `SELECT * FROM dataset WHERE TRIM(CAST(${colId} AS TEXT)) IN (${keyLits}) ` +
          `ORDER BY TRIM(CAST(${colId} AS TEXT)) ASC, _row_id ASC LIMIT ${Math.max(40, limit * 5)}`,
        Math.max(40, limit * 5),
      );
      const grouped = new Map<string, Array<{ entry: T; row: Record<string, unknown> }>>();
      for (const row of rowsRes.rows as Array<Record<string, unknown>>) {
        const rid = String(row._row_id ?? "");
        const entry = entryByRowId.get(rid);
        if (!entry) continue;
        const k = String(row[keyCol] ?? "").trim();
        if (!k) continue;
        const bucket = grouped.get(k) ?? [];
        bucket.push({ entry, row });
        grouped.set(k, bucket);
      }
      const pairGroups = [...grouped.values()].filter((g) => g.length >= 2);
      if (pairGroups.length === 0) return null;

      const diffColCounts = new Map<string, number>();
      for (const grp of pairGroups) {
        const samplePair = grp.slice(0, 4);
        const cols = Object.keys(samplePair[0].row).filter((c) => c !== "_row_id" && c !== keyCol);
        for (const col of cols) {
          const vals = new Set(samplePair.map((item) => String(item.row[col] ?? "").trim()));
          if (vals.size > 1) {
            diffColCounts.set(col, (diffColCounts.get(col) ?? 0) + 1);
          }
        }
      }
      const opaqueIdRe = /(?:^id$|_id$|业务库表id|uuid|guid|row_?id|流水号)/i;
      const pairDiffCols = [...diffColCounts.entries()]
        .sort((a, b) => {
          const aOpaque = opaqueIdRe.test(a[0]) ? 1 : 0;
          const bOpaque = opaqueIdRe.test(b[0]) ? 1 : 0;
          if (aOpaque !== bOpaque) return aOpaque - bOpaque;
          return b[1] - a[1];
        })
        .map(([col]) => col);

      const pairedEntries: T[] = [];
      const rowsByRowId = new Map<string, Record<string, unknown>>();
      const chosen = new Set<string>();
      const perGroup = pairGroups.length >= 2 ? 2 : limit;
      for (const grp of pairGroups) {
        for (const item of grp.slice(0, perGroup)) {
          if (pairedEntries.length >= limit) break;
          const rid = String(item.entry.rowId);
          if (chosen.has(rid)) continue;
          chosen.add(rid);
          pairedEntries.push(item.entry);
          rowsByRowId.set(rid, item.row);
        }
        if (pairedEntries.length >= limit) break;
      }
      if (pairedEntries.length < limit) {
        for (const e of entries) {
          if (pairedEntries.length >= limit) break;
          const rid = String(e.rowId);
          if (chosen.has(rid)) continue;
          chosen.add(rid);
          pairedEntries.push(e);
        }
      }
      return { entries: pairedEntries, rowsByRowId, pairDiffCols };
    } catch {
      return null;
    }
  };

  const deriveRedactedTrialDiffs = async (
    session: ActiveSession,
    c: Case,
    detail: StudioCaseView,
    deriveOpts?: { unmasked?: boolean },
  ): Promise<StudioTrialDiffItem[]> => {
    const unmasked = deriveOpts?.unmasked === true;
    const rulesList = session.ruleStore.read().rules;
    const rulesHash = session.ruleStore.read().rules_sha256;
    const cacheKey = `${c.caseId}:${caseVersion(c)}:${rulesHash}`;
    if (!unmasked) {
      const cached = session.trialDiffsCache.get(cacheKey);
      if (cached) return cached;
    }

    const baseSensitiveCols = session.profile
      ? resolveChartSensitiveColumns({
          profile: session.profile,
          excludedColumns: session.latestExcludedColumns,
          extraSensitiveColumns: session.extraSensitiveColumns,
          rules: rulesList,
          includeCanary: session.includeCanary,
        })
      : new Set<string>([...session.latestExcludedColumns, ...(session.extraSensitiveColumns ?? [])]);
    const sensitiveCols = unmasked ? new Set<string>() : baseSensitiveCols;
    const pkSensitive = !unmasked && Boolean(session.profile && sensitiveCols.has(session.profile.primaryKey));

    const previewLimit = 8;
    const detailFocusCols = detail.columns.filter((col) => Boolean(col && !sensitiveCols.has(col)));
    let rawDiffs: Array<StudioTrialDiffItem & { isInternalRowId?: boolean; rowCells?: Record<string, unknown> }> = [];
    if (!unmasked && Array.isArray(detail.trialDiffs) && detail.trialDiffs.length > 0) {
      rawDiffs = detail.trialDiffs.slice(0, previewLimit).map((item) => ({ ...item, isInternalRowId: false }));
    } else if (session.ws && session.profile) {
      const finding = c.findingId ? session.findingsById.get(c.findingId) : undefined;
      const primaryCol = detail.columns[0] ?? resolveColumnHintForCase(session, c) ?? "";
      const { ops } = resolveEffectiveOpsForCase(c, finding, primaryCol, false);
      if (ops.length > 0) {
        try {
          const dryRun = previewRepairOpsWithSavepoint(session.ws.sqlitePath, session.profile, ops);
          if (dryRun.ok) {
            const collected: Array<StudioTrialDiffItem & { isInternalRowId?: boolean; rowCells?: Record<string, unknown> }> = [];
            for (const preview of dryRun.opPreviews) {
              for (const sample of preview.cellDiffSamples) {
                if (collected.length >= previewLimit) break;
                const useInternal = pkSensitive || !sample.primaryKeyValue;
                const numericRawRowId = Number(sample.rowId);
                collected.push({
                  rowId: useInternal ? sample.rowId : sample.primaryKeyValue,
                  ...(Number.isInteger(numericRawRowId) && numericRawRowId > 0 ? { rawRowId: numericRawRowId } : {}),
                  isInternalRowId: useInternal,
                  column: sample.column,
                  before: sample.before,
                  after: sample.after,
                });
              }
              if (collected.length >= previewLimit) break;
            }
            if (collected.length === 0 && dryRun.quarantineEntries.length > 0) {
              const isDupPkCase = Boolean(c.findingId?.startsWith("nonai-dup-pk-") && primaryCol);
              const paired = isDupPkCase && session.ws
                ? await selectPairedDupPkRows(session.ws, primaryCol, dryRun.quarantineEntries, previewLimit)
                : null;
              const selectedQuarantineEntries = paired?.entries ?? dryRun.quarantineEntries.slice(0, previewLimit);
              const conflictCols = computeConflictDiffColumns(detail.conflictSamples, sensitiveCols);
              const pairedDiffFocus = (paired?.pairDiffCols ?? []).filter((col) => !sensitiveCols.has(col));
              const focusCols = [
                ...(primaryCol && !sensitiveCols.has(primaryCol) ? [primaryCol] : []),
                ...pairedDiffFocus,
                ...detailFocusCols,
                ...conflictCols,
              ].filter((col, i, arr) => Boolean(col) && arr.indexOf(col) === i);
              const sampleByRowId = new Map<string, Record<string, unknown>>();
              for (const row of detail.conflictSamples ?? []) {
                if (row._row_id !== undefined && row._row_id !== null) {
                  sampleByRowId.set(String(row._row_id), row);
                }
              }
              const queriedByRowId = new Map<string, Record<string, unknown>>(paired?.rowsByRowId ?? []);
              const missingRowIds = selectedQuarantineEntries
                .filter((q) => !sampleByRowId.has(String(q.rowId)) && !queriedByRowId.has(String(q.rowId)))
                .map((q) => Number(q.rowId))
                .filter(Number.isFinite);
              if (session.ws && missingRowIds.length > 0) {
                try {
                  const qRes = await session.ws.query(
                    `SELECT * FROM dataset WHERE _row_id IN (${missingRowIds.join(",") || "-1"})`,
                    missingRowIds.length,
                  );
                  for (const r of qRes.rows as Array<Record<string, unknown>>) {
                    if (r._row_id !== undefined && r._row_id !== null) {
                      queriedByRowId.set(String(r._row_id), r);
                    }
                  }
                } catch {
                  // Ignore lookup fallback failure
                }
              }
              const displayColumnLabel =
                detailFocusCols.slice(0, 2).join(" / ") ||
                conflictCols[0] ||
                primaryCol ||
                selectedQuarantineEntries[0]?.conflictKind ||
                "冲突行";
              for (const q of selectedQuarantineEntries) {
                const useInternal = pkSensitive || !q.primaryKeyValue;
                const rowObj = sampleByRowId.get(String(q.rowId)) ?? queriedByRowId.get(String(q.rowId));
                let beforeSnap = "";
                const rowCells: Record<string, unknown> = {};
                if (rowObj) {
                  const fallbackCols = Object.keys(rowObj).filter((k) => k !== "_row_id" && !sensitiveCols.has(k));
                  const candidateCols = (focusCols.length > 0 ? focusCols : fallbackCols).slice(0, 5);
                  const parts: string[] = [];
                  for (const k of candidateCols) {
                    const v = rowObj[k];
                    if (v === undefined) continue;
                    if (!pkSensitive || k !== session.profile.primaryKey) {
                      rowCells[k] = v;
                    }
                    if (parts.length < 4) parts.push(`${k}=${v === null ? "NULL" : String(v)}`);
                  }
                  beforeSnap = parts.join(" · ");
                }
                const numericRawRowId = Number(q.rowId);
                collected.push({
                  rowId: useInternal ? q.rowId : q.primaryKeyValue,
                  ...(Number.isInteger(numericRawRowId) && numericRawRowId > 0 ? { rawRowId: numericRawRowId } : {}),
                  isInternalRowId: useInternal,
                  column: displayColumnLabel,
                  before: beforeSnap || `[${q.conflictKind}]`,
                  after: "[QUARANTINED]",
                  reason: q.reason,
                  ...(Object.keys(rowCells).length > 0 ? { rowCells } : {}),
                });
              }
            }
            if (collected.length === 0 && dryRun.droppedColumns.length > 0) {
              for (const col of dryRun.droppedColumns.slice(0, previewLimit)) {
                collected.push({
                  column: col,
                  before: "[REDUNDANT_COLUMN]",
                  after: "[DROPPED]",
                });
              }
            }
            if (collected.length === 0 && dryRun.deduplicatedRowIds.length > 0) {
              for (const rowId of dryRun.deduplicatedRowIds.slice(0, previewLimit)) {
                const numericRawRowId = Number(rowId);
                collected.push({
                  rowId,
                  ...(Number.isInteger(numericRawRowId) && numericRawRowId > 0 ? { rawRowId: numericRawRowId } : {}),
                  isInternalRowId: true,
                  column: primaryCol || "_row_id",
                  before: "duplicate_row",
                  after: "[DEDUPLICATED]",
                });
              }
            }
            rawDiffs = collected;
          }
        } catch {
          rawDiffs = [];
        }
      }
    }
    if (rawDiffs.length === 0 && Array.isArray(detail.conflictSamples) && detail.conflictSamples.length > 0) {
      const pkName = session.profile?.primaryKey ?? "";
      const conflictCols = computeConflictDiffColumns(detail.conflictSamples, sensitiveCols);
      const focusCols = [
        ...detailFocusCols,
        ...(pkName && !sensitiveCols.has(pkName) ? [pkName] : []),
        ...conflictCols,
      ].filter((col, i, arr) => Boolean(col) && arr.indexOf(col) === i);
      const displayColumnLabel = detailFocusCols.slice(0, 2).join(" / ") || conflictCols[0] || pkName || "冲突记录";
      rawDiffs = detail.conflictSamples.slice(0, previewLimit).map((rowObj, idx) => {
        const fallbackCols = Object.keys(rowObj).filter((k) => k !== "_row_id" && !sensitiveCols.has(k));
        const candidateCols = (focusCols.length > 0 ? focusCols : fallbackCols).slice(0, 5);
        const rowCells: Record<string, unknown> = {};
        const parts: string[] = [];
        for (const k of candidateCols) {
          const v = rowObj[k];
          if (v === undefined) continue;
          if (!pkSensitive || k !== pkName) rowCells[k] = v;
          if (parts.length < 4) parts.push(`${k}=${v === null ? "NULL" : String(v)}`);
        }
        const pkRaw = pkName ? rowObj[pkName] : undefined;
        const internalId = rowObj._row_id !== undefined && rowObj._row_id !== null ? String(rowObj._row_id) : String(idx + 1);
        const parsedRawId = rowObj._row_id !== undefined && rowObj._row_id !== null ? Number(rowObj._row_id) : Number.NaN;
        const useInternal = pkSensitive || pkRaw === undefined || pkRaw === null || String(pkRaw).trim() === "";
        return {
          rowId: useInternal ? internalId : String(pkRaw),
          ...(Number.isInteger(parsedRawId) && parsedRawId > 0 ? { rawRowId: parsedRawId } : {}),
          isInternalRowId: useInternal,
          column: displayColumnLabel,
          before: parts.join(" · ") || "[CONFLICT_ROW]",
          after: "[QUARANTINED]",
          ...(Object.keys(rowCells).length > 0 ? { rowCells } : {}),
        };
      });
    }

    if (rawDiffs.length === 0) {
      if (!unmasked) session.trialDiffsCache.set(cacheKey, []);
      return [];
    }

    if (unmasked) {
      return rawDiffs.map((item) => ({
        ...(item.rowId !== undefined ? { rowId: item.rowId } : {}),
        ...(typeof item.rawRowId === "number" && Number.isInteger(item.rawRowId) && item.rawRowId > 0
          ? { rawRowId: item.rawRowId }
          : {}),
        ...(item.column ? { column: item.column } : {}),
        ...(item.before !== undefined ? { before: item.before } : {}),
        ...(item.after !== undefined ? { after: item.after } : {}),
        ...(item.reason ? { reason: item.reason } : {}),
        ...(item.rowCells ? { rowCells: item.rowCells } : {}),
      }));
    }

    const chain = new PrivacyChain(options.nerBackend ?? ownedNerRuntime);
    if (session.profile) {
      for (const col of session.profile.columns) {
        if (!sensitiveCols.has(col.name)) continue;
        for (const tv of col.topValues.slice(0, 12)) {
          if (tv.value) await chain.seed(tv.value, col.name);
        }
      }
      for (const row of session.profile.sampleRows.slice(0, 12)) {
        for (const colName of sensitiveCols) {
          const val = row[colName];
          if (val !== null && val !== undefined && String(val).trim()) {
            await chain.seed(String(val), colName);
          }
        }
      }
    }

    const allowedExposeCols = new Set<string>(
      rulesList
        .filter(
          (r): r is Extract<ClinicRule, { type: "column_privacy_policy" }> =>
            r.enabled &&
            r.type === "column_privacy_policy" &&
            r.decision === "allow_expose" &&
            r.stage === "enforced" &&
            !session.latestExcludedColumns.includes(r.column),
        )
        .map((r) => r.column),
    );
    const freeTextCols = session.profile
      ? new Set<string>(
          session.profile.columns
            .map((col) => col.name)
            .filter(
              (n) =>
                !sensitiveCols.has(n) &&
                !allowedExposeCols.has(n) &&
                (freeTextColumn.test(n) ||
                  detectAutoFreeTextColumns(session.profile!, {
                    allowedExposedColumns: allowedExposeCols,
                  }).has(n)),
            ),
        )
      : new Set<string>();
    const profileColSet = new Set<string>(session.profile?.columns.map((c) => c.name) ?? []);
    const scrubVal = (val: unknown, colName: string): Promise<unknown> =>
      scrubStructuredCellValue(val, colName, {
        sensitiveCols,
        allowedExposeCols,
        freeTextCols,
        profileColSet,
        chain,
      });

    const pkColName = session.profile?.primaryKey ?? "";
    const preRedacted: StudioTrialDiffItem[] = [];
    for (const item of rawDiffs) {
      const colName = typeof item.column === "string" ? item.column : "";
      const isSensCol = Boolean(colName && sensitiveCols.has(colName));
      let safeRowId = item.rowId;
      if (safeRowId !== undefined && item.isInternalRowId !== true) {
        if (pkSensitive) {
          safeRowId = "[REDACTED]";
        } else {
          const scrubbedPk = await scrubVal(safeRowId, pkColName);
          safeRowId =
            typeof scrubbedPk === "number" || typeof scrubbedPk === "string"
              ? scrubbedPk
              : String(scrubbedPk);
        }
      }
      const safeBefore = isSensCol ? "[REDACTED]" : await scrubVal(item.before, colName);
      const safeAfter = isSensCol ? "[REDACTED]" : await scrubVal(item.after, colName);
      const safeReason =
        typeof item.reason === "string" && item.reason.trim()
          ? String(await scrubVal(item.reason, ""))
          : undefined;
      let safeRowCells: Record<string, unknown> | undefined;
      if (item.rowCells && typeof item.rowCells === "object") {
        const scrubbedCells: Record<string, unknown> = {};
        for (const [cellCol, cellVal] of Object.entries(item.rowCells)) {
          if (!cellCol || sensitiveCols.has(cellCol)) continue;
          if (pkSensitive && pkColName && cellCol === pkColName) continue;
          scrubbedCells[cellCol] = await scrubVal(cellVal, cellCol);
        }
        if (Object.keys(scrubbedCells).length > 0) {
          safeRowCells = scrubbedCells;
        }
      }
      preRedacted.push({
        ...(safeRowId !== undefined ? { rowId: safeRowId } : {}),
        ...(typeof item.rawRowId === "number" && Number.isInteger(item.rawRowId) && item.rawRowId > 0
          ? { rawRowId: item.rawRowId }
          : {}),
        ...(colName ? { column: colName } : {}),
        ...(item.before !== undefined ? { before: safeBefore } : {}),
        ...(item.after !== undefined ? { after: safeAfter } : {}),
        ...(safeReason ? { reason: safeReason } : {}),
        ...(safeRowCells ? { rowCells: safeRowCells } : {}),
      });
    }

    const finalRedacted = await redactReplayData(
      { trialDiffs: preRedacted },
      { pseudonymKey: summaryPseudonymKey, nerBackend: options.nerBackend ?? ownedNerRuntime },
    );
    const result = finalRedacted.data.trialDiffs;
    session.trialDiffsCache.set(cacheKey, result);
    return result;
  };

  const extractNormalComparisonRows = async (
    session: ActiveSession,
    c: Case,
    finding: VerifiedFinding | undefined,
    detail: StudioCaseView,
    sensitiveCols: Set<string>,
    limit = 4,
  ): Promise<Record<string, unknown>[] | undefined> => {
    if (!session.ws || !session.profile || session.profile.rowCount <= 0) return undefined;
    if ((detail.recommendedOps ?? []).some((op) => op.op === "DropRedundantColumns")) return undefined;
    const totalRows = session.profile.rowCount;
    const affectedCount = typeof detail.affectedCount === "number" ? detail.affectedCount : 0;
    if (affectedCount >= totalRows) return undefined;

    const pkName = session.profile.primaryKey;
    const hitKeys = new Set<string>();
    const addKey = (val: unknown): void => {
      if (val !== null && val !== undefined && String(val).trim() !== "") {
        hitKeys.add(String(val));
      }
    };
    for (const row of detail.conflictSamples ?? []) {
      addKey(row._row_id);
      if (pkName && pkName !== "_row_id") addKey(row[pkName]);
    }

    const primaryCol = detail.columns[0] ?? resolveColumnHintForCase(session, c) ?? "";
    const { ops: effectiveOps } = resolveEffectiveOpsForCase(c, finding, primaryCol, false);
    const fallbackSelector = effectiveOps.find(
      (op): op is Extract<RepairOp, { selector: Selector }> => "selector" in op && Boolean(op.selector),
    )?.selector;
    const selector = finding?.selector ?? fallbackSelector;
    if (selector) {
      if (selector.type === "ids") {
        for (const id of selector.rowIds) addKey(id);
      } else if (selector.type === "sql") {
        try {
          const matchedIds = await session.ws.queryIds(selector.query);
          for (const id of matchedIds) addKey(id);
        } catch {
          // Ignore selector lookup error and fall back to conflictSamples exclusions
        }
      }
    }
    if (hitKeys.size === 0 && !selector) return undefined;

    const nonSensFocusCols = detail.columns.filter(
      (col) => Boolean(col) && col !== "_row_id" && !sensitiveCols.has(col),
    );
    const sentinelLower = new Set(DEFAULT_SENTINEL_TOKENS.map((t) => String(t).trim().toLowerCase()));
    const isPopulatedValue = (v: unknown): boolean => {
      if (v === null || v === undefined) return false;
      const text = String(v).trim();
      return text.length > 0 && !sentinelLower.has(text.toLowerCase());
    };
    const isHitRow = (row: Record<string, unknown>): boolean => {
      if (row._row_id !== undefined && row._row_id !== null && hitKeys.has(String(row._row_id))) {
        return true;
      }
      if (pkName && pkName !== "_row_id" && row[pkName] !== undefined && row[pkName] !== null) {
        return hitKeys.has(String(row[pkName]));
      }
      return false;
    };

    const preferred: Record<string, unknown>[] = [];
    const fallback: Record<string, unknown>[] = [];
    const seenRowIds = new Set<string>();
    const offsets = totalRows > 60 ? [0, Math.floor(totalRows / 2)] : [0];

    for (const offset of offsets) {
      if (preferred.length >= limit) break;
      try {
        const res = await session.ws.query(
          `SELECT * FROM dataset ORDER BY _row_id ASC LIMIT 60 OFFSET ${offset}`,
          60,
        );
        for (const rawRow of res.rows as Array<Record<string, unknown>>) {
          if (isHitRow(rawRow)) continue;
          const rowKey = rawRow._row_id !== undefined && rawRow._row_id !== null ? String(rawRow._row_id) : "";
          if (rowKey && seenRowIds.has(rowKey)) continue;
          if (rowKey) seenRowIds.add(rowKey);
          const allFocusPopulated =
            nonSensFocusCols.length === 0 || nonSensFocusCols.every((col) => isPopulatedValue(rawRow[col]));
          if (allFocusPopulated) {
            preferred.push(rawRow);
            if (preferred.length >= limit) break;
          } else if (fallback.length < limit) {
            fallback.push(rawRow);
          }
        }
      } catch {
        break;
      }
    }

    const combined = [...preferred, ...fallback].slice(0, limit);
    return combined.length > 0 ? combined : undefined;
  };

  /**
   * Column-aware, PK-aware, and free-text PII redaction for `BacktestReport` BEFORE caching in
   * `session.backtestCache` or returning via `/api/rules/:id/backtest`, `/api/rules`, `/api/state`.
   */
  const redactBacktestReport = async (
    session: ActiveSession,
    report: BacktestReport,
  ): Promise<BacktestReport> => {
    const sensitiveCols = session.profile
      ? resolveChartSensitiveColumns({
          profile: session.profile,
          excludedColumns: session.latestExcludedColumns,
          extraSensitiveColumns: session.extraSensitiveColumns,
          rules: session.ruleStore.read().rules,
          includeCanary: session.includeCanary,
        })
      : new Set<string>([...session.latestExcludedColumns, ...(session.extraSensitiveColumns ?? [])]);
    const pkCol = session.profile?.primaryKey ?? "";
    const pkSensitive = Boolean(pkCol && sensitiveCols.has(pkCol));
    const nerBackend = options.nerBackend ?? ownedNerRuntime;
    const chain = new PrivacyChain(nerBackend);
    if (session.profile) {
      for (const col of session.profile.columns) {
        if (!sensitiveCols.has(col.name)) continue;
        for (const tv of col.topValues.slice(0, 12)) {
          if (tv.value) await chain.seed(tv.value, col.name);
        }
      }
      for (const row of session.profile.sampleRows.slice(0, 12)) {
        for (const colName of sensitiveCols) {
          const val = row[colName];
          if (val !== null && val !== undefined && String(val).trim()) {
            await chain.seed(String(val), colName);
          }
        }
      }
    }

    const backtestRules = session.ruleStore.read().rules;
    const backtestAllowedExposeCols = new Set<string>(
      backtestRules
        .filter(
          (r): r is Extract<ClinicRule, { type: "column_privacy_policy" }> =>
            r.enabled &&
            r.type === "column_privacy_policy" &&
            r.decision === "allow_expose" &&
            r.stage === "enforced" &&
            !session.latestExcludedColumns.includes(r.column),
        )
        .map((r) => r.column),
    );
    const backtestFreeTextCols = session.profile
      ? new Set<string>(
          session.profile.columns
            .map((col) => col.name)
            .filter(
              (n) =>
                !sensitiveCols.has(n) &&
                !backtestAllowedExposeCols.has(n) &&
                (freeTextColumn.test(n) ||
                  detectAutoFreeTextColumns(session.profile!, {
                    allowedExposedColumns: backtestAllowedExposeCols,
                  }).has(n)),
            ),
        )
      : new Set<string>();
    const backtestProfileColSet = new Set<string>(session.profile?.columns.map((c) => c.name) ?? []);
    const scrubBacktestVal = (val: unknown, colName: string): Promise<unknown> =>
      scrubStructuredCellValue(val, colName, {
        sensitiveCols,
        allowedExposeCols: backtestAllowedExposeCols,
        freeTextCols: backtestFreeTextCols,
        profileColSet: backtestProfileColSet,
        chain,
      });

    const preSampleDiffs = await Promise.all(
      report.currentTableImpact.sampleDiffs.map(async (item) => {
        const colName = typeof item.column === "string" ? item.column : "";
        let safeRowId = item.rowId;
        if (safeRowId !== undefined) {
          if (pkSensitive) {
            safeRowId = "[REDACTED]";
          } else {
            const scrubbedPk = await scrubBacktestVal(safeRowId, pkCol);
            safeRowId =
              typeof scrubbedPk === "number" || typeof scrubbedPk === "string"
                ? scrubbedPk
                : String(scrubbedPk);
          }
        }
        const safeBefore =
          item.beforeValue !== undefined ? await scrubBacktestVal(item.beforeValue, colName) : undefined;
        const safeDetail = String(await scrubBacktestVal(item.detail, ""));
        return {
          ...item,
          ...(safeRowId !== undefined ? { rowId: safeRowId } : {}),
          ...(item.beforeValue !== undefined ? { beforeValue: safeBefore } : {}),
          detail: safeDetail,
        };
      }),
    );

    const preContradictions = await Promise.all(
      report.goldenRegression.contradictionDetails.map(async (item) => ({
        ...item,
        previousRationale:
          item.previousRationale !== null
            ? String(await scrubBacktestVal(item.previousRationale, ""))
            : null,
        reason: String(await scrubBacktestVal(item.reason, "")),
      })),
    );

    const finalRedacted = await redactReplayData(
      {
        sampleDiffs: preSampleDiffs,
        contradictionDetails: preContradictions,
      },
      { pseudonymKey: summaryPseudonymKey, nerBackend },
    );

    return {
      ...report,
      currentTableImpact: {
        ...report.currentTableImpact,
        sampleDiffs: finalRedacted.data.sampleDiffs,
      },
      goldenRegression: {
        ...report.goldenRegression,
        contradictionDetails: finalRedacted.data.contradictionDetails,
      },
    };
  };

  /** Build redacted summary for `/api/state` and `/api/cases` (raw `evidence` and `conflictSamples` excluded). */
  const enrichCaseSummary = async (session: ActiveSession, c: Case): Promise<StudioCaseSummary> => {
    const detail = enrichCaseDetail(session, c);
    const {
      evidence: rawEvidence,
      conflictSamples: _rawSamples,
      uiHints: rawUiHints,
      ...rest
    } = detail;

    const safeColumnProfile = rest.columnProfile
      ? await maskColumnProfile(session, rest.columnProfile)
      : undefined;
    const safeTrialDiffs = await deriveRedactedTrialDiffs(session, c, detail);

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
      canApprove: rest.canApprove,
      canQuarantine: rest.canQuarantine,
      title: safeFields.data.title,
      ...(rest.affectedCount !== undefined ? { affectedCount: rest.affectedCount } : {}),
      columns: rest.columns,
      ...(rest.evidenceTier ? { evidenceTier: rest.evidenceTier } : {}),
      ...(rest.issueKind ? { issueKind: rest.issueKind } : {}),
      ...(rest.severity ? { severity: rest.severity } : {}),
      evidenceCount: Array.isArray(rawEvidence) ? rawEvidence.length : 0,
      ...(safeColumnProfile ? { columnProfile: safeColumnProfile } : {}),
      trialDiffs: safeTrialDiffs,
      ...(rest.runbookExcerpts ? { runbookExcerpts: rest.runbookExcerpts } : {}),
    };
  };

  const currentManifestSig = (session: ActiveSession): string =>
    `${JSON.stringify(session.caseStore.read())}|${session.ruleStore.read().rules_sha256}|${session.includeCanary ? "1" : "0"}`;

  const isGateCompiledForCurrentManifest = (session: ActiveSession): boolean =>
    Boolean(
      session.outDir &&
        fs.existsSync(path.join(session.outDir, "verified_gate.duckdb")) &&
        session.lastCompiledManifestSig !== null &&
        session.lastCompiledManifestSig === currentManifestSig(session),
    );

  const invalidateDeliveryPack = (session: ActiveSession): void => {
    session.lastDeliveryPackManifestSig = null;
    session.conservationPreviewCache = null;
    session.columnMatrixCache = undefined;
    session.tablePreviewCache = undefined;
    if (!session.outDir) return;
    const deliveryDir = path.join(session.outDir, "delivery-pack");
    try {
      const check = assertNoSymlinkPathInside(session.outDir, deliveryDir);
      if (check.exists && !check.isFile) {
        for (const entry of fs.readdirSync(deliveryDir)) {
          try {
            fs.rmSync(path.join(deliveryDir, entry), { recursive: true, force: true });
          } catch {
            // Ignore individual cleanup errors
          }
        }
      }
    } catch {
      // Ignore symlink or IO errors during best-effort delivery-pack invalidation
    }
  };

  const reconcileAndPersistSessionCases = async (session: ActiveSession): Promise<boolean> => {
    if (!session.ws || !session.profile) return false;
    const currentCases = session.caseStore.read();
    const rules = session.ruleStore.getActiveRules({ includeCanary: session.includeCanary });
    const probes = await runDeterministicProbes(session.ws, {
      plugin: session.plugin,
      rules,
      includeCanary: session.includeCanary,
    });
    const probeIds = new Set(probes.findings.map((f) => f.id));
    const findings = [
      ...probes.findings,
      ...[...session.findingsById.values()].filter(
        (f) => !isDeterministicProbeFinding(f) && !probeIds.has(f.id),
      ),
    ];
    const baseline = buildGateCaseFiles(session.profile, findings, { rules });
    const { newCases, reconciledStudioCases } = reconcileStudioCases(currentCases, baseline, {
      activeRules: rules,
    });
    const changed =
      newCases.length > 0 || JSON.stringify(reconciledStudioCases) !== JSON.stringify(currentCases);
    if (!changed) return false;
    writeManifest(session.manifestPath, reconciledStudioCases);
    session.findingsById.clear();
    for (const f of findings) session.findingsById.set(f.id, f);
    session.trialDiffsCache.clear();
    invalidateDeliveryPack(session);
    const refreshedHealth = buildLiveHealthSummary(session, reconciledStudioCases);
    if (refreshedHealth) {
      session.latestHealthIndex = refreshedHealth;
    }
    return true;
  };

  const readLiveMeteringSummary = (session: ActiveSession): Record<string, number> => {
    const out: Record<string, number> = { ...session.meteringSummary };
    if (!session.outDir) return out;
    const meteringPath = path.join(session.outDir, "gate_metering.sqlite");
    try {
      const check = assertNoSymlinkPathInside(session.outDir, meteringPath);
      if (!check.exists || !check.isFile) return out;
      const ledger = new GateMeteringLedger(meteringPath);
      try {
        const s = ledger.getSummary(10);
        if (s.totalCalls > 0) {
          out.total_calls = s.totalCalls;
          out.ok_calls = s.okCalls;
          out.rejected_calls = s.rejectedCalls;
          out.rows_scanned = s.totalRowsScanned;
          out.rows_returned = s.totalRowsReturned;
          out.estimated_tokens = s.totalEstimatedTokens;
          out.estimated_raw_tokens_saved = s.totalEstimatedRawTokensSaved;
        }
      } finally {
        ledger.close();
      }
    } catch {
      // Keep cached session meteringSummary if ledger is unreadable
    }
    return out;
  };

  const enrichCasesForReplay = async (
    session: ActiveSession,
    rawCases: readonly Case[],
    nerBackend?: LocalNerBackend,
  ): Promise<Case[]> => {
    const rules = session.ruleStore.read().rules;
    const sensitiveColsSet = session.profile
      ? resolveChartSensitiveColumns({
          profile: session.profile,
          excludedColumns: session.latestExcludedColumns,
          extraSensitiveColumns: session.extraSensitiveColumns,
          rules,
          includeCanary: session.includeCanary,
        })
      : new Set<string>([...session.latestExcludedColumns, ...(session.extraSensitiveColumns ?? [])]);
    const allowedExposeSet = new Set<string>(
      rules
        .filter(
          (r): r is Extract<ClinicRule, { type: "column_privacy_policy" }> =>
            r.enabled &&
            r.type === "column_privacy_policy" &&
            r.decision === "allow_expose" &&
            r.stage === "enforced" &&
            !session.latestExcludedColumns.includes(r.column),
        )
        .map((r) => r.column),
    );
    const freeColsSet = session.profile
      ? new Set<string>(
          session.profile.columns
            .map((col) => col.name)
            .filter(
              (n) =>
                !sensitiveColsSet.has(n) &&
                !allowedExposeSet.has(n) &&
                (freeTextColumn.test(n) ||
                  detectAutoFreeTextColumns(session.profile!, { allowedExposedColumns: allowedExposeSet }).has(n)),
            ),
        )
      : new Set<string>();
    const chain = new PrivacyChain(nerBackend);
    if (session.profile) {
      for (const col of session.profile.columns) {
        if (!sensitiveColsSet.has(col.name)) continue;
        for (const tv of col.topValues.slice(0, 12)) {
          if (tv.value) await chain.seed(tv.value, col.name);
        }
      }
    }

    const out: Case[] = [];
    for (const c of rawCases) {
      if (Array.isArray(c.evidence) && c.evidence.length > 0) {
        out.push(c);
        continue;
      }
      const finding = c.findingId ? session.findingsById.get(c.findingId) : undefined;
      const detail = enrichCaseDetail(session, c);
      const safeDiffs = await deriveRedactedTrialDiffs(session, c, detail);
      let derived: Array<Record<string, unknown>> = [];
      if (safeDiffs.length > 0) {
        derived = safeDiffs.slice(0, 5).map((d) => ({
          ...(d.rowId !== undefined ? { rowId: d.rowId } : {}),
          column: d.column,
          before: d.before ?? null,
          after: d.after ?? null,
          ...(d.reason ? { reason: d.reason } : {}),
        }));
      } else {
        const rawSamples = finding?.sampleRows?.length
          ? finding.sampleRows.slice(0, 4)
          : Array.isArray(c.uiHints?.conflictSamples)
            ? (c.uiHints.conflictSamples as Record<string, unknown>[]).slice(0, 4)
            : [];
        for (const row of rawSamples) {
          const item: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(row)) {
            if (v === undefined) continue;
            if (k !== "_row_id" && sensitiveColsSet.has(k)) {
              item[k] = "[REDACTED]";
            } else if (k === "_row_id" || allowedExposeSet.has(k) || (isNonPiiColumn(k) && !sensitiveColsSet.has(k))) {
              item[k] = v;
            } else if (typeof v === "string") {
              item[k] = await scrubTextWithPrivacyChain(
                scrubInlinePii(v, k),
                chain,
                summaryPseudonymKey,
                k,
                freeColsSet.has(k),
              );
            } else {
              item[k] = v;
            }
          }
          derived.push(item);
        }
      }
      if (derived.length === 0) {
        derived = [
          {
            findingId: c.findingId ?? c.caseId,
            title: detail.title,
            columns: detail.columns,
            affectedCount: detail.affectedCount ?? 0,
          },
        ];
      }
      out.push({ ...c, evidence: derived });
    }
    return out;
  };

  const computeConservation = (session: ActiveSession, cases: readonly Case[]): Replay["conservation"] => {
    if (session.getConservation) return session.getConservation(cases);
    if (session.latestConservation && isGateCompiledForCurrentManifest(session)) {
      return { ...session.latestConservation };
    }
    if (session.initialConservation) return { ...session.initialConservation };
    if (session.ws && session.profile) {
      const rulesFile = session.ruleStore.read();
      const sig = `${JSON.stringify(cases)}|${rulesFile.rules_sha256}|${session.includeCanary ? "1" : "0"}`;
      if (session.conservationPreviewCache?.sig === sig) {
        return { ...session.conservationPreviewCache.value };
      }
      try {
        const activeRules = session.ruleStore.getActiveRules({ includeCanary: session.includeCanary });
        const projected = projectStudioCasesToGateForHealth(
          session.profile,
          [...session.findingsById.values()],
          cases,
          activeRules,
        );
        const approvedOps = collectApprovedRepairOps(projected);
        const dryRun = previewRepairOpsWithSavepoint(session.ws.sqlitePath, session.profile, approvedOps);
        if (dryRun.ok) {
          const computed: Replay["conservation"] = {
            raw: dryRun.rawRowCount,
            clean: dryRun.cleanRowCount,
            quarantined: dryRun.quarantinedRowCount,
            deduplicated: dryRun.deduplicatedRowIds.length,
          };
          session.conservationPreviewCache = { sig, value: computed };
          return { ...computed };
        }
      } catch {
        // Fall through to heuristic fallback if SAVEPOINT preview fails
      }
    }
    if (session.latestConservation) return { ...session.latestConservation };
    const raw = session.profile?.rowCount ?? 0;
    let quarantined = 0;
    let deduplicated = 0;
    for (const c of cases) {
      const finding = c.findingId ? session.findingsById.get(c.findingId) : undefined;
      const count =
        typeof c.uiHints?.affectedCount === "number"
          ? c.uiHints.affectedCount
          : (finding?.affectedCount ?? 0);
      if (c.status === "QUARANTINED") quarantined += count;
      if (
        (c.status === "AUTO_APPROVED" || c.status === "APPROVED" || c.status === "COMPILED") &&
        c.findingId === "nonai-exact-dup-rows"
      ) {
        const excessMatch =
          finding?.title?.match(/多余\s*(\d+)\s*行/) ??
          String(c.uiHints?.title ?? "").match(/多余\s*(\d+)\s*行/);
        const excessRows = excessMatch ? Number.parseInt(excessMatch[1], 10) : count;
        deduplicated += Number.isFinite(excessRows) && excessRows >= 0 ? excessRows : count;
      }
    }
    const boundedQuar = Math.min(raw, quarantined);
    const boundedDedup = Math.min(Math.max(0, raw - boundedQuar), deduplicated);
    const clean = Math.max(0, raw - boundedQuar - boundedDedup);
    return { raw, clean, quarantined: boundedQuar, deduplicated: boundedDedup };
  };

  /**
   * Build an isolated per-run `DataClinicEngine` bound to a single session and persisted to that
   * run's own `engine_audit.jsonl` (never leaking entries across runs).
   */
  const createRunEngine = (params: {
    getSession: () => ActiveSession;
    auditPath?: string;
    initialStage?: StagedInitialCompile;
  }): DataClinicEngine => {
    if (params.auditPath) {
      fs.mkdirSync(path.dirname(params.auditPath), { recursive: true });
    }
    let pendingStage: StagedInitialCompile | undefined = params.initialStage;

    return new DataClinicEngine({
      authority,
      auditPath: params.auditPath,
      handlers: {
        compile: async (cmd) => {
          if (cmd.type !== "compile") throw new ContractError("SCHEMA_INVALID", "Expected compile");

          if (pendingStage) {
            const staged = pendingStage;
            pendingStage = undefined;
            let tempDir: string | undefined;
            try {
              fs.mkdirSync(staged.outDir, { recursive: true });
              tempDir = fs.mkdtempSync(path.join(staged.outDir, ".compile-"));
              const result = await compileVerifiedDuckDbGate({
                sqlitePath: staged.ws.sqlitePath,
                profile: staged.profile,
                healthIndex: staged.healthIndex,
                cases: staged.cases,
                privacyMode: staged.privacyMode,
                duckdbPath: path.join(tempDir, "verified_gate.duckdb"),
                findings: staged.findings,
                policyOverlays: staged.policyOverlays,
                rulesSha256: computeRulesetSha256(staged.rules),
                outboundPayloadHash: staged.outboundPayloadHash,
                extraSensitiveColumns: staged.extraSensitiveColumns,
                nerBackend: options.nerBackend ?? ownedNerRuntime,
              });
              const finalDuckdbPath = path.join(staged.outDir, "verified_gate.duckdb");
              const mcpConfigPath = path.join(staged.outDir, "mcp_config.snippet.json");
              const readyMcpSnippet = buildReadyMcpConfigSnippet({
                sourceFile: staged.sourceDisplayName,
                duckdbPath: finalDuckdbPath,
                repoRoot,
              });
              fs.writeFileSync(
                path.join(tempDir, "mcp_config.snippet.json"),
                JSON.stringify(readyMcpSnippet, null, 2),
                "utf8",
              );
              const summary = {
                meta: result.meta,
                healthIndex: staged.healthIndex,
                sheetName: staged.sheetName,
                availableSheets: staged.availableSheets,
                extraSensitiveColumns: staged.extraSensitiveColumns ?? [],
                rulesPath: staged.rulesPath,
                includeCanary: staged.includeCanary,
                cleanViewDdl: result.cleanViewDdl,
                duckdbPath: finalDuckdbPath,
                mcpConfigPath,
              };
              fs.writeFileSync(path.join(tempDir, "gate_summary.json"), JSON.stringify(summary, null, 2));
              for (const name of [
                "verified_gate.duckdb",
                "gate_receipt.json",
                "clinic.semantic.yaml",
                "gate_summary.json",
                "mcp_config.snippet.json",
              ]) {
                const file = path.join(tempDir, name);
                if (fs.existsSync(file)) fs.renameSync(file, path.join(staged.outDir, name));
                else if (name === "clinic.semantic.yaml") fs.rmSync(path.join(staged.outDir, name), { force: true });
              }
              const conservation = {
                raw: result.meta.raw_row_count,
                clean: result.meta.clean_row_count,
                quarantined: result.meta.quarantined_conflict_rows,
                deduplicated: result.deduplicatedRows,
              };
              return { ...result, conservation };
            } finally {
              if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
            }
          }

          const session = params.getSession();
          // Fail closed with SOURCE_HASH_DRIFT if source file is missing even when ws was not loaded
          if (session.sourcePath) {
            computeActualSourceSha256(session);
          }
          if (!session.ws || !session.profile || !session.outDir || !session.sourcePath) {
            throw new ContractError("SCHEMA_INVALID", "Compilation requires a source workspace and output directory");
          }
          let tempDir: string | undefined;
          try {
            const currentCases = session.caseStore.read();
            const actualHash = computeActualSourceSha256(session);
            const pinnedHash = session.sourceSha256 ?? session.profile.sourceHash;
            if (
              cmd.sourcePath !== session.sourcePath ||
              cmd.sourceSha256 !== pinnedHash ||
              cmd.caseVersion !== caseVersion({ sourceSha256: pinnedHash })
            ) {
              throw new ContractError("SOURCE_HASH_DRIFT", "Compile binding is stale");
            }
            if (
              actualHash !== pinnedHash ||
              actualHash !== session.profile.sourceHash ||
              currentCases.some((c) => c.sourceSha256 !== actualHash)
            ) {
              throw new ContractError("SOURCE_HASH_DRIFT", "Source changed; rescan required");
            }
            const preUnready = currentCases
              .filter((c) => NON_OVERRIDABLE_UNREADY_STATUSES.has(c.status))
              .map((c) => c.caseId);
            if (preUnready.length > 0) {
              throw new ContractError(
                "ILLEGAL_TRANSITION",
                `Cases in DETECTED/TRIALED status are not ready for compilation and cannot be overridden with allowPending: ${preUnready.join(", ")}`,
                { caseIds: preUnready },
              );
            }
            const ruleFile = session.ruleStore.read();
            const rules = session.ruleStore.getActiveRules({ includeCanary: session.includeCanary });
            const probes = await runDeterministicProbes(session.ws, {
              plugin: session.plugin,
              rules,
              includeCanary: session.includeCanary,
            });
            const probeIds = new Set(probes.findings.map((f) => f.id));
            const findings = [
              ...probes.findings,
              ...[...session.findingsById.values()].filter(
                (f) => !isDeterministicProbeFinding(f) && !probeIds.has(f.id),
              ),
            ];
            const baseline = buildGateCaseFiles(session.profile, findings, { rules });
            const { cases, newCases, reconciledStudioCases } = reconcileStudioCases(
              currentCases,
              baseline,
              { activeRules: rules },
            );
            const postUnready = reconciledStudioCases
              .filter((c) => NON_OVERRIDABLE_UNREADY_STATUSES.has(c.status))
              .map((c) => c.caseId);
            if (postUnready.length > 0) {
              throw new ContractError(
                "ILLEGAL_TRANSITION",
                `Cases in DETECTED/TRIALED status are not ready for compilation and cannot be overridden with allowPending: ${postUnready.join(", ")}`,
                { caseIds: postUnready },
              );
            }
            const pendingFromStudio = reconciledStudioCases.filter((c) =>
              OVERRIDABLE_PENDING_STATUSES.has(c.status),
            );
            const pendingFindingIds = new Set(
              pendingFromStudio.map((c) => c.findingId).filter((id): id is string => Boolean(id)),
            );
            const extraPendingFromGate = cases
              .filter((gc) => gc.status === "pending_review" && !pendingFindingIds.has(gc.findingId))
              .map((gc) => gc.caseId);
            const pendingCaseIds = dedupeNonEmpty([
              ...pendingFromStudio.map((c) => c.caseId),
              ...extraPendingFromGate,
            ]);
            if (pendingCaseIds.length > 0 && cmd.allowPending !== true) {
              if (
                newCases.length > 0 ||
                JSON.stringify(reconciledStudioCases) !== JSON.stringify(currentCases)
              ) {
                writeManifest(session.manifestPath, reconciledStudioCases);
                session.findingsById.clear();
                for (const finding of findings) session.findingsById.set(finding.id, finding);
                session.trialDiffsCache.clear();
                invalidateDeliveryPack(session);
                const refreshedHealth = buildLiveHealthSummary(session, reconciledStudioCases);
                if (refreshedHealth) {
                  session.latestHealthIndex = refreshedHealth;
                }
                broadcast("case_updated", { reason: "compile_reconcile" });
              }
              throw new ContractError(
                "ILLEGAL_TRANSITION",
                `尚有 ${pendingCaseIds.length} 项待审案卷未裁决，默认阻止编译（请先完成裁决或显式传入 allowPending: true）`,
                {
                  pendingCasesBlock: true,
                  pendingCount: pendingCaseIds.length,
                  pendingCaseIds,
                },
              );
            }
            const readinessCases: Case[] = reconciledStudioCases.map((c) =>
              c.status === "REJECTED"
                ? { ...c, status: "ARCHIVED" }
                : c.status === "COMPILED"
                  ? { ...c, status: "APPROVED" }
                  : c,
            );
            assertCompileReadiness(readinessCases, {
              allowPending: cmd.allowPending === true,
              actualSourceSha256: actualHash,
            });
            const healthIndex = computePostGovernanceHealthIndex(session.profile, findings, cases);
            fs.mkdirSync(session.outDir, { recursive: true });
            tempDir = fs.mkdtempSync(path.join(session.outDir, ".compile-"));
            const oldSemantic = path.join(session.outDir, "clinic.semantic.yaml");
            if (fs.existsSync(oldSemantic)) fs.copyFileSync(oldSemantic, path.join(tempDir, "clinic.semantic.yaml"));
            const outboundPayloadHash = session.outboundPayloadHash
              ? readOutboundPayloadHash(
                  path.join(session.outDir, "outbound_payload.json"),
                  actualHash,
                  session.outboundPayloadHash,
                )
              : undefined;
            const result = await compileVerifiedDuckDbGate({
              sqlitePath: session.ws.sqlitePath,
              profile: session.profile,
              healthIndex,
              cases,
              privacyMode: session.privacyMode,
              duckdbPath: path.join(tempDir, "verified_gate.duckdb"),
              findings,
              policyOverlays: probes.policyOverlays,
              rulesSha256: computeRulesetSha256(rules),
              outboundPayloadHash,
              extraSensitiveColumns: session.extraSensitiveColumns,
              nerBackend: options.nerBackend ?? ownedNerRuntime,
            });
            if (
              computeActualSourceSha256(session) !== actualHash ||
              JSON.stringify(session.caseStore.read()) !== JSON.stringify(currentCases) ||
              session.ruleStore.read().rules_sha256 !== ruleFile.rules_sha256
            ) {
              throw new ContractError("SOURCE_HASH_DRIFT", "Source, cases or rules changed during compilation; retry");
            }
            const finalDuckdbPath = path.join(session.outDir, "verified_gate.duckdb");
            const mcpConfigPath = path.join(session.outDir, "mcp_config.snippet.json");
            const readyMcpSnippet = buildReadyMcpConfigSnippet({
              sourceFile: session.sourceDisplayName,
              duckdbPath: finalDuckdbPath,
              repoRoot,
            });
            fs.writeFileSync(
              path.join(tempDir, "mcp_config.snippet.json"),
              JSON.stringify(readyMcpSnippet, null, 2),
              "utf8",
            );
            const summary = {
              meta: result.meta,
              healthIndex,
              sheetName: session.sheetName,
              availableSheets: [...session.availableSheets],
              extraSensitiveColumns: session.extraSensitiveColumns ?? [],
              rulesPath: session.ruleStore.rulesPath,
              includeCanary: session.includeCanary,
              cleanViewDdl: result.cleanViewDdl,
              duckdbPath: finalDuckdbPath,
              mcpConfigPath,
            };
            fs.writeFileSync(path.join(tempDir, "gate_summary.json"), JSON.stringify(summary, null, 2));
            if (
              newCases.length > 0 ||
              JSON.stringify(reconciledStudioCases) !== JSON.stringify(currentCases)
            ) {
              writeManifest(session.manifestPath, reconciledStudioCases);
            }
            for (const name of [
              "verified_gate.duckdb",
              "gate_receipt.json",
              "clinic.semantic.yaml",
              "gate_summary.json",
              "mcp_config.snippet.json",
            ]) {
              const file = path.join(tempDir, name);
              if (fs.existsSync(file)) fs.renameSync(file, path.join(session.outDir, name));
              else if (name === "clinic.semantic.yaml") fs.rmSync(path.join(session.outDir, name), { force: true });
            }
            session.latestConservation = {
              raw: result.meta.raw_row_count,
              clean: result.meta.clean_row_count,
              quarantined: result.meta.quarantined_conflict_rows,
              deduplicated: result.deduplicatedRows,
            };
            session.findingsById.clear();
            for (const finding of findings) session.findingsById.set(finding.id, finding);
            session.trialDiffsCache.clear();
            invalidateDeliveryPack(session);
            session.latestExcludedColumns = [...result.meta.excluded_sensitive_columns];
            session.latestHealthIndex = formatUpgradedHealthSummary(healthIndex);
            session.lastCompiledOpsByCaseId = new Map(cases.map((gc) => [gc.caseId, JSON.stringify(gc.approvedOps)]));
            session.lastCompiledOpsByFindingId = new Map(
              cases.map((gc) => [gc.findingId, JSON.stringify(gc.approvedOps)]),
            );
            return {
              ...result,
              conservation: session.latestConservation,
              healthIndex: session.latestHealthIndex,
            };
          } finally {
            if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
          }
        },

        get_case_evidence: (cmd) => {
          if (cmd.type !== "get_case_evidence") throw new ContractError("SCHEMA_INVALID", "Expected get_case_evidence");
          const session = params.getSession();
          const ev = session.caseStore.getCaseEvidence(cmd.caseId);
          return {
            case: ev.case,
            caseVersion: ev.caseVersion,
            evidence: normalizeEvidenceRecords(ev.evidence),
          };
        },

        decide: (cmd) => {
          if (cmd.type !== "decide") throw new ContractError("SCHEMA_INVALID", "Expected decide");
          const session = params.getSession();
          const actualSourceSha256 = computeActualSourceSha256(session, cmd.sourceSha256);
          const current = session.caseStore.read().find((item) => item.caseId === cmd.caseId);
          if (!current && actualSourceSha256 !== cmd.sourceSha256) {
            throw new ContractError(
              "SOURCE_HASH_DRIFT",
              "Submitted sourceSha256 does not match active Studio session; reload and retry",
            );
          }
          const privacyReview = Boolean(current?.uiHints?.privacyReview);
          if (current && cmd.to === "QUARANTINED" && !privacyReview) {
            const choices = current.uiHints?.options;
            const affected = current.uiHints?.affectedCount;
            const hasQuarantine =
              Array.isArray(choices) &&
              choices.some(
                (option) =>
                  option &&
                  typeof option === "object" &&
                  Array.isArray(option.ops) &&
                  option.ops.some((op: { op?: string }) => op.op === "QuarantineRows"),
              );
            if (
              (Array.isArray(choices) && !hasQuarantine) ||
              (session.profile && typeof affected === "number" && affected >= session.profile.rowCount)
            ) {
              throw new ContractError("ILLEGAL_TRANSITION", "This case has no quarantine option");
            }
          }
          if (current && cmd.to === "APPROVED") {
            const currentFinding = current.findingId ? session.findingsById.get(current.findingId) : undefined;
            const currentRules = session.ruleStore.getActiveRules({ includeCanary: session.includeCanary });
            const { canApprove } = computeCaseActionFlags({
              targetCase: current,
              profile: session.profile,
              finding: currentFinding,
              activeRules: currentRules,
            });
            if (!canApprove) {
              throw new ContractError(
                "ILLEGAL_TRANSITION",
                `Case ${current.caseId} only supports quarantine or rejection (no non-quarantine repair option); cannot mark APPROVED`,
              );
            }
          }
          const effectiveTo: CaseStatus =
            privacyReview && (cmd.to === "APPROVED" || cmd.to === "QUARANTINED")
              ? "APPROVED"
              : cmd.to;
          // Undoing a processed case returns it to the human queue. Clear the
          // prior disposition so stale approved ops / privacy overlays cannot
          // leak back into compilation before the case is decided again.
          const uiHintsPatch =
            effectiveTo === "AWAITING_HUMAN"
              ? {
                  selectedOptionKey: null,
                  approvedOps: [],
                  actor: "unassigned",
                }
              : privacyReview && cmd.privacyDecision
                ? {
                    selectedOptionKey: cmd.privacyDecision === "allow_expose" ? "A" : "B",
                  }
                : undefined;
          const updated = session.caseStore.transition(cmd.caseId, effectiveTo, {
            actualSourceSha256,
            expectedSourceSha256: cmd.sourceSha256,
            expectedCaseVersion: cmd.caseVersion,
            reason: cmd.reason,
            ...(uiHintsPatch ? { uiHintsPatch } : {}),
          });

          const finding = updated.findingId ? session.findingsById.get(updated.findingId) : undefined;
          const activeRules = session.ruleStore.getActiveRules({ includeCanary: session.includeCanary });
          const liveOptions =
            session.profile && finding
              ? buildGateCaseFiles(session.profile, [finding], { rules: activeRules })[0]?.options
              : undefined;
          const regInput = buildStudioRegressionInput({
            updated,
            finding,
            reason: cmd.reason,
            explicitPrivacyDecision: cmd.privacyDecision,
            datasetKey: session.datasetKey,
            liveOptions,
          });
          if (regInput) {
            session.ruleStore.appendRegression(regInput);
          }

          invalidateDeliveryPack(session);
          const refreshedHealth = buildLiveHealthSummary(session, session.caseStore.read());
          if (refreshedHealth) {
            session.latestHealthIndex = refreshedHealth;
          }

          return {
            caseVersion: caseVersion(updated),
            status: updated.status,
          };
        },

        distill: async (cmd) => {
          if (cmd.type !== "distill") throw new ContractError("SCHEMA_INVALID", "Expected distill");
          const session = params.getSession();
          const c = session.caseStore.read().find((item) => item.caseId === cmd.caseId);
          if (!c) throw new ContractError("SCHEMA_INVALID", `Unknown case '${cmd.caseId}'`);

          // Live source hash check before mutating anything
          const actualSourceSha256 = computeActualSourceSha256(session, c.sourceSha256);
          if (actualSourceSha256 !== c.sourceSha256) {
            // Trigger standard CaseStore drift handling so nonterminal cases become STALE
            session.caseStore.transition(c.caseId, "RULE_DRAFTED", {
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

          if (!session.profile) {
            throw new ContractError("SCHEMA_INVALID", "Table profile is required to distill rules");
          }

          // Stateless deterministic column resolution (reuse pre-flight distilled rule when rejectFirst already validated it)
          const prefetched =
            session.prefetchedDistill &&
            session.prefetchedDistill.caseId === c.caseId &&
            session.prefetchedDistill.reason === cmd.reason
              ? session.prefetchedDistill.rule
              : undefined;
          session.prefetchedDistill = undefined;
          const finding = c.findingId ? session.findingsById.get(c.findingId) : undefined;
          const columnHint = resolveColumnHintForCase(session, c);
          const distillMode = session.distillMode;
          const distilled = prefetched
            ? { rule: prefetched }
            : distillMode === "offline"
              ? {
                  rule: distillRuleOffline({
                    profile: session.profile,
                    finding,
                    caseId: c.caseId,
                    rationale: cmd.reason,
                    columnHint,
                  }),
                }
              : await distillRule({
                  profile: session.profile,
                  finding,
                  caseId: c.caseId,
                  rationale: cmd.reason,
                  columnHint,
                  mode: distillMode,
                  modelId: session.modelId,
                  endpoint: getEffectiveLlmEndpoint(),
                  apiKey: getEffectiveLlmApiKey(),
                  allowCustomEndpoint: llmAllowCustomEndpoint,
                  outboundPayloadPath: session.outDir
                    ? path.join(session.outDir, "distill_outbound_payload.json")
                    : undefined,
                });

          // Pre-check semantic duplicate before mutating caseStore so neither store gets half-updated
          const fp = ruleFingerprint(distilled.rule);
          const existingRules = session.ruleStore.read().rules;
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
          session.caseStore.transition(c.caseId, "RULE_DRAFTED", {
            actualSourceSha256,
            expectedSourceSha256: c.sourceSha256,
            expectedCaseVersion: caseVersion(c),
            reason: `Rule drafted: ${distilled.rule.id}`,
          });

          const { rule } = session.ruleStore.addDraft(distilled.rule);
          invalidateDeliveryPack(session);
          return { ruleId: rule.id };
        },

        backtest: async (cmd) => {
          if (cmd.type !== "backtest") throw new ContractError("SCHEMA_INVALID", "Expected backtest");
          const session = params.getSession();
          const draftRule = session.ruleStore.getRule(cmd.ruleId);
          if (!draftRule) throw new ContractError("SCHEMA_INVALID", `Unknown rule '${cmd.ruleId}'`);

          // Live source hash check before backtesting or transitioning rule stage
          const currentCases = session.caseStore.read();
          const pinnedHash =
            currentCases[0]?.sourceSha256 ?? session.sourceSha256 ?? session.profile?.sourceHash;
          if (pinnedHash || session.sourcePath || session.getSourceSha256) {
            const actualHash = computeActualSourceSha256(session, pinnedHash);
            if (
              (pinnedHash && actualHash !== pinnedHash) ||
              (session.profile?.sourceHash && actualHash !== session.profile.sourceHash) ||
              currentCases.some((c) => c.sourceSha256 !== actualHash)
            ) {
              throw new ContractError(
                "SOURCE_HASH_DRIFT",
                "Source changed; rescan required before backtesting rules",
              );
            }
          }

          // Fail-Closed when no read-only Workspace is attached: never fabricate a 0/0/0 backtest pass
          if (!session.ws) {
            throw new ContractError(
              "ILLEGAL_TRANSITION",
              "Read-only Workspace is required to backtest rules against snapshot data",
            );
          }

          if (draftRule.stage === "enforced" || draftRule.stage === "archived") {
            throw new ContractError(
              "ILLEGAL_TRANSITION",
              `Cannot refresh backtest for rule '${draftRule.id}' in stage '${draftRule.stage}'`,
            );
          }

          // Capture regression ledger anchor BEFORE running async backtestRule() so concurrent ledger appends fail closed
          const expectedAnchor = session.ruleStore.getRegressionAnchor();
          const existingRules = session.ruleStore.read().rules.filter((r) => r.id !== draftRule.id);
          const regressionEntries = session.ruleStore.readRegressions();
          const report = await backtestRule({
            ws: session.ws,
            draftRule,
            existingRules,
            regressionEntries,
            datasetKey: session.datasetKey,
            plugin: session.plugin,
            includeCanary: session.includeCanary,
          });
          const safeReport = await redactBacktestReport(session, report);

          if (draftRule.stage === "draft") {
            session.ruleStore.transitionStage(draftRule.id, "backtested", {
              backtestSummary: report.summary,
              expectedAnchor,
            });
          } else {
            session.ruleStore.recordBacktestSummary(draftRule.id, report.summary, {
              expectedAnchor,
            });
          }
          session.backtestCache.set(draftRule.id, safeReport);

          return report.summary;
        },

        commit_rule: (cmd) => {
          if (cmd.type !== "commit_rule") throw new ContractError("SCHEMA_INVALID", "Expected commit_rule");
          const session = params.getSession();
          const cases = session.caseStore.read();
          const currentCase = cases.find((item) => item.caseId === cmd.caseId);
          const isStandaloneArchive =
            cmd.stage === "archived" &&
            !currentCase &&
            session.pendingStandaloneArchiveRuleId === cmd.ruleId;

          if (!currentCase && !isStandaloneArchive) {
            throw new ContractError("SCHEMA_INVALID", `Unknown case '${cmd.caseId}'`);
          }

          let actualSourceSha256: string;
          if (currentCase) {
            actualSourceSha256 = computeActualSourceSha256(session, currentCase.sourceSha256);
            if (actualSourceSha256 !== currentCase.sourceSha256) {
              throw new ContractError("SOURCE_HASH_DRIFT", "Source changed; rescan required");
            }
            if (cmd.sourceSha256 !== currentCase.sourceSha256) {
              throw new ContractError("SOURCE_HASH_DRIFT", "Client source binding is stale");
            }
            if (cmd.caseVersion !== caseVersion(currentCase)) {
              throw new ContractError("STALE_CASE_VERSION", "Case changed; reload before committing rule");
            }
          } else {
            const pinnedHash = session.sourceSha256 ?? session.profile?.sourceHash;
            actualSourceSha256 =
              pinnedHash || session.sourcePath || session.getSourceSha256
                ? computeActualSourceSha256(session, pinnedHash ?? cmd.sourceSha256)
                : cmd.sourceSha256;
            if (pinnedHash && actualSourceSha256 !== pinnedHash) {
              throw new ContractError("SOURCE_HASH_DRIFT", "Source changed; rescan required");
            }
            if (cmd.sourceSha256 !== actualSourceSha256) {
              throw new ContractError("SOURCE_HASH_DRIFT", "Client source binding is stale");
            }
            if (cmd.caseVersion !== caseVersion({ sourceSha256: actualSourceSha256 })) {
              throw new ContractError("STALE_CASE_VERSION", "Session source binding changed; reload and retry");
            }
          }

          const ruleFile = session.ruleStore.read();
          const existingRule = ruleFile.rules.find((r) => r.id === cmd.ruleId);
          if (!existingRule) {
            throw new ContractError("SCHEMA_INVALID", `Unknown rule id '${cmd.ruleId}'`);
          }

          if (cmd.stage === "canary" || cmd.stage === "enforced") {
            const summary = existingRule.backtestSummary;
            if (!summary) {
              throw new ContractError(
                "ILLEGAL_TRANSITION",
                `Rule '${cmd.ruleId}' must complete backtesting before entering '${cmd.stage}'`,
              );
            }
            const recordedAnchor = ruleFile.backtestAnchors?.[cmd.ruleId];
            const currentAnchor = session.ruleStore.getRegressionAnchor();
            if (
              (recordedAnchor &&
                (recordedAnchor.regressionCount !== currentAnchor.regressionCount ||
                  recordedAnchor.regressionHead !== currentAnchor.regressionHead)) ||
              (!recordedAnchor && currentAnchor.regressionCount > 0)
            ) {
              throw new ContractError(
                "STALE_CASE_VERSION",
                `Golden regression ledger changed since rule '${cmd.ruleId}' was backtested; re-run backtest before promotion`,
              );
            }
            const hasBacktestIssues = summary.contradictions > 0 || summary.failed > 0;
            if (hasBacktestIssues) {
              const forceEnforceAuthorized =
                cmd.stage === "enforced" &&
                existingRule.stage === "canary" &&
                Boolean(
                  session.pendingForceEnforce &&
                    session.pendingForceEnforce.ruleId === cmd.ruleId &&
                    session.pendingForceEnforce.caseId === cmd.caseId &&
                    session.pendingForceEnforce.caseVersion === cmd.caseVersion,
                );
              if (cmd.stage === "canary" && !cmd.force) {
                throw new ContractError(
                  "ILLEGAL_TRANSITION",
                  `Rule '${cmd.ruleId}' has ${summary.contradictions} contradiction(s) and ${summary.failed} failed regression check(s); explicit force override is required before promoting to 'canary'`,
                );
              }
              if (cmd.stage === "enforced" && !forceEnforceAuthorized) {
                throw new ContractError(
                  "ILLEGAL_TRANSITION",
                  `Rule '${cmd.ruleId}' has ${summary.contradictions} contradiction(s) and ${summary.failed} failed regression check(s); explicit force override is required before promoting to 'enforced'`,
                );
              }
            }
          }

          const { rule } = session.ruleStore.transitionStage(cmd.ruleId, cmd.stage, {
            force: cmd.stage === "enforced" ? undefined : cmd.force,
            actor: "human-operator",
            confirmed: true,
          });

          if (
            currentCase &&
            currentCase.status === "RULE_DRAFTED" &&
            (cmd.stage === "canary" || cmd.stage === "enforced" || cmd.stage === "archived")
          ) {
            session.caseStore.transition(currentCase.caseId, "ARCHIVED", {
              actualSourceSha256,
              expectedSourceSha256: currentCase.sourceSha256,
              expectedCaseVersion: caseVersion(currentCase),
              reason: `Rule ${rule.id} committed (${rule.stage})`,
            });
          }

          invalidateDeliveryPack(session);
          const refreshedHealth = buildLiveHealthSummary(session, session.caseStore.read());
          if (refreshedHealth) {
            session.latestHealthIndex = refreshedHealth;
          }

          return { ruleId: rule.id, stage: rule.stage };
        },
      },
    });
  };

  if (options.manifestPath) {
    const absManifest = path.resolve(options.manifestPath);
    const initialOutDir = options.outDir ? path.resolve(options.outDir) : undefined;
    const initialRulesPath = options.rulesDirOrPath ?? initialOutDir ?? path.dirname(absManifest);
    const initialProfile = options.profile ?? options.ws?.profile;
    const initialFindings = new Map<string, VerifiedFinding>();
    for (const finding of options.findings ?? []) {
      initialFindings.set(finding.id, finding);
    }
    const rawDisplayName =
      options.sourceFile ??
      (options.sourcePath ? path.basename(options.sourcePath) : initialProfile?.tableName ?? "dataset");
    const sourceDisplayName = path.basename(rawDisplayName) || "dataset";
    const initialRunId =
      initialOutDir && path.dirname(initialOutDir) === runsDir ? path.basename(initialOutDir) : null;
    const initialAuditPath =
      options.auditPath ?? (initialOutDir ? path.join(initialOutDir, "engine_audit.jsonl") : undefined);

    const initialCaseStore = new CaseStore(absManifest);
    let initialReportHash: string | undefined;
    if (!options.sourceSha256 && initialOutDir) {
      const initialReportPath = path.join(initialOutDir, "report.json");
      try {
        if (fs.existsSync(initialReportPath)) {
          const st = fs.lstatSync(initialReportPath);
          if (!st.isSymbolicLink() && st.isFile()) {
            const rep = JSON.parse(fs.readFileSync(initialReportPath, "utf8")) as {
              sourceHash?: string;
              profile?: { sourceHash?: string };
            };
            const h = rep.profile?.sourceHash ?? rep.sourceHash;
            if (typeof h === "string" && h.trim()) initialReportHash = h.trim();
          }
        }
      } catch {
        // Ignore unreadable initial report
      }
    }
    const pinnedInitialSourceSha256 =
      options.sourceSha256 ??
      initialCaseStore.read()[0]?.sourceSha256 ??
      initialReportHash ??
      initialProfile?.sourceHash;

    let initialSession!: ActiveSession;
    const initialEngine = createRunEngine({
      getSession: () => initialSession,
      auditPath: initialAuditPath,
    });

    initialSession = {
      sessionId: randomUUID(),
      runId: initialRunId,
      manifestPath: absManifest,
      outDir: initialOutDir,
      sourcePath: options.sourcePath,
      sourceSha256: pinnedInitialSourceSha256,
      getSourceSha256: options.getSourceSha256,
      sourceDisplayName,
      sourceFormat: initialProfile?.sourceFormat ?? null,
      sheetName: initialProfile?.sheetName ?? null,
      availableSheets: initialProfile?.availableSheets ? [...initialProfile.availableSheets] : [],
      caseStore: initialCaseStore,
      ruleStore: new RuleStore(initialRulesPath, { regressionPath: options.regressionPath }),
      engine: initialEngine,
      ws: options.ws,
      ownsWs: Boolean(options.ws && options.ownsInitialWorkspace === true),
      profile: initialProfile,
      findingsById: initialFindings,
      backtestCache: new Map<string, BacktestReport>(),
      trialDiffsCache: new Map<string, StudioTrialDiffItem[]>(),
      latestConservation: undefined,
      getConservation: options.getConservation,
      initialConservation: options.conservation,
      latestExcludedColumns: [...(options.excludedColumns ?? [])],
      extraSensitiveColumns: options.extraSensitiveColumns,
      latestHealthIndex: options.healthIndex,
      privacyMode: options.privacyMode ?? "offline",
      scanStrategy: "non-ai",
      outboundPayloadHash: options.outboundPayloadHash,
      includeCanary: options.includeCanary ?? false,
      distillMode: defaultDistillMode,
      modelId: defaultModelId,
      datasetKey:
        options.datasetKey ??
        (initialProfile ? computeDatasetKey(initialProfile) : pinnedInitialSourceSha256),
      plugin: options.plugin,
      meteringSummary: { ...(options.meteringSummary ?? {}) },
      lastCompiledManifestSig: null,
      lastDeliveryPackManifestSig: null,
      deliveryPackWasExported: false,
      conservationPreviewCache: null,
      lastCompiledOpsByCaseId: new Map<string, string>(),
      lastCompiledOpsByFindingId: new Map<string, string>(),
    };
    const initialLiveHealth = buildLiveHealthSummary(initialSession, initialCaseStore.read());
    if (initialLiveHealth) {
      initialSession.latestHealthIndex = initialLiveHealth;
    }
    const initialGroupMeta = initialOutDir
      ? readGroupManifestFromRunDir(runsDir, initialOutDir)
      : null;
    activeTableGroup = initialGroupMeta
      ? { groupId: initialGroupMeta.groupId, members: initialGroupMeta.members }
      : null;
    activeSession = initialSession;
    sessionEpoch = 1;
  }

  const studioHtml = renderStudioHtml({ sessionToken });

  // Unified FIFO async mutex serializing ALL session mutations (open, upload, settings, compile,
  // decide, distill, backtest, commit) and ws/DuckDB reads (evidence, verify, probe-query, export-replay).
  let sessionLockTail: Promise<void> = Promise.resolve();
  const withSessionLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = sessionLockTail;
    let release!: () => void;
    sessionLockTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  /**
   * Restore an existing run directory under `runsDir` into `activeSession`.
   * Preserves `report.sourcePath` even when deleted (so downstream mutations fail closed with 409 SOURCE_HASH_DRIFT),
   * enforces sheet consistency, and restores the run's isolated `engine_audit.jsonl`.
   * Must ONLY be called while holding `withSessionLock`.
   */
  const openExistingRunIntoSession = async (params: {
    runId: string;
    requestedSheet?: string | number;
    distillMode: "offline" | "redacted" | "local-llm";
    modelId: string;
    includeCanary?: boolean;
  }) => {
    const { runId, runDir } = resolveSafeRunDir(runsDir, params.runId);
    const manifestPath = path.join(runDir, "cases_manifest.json");
    assertNoSymlinkInside(runsDir, manifestPath);
    let manifestStat: fs.Stats;
    try {
      manifestStat = fs.lstatSync(manifestPath);
    } catch {
      throw new ContractError("SCHEMA_INVALID", `Run manifest not found: ${runId}`);
    }
    if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
      throw new ContractError("SCHEMA_INVALID", `Invalid run manifest: ${runId}`);
    }

    const nextCaseStore = new CaseStore(manifestPath);
    const loadedCases = nextCaseStore.read();

    const reportPath = path.join(runDir, "report.json");
    let report:
      | (DiagnosticReport & {
          datasetKey?: string;
          sourceFormat?: string | null;
          sheetName?: string | null;
          availableSheets?: string[];
          referenceSources?: string[];
          scanFallback?: StudioScanFallback;
          privacyExclusions?: StudioPrivacyExclusion[];
        })
      | undefined;
    if (fs.existsSync(reportPath)) {
      assertNoSymlinkInside(runsDir, reportPath);
      report = JSON.parse(fs.readFileSync(reportPath, "utf8")) as DiagnosticReport & {
        datasetKey?: string;
        sourceFormat?: string | null;
        sheetName?: string | null;
        availableSheets?: string[];
        referenceSources?: string[];
        scanFallback?: StudioScanFallback;
        privacyExclusions?: StudioPrivacyExclusion[];
      };
    }

    const summaryPath = path.join(runDir, "gate_summary.json");
    let summary:
      | {
          rulesPath?: string;
          includeCanary?: boolean;
          extraSensitiveColumns?: string[];
          sheetName?: string | null;
          availableSheets?: string[];
          meta?: {
            source_file?: string;
            raw_row_count: number;
            clean_row_count: number;
            quarantined_conflict_rows: number;
            deduplicated_rows: number;
            excluded_sensitive_columns: string[];
            data_health_index?: number;
            health_grade?: string;
          };
        }
      | undefined;
    if (fs.existsSync(summaryPath)) {
      assertNoSymlinkInside(runsDir, summaryPath);
      summary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
    }

    let rulesTarget = runDir;
    if (summary?.rulesPath) {
      const absRules = path.resolve(summary.rulesPath);
      if (isLexicallyInside(runsDir, absRules)) {
        // Never allow a historical run inside runsDir to write into a different run's rules/regression directory.
        if (isLexicallyInside(runDir, absRules)) {
          const rulesCheck = assertNoSymlinkPathInside(runDir, absRules);
          if (rulesCheck.exists) rulesTarget = absRules;
        }
      } else if (fs.existsSync(absRules)) {
        const rStat = fs.lstatSync(absRules);
        if (rStat.isSymbolicLink()) {
          throw new ContractError("SCHEMA_INVALID", "Symlink rules path is not allowed");
        }
        rulesTarget = absRules;
      }
    }
    const nextRuleStore = new RuleStore(rulesTarget);

    // Preserve declared report.sourcePath even if the file was deleted on disk so drift checks fail closed (409).
    let resolvedSourcePath: string | undefined;
    let sourceExistsOnDisk = false;
    if (typeof report?.sourcePath === "string" && report.sourcePath.trim()) {
      resolvedSourcePath = path.resolve(report.sourcePath);
      if (isLexicallyInside(runsDir, resolvedSourcePath)) {
        const check = assertNoSymlinkPathInside(runsDir, resolvedSourcePath);
        if (check.exists && !check.isFile) {
          throw new ContractError("SCHEMA_INVALID", "Uploaded source path must be a regular file");
        }
        sourceExistsOnDisk = check.exists;
      } else {
        try {
          const st = fs.lstatSync(resolvedSourcePath);
          if (st.isSymbolicLink()) {
            throw new ContractError("SCHEMA_INVALID", "Symlink source file is not allowed");
          }
          if (!st.isFile()) {
            throw new ContractError("SCHEMA_INVALID", "Source path must be a regular file");
          }
          sourceExistsOnDisk = true;
        } catch (err) {
          if (err instanceof ContractError) throw err;
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            throw new ContractError("SCHEMA_INVALID", "Failed to inspect source file");
          }
          sourceExistsOnDisk = false;
        }
      }
    } else {
      const sourceDir = path.join(runDir, "source");
      const sourceDirCheck = assertNoSymlinkPathInside(runsDir, sourceDir);
      if (sourceDirCheck.exists) {
        resolvedSourcePath = findUploadedSourceFile(runsDir, runDir);
        sourceExistsOnDisk = true;
      }
    }

    const pinnedSourceSha256 =
      loadedCases[0]?.sourceSha256 ??
      (typeof report?.profile?.sourceHash === "string" && report.profile.sourceHash.trim()
        ? report.profile.sourceHash.trim()
        : undefined);

    const expectedSheet =
      preserveSheetName(report?.sheetName) ??
      preserveSheetName(report?.profile?.sheetName) ??
      preserveSheetName(summary?.sheetName);

    if (
      params.requestedSheet !== undefined &&
      expectedSheet !== undefined &&
      String(params.requestedSheet) !== expectedSheet
    ) {
      throw new ContractError(
        "SCHEMA_INVALID",
        `Run '${runId}' belongs to sheet '${expectedSheet}'; switch sheet via /api/session/settings instead`,
      );
    }

    let loadedWs: Workspace | undefined;
    if (resolvedSourcePath && sourceExistsOnDisk) {
      if (expectedSheet) {
        const insp = await inspectTableSource(resolvedSourcePath);
        if (insp.sheets.length > 0 && !insp.sheets.includes(expectedSheet)) {
          throw new ContractError(
            "SOURCE_HASH_DRIFT",
            `Sheet '${expectedSheet}' no longer exists in source workbook`,
          );
        }
      }
      loadedWs = await createWorkspace({
        sourcePath: resolvedSourcePath,
        preferredPk: report?.profile?.primaryKey,
        sheet: expectedSheet,
      });
      if (expectedSheet && loadedWs.profile.sheetName && loadedWs.profile.sheetName !== expectedSheet) {
        await loadedWs.close();
        throw new ContractError(
          "SOURCE_HASH_DRIFT",
          `Loaded sheet '${loadedWs.profile.sheetName}' does not match expected sheet '${expectedSheet}'`,
        );
      }
      const existingRefs = collectExistingRefFilesFromRun(runsDir, runDir, report?.referenceSources);
      if (existingRefs.length > 0) {
        await mountStudioReferenceTables(loadedWs, existingRefs);
      }
    }

    try {
      const auditPath = path.join(runDir, "engine_audit.jsonl");
      if (fs.existsSync(auditPath)) {
        assertNoSymlinkInside(runsDir, auditPath);
      }

      const loadedProfile = loadedWs?.profile ?? report?.profile;
      const findingsMap = new Map<string, VerifiedFinding>();
      for (const f of report?.findings ?? []) findingsMap.set(f.id, f);

      const rawName =
        summary?.meta?.source_file ??
        (resolvedSourcePath ? path.basename(resolvedSourcePath) : loadedProfile?.tableName ?? runId);
      const sourceDisplayName = path.basename(rawName) || runId;
      const healthSummary: StudioHealthSummary | undefined = report?.healthIndex
        ? { score: report.healthIndex.data_health_index, grade: report.healthIndex.grade }
        : typeof summary?.meta?.data_health_index === "number" && summary.meta.health_grade
          ? { score: summary.meta.data_health_index, grade: summary.meta.health_grade }
          : undefined;

      let nextSession!: ActiveSession;
      const runEngine = createRunEngine({
        getSession: () => nextSession,
        auditPath,
      });

      const loadedSheetName = loadedProfile?.sheetName ?? expectedSheet ?? null;
      const resolvedDatasetKey =
        typeof report?.datasetKey === "string" && report.datasetKey.length > 0
          ? report.datasetKey
          : loadedProfile
            ? computeDatasetKey({
                sourceHash: loadedProfile.sourceHash,
                sheetName: loadedSheetName ?? undefined,
              })
            : pinnedSourceSha256
              ? loadedSheetName
                ? `${pinnedSourceSha256}:sheet:${loadedSheetName}`
                : pinnedSourceSha256
              : undefined;

      nextSession = {
        sessionId: randomUUID(),
        runId,
        manifestPath,
        outDir: runDir,
        sourcePath: resolvedSourcePath,
        sourceSha256: pinnedSourceSha256 ?? loadedProfile?.sourceHash,
        sourceDisplayName,
        sourceFormat: loadedProfile?.sourceFormat ?? report?.sourceFormat ?? null,
        sheetName: loadedSheetName,
        availableSheets: loadedProfile?.availableSheets
          ? [...loadedProfile.availableSheets]
          : Array.isArray(report?.availableSheets)
            ? [...report.availableSheets]
            : Array.isArray(summary?.availableSheets)
              ? [...summary.availableSheets]
              : [],
        caseStore: nextCaseStore,
        ruleStore: nextRuleStore,
        engine: runEngine,
        ws: loadedWs,
        ownsWs: Boolean(loadedWs),
        profile: loadedProfile,
        findingsById: findingsMap,
        backtestCache: new Map<string, BacktestReport>(),
        trialDiffsCache: new Map<string, StudioTrialDiffItem[]>(),
        latestConservation: summary?.meta
          ? {
              raw: summary.meta.raw_row_count,
              clean: summary.meta.clean_row_count,
              quarantined: summary.meta.quarantined_conflict_rows,
              deduplicated: summary.meta.deduplicated_rows ?? 0,
            }
          : undefined,
        latestExcludedColumns: [...(summary?.meta?.excluded_sensitive_columns ?? [])],
        extraSensitiveColumns: summary?.extraSensitiveColumns,
        latestHealthIndex: healthSummary,
        privacyMode: report?.privacyMode ?? "offline",
        scanStrategy: normalizeScanStrategy(report?.strategyId) ?? "non-ai",
        scanFallback: normalizeScanFallback(report?.scanFallback),
        privacyExclusions: normalizePrivacyExclusions(report?.privacyExclusions),
        outboundPayloadHash: report?.outboundPayloadHash,
        includeCanary: params.includeCanary === true || Boolean(summary?.includeCanary),
        distillMode: params.distillMode,
        modelId: params.modelId,
        datasetKey: resolvedDatasetKey,
        meteringSummary: {},
        lastCompiledManifestSig: null,
        lastDeliveryPackManifestSig: null,
        deliveryPackWasExported: false,
        conservationPreviewCache: null,
        lastCompiledOpsByCaseId: new Map<string, string>(),
        lastCompiledOpsByFindingId: new Map<string, string>(),
      };
      const restoredLiveHealth = buildLiveHealthSummary(nextSession, loadedCases);
      if (restoredLiveHealth) {
        nextSession.latestHealthIndex = restoredLiveHealth;
      }

      const loadedGroupMeta = readGroupManifestFromRunDir(runsDir, runDir);
      const prevSession = activeSession;
      activeSession = nextSession;
      activeTableGroup = loadedGroupMeta
        ? { groupId: loadedGroupMeta.groupId, members: loadedGroupMeta.members }
        : null;
      sessionEpoch += 1;
      if (prevSession) sessionSwitchCount += 1;

      if (prevSession?.ownsWs && prevSession.ws && prevSession.ws !== loadedWs) {
        try {
          await prevSession.ws.close();
        } catch {
          // Ignore old workspace close errors
        }
      }

      const pendingCount = loadedCases.filter(
        (c) => c.status === "AWAITING_HUMAN" || c.status === "RULE_DRAFTED",
      ).length;

      broadcast("session_changed", {
        sessionId: nextSession.sessionId,
        runId: nextSession.runId,
        sourceFile: nextSession.sourceDisplayName,
        sourceFormat: nextSession.sourceFormat,
        sheetName: nextSession.sheetName,
      });

      return {
        sessionId: nextSession.sessionId,
        runId: nextSession.runId,
        sourceFile: nextSession.sourceDisplayName,
        sourceFormat: nextSession.sourceFormat,
        sheetName: nextSession.sheetName,
        availableSheets: nextSession.availableSheets,
        healthIndex: report?.healthIndex ?? healthSummary ?? null,
        pendingCount,
      };
    } catch (err) {
      if (loadedWs) {
        try {
          await loadedWs.close();
        } catch {
          // Ignore cleanup errors
        }
      }
      throw err;
    }
  };

  /**
   * Diagnose and compile a single table run (with optional peer reference tables), returning the
   * ready `ActiveSession` and summary without mutating server-wide `activeSession`.
   * Must ONLY be called while holding `withSessionLock`.
   */
  const diagnoseAndCompileTableRun = async (params: {
    runId: string | null;
    outDir: string;
    sourcePath: string;
    sheet?: string | number;
    effectiveSheetName?: string | null;
    availableSheetsHint?: string[];
    referencePaths?: string[];
    privacyMode: PrivacyMode;
    strategy: "non-ai" | "single";
    modelId: string;
    distillMode: "offline" | "redacted" | "local-llm";
    rulesPath?: string;
    includeCanary: boolean;
    progress?: {
      taskId: string;
      tableIndex: number;
      tableTotal: number;
      fileName: string;
    };
  }) => {
    const absSource = path.resolve(params.sourcePath);
    const resolvedRefPaths = (params.referencePaths ?? []).map((p) => path.resolve(p));
    const pCtx = params.progress;
    const pPrefix = pCtx && pCtx.tableTotal > 1 ? `[表 ${pCtx.tableIndex + 1}/${pCtx.tableTotal}] ` : "";
    const calcPct = (localPct: number): number => {
      if (!pCtx) return localPct;
      const base = (pCtx.tableIndex / Math.max(1, pCtx.tableTotal)) * 100;
      const span = 100 / Math.max(1, pCtx.tableTotal);
      return Math.min(98, Math.max(5, Math.round(base + (localPct / 100) * span)));
    };
    const reportStage = (
      stepIndex: number,
      localPct: number,
      stageLabel: string,
      detailLabel: string,
      log?: string,
    ): void => {
      if (!pCtx) return;
      updateTaskProgress(pCtx.taskId, {
        stepIndex,
        stepTotal: 5,
        percent: calcPct(localPct),
        stageLabel: `${pPrefix}${stageLabel}`,
        detailLabel,
        ...(log ? { log: `${pPrefix}${log}` } : {}),
      });
    };

    await scanCheckpoint(pCtx?.taskId);
    reportStage(
      1,
      10,
      "读取并解析原表",
      `加载 ${path.basename(absSource)} 并构建本地只读工作区…`,
      `开始处理 ${path.basename(absSource)}`,
    );
    const ws = await createWorkspace({
      sourcePath: absSource,
      sheet: params.sheet,
    });
    try {
      await scanCheckpoint(pCtx?.taskId);
      await mountStudioReferenceTables(ws, resolvedRefPaths);
      await scanCheckpoint(pCtx?.taskId);
      reportStage(
        2,
        22,
        "隐私探测与特征分析",
        `已解析 ${ws.profile.rowCount} 行 · ${ws.profile.columns.length} 列` +
          (resolvedRefPaths.length > 0 ? ` · 关联 ${resolvedRefPaths.length} 张表` : ""),
        `已解析 ${ws.profile.rowCount} 行、${ws.profile.columns.length} 列` +
          (resolvedRefPaths.length > 0 ? `，挂载 ${resolvedRefPaths.length} 张参照表` : ""),
      );
      fs.mkdirSync(params.outDir, { recursive: true });
      const ruleStoreTarget =
        params.rulesPath && fs.existsSync(params.rulesPath) ? path.resolve(params.rulesPath) : params.outDir;
      const ruleStore = new RuleStore(ruleStoreTarget);
      const activeRules = ruleStore.getActiveRules({ includeCanary: params.includeCanary });

      let findings: VerifiedFinding[] | undefined;
      let policyOverlays: ProbePolicyOverlays | undefined;
      let outboundPayloadHash: string | undefined;
      let scanFallback: StudioScanFallback | undefined;
      let privacyExclusions: StudioPrivacyExclusion[] = [];
      let strategyId = "non-ai";
      let aiStarted = false;
      const scanStarted = Date.now();
      let metrics: RunMetrics = {
        llmCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        wallTimeMs: 0,
        toolCalls: 0,
      };

      if (params.strategy === "single") {
        reportStage(
          3,
          30,
          "脱敏并准备 AI 诊断",
          `执行四层脱敏校验并连接 ${params.modelId}…`,
          `开始脱敏检查与 AI 深度诊断（${params.modelId}）`,
        );
        const { backend: scanNerBackend } =
          params.privacyMode === "redacted"
            ? await getOrLoadNerBackend()
            : { backend: undefined };
        await scanCheckpoint(pCtx?.taskId);
        const singleStrat = createSingleAgentStrategy(params.modelId, undefined, undefined, {
          rules: activeRules,
          includeCanary: params.includeCanary,
          nerBackend: scanNerBackend,
          endpoint: getEffectiveLlmEndpoint(),
          apiKey: getEffectiveLlmApiKey(),
          privacyMode: params.privacyMode,
          allowEndpointOverride: Boolean(llmEndpointOverride),
          allowCustomEndpoint: llmAllowCustomEndpoint,
          wallClockTimeoutMs: 180_000,
          perCallTimeoutMs: 60_000,
          signal: pCtx ? scanControllers.get(pCtx.taskId)?.signal : undefined,
          outboundPayloadPath: path.join(params.outDir, "outbound_payload.json"),
          agentRunner: options.agentRunner,
        });
        const baseTools = ws.createBaseTools(() => {}, {
          redactSensitive: params.privacyMode !== "local-llm",
        });
        const maxAgentTurns = 8;
        const mapToolLabel = (toolName: unknown): string => {
          const name = String(toolName || "");
          if (name === "query_sql") return "只读 SQL 核验";
          if (name === "sample_rows") return "脱敏行抽样";
          if (name === "submit_finding") return "提交并验证问题";
          return name ? `工具 ${name}` : "工具调用";
        };
        const liveProgressTrace: TraceWriter = {
              write(ev) {
                if (ev.type === "turn_start") aiStarted = true;
                if (ev.type === "assistant_message") {
                  metrics.llmCalls += 1;
                  const usage = ev.detail.usage;
                  if (usage && typeof usage === "object") {
                    const u = usage as { input?: number; cacheRead?: number; output?: number; cost?: { total?: number } };
                    metrics.inputTokens += (u.input ?? 0) + (u.cacheRead ?? 0);
                    metrics.outputTokens += u.output ?? 0;
                    metrics.costUsd += u.cost?.total ?? 0;
                  }
                }
                if (ev.type === "tool_execution_end") metrics.toolCalls += 1;
                if (!pCtx) return;
                if (ev.type === "turn_start") {
                  const turn = typeof ev.detail.turn === "number" ? ev.detail.turn : 1;
                  const turnPct = Math.min(78, 35 + Math.round((turn / maxAgentTurns) * 42));
                  reportStage(
                    3,
                    turnPct,
                    `AI 深度诊断（第 ${turn}/${maxAgentTurns} 轮）`,
                    `正在请求模型 ${params.modelId} 推理与核验…`,
                    `AI 第 ${turn} 轮推理开始`,
                  );
                } else if (ev.type === "tool_execution_end") {
                  const toolLabel = mapToolLabel(ev.detail.toolName);
                  const isErr = Boolean(ev.detail.isError);
                  updateTaskProgress(pCtx.taskId, {
                    detailLabel: `${toolLabel}${isErr ? "（被拦截修正）" : "完成"}`,
                    log: `${pPrefix}${toolLabel}${isErr ? "（规则拦截或 SQL 修正）" : " 完成"}`,
                  });
                } else if (ev.type === "assistant_message") {
                  const stopReason = typeof ev.detail.stopReason === "string" ? ev.detail.stopReason : "";
                  const errMsg = typeof ev.detail.errorMessage === "string" ? ev.detail.errorMessage : "";
                  if (stopReason === "error" || errMsg) {
                    updateTaskProgress(pCtx.taskId, {
                      log: `${pPrefix}模型响应告警：${errMsg ? errMsg.slice(0, 100) : stopReason}`,
                    });
                  }
                }
              },
              async close() {},
            };
        try {
          const res = (await singleStrat.run({
            ws,
            tools: baseTools,
            pluginTools: [],
            budget: { maxTurnsPerAgent: maxAgentTurns },
            trace: liveProgressTrace,
          })) as AgentScanResult;
          await scanCheckpoint(pCtx?.taskId);
          findings = mergeStudioScanFindings(res.findings);
          policyOverlays = res.policyOverlays;
          outboundPayloadHash = res.outboundAudit?.payloadSha256;
          privacyExclusions = normalizePrivacyExclusions(res.privacyExclusions);
          strategyId = singleStrat.id;
          metrics = res.metrics;
          reportStage(
            4,
            82,
            "构建修复案卷",
            `已确认 ${findings.length} 项病灶（AI 耗时 ${(metrics.wallTimeMs / 1000).toFixed(1)}s）`,
            `诊断完成，发现 ${findings.length} 项问题（共 ${metrics.llmCalls} 次模型请求）`,
          );
          if (privacyExclusions.length && pCtx) {
            updateTaskProgress(pCtx.taskId, {
              log: `${pPrefix}${path.basename(absSource)}：AI 字段受限（${privacyExclusions.map((item) => `${item.sourceFile} · ${item.column}`).join("、")}）；同名字段也会保守屏蔽`,
            });
          }
        } catch (err) {
          await scanCheckpoint(pCtx?.taskId);
          scanFallback = residualPrivacyFallback(err, aiStarted);
          if (!scanFallback) throw err;
          const privacyReason = scanFallback.location === "reference_privacy_detector" ? "隐私检测未完成" : "隐私出域检查未通过";
          reportStage(
            3,
            45,
            `${privacyReason}，转为离线体检`,
            `${path.basename(absSource)}：AI ${aiStarted ? "未完成" : "已跳过"}，改用确定性探针`,
            `${path.basename(absSource)}：${privacyReason}，AI ${aiStarted ? "未完成" : "已跳过"}，继续离线体检`,
          );
        }
      }
      if (params.strategy !== "single" || scanFallback) {
        reportStage(3, 45, "确定性探针体检", "正在执行规则、格式、跨列与外键探针…");
        const probes = await runDeterministicProbes(ws, {
          rules: activeRules,
          includeCanary: params.includeCanary,
        });
        await scanCheckpoint(pCtx?.taskId);
        findings = probes.findings;
        policyOverlays = probes.policyOverlays;
        metrics.wallTimeMs = Date.now() - scanStarted;
        reportStage(
          4,
          82,
          "构建修复案卷",
          `确定性探针发现 ${findings.length} 项问题`,
          `探针扫描完成：发现 ${findings.length} 项`,
        );
      }

      if (!findings) throw new Error("Studio scan produced no diagnostic result");

      const gateCases = buildGateCaseFiles(ws.profile, findings, { rules: activeRules });
      const healthIndex = computePostGovernanceHealthIndex(ws.profile, findings, gateCases);
      const studioCases = toStudioCases(gateCases);

      reportStage(5, 92, "编译只读 DuckDB 闸门", "写入快照、洁净视图并生成审计哈希链…");

      const resolvedSheetName =
        ws.profile.sheetName ??
        params.effectiveSheetName ??
        (params.sheet !== undefined ? String(params.sheet) : null);
      const resolvedAvailableSheets =
        ws.profile.availableSheets && ws.profile.availableSheets.length > 0
          ? [...ws.profile.availableSheets]
          : params.availableSheetsHint
            ? [...params.availableSheetsHint]
            : [];
      const datasetKey = computeDatasetKey({
        sourceHash: ws.profile.sourceHash,
        sheetName: resolvedSheetName ?? undefined,
      });

      const { report, jsonPath, mdPath } = await writeReportArtifacts(params.outDir, {
        ws,
        strategyId,
        metrics,
        findings,
      });
      await scanCheckpoint(pCtx?.taskId);
      const enrichedReport = {
        ...report,
        sourcePath: absSource,
        datasetKey,
        sourceFormat: ws.profile.sourceFormat ?? null,
        sheetName: resolvedSheetName,
        availableSheets: resolvedAvailableSheets,
        ...(resolvedRefPaths.length > 0 ? { referenceSources: resolvedRefPaths } : {}),
        privacyMode: params.privacyMode,
        requestedStrategy: params.strategy,
        ...(scanFallback ? { scanFallback } : {}),
        privacyExclusions,
        ...(outboundPayloadHash ? { outboundPayloadHash } : {}),
        healthIndex,
        findings,
      };
      fs.writeFileSync(jsonPath, JSON.stringify(enrichedReport, null, 2), "utf8");
      if (scanFallback || privacyExclusions.length) {
        const note = scanFallback
          ? `AI 诊断${scanFallback.aiStatus === "skipped" ? "已跳过" : "未完成"}；${scanFallback.location === "reference_privacy_detector" ? "隐私检测未完成" : "隐私出域检查未通过"}，已改用确定性离线诊断。${scanFallback.aiStatus === "incomplete" ? "AI 请求及用量统计仅为已观测值，可能不完整。" : ""}`
          : `AI 诊断对 ${privacyExclusions.length} 个参照表字段受限，同名字段也会保守屏蔽。`;
        fs.appendFileSync(mdPath, `\n## AI 诊断范围\n\n${note}详情见 report.json；可检查或清理相关字段后重新诊断。\n`, "utf8");
      }

      const manifestPath = path.join(params.outDir, "cases_manifest.json");
      writeManifest(manifestPath, studioCases);

      const sourceDisplayName = path.basename(absSource) || ws.profile.tableName || "dataset";
      const runAuditPath = path.join(params.outDir, "engine_audit.jsonl");

      let nextSession!: ActiveSession;
      const runEngine = createRunEngine({
        getSession: () => nextSession,
        auditPath: runAuditPath,
        initialStage: {
          outDir: params.outDir,
          sourcePath: absSource,
          sourceDisplayName,
          sheetName: resolvedSheetName,
          availableSheets: resolvedAvailableSheets,
          ws,
          profile: ws.profile,
          healthIndex,
          cases: gateCases,
          findings,
          policyOverlays,
          rules: activeRules,
          rulesPath: ruleStore.rulesPath,
          privacyMode: params.privacyMode,
          outboundPayloadHash,
          extraSensitiveColumns: [],
          includeCanary: params.includeCanary,
        },
      });

      const compileEnv = await runEngine.execute(
        {
          type: "compile",
          sourcePath: absSource,
          caseId: "studio-open",
          sourceSha256: ws.profile.sourceHash,
          caseVersion: caseVersion({ sourceSha256: ws.profile.sourceHash }),
          allowPending: true,
        },
        "human-operator",
      );

      await scanCheckpoint(pCtx?.taskId);

      type InitialCompileData = {
        meta: {
          raw_row_count: number;
          clean_row_count: number;
          quarantined_conflict_rows: number;
          excluded_sensitive_columns: string[];
        };
        deduplicatedRows: number;
        conservation: Replay["conservation"];
      };

      let compileData: InitialCompileData | null = null;
      if (!compileEnv.ok) {
        if (compileEnv.error.code === "ILLEGAL_TRANSITION") {
          reportStage(
            5,
            98,
            "体检完成 · 待人工复核后编译",
            "检测到需人工隔离的安全风险项（如软删除 / CDC 行），请先在复核页隔离后再编译闸门",
            `初始自动编译已暂缓（${compileEnv.error.message}）；体检结果已就绪，请先在复核页处理待审风险项后再手动编译闸门`,
          );
        } else {
          throw new ContractError(compileEnv.error.code, compileEnv.error.message);
        }
      } else {
        compileData = compileEnv.data as InitialCompileData;
        reportStage(
          5,
          98,
          "闸门编译完成",
          `净表 ${compileData.conservation.clean} 行 · 隔离 ${compileData.conservation.quarantined} 行`,
          `DuckDB 闸门编译完成（净表 ${compileData.conservation.clean} / 隔离 ${compileData.conservation.quarantined} / 去重 ${compileData.conservation.deduplicated}）`,
        );
      }

      const findingsMap = new Map<string, VerifiedFinding>();
      for (const f of findings) findingsMap.set(f.id, f);

      const nextCaseStore = new CaseStore(manifestPath);
      nextSession = {
        sessionId: randomUUID(),
        runId: params.runId,
        manifestPath,
        outDir: params.outDir,
        sourcePath: absSource,
        sourceDisplayName,
        sourceFormat: ws.profile.sourceFormat ?? null,
        sheetName: resolvedSheetName,
        availableSheets: resolvedAvailableSheets,
        caseStore: nextCaseStore,
        ruleStore,
        engine: runEngine,
        ws,
        ownsWs: true,
        profile: ws.profile,
        findingsById: findingsMap,
        backtestCache: new Map<string, BacktestReport>(),
        trialDiffsCache: new Map<string, StudioTrialDiffItem[]>(),
        latestConservation: compileData?.conservation,
        latestExcludedColumns: compileData ? [...compileData.meta.excluded_sensitive_columns] : [],
        extraSensitiveColumns: [],
        latestHealthIndex: formatUpgradedHealthSummary(healthIndex),
        privacyMode: params.privacyMode,
        scanStrategy: scanFallback ? "non-ai" : params.strategy,
        scanFallback,
        privacyExclusions,
        outboundPayloadHash,
        includeCanary: params.includeCanary,
        distillMode: params.distillMode,
        modelId: params.modelId,
        datasetKey,
        meteringSummary: {},
        lastCompiledManifestSig: null,
        lastDeliveryPackManifestSig: null,
        deliveryPackWasExported: false,
        conservationPreviewCache: null,
        lastCompiledOpsByCaseId: compileData
          ? new Map(gateCases.map((gc) => [gc.caseId, JSON.stringify(gc.approvedOps)]))
          : new Map<string, string>(),
        lastCompiledOpsByFindingId: compileData
          ? new Map(gateCases.map((gc) => [gc.findingId, JSON.stringify(gc.approvedOps)]))
          : new Map<string, string>(),
      };
      if (compileData) {
        nextSession.lastCompiledManifestSig = currentManifestSig(nextSession);
      }

      const pendingCount = studioCases.filter(
        (c) => c.status === "AWAITING_HUMAN" || c.status === "RULE_DRAFTED",
      ).length;
      rememberRecentSourceBestEffort(runsDir, absSource, sourceDisplayName);

      return {
        nextSession,
        summary: {
          sessionId: nextSession.sessionId,
          runId: nextSession.runId,
          sourceFile: nextSession.sourceDisplayName,
          sourceFormat: nextSession.sourceFormat,
          sheetName: nextSession.sheetName,
          availableSheets: nextSession.availableSheets,
          healthIndex,
          pendingCount,
        },
      };
    } catch (err) {
      try {
        await ws.close();
      } catch {
        // Ignore cleanup errors
      }
      throw err;
    }
  };

  /**
   * Diagnose a source table, write report + manifest, compile initial DuckDB gate using that run's
   * isolated `engine_audit.jsonl`, and atomically swap `activeSession`.
   * Must ONLY be called while holding `withSessionLock`.
   */
  const diagnoseAndCompileIntoSession = async (params: {
    runId: string | null;
    outDir: string;
    sourcePath: string;
    sheet?: string | number;
    effectiveSheetName?: string | null;
    availableSheetsHint?: string[];
    referencePaths?: string[];
    privacyMode: PrivacyMode;
    strategy: "non-ai" | "single";
    modelId: string;
    distillMode: "offline" | "redacted" | "local-llm";
    rulesPath?: string;
    includeCanary: boolean;
    progress?: {
      taskId: string;
      tableIndex: number;
      tableTotal: number;
      fileName: string;
    };
  }) => {
    const { nextSession, summary } = await diagnoseAndCompileTableRun(params);
    const prevSession = activeSession;
    activeSession = nextSession;
    activeTableGroup = null;
    sessionEpoch += 1;
    if (prevSession) sessionSwitchCount += 1;

    if (prevSession?.ownsWs && prevSession.ws && prevSession.ws !== nextSession.ws) {
      try {
        await prevSession.ws.close();
      } catch {
        // Ignore old workspace close errors
      }
    }

    broadcast("session_changed", {
      sessionId: nextSession.sessionId,
      runId: nextSession.runId,
      sourceFile: nextSession.sourceDisplayName,
      sourceFormat: nextSession.sourceFormat,
      sheetName: nextSession.sheetName,
    });

    return summary;
  };

  const buildColumnSummariesAndPreview = async (
    session: ActiveSession,
    rawCases: readonly Case[],
    gateAvailable: boolean,
  ): Promise<{
    columnSummaries: StudioColumnMatrixItem[];
    tableLevelCaseIds: string[];
    tablePreview: StudioTablePreview | null;
  }> => {
    const profile = session.profile;
    if (!profile) {
      return { columnSummaries: [], tableLevelCaseIds: [], tablePreview: null };
    }
    const rulesFile = session.ruleStore.read();
    const { backend: nerBackend, nerLoaded } = await getOrLoadNerBackend();
    const sig = `${currentManifestSig(session)}|excl:${session.latestExcludedColumns.join(",")}|gate:${gateAvailable ? "1" : "0"}|compiled:${session.lastCompiledManifestSig ?? ""}|ner:${nerLoaded ? "1" : "0"}`;

    const isPendingStatus = (st: CaseStatus): boolean =>
      st === "AWAITING_HUMAN" || st === "DETECTED" || st === "TRIALED" || st === "RULE_DRAFTED";

    let columnSummaries: StudioColumnMatrixItem[];
    let tableLevelCaseIds: string[];
    const casePrivacyDecisions = collectStudioCasePrivacyDecisions(rawCases);
    const sensitiveCols = resolveChartSensitiveColumns({
      profile,
      excludedColumns: session.latestExcludedColumns,
      extraSensitiveColumns: session.extraSensitiveColumns,
      rules: rulesFile.rules,
      includeCanary: session.includeCanary,
      casePrivacyDecisions,
    });
    const allowedExposeCols = new Set<string>();
    for (const r of rulesFile.rules) {
      if (r.enabled && r.type === "column_privacy_policy" && r.decision === "allow_expose" && r.stage === "enforced") {
        if (!session.latestExcludedColumns.includes(r.column)) {
          allowedExposeCols.add(r.column);
        }
      }
    }
    for (const [column, decision] of Object.entries(casePrivacyDecisions)) {
      if (decision === "allow_expose" && !session.latestExcludedColumns.includes(column)) {
        allowedExposeCols.add(column);
      }
    }
    const autoFreeText = detectAutoFreeTextColumns(profile, {
      allowedExposedColumns: allowedExposeCols,
    });
    const freeTextCols = new Set<string>(
      profile.columns
        .map((c) => c.name)
        .filter((name) => !sensitiveCols.has(name) && !allowedExposeCols.has(name) && (freeTextColumn.test(name) || autoFreeText.has(name))),
    );

    const buildPrivacySeedChain = async (): Promise<PrivacyChain> => {
      const chain = new PrivacyChain(nerBackend);
      for (const col of profile.columns) {
        if (!sensitiveCols.has(col.name)) continue;
        for (const tv of col.topValues.slice(0, 12)) {
          if (tv.value) await chain.seed(tv.value, col.name);
        }
      }
      for (const row of profile.sampleRows.slice(0, 12)) {
        for (const colName of sensitiveCols) {
          const v = row[colName];
          if (v !== null && v !== undefined && String(v).trim()) {
            await chain.seed(String(v), colName);
          }
        }
      }
      return chain;
    };

    const scrubCellValue = async (
      chain: PrivacyChain,
      val: unknown,
      colName: string,
      treatSensitiveAsExcluded: boolean,
    ): Promise<unknown> => {
      if (val === null || val === undefined) return val;
      if (treatSensitiveAsExcluded && sensitiveCols.has(colName)) return "[物理剥离]";
      if (allowedExposeCols.has(colName) || (isNonPiiColumn(colName) && !sensitiveCols.has(colName))) {
        return val;
      }
      const isFree = freeTextCols.has(colName);
      if (typeof val === "boolean") return val;
      if (typeof val === "number") {
        const numText = String(val);
        if (
          columnRules(numText, colName).length > 0 ||
          valueRules(numText, colName).length > 0 ||
          (await chain.detect(numText, colName, isFree, Boolean(nerBackend && isFree))).length > 0
        ) {
          return scrubTextWithPrivacyChain(scrubInlinePii(numText, colName), chain, summaryPseudonymKey, colName, isFree);
        }
        return val;
      }
      const text = typeof val === "string" ? val : JSON.stringify(val);
      return scrubTextWithPrivacyChain(scrubInlinePii(text, colName), chain, summaryPseudonymKey, colName, isFree);
    };

    if (session.columnMatrixCache && session.columnMatrixCache.sig === sig) {
      columnSummaries = session.columnMatrixCache.columnSummaries;
      tableLevelCaseIds = session.columnMatrixCache.tableLevelCaseIds;
    } else {
      const bizColsCount = profile.columns.filter((c) => c.name !== "_row_id").length;
      const tableIds: string[] = [];
      const colCasesMap = new Map<string, Case[]>();

      for (const c of rawCases) {
        const finding = c.findingId ? session.findingsById.get(c.findingId) : undefined;
        const rawCols = finding?.columns?.length
          ? finding.columns
          : Array.isArray(c.uiHints?.columns)
            ? c.uiHints.columns.filter((x): x is string => typeof x === "string")
            : [];
        const uniqueCols = [...new Set(rawCols.filter((x) => x !== "_row_id"))];
        const isTableLevel =
          c.findingId === "nonai-exact-dup-rows" ||
          (uniqueCols.length > 3 && uniqueCols.length >= Math.max(4, bizColsCount - 1));
        if (isTableLevel || uniqueCols.length === 0) {
          tableIds.push(c.caseId);
        } else {
          for (const colName of uniqueCols) {
            const list = colCasesMap.get(colName) ?? [];
            list.push(c);
            colCasesMap.set(colName, list);
          }
        }
      }
      tableLevelCaseIds = tableIds;

      const chain = await buildPrivacySeedChain();
      const totalRows = Math.max(1, profile.rowCount || 0);
      const colItems: StudioColumnMatrixItem[] = [];

      for (const col of profile.columns) {
        if (col.name === "_row_id") continue;
        const isSens = sensitiveCols.has(col.name);
        const isAllowedExpose = allowedExposeCols.has(col.name);
        const isFreeText = freeTextCols.has(col.name);
        const privacyDisposition: StudioColumnMatrixItem["privacyDisposition"] = isSens
          ? "excluded"
          : isAllowedExpose
            ? "allowed_exposed"
            : isFreeText
              ? "free_text_ner"
              : "safe";

        const reasons: string[] = [];
        const kindHit = columnKind(col.name);
        if (isSens) {
          if (kindHit) reasons.push(`列规则命中 (${kindHit})`);
          else if (session.latestExcludedColumns.includes(col.name)) reasons.push("编译期校验/规则物理剥离 (EXCLUDE)");
          else reasons.push("值规则校验位/混合敏感命中");
        } else if (isAllowedExpose) {
          reasons.push(casePrivacyDecisions[col.name] === "allow_expose"
            ? "人工确认整列强掩码后放行"
            : "已通过规则 allow_expose 人工批准放行");
        } else if (casePrivacyDecisions[col.name] === "force_exclude") {
          reasons.push("人工确认保持物理剥离");
        } else if (isFreeText) {
          reasons.push(freeTextColumn.test(col.name) ? "自由文本列：出域/导出经 4 层隐私链 + 37M NER 净化" : "自动识别自由文本列：经 37M NER + 已知值净化");
        } else if (isNonPiiColumn(col.name)) {
          reasons.push("非敏业务编号/属性白名单放行");
        } else {
          const sampleTexts = [
            ...col.topValues.slice(0, 8).map((tv) => tv.value),
            ...profile.sampleRows.slice(0, 8).map((r) => {
              const raw = r?.[col.name];
              return raw === null || raw === undefined ? "" : String(raw);
            }),
          ];
          const hasPreMaskedSample = sampleTexts.some((raw) => {
            const s = raw.trim();
            return Boolean(s) && /\*{2,}/.test(s) && !isPrivacySentinel(s) && isMaskedValue(s);
          });
          reasons.push(
            hasPreMaskedSample
              ? "源表已前置星号脱敏，未检出明文 PII，安全放行"
              : "四层隐私链未检出 PII，安全放行",
          );
        }

        const masked = await maskColumnProfile(session, col);
        const linked = colCasesMap.get(col.name) ?? [];
        const samplePreview: StudioColumnMatrixItem["samplePreview"] = [];
        for (let idx = 0; idx < Math.min(4, profile.sampleRows.length); idx += 1) {
          const row = profile.sampleRows[idx];
          const rawCell = row?.[col.name];
          const safeCell = await scrubCellValue(chain, rawCell, col.name, true);
          const displayVal = safeCell === null || safeCell === undefined ? "NULL" : String(safeCell);
          const rawStr = rawCell === null || rawCell === undefined ? "NULL" : String(rawCell);
          samplePreview.push({
            rowId: typeof row?._row_id === "number" ? row._row_id : idx + 1,
            value: displayVal,
            redacted: isSens || displayVal !== rawStr,
          });
        }

        const missingPct = Number((((col.nullCount + col.emptyCount) / totalRows) * 100).toFixed(1));
        colItems.push({
          name: col.name,
          inferredType: col.inferredType,
          nullCount: col.nullCount,
          emptyCount: col.emptyCount,
          missingPct,
          distinctCount: col.distinctCount,
          uniqueRatio: Number((col.uniqueRatio * 100).toFixed(1)),
          isSensitive: isSens,
          privacyDisposition,
          privacyReasons: reasons,
          directCaseIds: linked.map((c) => c.caseId),
          pendingCaseCount: linked.filter((c) => isPendingStatus(c.status)).length,
          resolvedCaseCount: linked.filter((c) => !isPendingStatus(c.status)).length,
          topValues: masked.topValues.slice(0, 5),
          patternSketch: masked.patternSketch.slice(0, 5),
          samplePreview,
        });
      }

      const dispOrder: Record<StudioColumnMatrixItem["privacyDisposition"], number> = {
        excluded: 0,
        free_text_ner: 1,
        safe: 2,
        allowed_exposed: 3,
      };
      colItems.sort((a, b) => {
        if (b.pendingCaseCount !== a.pendingCaseCount) return b.pendingCaseCount - a.pendingCaseCount;
        const da = dispOrder[a.privacyDisposition];
        const db = dispOrder[b.privacyDisposition];
        if (da !== db) return da - db;
        return b.resolvedCaseCount - a.resolvedCaseCount;
      });
      columnSummaries = colItems;
      session.columnMatrixCache = { sig, columnSummaries, tableLevelCaseIds };
    }

    let tablePreview: StudioTablePreview | null = null;
    if (session.tablePreviewCache && session.tablePreviewCache.sig === sig) {
      tablePreview = session.tablePreviewCache.preview;
    } else {
      const chain = await buildPrivacySeedChain();
      const cols = profile.columns.map((c) => c.name).filter((n) => n !== "_row_id");
      const exclSet = new Set<string>(session.latestExcludedColumns);
      for (const s of sensitiveCols) exclSet.add(s);
      for (const a of allowedExposeCols) {
        if (!session.latestExcludedColumns.includes(a)) exclSet.delete(a);
      }

      let rawSourceSampleRows: Array<Record<string, unknown>> = profile.sampleRows.slice(0, 8);
      if (session.ws && rawSourceSampleRows.length < 8) {
        try {
          const rawQ = await session.ws.query("SELECT * FROM dataset LIMIT 8", 8);
          if (rawQ.rows.length > 0) {
            rawSourceSampleRows = rawQ.rows as Array<Record<string, unknown>>;
          }
        } catch {
          // Keep profile.sampleRows fallback
        }
      }

      const rawNonExcludedRows: Array<Record<string, unknown>> = [];
      for (const row of rawSourceSampleRows.slice(0, 8)) {
        const outRow: Record<string, unknown> = {};
        if (row._row_id !== undefined) outRow._row_id = row._row_id;
        for (const colName of cols) {
          if (exclSet.has(colName)) continue;
          outRow[colName] = await scrubCellValue(chain, row[colName], colName, false);
        }
        rawNonExcludedRows.push(outRow);
      }

      const cleanColumns = cols.filter((c) => !exclSet.has(c));
      let cleanPreviewRows: Array<Record<string, unknown>> = [];
      const duckdbPath = session.outDir ? path.join(session.outDir, "verified_gate.duckdb") : undefined;
      if (gateAvailable && duckdbPath && fs.existsSync(duckdbPath)) {
        let gateEngine: GateReadOnlyEngine | undefined;
        try {
          gateEngine = await GateReadOnlyEngine.open({ duckdbPath, nerBackend });
          const cleanRes = await gateEngine.queryVerifiedSql("SELECT * FROM clean_verified_view LIMIT 8", 8);
          cleanPreviewRows = cleanRes.rows.map((r) => {
            const copy: Record<string, unknown> = {};
            for (const c of cleanRes.columns) {
              if (c !== "_row_id" && c !== "_source_sha256") copy[c] = r[c];
            }
            return copy;
          });
        } catch {
          cleanPreviewRows = [];
        } finally {
          if (gateEngine) {
            try {
              await gateEngine.close();
            } catch {
              // Ignore close failure
            }
          }
        }
      }
      if (cleanPreviewRows.length === 0) {
        cleanPreviewRows = rawNonExcludedRows.map((row) => {
          const out: Record<string, unknown> = {};
          for (const c of cleanColumns) out[c] = row[c];
          return out;
        });
      }

      const finalPreview = await redactReplayData(
        {
          rawRedactedRows: rawNonExcludedRows,
          cleanPreviewRows,
        },
        {
          pseudonymKey: summaryPseudonymKey,
          nerBackend,
          freeTextColumns: freeTextCols,
        },
      );

      const rawRedactedRows = finalPreview.data.rawRedactedRows.map((safeRow) => {
        const assembled: Record<string, unknown> = {};
        if (safeRow._row_id !== undefined) assembled._row_id = safeRow._row_id;
        for (const colName of cols) {
          assembled[colName] = exclSet.has(colName) ? "[物理剥离]" : safeRow[colName];
        }
        return assembled;
      });

      tablePreview = {
        columns: cols,
        excludedColumns: [...exclSet],
        freeTextColumns: [...freeTextCols],
        rawRedactedRows,
        cleanColumns,
        cleanPreviewRows: finalPreview.data.cleanPreviewRows,
      };
      session.tablePreviewCache = { sig, preview: tablePreview };
    }

    return { columnSummaries, tableLevelCaseIds, tablePreview };
  };

  const buildLiveTableGroupState = () => {
    if (!activeSession || !activeTableGroup || activeTableGroup.members.length < 2) {
      return null;
    }
    return {
      groupId: activeTableGroup.groupId,
      activeRunId: activeSession.runId,
      tables: activeTableGroup.members.map((m) => {
        if (activeSession && activeSession.runId === m.runId) {
          const rawCases = activeSession.caseStore.read();
          const liveHealth = buildLiveHealthSummary(activeSession, rawCases);
          const pendingCount = rawCases.filter(
            (c) => c.status === "AWAITING_HUMAN" || c.status === "RULE_DRAFTED",
          ).length;
          const refState = sanitizeStudioReferencesForState(activeSession.profile);
          return {
            runId: m.runId,
            fileName: activeSession.sourceDisplayName,
            sourceFormat: activeSession.sourceFormat,
            sheetName: activeSession.sheetName,
            rowCount: activeSession.profile?.rowCount ?? null,
            healthScore: liveHealth?.score ?? null,
            healthGrade: liveHealth?.grade ?? null,
            pendingCount,
            relationCount: refState.crossTableRelations.length,
            ...(activeSession.scanFallback ? { scanFallback: activeSession.scanFallback } : {}),
            privacyExclusions: activeSession.privacyExclusions ?? [],
          };
        }
        return readInactiveGroupMemberSummary(runsDir, m);
      }),
    };
  };

  const buildStudioState = async () => {
    const activeEngine = activeSession?.engine ?? launcherEngine;
    const chainCheck = verifyAuditChain({
      schema: "dataclinic.audit-chain/v1",
      entries: [...activeEngine.auditEntries],
    });
    const nerStatus = getNerStatus();

    if (!activeSession) {
      return {
        hasSession: false,
        sessionId: null,
        runId: null,
        sourceFile: "",
        sourceFormat: null,
        sheetName: null,
        availableSheets: [] as string[],
        referenceTables: [],
        crossTableRelations: [],
        tableGroup: null,
        scanFallback: null,
        privacyExclusions: [] as StudioPrivacyExclusion[],
        distillMode: defaultDistillMode,
        modelId: defaultModelId,
        sourceSha256: "0".repeat(64),
        sourceDrift: false,
        privacyMode: defaultPrivacyMode,
        includeCanary: options.includeCanary ?? false,
        llmConfig: buildSanitizedLlmSettings(),
        gatewayConfig: sanitizeGatewaySeamSettings(gatewaySeamState),
        gateAvailable: false,
        mcpSnippet: buildSanitizedMcpConfigSnippet("dataset"),
        probePresets: [] as StudioProbePreset[],
        healthIndex: null,
        pendingCount: 0,
        pendingCaseIds: [] as string[],
        datasetKey: null,
        nerStatus,
        conservation: { raw: 0, clean: 0, quarantined: 0, deduplicated: 0 },
        cases: [] as StudioCaseSummary[],
        rules: [] as ClinicRule[],
        rulesSha256: computeRulesetSha256([]),
        backtests: {} as Record<string, BacktestReport>,
        excludedColumns: [] as string[],
        columnSummaries: [] as StudioColumnMatrixItem[],
        tableLevelCaseIds: [] as string[],
        tablePreview: null as StudioTablePreview | null,
        deliveryReadiness: {
          gateAvailable: false,
          gateMatchesCurrentManifest: false,
          excludedColumns: [],
          allowedExposedColumns: [],
          quarantinedRows: 0,
          nerAvailable: nerStatus.available,
          nerEngine: nerStatus.engine,
          escapeFormulasDefault: true,
        } satisfies StudioDeliveryReadiness,
        meteringSummary: {} as Record<string, number>,
        auditSummary: {
          entryCount: chainCheck.entryCount,
          headHash: chainCheck.headHash,
          valid: chainCheck.valid,
        },
      };
    }

    const session = activeSession;
    const rawCases = session.caseStore.read();
    const cases = await Promise.all(rawCases.map((c) => enrichCaseSummary(session, c)));
    const rulesFile = session.ruleStore.read();
    const backtests: Record<string, BacktestReport> = {};
    for (const [id, report] of session.backtestCache.entries()) {
      backtests[id] = report;
    }

    const pinnedSourceSha256 =
      rawCases[0]?.sourceSha256 ?? session.sourceSha256 ?? session.profile?.sourceHash;
    let liveSourceSha256 = pinnedSourceSha256 ?? "0".repeat(64);
    let sourceDrift = false;
    try {
      liveSourceSha256 = computeActualSourceSha256(session, pinnedSourceSha256);
      if (
        (pinnedSourceSha256 && pinnedSourceSha256 !== liveSourceSha256) ||
        rawCases.some((c) => c.sourceSha256 !== liveSourceSha256)
      ) {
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
      session.outDir && fs.existsSync(path.join(session.outDir, "verified_gate.duckdb")),
    );
    const allFindings = [...session.findingsById.values()];
    const liveHealth = buildLiveHealthSummary(session, rawCases);
    if (liveHealth) {
      session.latestHealthIndex = liveHealth;
    }
    const pendingCaseIds = getPendingCaseIds(rawCases);
    const conservation = computeConservation(session, rawCases);
    const { columnSummaries, tableLevelCaseIds, tablePreview } =
      await buildColumnSummariesAndPreview(session, rawCases, gateAvailable);
    const allowedExposedColumns = rulesFile.rules
      .filter(
        (r): r is Extract<ClinicRule, { type: "column_privacy_policy" }> =>
          r.enabled &&
          r.type === "column_privacy_policy" &&
          r.decision === "allow_expose" &&
          r.stage === "enforced",
      )
      .map((r) => r.column)
      .filter((col) => !session.latestExcludedColumns.includes(col));

    const refState = sanitizeStudioReferencesForState(session.profile);
    return {
      hasSession: true,
      sessionId: session.sessionId,
      runId: session.runId,
      sourceFile: session.sourceDisplayName,
      sourceFormat: session.sourceFormat,
      sheetName: session.sheetName,
      availableSheets: [...session.availableSheets],
      referenceTables: refState.referenceTables,
      crossTableRelations: refState.crossTableRelations,
      tableGroup: buildLiveTableGroupState(),
      scanFallback: session.scanFallback ?? null,
      privacyExclusions: session.privacyExclusions ?? [],
      distillMode: session.distillMode,
      modelId: session.modelId,
      sourceSha256: liveSourceSha256,
      sourceDrift,
      privacyMode: session.privacyMode,
      includeCanary: session.includeCanary,
      llmConfig: buildSanitizedLlmSettings(),
      gatewayConfig: sanitizeGatewaySeamSettings(gatewaySeamState),
      gateAvailable,
      mcpSnippet: buildSanitizedMcpConfigSnippet(session.sourceDisplayName),
      probePresets: buildProbePresets(session.outDir, allFindings),
      healthIndex: liveHealth,
      pendingCount: pendingCaseIds.length,
      pendingCaseIds,
      datasetKey: session.datasetKey ?? null,
      nerStatus,
      conservation,
      cases,
      rules: rulesFile.rules,
      rulesSha256: rulesFile.rules_sha256,
      backtests,
      excludedColumns: [...session.latestExcludedColumns],
      columnSummaries,
      tableLevelCaseIds,
      tablePreview,
      deliveryReadiness: {
        gateAvailable,
        gateMatchesCurrentManifest: isGateCompiledForCurrentManifest(session),
        excludedColumns: [...session.latestExcludedColumns],
        allowedExposedColumns,
        quarantinedRows: conservation.quarantined,
        nerAvailable: nerStatus.available,
        nerEngine: nerStatus.engine,
        escapeFormulasDefault: true,
      } satisfies StudioDeliveryReadiness,
      meteringSummary: readLiveMeteringSummary(session),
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

      if (method === "GET" && pathname === "/api/runs") {
        sendJson(res, 200, {
          ok: true,
          data: { runs: listRecentRuns(runsDir, 30) },
        });
        return;
      }

      if (method === "DELETE" && pathname.startsWith("/api/runs/")) {
        const rawRunId = safeDecodePathParam(pathname.slice("/api/runs/".length));
        const { deletedRunIds, closedActiveSession } = await withSessionLock(async () => {
          const runIds = resolveRecentRunIdsForDeletion(runsDir, rawRunId);
          const prevSession = activeSession;
          const closesActive = Boolean(prevSession?.runId && runIds.includes(prevSession.runId));
          if (closesActive && prevSession) {
            activeSession = null;
            activeTableGroup = null;
            sessionEpoch += 1;
            sessionSwitchCount += 1;
            if (prevSession.ownsWs && prevSession.ws) {
              try {
                await prevSession.ws.close();
              } catch {
                // Ignore workspace close errors before deleting run directory
              }
            }
          }
          const removed = deleteRecentRunRuns(runsDir, rawRunId);
          return { deletedRunIds: removed, closedActiveSession: closesActive };
        });
        broadcast("runs_changed", { deletedRunIds, closedActiveSession });
        if (closedActiveSession) {
          broadcast("session_changed", { closed: true, runId: null });
        }
        sendJson(res, 200, { ok: true, data: { deletedRunIds, closedActiveSession } });
        return;
      }

      if (method === "GET" && pathname === "/api/debug/status") {
        sendJson(res, 200, {
          ok: true,
          data: {
            schema: "dataclinic.studio.debug-status/v1",
            generatedAt: new Date().toISOString(),
            task: buildTaskProgressSnapshot(),
            session: activeSession
              ? {
                  sessionId: activeSession.sessionId,
                  runId: activeSession.runId,
                  sourceFile: activeSession.sourceDisplayName,
                  sourceFormat: activeSession.sourceFormat,
                  sheetName: activeSession.sheetName,
                  tableGroup: buildLiveTableGroupState(),
                }
              : null,
            events: {
              lastSeq: nextEventSeq,
              retained: eventHistory.length,
            },
            endpoints: [
              "GET /api/debug/status",
              "GET /api/debug/progress",
              "GET /api/debug/privacy",
              "GET /api/logs?scope=progress&limit=100",
              "GET /api/logs?scope=events&limit=100",
            ],
          },
        });
        return;
      }

      if (method === "GET" && pathname === "/api/debug/progress") {
        sendJson(res, 200, {
          ok: true,
          data: {
            schema: "dataclinic.studio.debug-progress/v1",
            progress: buildTaskProgressSnapshot(),
          },
        });
        return;
      }

      if (method === "GET" && pathname === "/api/debug/privacy") {
        const progress = buildTaskProgressSnapshot();
        sendJson(res, 200, {
          ok: true,
          data: {
            schema: "dataclinic.studio.debug-privacy/v1",
            latestTaskDiagnostic:
              progress.diagnostic && progress.diagnostic.category === "outbound_privacy"
                ? progress.diagnostic
                : null,
            auditSummary: null,
          },
        });
        return;
      }

      if (method === "GET" && pathname === "/api/logs") {
        const scope = (parsedUrl.searchParams.get("scope") ?? "progress").trim();
        const rawLimit = Number.parseInt(parsedUrl.searchParams.get("limit") ?? "100", 10);
        const rawSince = Number.parseInt(parsedUrl.searchParams.get("since") ?? "0", 10);
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, rawLimit)) : 100;
        const since = Number.isFinite(rawSince) ? Math.max(0, rawSince) : 0;
        if (scope === "progress") {
          const logs = currentTaskProgress.logs
            .filter((entry) => entry.seq > since)
            .slice(-limit)
            .map((entry) => ({ ...entry }));
          sendJson(res, 200, {
            ok: true,
            data: {
              schema: "dataclinic.studio.logs/v1",
              scope,
              taskId: currentTaskProgress.taskId,
              status: currentTaskProgress.status,
              diagnostic: buildTaskProgressSnapshot().diagnostic,
              logs,
            },
          });
          return;
        }
        if (scope === "events") {
          const events = eventHistory
            .filter((event) => event.seq > since)
            .slice(-limit)
            .map((event) => ({
              ...event,
              payload: scrubErrorValue(event.payload, [activeSession?.outDir, runsDir, repoRoot]) as Record<string, unknown>,
            }));
          sendJson(res, 200, {
            ok: true,
            data: {
              schema: "dataclinic.studio.logs/v1",
              scope,
              lastSeq: nextEventSeq,
              events,
            },
          });
          return;
        }
        throw new ContractError("SCHEMA_INVALID", "scope must be 'progress' or 'events'");
      }

      if (method === "GET" && pathname === "/api/sources/recent") {
        const sources = listRecentSources(runsDir).map(({ sourcePath: _sourcePath, ...item }) => item);
        sendJson(res, 200, { ok: true, data: { sources } });
        return;
      }

      if (method === "DELETE" && pathname.startsWith("/api/sources/recent/")) {
        const sourceId = safeDecodePathParam(pathname.slice("/api/sources/recent/".length));
        forgetRecentSource(runsDir, sourceId);
        sendJson(res, 200, { ok: true, data: { sourceId } });
        return;
      }

      if (method === "POST" && pathname === "/api/sources/recent/inspect") {
        const body = await readJsonBody(req);
        const source = resolveRecentSource(runsDir, body.sourceId);
        const inspection = await inspectTableSource(source.sourcePath);
        rememberRecentSourceBestEffort(runsDir, source.sourcePath, source.fileName);
        sendJson(res, 200, {
          ok: true,
          data: {
            sourceId: source.id,
            filename: source.fileName,
            format: inspection.format,
            sheets: inspection.sheets,
            defaultSheet: inspection.defaultSheet ?? inspection.sheets[0] ?? null,
            sizeBytes: source.sizeBytes,
          },
        });
        return;
      }

      if (method === "POST" && pathname === "/api/sources/upload") {
        const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
        let safeFilename: string;
        let fileBytes: Buffer | undefined;
        let tempUploadPath: string | undefined;
        let sizeBytes = 0;
        let uploadRole: "primary" | "reference" | "table" = "primary";
        let rawRunId: unknown;

        try {
          if (contentType.startsWith("application/json")) {
            const jsonLimit = Math.ceil(maxUploadBytes * 1.4) + 16_384;
            const rawBuf = await readRawBodyWithLimit(req, jsonLimit);
            let parsed: Record<string, unknown>;
            try {
              const obj = JSON.parse(rawBuf.toString("utf8")) as unknown;
              if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
                throw new Error("not object");
              }
              parsed = obj as Record<string, unknown>;
            } catch {
              throw new ContractError("SCHEMA_INVALID", "Malformed JSON upload body");
            }
            if (parsed.role !== undefined) {
              if (parsed.role !== "primary" && parsed.role !== "reference" && parsed.role !== "table") {
                throw new ContractError("SCHEMA_INVALID", "role must be 'primary', 'reference', or 'table'");
              }
              uploadRole = parsed.role;
            }
            rawRunId = parsed.runId;
            safeFilename = sanitizeUploadedFilename(
              typeof parsed.filename === "string" ? parsed.filename : undefined,
            );
            if (typeof parsed.contentBase64 !== "string") {
              throw new ContractError("SCHEMA_INVALID", "Missing contentBase64 field");
            }
            fileBytes = Buffer.from(parsed.contentBase64, "base64");
            sizeBytes = fileBytes.length;
            if (sizeBytes > maxUploadBytes) {
              throw new PayloadTooLargeError(`Upload exceeds maximum allowed size (${maxUploadBytes} bytes)`);
            }
          } else {
            const rawRoleHeader = req.headers["x-upload-role"];
            const roleVal = (Array.isArray(rawRoleHeader) ? rawRoleHeader[0] : rawRoleHeader)?.trim().toLowerCase();
            if (roleVal && roleVal !== "primary" && roleVal !== "reference" && roleVal !== "table") {
              throw new ContractError("SCHEMA_INVALID", "X-Upload-Role must be 'primary', 'reference', or 'table'");
            }
            if (roleVal === "reference" || roleVal === "table") uploadRole = roleVal;
            const rawRunIdHeader = req.headers["x-run-id"];
            rawRunId = Array.isArray(rawRunIdHeader) ? rawRunIdHeader[0] : rawRunIdHeader;

            const rawHeader = req.headers["x-filename"];
            const headerVal = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
            safeFilename = sanitizeUploadedFilename(headerVal);
            const streamed = await streamRawBodyToTempFile(req, runsDir, maxUploadBytes);
            tempUploadPath = streamed.tempPath;
            sizeBytes = streamed.sizeBytes;
          }

          if (sizeBytes === 0) {
            throw new ContractError("SCHEMA_INVALID", "Uploaded file is empty");
          }

          const persistUploadedPayload = (destPath: string): void => {
            if (tempUploadPath) {
              fs.mkdirSync(path.dirname(destPath), { recursive: true });
              fs.renameSync(tempUploadPath, destPath);
              tempUploadPath = undefined;
              return;
            }
            if (!fileBytes) {
              throw new ContractError("SCHEMA_INVALID", "Missing upload payload");
            }
            writeFileAtomic(destPath, fileBytes);
          };

          if (uploadRole === "table") {
            const tableUploadResult = await withSessionLock(async () => {
              const hasExistingRunId = typeof rawRunId === "string" && rawRunId.trim().length > 0;
              const target = hasExistingRunId
                ? { ...resolveSafeRunDir(runsDir, rawRunId), createdByThisCall: false }
                : createExclusiveRunDir(runsDir, safeFilename);
              const { runId, runDir, createdByThisCall } = target;
              if (hasExistingRunId) {
                const manifestCheck = assertNoSymlinkPathInside(runsDir, path.join(runDir, "cases_manifest.json"));
                if (manifestCheck.exists) {
                  throw new ContractError("SCHEMA_INVALID", "Cannot stage additional tables into a finalized run");
                }
              }
              let savedPath: string | undefined;
              const stagedDir = path.join(runDir, "staged");
              try {
                if (!fs.existsSync(stagedDir)) {
                  fs.mkdirSync(stagedDir, { mode: 0o700 });
                }
                assertNoSymlinkInside(runsDir, stagedDir);
                const existingStaged = fs.readdirSync(stagedDir).filter((name) => {
                  if (name.startsWith(".")) return false;
                  try {
                    const st = fs.lstatSync(path.join(stagedDir, name));
                    return !st.isSymbolicLink() && st.isFile();
                  } catch {
                    return false;
                  }
                });
                if (existingStaged.length >= 11) {
                  throw new ContractError("SCHEMA_INVALID", "At most 11 tables can be uploaded per batch");
                }
                let storedName = safeFilename;
                let suffix = existingStaged.length + 1;
                while (fs.existsSync(path.join(stagedDir, storedName))) {
                  storedName = `t${suffix}_${safeFilename}`;
                  suffix += 1;
                }
                savedPath = path.join(stagedDir, storedName);
                persistUploadedPayload(savedPath);
                assertNoSymlinkInside(runsDir, savedPath);
                const inspection = await inspectTableSource(savedPath);
                const sourceId = rememberRecentSourceBestEffort(runsDir, savedPath, safeFilename);
                return {
                  runId,
                  role: "table" as const,
                  sourceId,
                  storedName,
                  filename: safeFilename,
                  format: inspection.format,
                  sheets: inspection.sheets,
                  defaultSheet: inspection.defaultSheet ?? inspection.sheets[0] ?? null,
                  sizeBytes,
                };
              } catch (err) {
                if (savedPath) fs.rmSync(savedPath, { force: true });
                if (createdByThisCall) {
                  fs.rmSync(runDir, { recursive: true, force: true });
                }
                if (err instanceof ContractError) throw err;
                const msg = scrubLocalPaths(err instanceof Error ? err.message : String(err), runsDir);
                throw new ContractError("SCHEMA_INVALID", `Source inspection failed: ${msg}`);
              }
            });
            sendJson(res, 200, { ok: true, data: tableUploadResult });
            return;
          }

          if (uploadRole === "reference") {
            const refUploadResult = await withSessionLock(async () => {
              const { runId, runDir } = resolveSafeRunDir(runsDir, rawRunId);
              const refsDir = path.join(runDir, "refs");
              if (!fs.existsSync(refsDir)) {
                fs.mkdirSync(refsDir, { mode: 0o700 });
              }
              assertNoSymlinkInside(runsDir, refsDir);
              const existingRefs = fs
                .readdirSync(refsDir)
                .filter((name) => {
                  if (name.startsWith(".")) return false;
                  try {
                    const st = fs.lstatSync(path.join(refsDir, name));
                    return !st.isSymbolicLink() && st.isFile();
                  } catch {
                    return false;
                  }
                });
              if (existingRefs.length >= 10) {
                throw new ContractError("SCHEMA_INVALID", "At most 10 reference tables can be uploaded per run");
              }
              let storedName = safeFilename;
              let suffix = existingRefs.length + 1;
              while (fs.existsSync(path.join(refsDir, storedName))) {
                storedName = `r${suffix}_${safeFilename}`;
                suffix += 1;
              }
              const savedPath = path.join(refsDir, storedName);
              persistUploadedPayload(savedPath);
              assertNoSymlinkInside(runsDir, savedPath);
              try {
                const inspection = await inspectTableSource(savedPath);
                return {
                  runId,
                  role: "reference" as const,
                  refFilename: storedName,
                  filename: safeFilename,
                  format: inspection.format,
                  sheets: inspection.sheets,
                  defaultSheet: inspection.defaultSheet ?? inspection.sheets[0] ?? null,
                  sizeBytes,
                };
              } catch (err) {
                fs.rmSync(savedPath, { force: true });
                const msg = scrubLocalPaths(err instanceof Error ? err.message : String(err), runsDir);
                throw new ContractError("SCHEMA_INVALID", `Source inspection failed: ${msg}`);
              }
            });
            sendJson(res, 200, { ok: true, data: refUploadResult });
            return;
          }

          const uploadResult = await withSessionLock(async () => {
            const { runId, runDir, createdByThisCall } = createExclusiveRunDir(runsDir, safeFilename);
            try {
              const sourceDir = path.join(runDir, "source");
              fs.mkdirSync(sourceDir, { mode: 0o700 });
              assertNoSymlinkInside(runsDir, sourceDir);
              const savedPath = path.join(sourceDir, safeFilename);
              persistUploadedPayload(savedPath);
              assertNoSymlinkInside(runsDir, savedPath);
              const inspection = await inspectTableSource(savedPath);
              const sourceId = rememberRecentSourceBestEffort(runsDir, savedPath, safeFilename);
              return {
                runId,
                sourceId,
                filename: safeFilename,
                format: inspection.format,
                sheets: inspection.sheets,
                defaultSheet: inspection.defaultSheet ?? inspection.sheets[0] ?? null,
                sizeBytes,
              };
            } catch (err) {
              if (createdByThisCall) {
                fs.rmSync(runDir, { recursive: true, force: true });
              }
              const msg = scrubLocalPaths(err instanceof Error ? err.message : String(err), runsDir);
              throw new ContractError("SCHEMA_INVALID", `Source inspection failed: ${msg}`);
            }
          });

          sendJson(res, 200, { ok: true, data: uploadResult });
          return;
        } finally {
          if (tempUploadPath) {
            fs.rmSync(tempUploadPath, { force: true });
          }
        }
      }

      if (method === "POST" && pathname === "/api/sources/inspect-path") {
        const body = await readJsonBody(req);
        const { absPath, stat } = validateLocalSourcePath(runsDir, body.path);
        if (!isSupportedTableExtension(absPath)) {
          throw new ContractError(
            "SCHEMA_INVALID",
            `Unsupported file extension. Supported: ${SUPPORTED_TABLE_EXTENSIONS.join(", ")}`,
          );
        }
        let inspection: Awaited<ReturnType<typeof inspectTableSource>>;
        try {
          inspection = await inspectTableSource(absPath);
        } catch (err) {
          const msg = scrubLocalPaths(err instanceof Error ? err.message : String(err), runsDir);
          throw new ContractError("SCHEMA_INVALID", `Source inspection failed: ${msg}`);
        }
        sendJson(res, 200, {
          ok: true,
          data: {
            sourceId: rememberRecentSourceBestEffort(runsDir, absPath),
            filename: path.basename(absPath),
            format: inspection.format,
            sheets: inspection.sheets,
            defaultSheet: inspection.defaultSheet ?? inspection.sheets[0] ?? null,
            sizeBytes: stat.size,
          },
        });
        return;
      }

      if (method === "POST" && pathname === "/api/session/open") {
        const body = await readJsonBody(req);
        const mode = body.mode;
        if (mode !== "upload" && mode !== "path" && mode !== "run") {
          throw new ContractError("SCHEMA_INVALID", "mode must be one of: upload, path, run");
        }

        const privacyMode: PrivacyMode =
          body.privacyMode === undefined
            ? "offline"
            : isValidPrivacyMode(body.privacyMode)
              ? body.privacyMode
              : (() => {
                  throw new ContractError("SCHEMA_INVALID", "Invalid privacyMode");
                })();
        const strategy =
          body.strategy === undefined
            ? "non-ai"
            : body.strategy === "non-ai" || body.strategy === "single"
              ? body.strategy
              : (() => {
                  throw new ContractError("SCHEMA_INVALID", "Invalid strategy");
                })();
        const distillMode: "offline" | "redacted" | "local-llm" =
          body.distillMode === undefined
            ? defaultDistillMode
            : isValidPrivacyMode(body.distillMode)
              ? body.distillMode
              : (() => {
                  throw new ContractError("SCHEMA_INVALID", "Invalid distillMode");
                })();
        const modelId =
          typeof body.model === "string" && body.model.trim()
            ? body.model.trim().slice(0, 128)
            : defaultModelId;
        const includeCanary = body.includeCanary === true;
        const sheet: string | number | undefined =
          typeof body.sheet === "number" && Number.isInteger(body.sheet)
            ? body.sheet
            : preserveSheetName(body.sheet);

        if ((mode === "upload" || mode === "path") && strategy === "single" && privacyMode === "offline") {
          sendJson(res, 400, {
            ok: false,
            error: {
              code: "PRIVACY_MODE_VIOLATION",
              message:
                "PRIVACY_MODE_VIOLATION: Privacy mode 'offline' forbids single-agent LLM strategy. Switch to 'redacted' or 'local-llm', or use 'non-ai'.",
            },
          });
          return;
        }
        if ((mode === "upload" || mode === "path") && strategy === "single") {
          try {
            assertCompliantLlmConfig(getEffectiveLlmEndpoint(), modelId, privacyMode, {
              allowCustomEndpoint: llmAllowCustomEndpoint,
            });
          } catch (err) {
            throw new ContractError(
              "OUTBOUND_BLOCKED",
              err instanceof Error ? err.message : String(err),
            );
          }
        }

        const activeTaskId = beginTaskProgress(
          mode === "run" ? "restore" : "scan",
          mode === "run" ? "加载历史任务" : "准备体检环境",
          mode === "run" ? "正在打开历史运行产物…" : "正在等待会话调度与初始化工作区…",
          mode === "run" ? 2 : 5,
        );
        if (mode !== "run") scanControllers.set(activeTaskId, new AbortController());
        let openData: unknown;
        try {
          openData = await withSessionLock(async () => {
            await scanCheckpoint(activeTaskId);
            if (mode === "run") {
              updateTaskProgress(activeTaskId, {
                stepIndex: 1,
                stepTotal: 2,
                percent: 45,
                stageLabel: "加载历史任务",
                detailLabel: "读取案卷清单、规则库与只读工作区…",
                log: "开始恢复历史任务目录",
              });
              return openExistingRunIntoSession({
                runId: typeof body.runId === "string" ? body.runId : "",
                requestedSheet: sheet,
                distillMode,
                modelId,
                includeCanary,
              });
            }

            let rulesPath: string | undefined;
            if (typeof body.rulesPath === "string" && body.rulesPath.trim()) {
              const candidateRules = expandLocalPath(body.rulesPath);
              if (isLexicallyInside(runsDir, candidateRules)) {
                const check = assertNoSymlinkPathInside(runsDir, candidateRules);
                if (check.exists) rulesPath = candidateRules;
              } else if (fs.existsSync(candidateRules)) {
                const rStat = fs.lstatSync(candidateRules);
                if (rStat.isSymbolicLink()) {
                  throw new ContractError("SCHEMA_INVALID", "Symlink rules path is not allowed");
                }
                rulesPath = candidateRules;
              }
            }

            const resolveSheetFromInspection = (
              insp: { sheets: string[]; defaultSheet?: string },
              requestedSheet: string | number | undefined,
            ): string | null => {
              if (requestedSheet !== undefined) {
                if (
                  insp.sheets.length > 0 &&
                  typeof requestedSheet === "number" &&
                  requestedSheet >= 0 &&
                  requestedSheet < insp.sheets.length
                ) {
                  return insp.sheets[requestedSheet];
                }
                if (
                  insp.sheets.length > 0 &&
                  typeof requestedSheet === "string" &&
                  !insp.sheets.includes(requestedSheet) &&
                  /^\d+$/.test(requestedSheet)
                ) {
                  const idx = Number.parseInt(requestedSheet, 10);
                  return idx >= 0 && idx < insp.sheets.length ? insp.sheets[idx] : String(requestedSheet);
                }
                return String(requestedSheet);
              }
              if (insp.defaultSheet) return insp.defaultSheet;
              if (insp.sheets.length > 0) return insp.sheets[0];
              return null;
            };

            const openEqualTableGroup = async (
              items: Array<{
                runId: string;
                outDir: string;
                sourcePath: string;
                displayName: string;
                requestedSheet?: string | number;
                resolvedSheetName: string | null;
                inspectedSheets: string[];
                createdDir?: string;
              }>,
            ) => {
              const groupId = `grp-${randomUUID()}`;
              const groupMembers: TableGroupMemberMeta[] = [];
              let firstResult: Awaited<ReturnType<typeof diagnoseAndCompileTableRun>> | null = null;
              try {
                for (let i = 0; i < items.length; i += 1) {
                  await scanCheckpoint(activeTaskId);
                  const item = items[i];
                  const peerRefPaths = items
                    .filter((_, idx) => idx !== i)
                    .map((peer) => peer.sourcePath);
                  const compiled = await diagnoseAndCompileTableRun({
                    runId: item.runId,
                    outDir: item.outDir,
                    sourcePath: item.sourcePath,
                    sheet: item.requestedSheet,
                    effectiveSheetName: item.resolvedSheetName,
                    availableSheetsHint: item.inspectedSheets,
                    referencePaths: peerRefPaths,
                    privacyMode,
                    strategy,
                    modelId,
                    distillMode,
                    rulesPath,
                    includeCanary,
                    progress: {
                      taskId: activeTaskId,
                      tableIndex: i,
                      tableTotal: items.length,
                      fileName: item.displayName,
                    },
                  });
                groupMembers.push({
                  runId: item.runId,
                  fileName: item.displayName,
                  sourceFormat: compiled.nextSession.sourceFormat,
                  sheetName: compiled.nextSession.sheetName,
                });
                if (i === 0) {
                  firstResult = compiled;
                } else if (compiled.nextSession.ws) {
                  try {
                    await compiled.nextSession.ws.close();
                  } catch {
                    // Ignore peer workspace close error
                  }
                  compiled.nextSession.ws = undefined;
                  compiled.nextSession.ownsWs = false;
                }
              }

              const createdAt = new Date().toISOString();
              for (let i = 0; i < items.length; i += 1) {
                const gmPath = path.join(items[i].outDir, GROUP_MANIFEST_FILENAME);
                assertNoSymlinkPathInside(runsDir, gmPath);
                const payload: TableGroupManifestFile = {
                  schema: "dataclinic.table-group/v1",
                  groupId,
                  groupIndex: i,
                  createdAt,
                  members: groupMembers,
                };
                writeFileAtomic(gmPath, JSON.stringify(payload, null, 2));
              }

              if (!firstResult) {
                throw new ContractError("SCHEMA_INVALID", "Multi-table compilation produced no primary session");
              }

              await scanCheckpoint(activeTaskId);

              const prevSession = activeSession;
              activeSession = firstResult.nextSession;
              activeTableGroup = { groupId, members: groupMembers };
              sessionEpoch += 1;
              if (prevSession) sessionSwitchCount += 1;

              if (prevSession?.ownsWs && prevSession.ws && prevSession.ws !== firstResult.nextSession.ws) {
                try {
                  await prevSession.ws.close();
                } catch {
                  // Ignore old workspace close errors
                }
              }

              broadcast("session_changed", {
                sessionId: firstResult.nextSession.sessionId,
                runId: firstResult.nextSession.runId,
                sourceFile: firstResult.nextSession.sourceDisplayName,
                sourceFormat: firstResult.nextSession.sourceFormat,
                sheetName: firstResult.nextSession.sheetName,
              });

              return {
                ...firstResult.summary,
                tableGroup: buildLiveTableGroupState(),
              };
            } catch (err) {
              if (firstResult?.nextSession?.ws) {
                try {
                  await firstResult.nextSession.ws.close();
                } catch {
                  // Ignore close failure during rollback
                }
              }
              for (const item of items) {
                if (item.createdDir) {
                  fs.rmSync(item.createdDir, { recursive: true, force: true });
                }
              }
              throw err;
            }
          };

          if (mode === "upload" && body.tables !== undefined) {
            if (!Array.isArray(body.tables) || body.tables.length === 0 || body.tables.length > 11) {
              throw new ContractError("SCHEMA_INVALID", "tables must contain between 1 and 11 entries");
            }
            const staging = resolveSafeRunDir(runsDir, body.runId);
            const stagingManifestCheck = assertNoSymlinkPathInside(
              runsDir,
              path.join(staging.runDir, "cases_manifest.json"),
            );
            if (stagingManifestCheck.exists) {
              throw new ContractError("SCHEMA_INVALID", "Staging runId is already finalized");
            }
            const stagedDir = path.join(staging.runDir, "staged");
            assertNoSymlinkInside(runsDir, stagedDir);

            const stagedEntries: Array<{
              stagedFile: string;
              displayName: string;
              requestedSheet?: string | number;
              resolvedSheetName: string | null;
              inspectedSheets: string[];
            }> = [];
            for (const rawEntry of body.tables) {
              if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
                throw new ContractError("SCHEMA_INVALID", "Each entry in tables must be an object");
              }
              const entryObj = rawEntry as {
                storedName?: unknown;
                filename?: unknown;
                sheet?: unknown;
              };
              const safeStoredName = sanitizeUploadedFilename(
                typeof entryObj.storedName === "string" ? entryObj.storedName : undefined,
              );
              const displayName =
                typeof entryObj.filename === "string" && entryObj.filename.trim()
                  ? sanitizeUploadedFilename(entryObj.filename)
                  : safeStoredName;
              const entrySheet: string | number | undefined =
                typeof entryObj.sheet === "number" && Number.isInteger(entryObj.sheet)
                  ? entryObj.sheet
                  : preserveSheetName(entryObj.sheet);
              const stagedFile = path.join(stagedDir, safeStoredName);
              const check = assertNoSymlinkPathInside(runsDir, stagedFile);
              if (!check.exists || !check.isFile || !isSupportedTableExtension(stagedFile)) {
                throw new ContractError("SCHEMA_INVALID", `Staged table file not found: ${safeStoredName}`);
              }
              const insp = await inspectTableSource(stagedFile);
              stagedEntries.push({
                stagedFile,
                displayName,
                requestedSheet: entrySheet,
                resolvedSheetName: resolveSheetFromInspection(insp, entrySheet),
                inspectedSheets: insp.sheets,
              });
            }

            if (stagedEntries.length === 1) {
              const single = stagedEntries[0];
              const singleSourceDir = path.join(staging.runDir, "source");
              fs.mkdirSync(singleSourceDir, { mode: 0o700, recursive: true });
              assertNoSymlinkInside(runsDir, singleSourceDir);
              const targetSourcePath = path.join(singleSourceDir, single.displayName);
              writeFileAtomic(targetSourcePath, fs.readFileSync(single.stagedFile));
              assertNoSymlinkInside(runsDir, targetSourcePath);
              try {
                const summary = await diagnoseAndCompileIntoSession({
                  runId: staging.runId,
                  outDir: staging.runDir,
                  sourcePath: targetSourcePath,
                  sheet: single.requestedSheet,
                  effectiveSheetName: single.resolvedSheetName,
                  availableSheetsHint: single.inspectedSheets,
                  privacyMode,
                  strategy,
                  modelId,
                  distillMode,
                  rulesPath,
                  includeCanary,
                  progress: {
                    taskId: activeTaskId,
                    tableIndex: 0,
                    tableTotal: 1,
                    fileName: path.basename(targetSourcePath),
                  },
                });
                return summary;
              } catch (err) {
                fs.rmSync(singleSourceDir, { recursive: true, force: true });
                throw err;
              }
            }

            const preparedMembers: Array<{
              runId: string;
              outDir: string;
              sourcePath: string;
              displayName: string;
              requestedSheet?: string | number;
              resolvedSheetName: string | null;
              inspectedSheets: string[];
              createdDir?: string;
            }> = [];
            try {
              for (const entry of stagedEntries) {
                const created = createExclusiveRunDir(runsDir, entry.displayName);
                const memberSourceDir = path.join(created.runDir, "source");
                fs.mkdirSync(memberSourceDir, { mode: 0o700, recursive: true });
                assertNoSymlinkInside(runsDir, memberSourceDir);
                const targetSourcePath = path.join(memberSourceDir, entry.displayName);
                writeFileAtomic(targetSourcePath, fs.readFileSync(entry.stagedFile));
                assertNoSymlinkInside(runsDir, targetSourcePath);
                preparedMembers.push({
                  runId: created.runId,
                  outDir: created.runDir,
                  sourcePath: targetSourcePath,
                  displayName: entry.displayName,
                  requestedSheet: entry.requestedSheet,
                  resolvedSheetName: entry.resolvedSheetName,
                  inspectedSheets: entry.inspectedSheets,
                  createdDir: created.runDir,
                });
              }
              const groupResp = await openEqualTableGroup(preparedMembers);
              fs.rmSync(staging.runDir, { recursive: true, force: true });
              return groupResp;
            } catch (err) {
              for (const m of preparedMembers) {
                if (m.createdDir && fs.existsSync(m.createdDir)) {
                  fs.rmSync(m.createdDir, { recursive: true, force: true });
                }
              }
              throw err;
            }
          }

          if (mode === "path" && body.paths !== undefined) {
            if (!Array.isArray(body.paths) || body.paths.length === 0 || body.paths.length > 11) {
              throw new ContractError("SCHEMA_INVALID", "paths must contain between 1 and 11 entries");
            }
            const resolvedPathEntries: Array<{
              absPath: string;
              displayName: string;
              requestedSheet?: string | number;
              resolvedSheetName: string | null;
              inspectedSheets: string[];
            }> = [];
            const seenSources = new Set<string>();
            for (const rawItem of body.paths) {
              const entryObj = rawItem && typeof rawItem === "object" && !Array.isArray(rawItem)
                ? rawItem as { path?: unknown; sourceId?: unknown; stagedRunId?: unknown; storedName?: unknown; filename?: unknown; sheet?: unknown }
                : undefined;
              const rawPathStr =
                typeof rawItem === "string"
                  ? rawItem
                  : entryObj?.path;
              const rawItemSheet = entryObj?.sheet;
              const entrySheet: string | number | undefined =
                typeof rawItemSheet === "number" && Number.isInteger(rawItemSheet)
                  ? rawItemSheet
                  : preserveSheetName(rawItemSheet);
              const sourcesSpecified = Number(rawPathStr !== undefined) + Number(entryObj?.sourceId !== undefined) + Number(entryObj?.stagedRunId !== undefined);
              if (sourcesSpecified !== 1) throw new ContractError("SCHEMA_INVALID", "Each table must identify exactly one source");
              let sourcePath: unknown = rawPathStr;
              let displayName: string | undefined;
              if (entryObj?.sourceId !== undefined) {
                const recent = resolveRecentSource(runsDir, entryObj.sourceId);
                sourcePath = recent.sourcePath;
                displayName = recent.fileName;
              } else if (entryObj?.stagedRunId !== undefined) {
                const staging = resolveSafeRunDir(runsDir, entryObj.stagedRunId);
                const storedName = sanitizeUploadedFilename(typeof entryObj.storedName === "string" ? entryObj.storedName : undefined);
                sourcePath = path.join(staging.runDir, "staged", storedName);
                displayName = typeof entryObj.filename === "string" ? sanitizeUploadedFilename(entryObj.filename) : storedName;
              }
              const { absPath } = validateLocalSourcePath(runsDir, sourcePath);
              if (!isSupportedTableExtension(absPath)) {
                throw new ContractError(
                  "SCHEMA_INVALID",
                  `Unsupported file extension. Supported: ${SUPPORTED_TABLE_EXTENSIONS.join(", ")}`,
                );
              }
              let insp: Awaited<ReturnType<typeof inspectTableSource>>;
              try {
                insp = await inspectTableSource(absPath);
              } catch (err) {
                const msg = scrubLocalPaths(err instanceof Error ? err.message : String(err), runsDir);
                throw new ContractError("SCHEMA_INVALID", `Source inspection failed: ${msg}`);
              }
              const resolvedSheetName = resolveSheetFromInspection(insp, entrySheet);
              const sourceKey = `${fs.realpathSync(absPath)}::${resolvedSheetName ?? ""}`;
              if (seenSources.has(sourceKey)) throw new ContractError("SCHEMA_INVALID", "同一张表已加入，请移除重复项");
              seenSources.add(sourceKey);
              resolvedPathEntries.push({
                absPath,
                displayName: displayName || path.basename(absPath) || "dataset",
                requestedSheet: entrySheet,
                resolvedSheetName,
                inspectedSheets: insp.sheets,
              });
            }

            if (resolvedPathEntries.length === 1) {
              const single = resolvedPathEntries[0];
              const created = createExclusiveRunDir(runsDir, single.displayName);
              try {
                return await diagnoseAndCompileIntoSession({
                  runId: created.runId,
                  outDir: created.runDir,
                  sourcePath: single.absPath,
                  sheet: single.requestedSheet ?? sheet,
                  effectiveSheetName: single.resolvedSheetName,
                  availableSheetsHint: single.inspectedSheets,
                  privacyMode,
                  strategy,
                  modelId,
                  distillMode,
                  rulesPath,
                  includeCanary,
                  progress: {
                    taskId: activeTaskId,
                    tableIndex: 0,
                    tableTotal: 1,
                    fileName: single.displayName,
                  },
                });
              } catch (err) {
                if (fs.existsSync(created.runDir)) {
                  fs.rmSync(created.runDir, { recursive: true, force: true });
                }
                throw err;
              }
            }

            const preparedMembers: Array<{
              runId: string;
              outDir: string;
              sourcePath: string;
              displayName: string;
              requestedSheet?: string | number;
              resolvedSheetName: string | null;
              inspectedSheets: string[];
              createdDir?: string;
            }> = [];
            try {
              for (const entry of resolvedPathEntries) {
                const created = createExclusiveRunDir(runsDir, entry.displayName);
                preparedMembers.push({
                  runId: created.runId,
                  outDir: created.runDir,
                  sourcePath: entry.absPath,
                  displayName: entry.displayName,
                  requestedSheet: entry.requestedSheet,
                  resolvedSheetName: entry.resolvedSheetName,
                  inspectedSheets: entry.inspectedSheets,
                  createdDir: created.runDir,
                });
              }
              return await openEqualTableGroup(preparedMembers);
            } catch (err) {
              for (const m of preparedMembers) {
                if (m.createdDir && fs.existsSync(m.createdDir)) {
                  fs.rmSync(m.createdDir, { recursive: true, force: true });
                }
              }
              throw err;
            }
          }

          const resolvedReferencePaths: string[] = [];
          if (body.referencePaths !== undefined) {
            if (!Array.isArray(body.referencePaths)) {
              throw new ContractError("SCHEMA_INVALID", "referencePaths must be an array");
            }
            for (const rawRefPath of body.referencePaths) {
              const { absPath } = validateLocalSourcePath(runsDir, rawRefPath);
              if (!isSupportedTableExtension(absPath)) {
                throw new ContractError(
                  "SCHEMA_INVALID",
                  `Unsupported reference file extension. Supported: ${SUPPORTED_TABLE_EXTENSIONS.join(", ")}`,
                );
              }
              resolvedReferencePaths.push(absPath);
            }
          }

          let runId: string;
          let outDir: string;
          let sourcePath: string;
          let createdByThisCall = false;
          let inspectedSheets: string[] = [];
          let resolvedSheetName: string | null = null;

          if (mode === "upload") {
            const resolved = resolveSafeRunDir(runsDir, body.runId);
            runId = resolved.runId;
            outDir = resolved.runDir;
            sourcePath = findUploadedSourceFile(runsDir, outDir);
            if (body.referenceFiles !== undefined) {
              if (!Array.isArray(body.referenceFiles)) {
                throw new ContractError("SCHEMA_INVALID", "referenceFiles must be an array");
              }
              const refsDir = path.join(outDir, "refs");
              assertNoSymlinkPathInside(runsDir, refsDir);
              for (const rawRefFile of body.referenceFiles) {
                if (typeof rawRefFile !== "string" || !rawRefFile.trim()) {
                  throw new ContractError("SCHEMA_INVALID", "referenceFiles entries must be non-empty strings");
                }
                const safeRefName = sanitizeUploadedFilename(rawRefFile);
                const refFilePath = path.join(refsDir, safeRefName);
                const check = assertNoSymlinkPathInside(runsDir, refFilePath);
                if (!check.exists || !check.isFile || !isSupportedTableExtension(refFilePath)) {
                  throw new ContractError("SCHEMA_INVALID", `Uploaded reference file not found: ${safeRefName}`);
                }
                resolvedReferencePaths.push(refFilePath);
              }
            } else {
              resolvedReferencePaths.push(...collectExistingRefFilesFromRun(runsDir, outDir));
            }
            if (resolvedReferencePaths.length > 10) {
              throw new ContractError("SCHEMA_INVALID", "At most 10 reference tables can be attached");
            }
            const insp = await inspectTableSource(sourcePath);
            inspectedSheets = insp.sheets;
            resolvedSheetName = resolveSheetFromInspection(insp, sheet);

            // Never overwrite an already-initialized upload run's manifest/decisions/artifacts.
            const existingManifestPath = path.join(outDir, "cases_manifest.json");
            if (fs.existsSync(existingManifestPath)) {
              assertNoSymlinkInside(runsDir, existingManifestPath);
              const liveUploadHash = createHash("sha256").update(fs.readFileSync(sourcePath)).digest("hex");
              const existingReportPath = path.join(outDir, "report.json");
              let existingSheet: string | null = null;
              let existingPrivacyMode: PrivacyMode = "offline";
              let existingStrategy: "non-ai" | "single" | null = null;
              let existingSourceHash: string | null = null;
              let existingRefsNormalized: string[] = [];
              if (fs.existsSync(existingReportPath)) {
                assertNoSymlinkInside(runsDir, existingReportPath);
                try {
                  const rep = JSON.parse(fs.readFileSync(existingReportPath, "utf8")) as {
                    sheetName?: string | null;
                    strategyId?: string;
                    privacyMode?: PrivacyMode;
                    sourceHash?: string;
                    referenceSources?: string[];
                    profile?: { sheetName?: string; sourceHash?: string };
                  };
                  existingSheet = rep.sheetName ?? rep.profile?.sheetName ?? null;
                  existingStrategy = normalizeScanStrategy(rep.strategyId);
                  existingSourceHash = rep.profile?.sourceHash ?? rep.sourceHash ?? null;
                  existingRefsNormalized = Array.isArray(rep.referenceSources)
                    ? rep.referenceSources.map((p) => path.resolve(p))
                    : [];
                  if (rep.privacyMode) existingPrivacyMode = rep.privacyMode;
                } catch {
                  // Fall through to safe sibling allocation if report is unreadable
                }
              }
              const reqRefsNormalized = resolvedReferencePaths.map((p) => path.resolve(p));
              const sameRefs =
                existingRefsNormalized.length === reqRefsNormalized.length &&
                existingRefsNormalized.every((p, idx) => p === reqRefsNormalized[idx]);
              const sameSheet =
                resolvedSheetName === null ||
                existingSheet === null ||
                resolvedSheetName === existingSheet;
              const sameScanConfig =
                existingStrategy !== null &&
                existingStrategy === strategy &&
                privacyMode === existingPrivacyMode;
              const sameSourceHash = existingSourceHash !== null && existingSourceHash === liveUploadHash;
              if (sameSheet && sameScanConfig && sameSourceHash && sameRefs) {
                return openExistingRunIntoSession({
                  runId,
                  requestedSheet: resolvedSheetName ?? undefined,
                  distillMode,
                  modelId,
                  includeCanary,
                });
              }
              // Different sheet, scan config, refs, or modified upload bytes: reuse matching sibling or allocate an isolated sibling run dir.
              const matchedRunId =
                reqRefsNormalized.length === 0
                  ? findExistingRunForSheet(
                      runsDir,
                      sourcePath,
                      liveUploadHash,
                      resolvedSheetName,
                      { strategy, privacyMode },
                    )
                  : undefined;
              if (matchedRunId) {
                return openExistingRunIntoSession({
                  runId: matchedRunId,
                  requestedSheet: resolvedSheetName ?? undefined,
                  distillMode,
                  modelId,
                  includeCanary,
                });
              }
              const created = createExclusiveRunDir(runsDir, path.basename(sourcePath));
              runId = created.runId;
              outDir = created.runDir;
              createdByThisCall = created.createdByThisCall;
            }
          } else {
            if (resolvedReferencePaths.length > 10) {
              throw new ContractError("SCHEMA_INVALID", "At most 10 reference tables can be attached");
            }
            const { absPath } = validateLocalSourcePath(runsDir, body.path);
            if (!isSupportedTableExtension(absPath)) {
              throw new ContractError(
                "SCHEMA_INVALID",
                `Unsupported file extension. Supported: ${SUPPORTED_TABLE_EXTENSIONS.join(", ")}`,
              );
            }
            let insp: Awaited<ReturnType<typeof inspectTableSource>>;
            try {
              insp = await inspectTableSource(absPath);
            } catch (err) {
              const msg = scrubLocalPaths(err instanceof Error ? err.message : String(err), runsDir);
              throw new ContractError("SCHEMA_INVALID", `Source inspection failed: ${msg}`);
            }
            inspectedSheets = insp.sheets;
            resolvedSheetName = resolveSheetFromInspection(insp, sheet);
            const created = createExclusiveRunDir(runsDir, path.basename(absPath));
            runId = created.runId;
            outDir = created.runDir;
            createdByThisCall = created.createdByThisCall;
            sourcePath = absPath;
          }

          try {
            return await diagnoseAndCompileIntoSession({
              runId,
              outDir,
              sourcePath,
              sheet,
              effectiveSheetName: resolvedSheetName,
              availableSheetsHint: inspectedSheets,
              referencePaths: resolvedReferencePaths,
              privacyMode,
              strategy,
              modelId,
              distillMode,
              rulesPath,
              includeCanary,
              progress: {
                taskId: activeTaskId,
                tableIndex: 0,
                tableTotal: 1,
                fileName: path.basename(sourcePath),
              },
            });
          } catch (err) {
            if (createdByThisCall) {
              fs.rmSync(outDir, { recursive: true, force: true });
            }
            throw err;
          }
          });
          finishTaskProgress(
            activeTaskId,
            mode === "run" ? "历史任务已就绪" : "体检与编译完成",
            mode === "run" ? "已恢复案卷与只读工作区" : "已生成洁净视图、案卷与哈希链凭单",
            mode === "run" ? "历史任务恢复完成" : "全部表格体检与闸门编译完成",
          );
        } catch (err) {
          if (scanControllers.get(activeTaskId)?.signal.aborted || err instanceof StudioScanCancelled) {
            cancelTaskProgress(activeTaskId);
            sendJson(res, 409, { ok: false, error: { code: "TASK_CANCELLED", message: "体检已取消" } });
            return;
          }
          failTaskProgress(activeTaskId, err);
          throw err;
        } finally {
          scanControllers.delete(activeTaskId);
        }

        sendJson(res, 200, { ok: true, data: openData });
        return;
      }

      if (method === "POST" && pathname === "/api/session/switch-table") {
        const body = await readJsonBody(req);
        const { runId: targetRunId } = resolveSafeRunDir(runsDir, body.runId);
        const switchedData = await withSessionLock(async () => {
          if (activeSession?.runId === targetRunId) {
            const rawCases = activeSession.caseStore.read();
            const liveHealth = buildLiveHealthSummary(activeSession, rawCases);
            const pendingCount = rawCases.filter(
              (c) => c.status === "AWAITING_HUMAN" || c.status === "RULE_DRAFTED",
            ).length;
            return {
              sessionId: activeSession.sessionId,
              runId: activeSession.runId,
              sourceFile: activeSession.sourceDisplayName,
              sourceFormat: activeSession.sourceFormat,
              sheetName: activeSession.sheetName,
              availableSheets: [...activeSession.availableSheets],
              healthIndex: liveHealth,
              pendingCount,
              tableGroup: buildLiveTableGroupState(),
            };
          }
          const opened = await openExistingRunIntoSession({
            runId: targetRunId,
            distillMode: defaultDistillMode,
            modelId: defaultModelId,
            includeCanary: activeSession?.includeCanary ?? false,
          });
          return {
            ...opened,
            tableGroup: buildLiveTableGroupState(),
          };
        });
        sendJson(res, 200, { ok: true, data: switchedData });
        return;
      }

      if (method === "POST" && pathname === "/api/session/settings") {
        const body = await readJsonBody(req);
        let nextDistillMode: PrivacyMode | undefined;
        if (body.distillMode !== undefined) {
          if (!isValidPrivacyMode(body.distillMode)) {
            throw new ContractError(
              "SCHEMA_INVALID",
              "Invalid distillMode. Expected one of: offline, redacted, local-llm",
            );
          }
          nextDistillMode = body.distillMode;
        }
        let nextModelId: string | undefined;
        if (body.modelId !== undefined) {
          if (typeof body.modelId !== "string" || !body.modelId.trim() || body.modelId.length > 128) {
            throw new ContractError("SCHEMA_INVALID", "Invalid modelId");
          }
          nextModelId = body.modelId.trim();
        }
        const requestedSheet: string | number | undefined =
          typeof body.sheet === "number" && Number.isInteger(body.sheet)
            ? body.sheet
            : preserveSheetName(body.sheet);

        const expectedEpoch = sessionEpoch;
        const expectedSessionId = activeSession?.sessionId ?? null;

        const settingsData = await withSessionLock(async () => {
          if (requestedSheet !== undefined) {
            const session = assertSessionEpoch(expectedEpoch, expectedSessionId);
            assertRequestedSessionMatch(session, req, body, { requireIdentityWhenSwitched: true });
            if (!session.sourcePath) {
              throw new ContractError("SCHEMA_INVALID", "Active session has no sourcePath to switch worksheet");
            }
            const liveSourceSha256 = computeActualSourceSha256(session);
            const insp = await inspectTableSource(session.sourcePath);

            let targetSheetName: string;
            if (insp.sheets.length > 0) {
              if (typeof requestedSheet === "number") {
                if (requestedSheet < 0 || requestedSheet >= insp.sheets.length) {
                  throw new ContractError("SCHEMA_INVALID", `Sheet index ${requestedSheet} out of range`);
                }
                targetSheetName = insp.sheets[requestedSheet];
              } else if (insp.sheets.includes(requestedSheet)) {
                targetSheetName = requestedSheet;
              } else if (/^\d+$/.test(requestedSheet)) {
                const idx = Number.parseInt(requestedSheet, 10);
                if (idx < 0 || idx >= insp.sheets.length) {
                  throw new ContractError("SCHEMA_INVALID", `Sheet index ${requestedSheet} out of range`);
                }
                targetSheetName = insp.sheets[idx];
              } else {
                throw new ContractError("SCHEMA_INVALID", `Sheet '${requestedSheet}' not found in workbook`);
              }
            } else {
              if (
                session.availableSheets.length > 0 &&
                !session.availableSheets.includes(String(requestedSheet))
              ) {
                throw new ContractError("SCHEMA_INVALID", `Sheet '${String(requestedSheet)}' not found`);
              }
              targetSheetName = String(requestedSheet);
            }

            if (nextDistillMode !== undefined) {
              defaultDistillMode = nextDistillMode;
              session.distillMode = nextDistillMode;
              invalidateDeliveryPack(session);
            }
            if (nextModelId !== undefined) {
              defaultModelId = nextModelId;
              session.modelId = nextModelId;
              invalidateDeliveryPack(session);
            }

            if (targetSheetName !== (session.sheetName ?? "")) {
              invalidateDeliveryPack(session);
              const wbKey = `${path.resolve(session.sourcePath)}::${liveSourceSha256}::${session.privacyMode}`;
              let sheetHistory = workbookSheetRuns.get(wbKey);
              if (!sheetHistory) {
                sheetHistory = new Map<string, { runId: string; strategy: "non-ai" | "single" }>();
                workbookSheetRuns.set(wbKey, sheetHistory);
              }
              if (session.runId && session.sheetName) {
                sheetHistory.set(session.sheetName, {
                  runId: session.runId,
                  strategy: session.scanStrategy,
                });
              }

              let rememberedRunId: string | null = null;
              const candidateRemembered = sheetHistory.get(targetSheetName);
              if (candidateRemembered) {
                try {
                  const { runDir: remDir } = resolveSafeRunDir(runsDir, candidateRemembered.runId);
                  const remReportPath = path.join(remDir, "report.json");
                  const remManifestPath = path.join(remDir, "cases_manifest.json");
                  assertNoSymlinkInside(runsDir, remReportPath);
                  assertNoSymlinkInside(runsDir, remManifestPath);
                  const remRep = JSON.parse(fs.readFileSync(remReportPath, "utf8")) as {
                    sourcePath?: string;
                    sourceHash?: string;
                    strategyId?: string;
                    privacyMode?: PrivacyMode;
                    sheetName?: string | null;
                    profile?: { sheetName?: string; sourceHash?: string };
                  };
                  const remHash = remRep.profile?.sourceHash ?? remRep.sourceHash;
                  const remSheet = remRep.sheetName ?? remRep.profile?.sheetName ?? null;
                  const remPrivacy: PrivacyMode = remRep.privacyMode ?? "offline";
                  const remStrategy = normalizeScanStrategy(remRep.strategyId);
                  if (
                    typeof remRep.sourcePath === "string" &&
                    path.resolve(remRep.sourcePath) === path.resolve(session.sourcePath) &&
                    remHash === liveSourceSha256 &&
                    remSheet === targetSheetName &&
                    remPrivacy === session.privacyMode &&
                    remStrategy === candidateRemembered.strategy
                  ) {
                    rememberedRunId = candidateRemembered.runId;
                  }
                } catch {
                  sheetHistory.delete(targetSheetName);
                }
              }

              const existingRunId =
                rememberedRunId ??
                findExistingRunForSheet(
                  runsDir,
                  session.sourcePath,
                  liveSourceSha256,
                  targetSheetName,
                  { strategy: "non-ai", privacyMode: session.privacyMode },
                );
              if (existingRunId) {
                await openExistingRunIntoSession({
                  runId: existingRunId,
                  distillMode: session.distillMode,
                  modelId: session.modelId,
                  includeCanary: session.includeCanary,
                });
                if (activeSession?.runId && activeSession.sheetName) {
                  sheetHistory.set(activeSession.sheetName, {
                    runId: activeSession.runId,
                    strategy: activeSession.scanStrategy,
                  });
                }
              } else {
                const created = createExclusiveRunDir(runsDir, path.basename(session.sourcePath));
                try {
                  await diagnoseAndCompileIntoSession({
                    runId: created.runId,
                    outDir: created.runDir,
                    sourcePath: session.sourcePath,
                    sheet: targetSheetName,
                    effectiveSheetName: targetSheetName,
                    availableSheetsHint:
                      insp.sheets.length > 0 ? insp.sheets : [...session.availableSheets],
                    referencePaths: session.ws?.getReferenceProfiles().map((r) => r.sourcePath),
                    privacyMode: session.privacyMode,
                    strategy: "non-ai",
                    modelId: session.modelId,
                    distillMode: session.distillMode,
                    rulesPath: undefined,
                    includeCanary: session.includeCanary,
                  });
                  sheetHistory.set(targetSheetName, { runId: created.runId, strategy: "non-ai" });
                } catch (err) {
                  if (created.createdByThisCall) {
                    fs.rmSync(created.runDir, { recursive: true, force: true });
                  }
                  throw err;
                }
              }
            }
          } else {
            if (activeSession) {
              assertRequestedSessionMatch(activeSession, req, body, { requireIdentityWhenSwitched: true });
            }
            if (nextDistillMode !== undefined) {
              defaultDistillMode = nextDistillMode;
              if (activeSession) {
                activeSession.distillMode = nextDistillMode;
                invalidateDeliveryPack(activeSession);
              }
            }
            if (nextModelId !== undefined) {
              defaultModelId = nextModelId;
              if (activeSession) {
                activeSession.modelId = nextModelId;
                invalidateDeliveryPack(activeSession);
              }
            }
          }

          return {
            sessionId: activeSession?.sessionId ?? null,
            distillMode: activeSession?.distillMode ?? defaultDistillMode,
            modelId: activeSession?.modelId ?? defaultModelId,
            sheetName: activeSession?.sheetName ?? null,
            availableSheets: activeSession ? [...activeSession.availableSheets] : [],
            runId: activeSession?.runId ?? null,
          };
        });

        sendJson(res, 200, { ok: true, data: settingsData });
        return;
      }

      if (method === "GET" && pathname === "/api/settings/llm") {
        const llmSettings = await withSessionLock(async () => {
          if (activeSession) {
            assertRequestedSessionMatch(activeSession, req);
          }
          return buildSanitizedLlmSettings();
        });
        sendJson(res, 200, { ok: true, data: llmSettings });
        return;
      }

      if (method === "POST" && pathname === "/api/settings/llm") {
        const body = await readJsonBody(req);
        let requestedMode: PrivacyMode | undefined;
        if (body.mode !== undefined && body.distillMode !== undefined && body.mode !== body.distillMode) {
          throw new ContractError("SCHEMA_INVALID", "Conflicting mode and distillMode");
        }
        const rawMode = body.distillMode !== undefined ? body.distillMode : body.mode;
        if (rawMode !== undefined) {
          if (!isValidPrivacyMode(rawMode)) {
            throw new ContractError(
              "SCHEMA_INVALID",
              "Invalid mode. Expected one of: offline, redacted, local-llm",
            );
          }
          requestedMode = rawMode;
        }
        let nextDefaultPrivacyMode: PrivacyMode | undefined;
        const rawScanPrivacy =
          body.defaultPrivacyMode !== undefined ? body.defaultPrivacyMode : body.privacyMode;
        if (rawScanPrivacy !== undefined) {
          if (!isValidPrivacyMode(rawScanPrivacy)) {
            throw new ContractError(
              "SCHEMA_INVALID",
              "Invalid defaultPrivacyMode. Expected one of: offline, redacted, local-llm",
            );
          }
          nextDefaultPrivacyMode = rawScanPrivacy;
        }
        let nextAllowCustomEndpoint: boolean | undefined;
        if (body.allowCustomEndpoint !== undefined) {
          if (typeof body.allowCustomEndpoint !== "boolean") {
            throw new ContractError("SCHEMA_INVALID", "allowCustomEndpoint must be a boolean");
          }
          nextAllowCustomEndpoint = body.allowCustomEndpoint;
        }
        let nextModelId: string | undefined;
        if (body.modelId !== undefined) {
          if (typeof body.modelId !== "string" || !body.modelId.trim() || body.modelId.length > 128) {
            throw new ContractError("SCHEMA_INVALID", "Invalid modelId");
          }
          nextModelId = body.modelId.trim();
        }
        let nextEndpointOverride: string | undefined;
        let hasEndpointChange = false;
        if (body.resetEndpoint === true) {
          hasEndpointChange = true;
          nextEndpointOverride = undefined;
        } else if (body.endpoint !== undefined) {
          if (typeof body.endpoint !== "string" || body.endpoint.length > 512) {
            throw new ContractError("SCHEMA_INVALID", "Invalid endpoint");
          }
          hasEndpointChange = true;
          nextEndpointOverride = body.endpoint.trim() || undefined;
        }
        let nextApiKeyOverride: string | undefined;
        let hasApiKeyChange = false;
        if (body.clearApiKey === true) {
          hasApiKeyChange = true;
          nextApiKeyOverride = undefined;
        } else if (body.apiKey !== undefined) {
          if (typeof body.apiKey !== "string" || body.apiKey.length > 512) {
            throw new ContractError("SCHEMA_INVALID", "Invalid apiKey");
          }
          const trimmedKey = body.apiKey.trim();
          if (trimmedKey) {
            hasApiKeyChange = true;
            nextApiKeyOverride = trimmedKey;
          }
        }

        const expectedEpoch = sessionEpoch;
        const expectedSessionId = activeSession?.sessionId ?? null;
        const updatedLlmSettings = await withSessionLock(async () => {
          if (expectedSessionId !== null || activeSession !== null) {
            const session = assertSessionEpoch(expectedEpoch, expectedSessionId);
            assertRequestedSessionMatch(session, req, body);
          }
          const targetMode = requestedMode ?? defaultDistillMode;
          const targetScanMode = nextDefaultPrivacyMode ?? defaultPrivacyMode;
          const targetModel = nextModelId ?? defaultModelId;
          const targetAllowCustom = nextAllowCustomEndpoint ?? llmAllowCustomEndpoint;
          const policyOpts = { allowCustomEndpoint: targetAllowCustom };
          const candidateOverride = hasEndpointChange ? nextEndpointOverride : llmEndpointOverride;
          const targetEndpoint = candidateOverride || resolveBaseUrl();
          if (targetMode !== "offline") {
            try {
              assertCompliantLlmConfig(targetEndpoint, targetModel, targetMode, policyOpts);
            } catch (err) {
              throw new ContractError(
                "OUTBOUND_BLOCKED",
                err instanceof Error ? err.message : String(err),
              );
            }
          }
          if (nextDefaultPrivacyMode !== undefined && nextDefaultPrivacyMode !== "offline") {
            try {
              assertCompliantLlmConfig(targetEndpoint, targetModel, nextDefaultPrivacyMode, policyOpts);
            } catch (err) {
              throw new ContractError(
                "OUTBOUND_BLOCKED",
                err instanceof Error ? err.message : String(err),
              );
            }
          } else if (
            targetScanMode !== "offline" &&
            targetEndpoint &&
            (hasEndpointChange || nextModelId !== undefined || nextAllowCustomEndpoint !== undefined)
          ) {
            try {
              assertCompliantLlmConfig(targetEndpoint, targetModel, targetScanMode, policyOpts);
            } catch (err) {
              throw new ContractError(
                "OUTBOUND_BLOCKED",
                err instanceof Error ? err.message : String(err),
              );
            }
          }
          if (targetMode === "offline" && targetScanMode === "offline") {
            if (hasEndpointChange && candidateOverride) {
              try {
                assertCompliantLlmConfig(candidateOverride, targetModel, "redacted", policyOpts);
              } catch (err) {
                throw new ContractError(
                  "OUTBOUND_BLOCKED",
                  err instanceof Error ? err.message : String(err),
                );
              }
            } else if (nextModelId !== undefined) {
              assertCompliantModelName(targetModel, policyOpts);
            }
          }

          if (requestedMode !== undefined) {
            defaultDistillMode = requestedMode;
            if (activeSession) {
              activeSession.distillMode = requestedMode;
              invalidateDeliveryPack(activeSession);
            }
          }
          if (nextDefaultPrivacyMode !== undefined) {
            defaultPrivacyMode = nextDefaultPrivacyMode;
          }
          if (nextAllowCustomEndpoint !== undefined) {
            llmAllowCustomEndpoint = nextAllowCustomEndpoint;
          }
          if (nextModelId !== undefined) {
            defaultModelId = nextModelId;
            if (activeSession) {
              activeSession.modelId = nextModelId;
              invalidateDeliveryPack(activeSession);
            }
          }
          if (hasEndpointChange) {
            llmEndpointOverride = nextEndpointOverride;
          }
          if (hasApiKeyChange) {
            llmApiKeyOverride = nextApiKeyOverride;
          }
          persistCurrentSettings();
          const view = buildSanitizedLlmSettings();
          broadcast("session_changed", {
            reason: "llm_settings_updated",
            sessionId: activeSession?.sessionId ?? null,
          });
          return view;
        });

        sendJson(res, 200, { ok: true, data: updatedLlmSettings });
        return;
      }

      const resolveLlmProbeParams = async (
        body: Record<string, unknown>,
        requireModelId: boolean,
      ) => {
        let probeDistillMode: PrivacyMode | undefined;
        const rawProbeMode = body.mode !== undefined ? body.mode : body.distillMode;
        if (rawProbeMode !== undefined) {
          if (!isValidPrivacyMode(rawProbeMode)) {
            throw new ContractError(
              "SCHEMA_INVALID",
              "Invalid mode. Expected one of: offline, redacted, local-llm",
            );
          }
          probeDistillMode = rawProbeMode;
        }
        let probeScanMode: PrivacyMode | undefined;
        const rawProbeScanMode =
          body.defaultPrivacyMode !== undefined ? body.defaultPrivacyMode : body.scanMode;
        if (rawProbeScanMode !== undefined) {
          if (!isValidPrivacyMode(rawProbeScanMode)) {
            throw new ContractError(
              "SCHEMA_INVALID",
              "Invalid defaultPrivacyMode. Expected one of: offline, redacted, local-llm",
            );
          }
          probeScanMode = rawProbeScanMode;
        }
        let probeAllowCustomOverride: boolean | undefined;
        if (body.allowCustomEndpoint !== undefined) {
          if (typeof body.allowCustomEndpoint !== "boolean") {
            throw new ContractError("SCHEMA_INVALID", "allowCustomEndpoint must be a boolean");
          }
          probeAllowCustomOverride = body.allowCustomEndpoint;
        }
        if (body.endpoint !== undefined && (typeof body.endpoint !== "string" || body.endpoint.length > 512)) {
          throw new ContractError("SCHEMA_INVALID", "Invalid endpoint");
        }
        if (body.modelId !== undefined && (typeof body.modelId !== "string" || body.modelId.length > 128)) {
          throw new ContractError("SCHEMA_INVALID", "Invalid modelId");
        }
        if (body.apiKey !== undefined && (typeof body.apiKey !== "string" || body.apiKey.length > 512)) {
          throw new ContractError("SCHEMA_INVALID", "Invalid apiKey");
        }

        const probeParams = await withSessionLock(async () => {
          if (activeSession) {
            assertRequestedSessionMatch(activeSession, req, body);
          }
          const mode: PrivacyMode =
            probeDistillMode !== undefined && probeDistillMode !== "offline"
              ? probeDistillMode
              : probeScanMode !== undefined && probeScanMode !== "offline"
                ? probeScanMode
                : probeDistillMode === "offline"
                  ? "offline"
                  : (defaultDistillMode !== "offline" ? defaultDistillMode : undefined) ??
                    (activeSession?.distillMode !== "offline" ? activeSession?.distillMode : undefined) ??
                    defaultPrivacyMode;
          const endpoint =
            typeof body.endpoint === "string" && body.endpoint.trim()
              ? body.endpoint.trim()
              : getEffectiveLlmEndpoint();
          const modelId = requireModelId
            ? typeof body.modelId === "string" && body.modelId.trim()
              ? body.modelId.trim()
              : defaultModelId
            : DEFAULT_STUDIO_MODEL_ID;
          const apiKey =
            typeof body.apiKey === "string" && body.apiKey.trim()
              ? body.apiKey.trim()
              : getEffectiveLlmApiKey() ?? resolveApiKey();
          const allowCustomEndpoint = probeAllowCustomOverride ?? llmAllowCustomEndpoint;
          return { mode, scanMode: probeScanMode, endpoint, modelId, apiKey, allowCustomEndpoint };
        });

        if (probeParams.mode === "offline") {
          throw new ContractError(
            "OUTBOUND_BLOCKED",
            "LLM connectivity test is forbidden in 'offline' mode. Switch to 'redacted' or 'local-llm' first.",
          );
        }
        try {
          assertCompliantLlmConfig(probeParams.endpoint, probeParams.modelId, probeParams.mode, {
            allowCustomEndpoint: probeParams.allowCustomEndpoint,
          });
          if (probeParams.scanMode && probeParams.scanMode !== "offline" && probeParams.scanMode !== probeParams.mode) {
            assertCompliantLlmConfig(probeParams.endpoint, probeParams.modelId, probeParams.scanMode, {
              allowCustomEndpoint: probeParams.allowCustomEndpoint,
            });
          }
        } catch (err) {
          throw new ContractError(
            "OUTBOUND_BLOCKED",
            err instanceof Error ? err.message : String(err),
          );
        }
        return probeParams;
      };

      const buildLlmProbeContext = (probeParams: {
        endpoint: string;
        modelId: string;
        mode: PrivacyMode;
        apiKey: string;
        allowCustomEndpoint: boolean;
      }) => {
        const base = probeParams.endpoint.replace(/\/+$/, "");
        const authHeaders: Record<string, string> = {
          ...buildLlmRequestHeaders(base),
          Accept: "application/json",
          ...(probeParams.apiKey ? { Authorization: `Bearer ${probeParams.apiKey}` } : {}),
        };
        const sendSafeProbeFetch = async (targetUrl: string, init: RequestInit): Promise<Response> => {
          const origParsed = new URL(targetUrl);
          const isOrigRemote = !isLoopbackOrPrivateHost(origParsed.hostname.toLowerCase());
          let curUrl = targetUrl;
          for (let hop = 0; hop <= 1; hop += 1) {
            const upstreamRes = await fetch(curUrl, {
              ...init,
              redirect: "manual",
            });
            if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
              const loc = upstreamRes.headers.get("location");
              if (!loc || hop === 1) return upstreamRes;
              const nextUrl = new URL(loc, curUrl);
              const nextHost = nextUrl.hostname.toLowerCase();
              if (isOrigRemote && (isLoopbackOrPrivateHost(nextHost) || nextUrl.protocol !== "https:")) {
                throw new ContractError("OUTBOUND_BLOCKED", "Blocked unsafe redirect from remote LLM endpoint.");
              }
              assertCompliantLlmConfig(nextUrl.toString(), probeParams.modelId, probeParams.mode, {
                allowCustomEndpoint: probeParams.allowCustomEndpoint,
              });
              curUrl = nextUrl.toString();
              continue;
            }
            return upstreamRes;
          }
          throw new ContractError("OUTBOUND_BLOCKED", "Blocked multi-hop redirect from LLM endpoint.");
        };
        const extractRemoteErrorMsg = async (upstreamRes: Response): Promise<string> => {
          try {
            const rawErr = await upstreamRes.text();
            if (!rawErr) return "";
            try {
              const j = JSON.parse(rawErr) as { error?: { message?: unknown }; message?: unknown };
              const msg =
                typeof j?.error?.message === "string"
                  ? j.error.message
                  : typeof j?.message === "string"
                    ? j.message
                    : "";
              return msg.trim().slice(0, 220);
            } catch {
              return rawErr.trim().slice(0, 160);
            }
          } catch {
            return "";
          }
        };
        const sanitizeUpstreamDetail = (raw: string): string =>
          probeParams.apiKey ? raw.replaceAll(probeParams.apiKey, "[REDACTED]") : raw;
        return { base, authHeaders, sendSafeProbeFetch, extractRemoteErrorMsg, sanitizeUpstreamDetail };
      };

      const fetchLlmModelsList = async (
        ctx: ReturnType<typeof buildLlmProbeContext>,
        startedAt: number,
      ): Promise<{
        ok: boolean;
        status: number;
        latencyMs: number;
        models: string[];
        message?: string;
      }> => {
        const upstreamRes = await ctx.sendSafeProbeFetch(`${ctx.base}/models`, {
          method: "GET",
          headers: ctx.authHeaders,
          signal: AbortSignal.timeout(6_000),
        });
        const latencyMs = Date.now() - startedAt;
        if (upstreamRes.ok) {
          let models: string[] = [];
          try {
            const payload = (await upstreamRes.json()) as {
              data?: Array<{ id?: unknown }>;
              models?: Array<{ id?: unknown; name?: unknown }>;
            };
            const list = Array.isArray(payload.data)
              ? payload.data.map((m) => (typeof m?.id === "string" ? m.id.trim() : ""))
              : Array.isArray(payload.models)
                ? payload.models.map((m) =>
                    typeof m?.id === "string"
                      ? m.id.trim()
                      : typeof m?.name === "string"
                        ? m.name.trim()
                        : "",
                  )
                : [];
            models = Array.from(new Set(list.filter((id) => id.length > 0 && id.length <= 128)))
              .sort((a, b) => a.localeCompare(b))
              .slice(0, 100);
          } catch {
            models = [];
          }
          return { ok: true, status: upstreamRes.status, latencyMs, models };
        }
        const rawDetail = await ctx.extractRemoteErrorMsg(upstreamRes);
        const safeDetail = ctx.sanitizeUpstreamDetail(rawDetail);
        if (upstreamRes.status === 401 || upstreamRes.status === 403) {
          return {
            ok: false,
            status: upstreamRes.status,
            latencyMs,
            models: [],
            message: `HTTP ${upstreamRes.status} 鉴权或权限受限${safeDetail ? ` · ${safeDetail}` : "，请检查 API Key"}`,
          };
        }
        return {
          ok: false,
          status: upstreamRes.status,
          latencyMs,
          models: [],
          message: `HTTP ${upstreamRes.status}${safeDetail ? ` · ${safeDetail}` : ""}`,
        };
      };

      if (method === "POST" && pathname === "/api/settings/llm/models") {
        const body = await readJsonBody(req);
        const probeParams = await resolveLlmProbeParams(body, false);
        const startedAt = Date.now();
        let modelsResult: {
          reachable: boolean;
          status?: number;
          latencyMs: number;
          models: string[];
          message?: string;
        };
        if (options.llmModelsProbe) {
          const probed = await options.llmModelsProbe({
            endpoint: probeParams.endpoint,
            apiKey: probeParams.apiKey,
            mode: probeParams.mode,
            allowCustomEndpoint: probeParams.allowCustomEndpoint,
          });
          modelsResult = {
            ...probed,
            models: Array.from(
              new Set(
                (Array.isArray(probed.models) ? probed.models : [])
                  .map((m) => (typeof m === "string" ? m.trim() : ""))
                  .filter((m) => m.length > 0 && m.length <= 128),
              ),
            )
              .sort((a, b) => a.localeCompare(b))
              .slice(0, 100),
          };
        } else {
          const ctx = buildLlmProbeContext(probeParams);
          try {
            const fetched = await fetchLlmModelsList(ctx, startedAt);
            if (fetched.ok) {
              modelsResult = {
                reachable: true,
                status: fetched.status,
                latencyMs: fetched.latencyMs,
                models: fetched.models,
                message:
                  fetched.models.length > 0
                    ? `HTTP ${fetched.status}（获取 ${fetched.models.length} 个可用模型）`
                    : `HTTP ${fetched.status}（接口已连通，但 /models 未返回模型列表）`,
              };
            } else if (fetched.status === 404 || fetched.status === 405) {
              modelsResult = {
                reachable: false,
                status: fetched.status,
                latencyMs: fetched.latencyMs,
                models: [],
                message: `HTTP ${fetched.status}（当前网关不支持 GET /models，可手动填写 Model ID 后点「测试连通性」）`,
              };
            } else {
              modelsResult = {
                reachable: false,
                status: fetched.status,
                latencyMs: fetched.latencyMs,
                models: [],
                message: fetched.message,
              };
            }
          } catch (err) {
            const rawMsg = err instanceof Error ? err.message : String(err);
            modelsResult = {
              reachable: false,
              latencyMs: Date.now() - startedAt,
              models: [],
              message: ctx.sanitizeUpstreamDetail(rawMsg),
            };
          }
        }
        sendJson(res, 200, {
          ok: true,
          data: {
            ...modelsResult,
            endpoint: probeParams.endpoint,
            mode: probeParams.mode,
          },
        });
        return;
      }

      if (method === "POST" && pathname === "/api/settings/llm/test") {
        const body = await readJsonBody(req);
        const probeParams = await resolveLlmProbeParams(body, true);

        const startedAt = Date.now();
        let probeResult: {
          reachable: boolean;
          status?: number;
          latencyMs: number;
          discoveredModels?: string[];
          message?: string;
        };
        if (options.llmConnectivityProbe) {
          probeResult = await options.llmConnectivityProbe({
            endpoint: probeParams.endpoint,
            apiKey: probeParams.apiKey,
            modelId: probeParams.modelId,
            mode: probeParams.mode,
            allowCustomEndpoint: probeParams.allowCustomEndpoint,
          });
        } else {
          const ctx = buildLlmProbeContext(probeParams);
          const probeChatCompletions = async (
            discoveredModels?: string[],
            modelsStatus?: number,
          ): Promise<typeof probeResult> => {
            const isLocalEndpoint = (() => {
              try {
                return isLoopbackOrPrivateHost(new URL(ctx.base).hostname.toLowerCase());
              } catch {
                return false;
              }
            })();
            try {
              const chatRes = await ctx.sendSafeProbeFetch(`${ctx.base}/chat/completions`, {
                method: "POST",
                headers: {
                  ...ctx.authHeaders,
                  "Content-Type": "application/json",
                },
                body: JSON.stringify({
                  model: probeParams.modelId,
                  messages: [{ role: "user", content: "hi" }],
                  max_tokens: 16,
                  stream: false,
                }),
                signal: AbortSignal.timeout(10_000),
              });
              const latencyMs = Date.now() - startedAt;
              if (chatRes.ok) {
                const countInfo =
                  Array.isArray(discoveredModels) && discoveredModels.length > 0
                    ? `，/models 发现 ${discoveredModels.length} 个模型`
                    : "";
                return {
                  reachable: true,
                  status: chatRes.status,
                  latencyMs,
                  ...(discoveredModels ? { discoveredModels } : {}),
                  message: `HTTP ${chatRes.status}（/chat/completions 鉴权与推理正常${countInfo}）`,
                };
              }
              const rawDetail = await ctx.extractRemoteErrorMsg(chatRes);
              const safeDetail = ctx.sanitizeUpstreamDetail(rawDetail);
              if (chatRes.status === 401 || chatRes.status === 403) {
                return {
                  reachable: false,
                  status: chatRes.status,
                  latencyMs,
                  ...(discoveredModels ? { discoveredModels } : {}),
                  message: `HTTP ${chatRes.status} 鉴权或权限受限${safeDetail ? ` · ${safeDetail}` : "，请检查 API Key 或工作区权限"}`,
                };
              }
              return {
                reachable: false,
                status: chatRes.status,
                latencyMs,
                ...(discoveredModels ? { discoveredModels } : {}),
                message: `HTTP ${chatRes.status}${safeDetail ? ` · ${safeDetail}` : ""}`,
              };
            } catch (chatErr) {
              const latencyMs = Date.now() - startedAt;
              const isTimeout =
                chatErr instanceof Error &&
                (chatErr.name === "TimeoutError" || chatErr.name === "AbortError");
              if (isTimeout && isLocalEndpoint && modelsStatus !== undefined) {
                return {
                  reachable: true,
                  status: modelsStatus,
                  latencyMs,
                  ...(discoveredModels ? { discoveredModels } : {}),
                  message: `HTTP ${modelsStatus}（/models 已通，本地模型首次加载响应超时，可直接发起扫描）`,
                };
              }
              throw chatErr;
            }
          };

          let lastDiscoveredModels: string[] | undefined;
          try {
            const fetched = await fetchLlmModelsList(ctx, startedAt);
            if (fetched.ok) {
              lastDiscoveredModels = fetched.models;
              probeResult = await probeChatCompletions(fetched.models, fetched.status);
            } else if (fetched.status === 404 || fetched.status === 405) {
              probeResult = await probeChatCompletions();
            } else {
              probeResult = {
                reachable: false,
                status: fetched.status,
                latencyMs: fetched.latencyMs,
                message: fetched.message,
              };
            }
          } catch (err) {
            const latencyMs = Date.now() - startedAt;
            const rawMsg = err instanceof Error ? err.message : String(err);
            const safeMsg = ctx.sanitizeUpstreamDetail(rawMsg);
            probeResult = {
              reachable: false,
              latencyMs,
              ...(lastDiscoveredModels ? { discoveredModels: lastDiscoveredModels } : {}),
              message: safeMsg,
            };
          }
        }

        sendJson(res, 200, {
          ok: true,
          data: {
            ...probeResult,
            endpoint: probeParams.endpoint,
            modelId: probeParams.modelId,
            mode: probeParams.mode,
          },
        });
        return;
      }

      if (method === "GET" && pathname === "/api/settings/gateway") {
        const gwSettings = await withSessionLock(async () => {
          if (activeSession) {
            assertRequestedSessionMatch(activeSession, req);
          }
          return sanitizeGatewaySeamSettings(gatewaySeamState);
        });
        sendJson(res, 200, { ok: true, data: gwSettings });
        return;
      }

      if (method === "POST" && pathname === "/api/settings/gateway") {
        const body = await readJsonBody(req);
        const expectedEpoch = sessionEpoch;
        const expectedSessionId = activeSession?.sessionId ?? null;
        const savedGw = await withSessionLock(async () => {
          if (expectedSessionId !== null || activeSession !== null) {
            const session = assertSessionEpoch(expectedEpoch, expectedSessionId);
            assertRequestedSessionMatch(session, req, body);
          }
          const { nextState, sanitized } = validateAndSanitizeGatewaySeamSettings(
            gatewaySeamState,
            body as GatewaySeamSettingsInput,
          );
          gatewaySeamState = nextState;
          persistCurrentSettings();
          broadcast("session_changed", {
            reason: "gateway_settings_updated",
            sessionId: activeSession?.sessionId ?? null,
          });
          return sanitized;
        });
        sendJson(res, 200, { ok: true, data: savedGw });
        return;
      }

      if (method === "GET" && pathname === "/api/mcp-config") {
        const format = (parsedUrl.searchParams.get("format") ?? "ready").trim().toLowerCase();
        if (format !== "ready" && format !== "sanitized") {
          throw new ContractError("SCHEMA_INVALID", "format must be 'ready' or 'sanitized'");
        }
        const mcpResp = await withSessionLock(async () => {
          if (activeSession) {
            assertRequestedSessionMatch(activeSession, req);
          }
          const displayName = activeSession?.sourceDisplayName ?? "dataset";
          if (format === "sanitized") {
            return {
              status: 200,
              body: {
                ok: true,
                data: {
                  format: "sanitized",
                  snippet: buildSanitizedMcpConfigSnippet(displayName),
                },
              },
            };
          }

          const duckdbPath = activeSession?.outDir
            ? path.join(activeSession.outDir, "verified_gate.duckdb")
            : undefined;
          if (!duckdbPath || !fs.existsSync(duckdbPath)) {
            return {
              status: 409,
              body: {
                ok: false,
                error: {
                  code: "SCHEMA_INVALID",
                  message: "Gate not compiled yet; compile verified_gate.duckdb first",
                },
              },
            };
          }
          return {
            status: 200,
            body: {
              ok: true,
              data: {
                format: "ready",
                snippet: buildReadyMcpConfigSnippet({
                  sourceFile: displayName,
                  duckdbPath,
                  repoRoot,
                }),
                formats: buildReadyMcpClientFormats({
                  sourceFile: displayName,
                  duckdbPath,
                  repoRoot,
                }),
              },
            },
          };
        });
        sendJson(res, mcpResp.status, mcpResp.body);
        return;
      }

      if (method === "GET" && pathname === "/api/state") {
        const statePayload = await withSessionLock(() => buildStudioState());
        sendJson(res, 200, statePayload);
        return;
      }

      if (method === "GET" && pathname === "/api/progress") {
        sendJson(res, 200, { ok: true, data: buildTaskProgressSnapshot() });
        return;
      }

      if (method === "POST" && pathname === "/api/progress/cancel") {
        const body = await readJsonBody(req);
        const taskId = typeof body.taskId === "string" ? body.taskId : "";
        const controller = scanControllers.get(taskId);
        if (!controller || currentTaskProgress.taskId !== taskId || !currentTaskProgress.active) {
          sendJson(res, 409, { ok: false, error: { code: "SCHEMA_INVALID", message: "体检任务已结束或不可取消" } });
          return;
        }
        if (!controller.signal.aborted) {
          controller.abort();
          updateTaskProgress(taskId, {
            stageLabel: "正在取消",
            detailLabel: "等待当前步骤停止并清理未完成的结果…",
            log: "已收到取消请求，正在安全停止",
          });
        }
        sendJson(res, 202, { ok: true });
        return;
      }

      if (method === "POST" && pathname === "/api/compile") {
        const expectedEpoch = sessionEpoch;
        const expectedSessionId = activeSession?.sessionId ?? null;
        const body = await readJsonBody(req);
        const allowPending = body.allowPending === true;
        const compileTaskId = beginTaskProgress("compile", "锁定当前会话", "核对源表哈希、案卷版本与编译策略…", 4);
        let env: Awaited<ReturnType<DataClinicEngine["execute"]>>;
        try {
          env = await withSessionLock(async () => {
            const session = assertSessionEpoch(expectedEpoch, expectedSessionId);
            assertRequestedSessionMatch(session, req, body, { requireIdentityWhenSwitched: true });
            updateTaskProgress(compileTaskId, {
              stepIndex: 1,
              percent: 18,
              stageLabel: "会话校验通过",
              detailLabel: "源表哈希与案卷版本一致，开始执行封闭算子试算…",
              log: allowPending
                ? "已确认允许待裁决案卷继续编译"
                : "按严格策略编译：所有待裁决案卷必须已处理",
            });
            updateTaskProgress(compileTaskId, {
              stepIndex: 2,
              percent: 42,
              stageLabel: "执行守恒试算",
              detailLabel: "校验 raw = clean + quarantined + deduplicated…",
              log: "开始编译不可变快照、洁净视图与隔离视图",
            });
            const sourceHash = session.sourceSha256 ?? session.profile?.sourceHash ?? "0".repeat(64);
            const compileEnv = await session.engine.execute(
              {
                type: "compile",
                sourcePath: session.sourcePath ?? "missing-source",
                caseId: "studio-run",
                sourceSha256: sourceHash,
                caseVersion: caseVersion({ sourceSha256: sourceHash }),
                allowPending,
              },
              "human-operator",
            );
            if (compileEnv.ok) {
              session.lastCompiledManifestSig = currentManifestSig(session);
              session.columnMatrixCache = undefined;
              session.tablePreviewCache = undefined;
              updateTaskProgress(compileTaskId, {
                stepIndex: 3,
                percent: 82,
                stageLabel: "写入审计哈希链",
                detailLabel: "DuckDB 容器已生成，正在锚定内容哈希与行守恒四元组…",
                log: "DuckDB 容器写入完成，审计哈希链与闸门凭单已生成",
              });
            }
            return compileEnv;
          });
        } catch (err) {
          failTaskProgress(compileTaskId, err);
          throw err;
        }
        if (!env.ok) {
          const scrubbedEnv = scrubErrorEnvelope(env, activeSession?.outDir, runsDir, repoRoot);
          const detail =
            !scrubbedEnv.ok && scrubbedEnv.error.detail && typeof scrubbedEnv.error.detail === "object"
              ? (scrubbedEnv.error.detail as {
                  pendingCasesBlock?: boolean;
                  pendingCount?: number;
                  pendingCaseIds?: string[];
                })
              : undefined;
          if (!scrubbedEnv.ok && scrubbedEnv.error.code === "ILLEGAL_TRANSITION" && detail?.pendingCasesBlock === true) {
            finishTaskProgress(
              compileTaskId,
              "待确认继续编译",
              `尚有 ${detail.pendingCount ?? 0} 项待裁决案卷，请在弹窗中确认`,
            );
            sendJson(res, 409, {
              ok: false,
              error: {
                code: "PENDING_CASES_BLOCK",
                message: scrubbedEnv.error.message,
                pendingCount: detail.pendingCount ?? 0,
                pendingCaseIds: detail.pendingCaseIds ?? [],
              },
            });
            return;
          }
          failTaskProgress(compileTaskId, new Error(scrubbedEnv.ok ? "编译失败" : scrubbedEnv.error.message));
          sendJson(res, httpStatusForErrorCode(env.error.code), scrubbedEnv);
          return;
        }
        const data = env.data as {
          conservation: Replay["conservation"];
          healthIndex?: StudioHealthSummary;
        };
        const healthIndex = data.healthIndex ?? activeSession?.latestHealthIndex ?? null;
        updateTaskProgress(compileTaskId, {
          stepIndex: 4,
          percent: 96,
          stageLabel: "刷新交付视图",
          detailLabel: "编译与行守恒检查完成，正在准备第 3 步查询与交付…",
          log: `行守恒通过：洁净 ${data.conservation.clean} · 隔离 ${data.conservation.quarantined} · 去重 ${data.conservation.deduplicated}`,
        });
        finishTaskProgress(
          compileTaskId,
          "闸门重编完成",
          `净表 ${data.conservation.clean} · 隔离 ${data.conservation.quarantined} · 去重 ${data.conservation.deduplicated}`,
          "重新编译 DuckDB 闸门成功",
        );
        broadcast("gate_compiled", { conservation: data.conservation, auditSeq: env.audit.seq });
        sendJson(res, 200, {
          ok: true,
          conservation: data.conservation,
          audit: env.audit,
          healthIndex,
        });
        return;
      }

      if (method === "GET" && pathname === "/api/cases") {
        const casesPayload = await withSessionLock(async () => {
          if (!activeSession) {
            return {
              ok: true,
              sourceSha256: "0".repeat(64),
              sourceDrift: false,
              cases: [],
            };
          }
          const session = activeSession;
          assertRequestedSessionMatch(session, req);
          const rawCases = session.caseStore.read();
          const cases = await Promise.all(rawCases.map((c) => enrichCaseSummary(session, c)));
          const pinnedSourceSha256 =
            rawCases[0]?.sourceSha256 ?? session.sourceSha256 ?? session.profile?.sourceHash;
          let liveSha = pinnedSourceSha256 ?? "0".repeat(64);
          let sourceDrift = false;
          try {
            liveSha = computeActualSourceSha256(session, pinnedSourceSha256);
            if (
              (pinnedSourceSha256 && pinnedSourceSha256 !== liveSha) ||
              rawCases.some((c) => c.sourceSha256 !== liveSha)
            ) {
              sourceDrift = true;
            }
          } catch (err) {
            if (err instanceof ContractError && err.code === "SOURCE_HASH_DRIFT") sourceDrift = true;
            else throw err;
          }
          return {
            ok: true,
            sourceSha256: liveSha,
            sourceDrift,
            cases,
          };
        });
        sendJson(res, 200, casesPayload);
        return;
      }

      if (method === "GET" && pathname === "/api/outbound") {
        const outboundPayload = await withSessionLock(async () => {
          if (!activeSession) {
            return {
              ok: true,
              mode: options.privacyMode ?? "offline",
              totalBytes: 0,
              files: [],
            };
          }
          const session = activeSession;
          assertRequestedSessionMatch(session, req);
          const knownCols = new Set((session.profile?.columns ?? []).map((c) => c.name));
          const inspected = await inspectOutboundFiles(
            session.outDir,
            summaryPseudonymKey,
            options.nerBackend,
            knownCols,
          );
          return {
            ok: true,
            mode: session.privacyMode,
            totalBytes: inspected.totalBytes,
            files: inspected.files,
          };
        });
        sendJson(res, 200, outboundPayload);
        return;
      }

      if (method === "GET" && pathname === "/api/verify") {
        const verifyPayload = await withSessionLock(async () => {
          if (activeSession) {
            assertRequestedSessionMatch(activeSession, req);
          }
          const activeEngine = activeSession?.engine ?? launcherEngine;
          const chainCheck = verifyAuditChain({
            schema: "dataclinic.audit-chain/v1",
            entries: [...activeEngine.auditEntries],
          });
          const nodes = activeEngine.auditEntries.map((entry) => ({
            seq: entry.seq,
            command: entry.command,
            ok: entry.ok,
            errorCode: entry.errorCode ?? null,
            shortHash: entry.entryHash.slice(0, 12),
            timestamp: entry.timestamp,
          }));

          const outDir = activeSession?.outDir;
          const duckdbPath = outDir ? path.join(outDir, "verified_gate.duckdb") : undefined;
          let gate: Record<string, unknown> = {
            available: false,
            ok: null,
            status: "unavailable",
            allChecksPassed: false,
            checks: [],
          };
          if (duckdbPath && fs.existsSync(duckdbPath)) {
            const receiptPath = path.join(outDir!, "gate_receipt.json");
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
                message: scrubLocalPaths(verifyRes.message, outDir),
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

        const probeOut = await withSessionLock(
          async (): Promise<{ status: number; body: Record<string, unknown> }> => {
            if (activeSession) {
              assertRequestedSessionMatch(activeSession, req, body, { requireIdentityWhenSwitched: true });
            }
            const outDir = activeSession?.outDir;
            const duckdbPath = outDir ? path.join(outDir, "verified_gate.duckdb") : undefined;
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
              const { backend: nerBackend } = await getOrLoadNerBackend();
              gateEngine = await GateReadOnlyEngine.open({ duckdbPath, nerBackend });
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
                  astGates: buildAstGatePipeline(true),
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
                  ? (err.detail as Record<string, unknown> & { stage?: string })
                  : undefined;
              const stage = typeof detail?.stage === "string" ? detail.stage : "query";
              const message = scrubLocalPaths(err instanceof Error ? err.message : String(err), outDir);
              const astGates = buildAstGatePipeline(false, stage);
              const diag = buildProbeHumanDiagnostics({
                sql,
                code,
                stage,
                message,
                detail,
                excludedColumns: activeSession?.latestExcludedColumns ?? [],
                availableColumns: activeSession?.profile?.columns.map((c) => c.name),
              });
              return {
                status: 400,
                body: {
                  ok: false,
                  astGates,
                  error: {
                    code,
                    stage,
                    message,
                    humanReason: diag.humanReason,
                    ...(diag.bareTableRisk ? { bareTableRisk: diag.bareTableRisk } : {}),
                    ...(diag.suggestedSafeSql ? { suggestedSafeSql: diag.suggestedSafeSql } : {}),
                  },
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
          },
        );
        sendJson(res, probeOut.status, probeOut.body);
        return;
      }

      const evidenceMatch = pathname.match(/^\/api\/cases\/([^/]+)\/evidence$/);
      if (method === "GET" && evidenceMatch) {
        const revealRaw = parsedUrl.searchParams.get("revealRaw") === "1";
        if (revealRaw && options.allowNonLoopback) {
          throw new ContractError(
            "CAPABILITY_REQUIRED",
            "Raw unmasked case inspection is only permitted in local loopback Studio mode",
          );
        }
        const caseId = safeDecodePathParam(evidenceMatch[1]);
        const expectedEpoch = sessionEpoch;
        const expectedSessionId = activeSession?.sessionId ?? null;
        const evResp = await withSessionLock(async () => {
          const session = assertSessionEpoch(expectedEpoch, expectedSessionId);
          assertRequestedSessionMatch(session, req, undefined, { requireIdentityWhenSwitched: true });
          const env = await session.engine.execute({ type: "get_case_evidence", caseId }, "human-operator");
          if (!env.ok) {
            return {
              status: httpStatusForErrorCode(env.error.code),
              body: scrubErrorEnvelope(env, session.outDir, runsDir, repoRoot),
            };
          }
          const targetCase = (env.data as { case: Case }).case;
          const enriched = enrichCaseDetail(session, targetCase);
          if (enriched.columnProfile) {
            enriched.columnProfile = await maskColumnProfile(session, enriched.columnProfile);
          }
          const { backend: evNerBackend } = await getOrLoadNerBackend();
          const activeRulesList = session.ruleStore.read().rules;
          const sensitiveColsSet = session.profile
            ? resolveChartSensitiveColumns({
                profile: session.profile,
                excludedColumns: session.latestExcludedColumns,
                extraSensitiveColumns: session.extraSensitiveColumns,
                rules: activeRulesList,
                includeCanary: session.includeCanary,
              })
            : new Set<string>([...session.latestExcludedColumns, ...(session.extraSensitiveColumns ?? [])]);
          const allowedExposeColsSet = new Set<string>(
            activeRulesList
              .filter(
                (r): r is Extract<ClinicRule, { type: "column_privacy_policy" }> =>
                  r.enabled &&
                  r.type === "column_privacy_policy" &&
                  r.decision === "allow_expose" &&
                  r.stage === "enforced" &&
                  !session.latestExcludedColumns.includes(r.column),
              )
              .map((r) => r.column),
          );
          const freeTextColsSet = session.profile
            ? new Set<string>(
                session.profile.columns
                  .map((col) => col.name)
                  .filter(
                    (n) =>
                      !sensitiveColsSet.has(n) &&
                      !allowedExposeColsSet.has(n) &&
                      (freeTextColumn.test(n) ||
                        detectAutoFreeTextColumns(session.profile!, {
                          allowedExposedColumns: allowedExposeColsSet,
                        }).has(n)),
                  ),
              )
            : new Set<string>();

          const premaskedReviewColumns = new Set<string>();
          const privacyReviewColumn =
            targetCase.uiHints?.privacyReview &&
            typeof targetCase.uiHints.privacyReview === "object" &&
            typeof (targetCase.uiHints.privacyReview as { column?: unknown }).column === "string"
              ? String((targetCase.uiHints.privacyReview as { column: string }).column)
              : "";
          if (privacyReviewColumn) premaskedReviewColumns.add(privacyReviewColumn);

          const scrubRowList = async (
            rows: readonly Record<string, unknown>[] | undefined,
          ): Promise<Record<string, unknown>[] | undefined> => {
            if (!rows || rows.length === 0) return undefined;
            const chain = new PrivacyChain(evNerBackend);
            if (session.profile) {
              for (const col of session.profile.columns) {
                if (!sensitiveColsSet.has(col.name)) continue;
                for (const tv of col.topValues.slice(0, 12)) {
                  if (tv.value) await chain.seed(tv.value, col.name);
                }
              }
              for (const row of session.profile.sampleRows.slice(0, 12)) {
                for (const colName of sensitiveColsSet) {
                  const val = row[colName];
                  if (val !== null && val !== undefined && String(val).trim()) {
                    await chain.seed(String(val), colName);
                  }
                }
              }
            }
            const preRows: Record<string, unknown>[] = [];
            const rowKeyOrders: string[][] = [];
            for (const row of rows) {
              const out: Record<string, unknown> = {};
              const keys = Object.keys(row);
              rowKeyOrders.push(keys);
              for (const [k, v] of Object.entries(row)) {
                if (k !== "_row_id" && sensitiveColsSet.has(k)) {
                  if (premaskedReviewColumns.has(k) && isMaskedValue(String(v ?? ""))) {
                    out[k] = v;
                  }
                  continue;
                } else if (
                  k === "_row_id" ||
                  allowedExposeColsSet.has(k) ||
                  (isNonPiiColumn(k) && !sensitiveColsSet.has(k))
                ) {
                  out[k] = v;
                } else if (typeof v === "string") {
                  out[k] = await scrubTextWithPrivacyChain(
                    scrubInlinePii(v, k),
                    chain,
                    summaryPseudonymKey,
                    k,
                    freeTextColsSet.has(k),
                  );
                } else {
                  out[k] = v;
                }
              }
              preRows.push(out);
            }
            const safe = await redactReplayData(
              { rows: preRows },
              {
                pseudonymKey: summaryPseudonymKey,
                nerBackend: evNerBackend,
                freeTextColumns: freeTextColsSet,
              },
            );
            return safe.data.rows.map((safeRow, idx) => {
              const assembled: Record<string, unknown> = {};
              for (const k of rowKeyOrders[idx] ?? Object.keys(safeRow)) {
                const originalValue = preRows[idx]?.[k];
                const keepPremasked =
                  premaskedReviewColumns.has(k) &&
                  isMaskedValue(String(originalValue ?? ""));
                assembled[k] =
                  k !== "_row_id" && sensitiveColsSet.has(k) && !keepPremasked
                    ? "[REDACTED]"
                    : (keepPremasked ? originalValue : safeRow[k]);
              }
              return assembled;
            });
          };

          const finding = targetCase.findingId ? session.findingsById.get(targetCase.findingId) : undefined;
          const rawNormalRows = await extractNormalComparisonRows(
            session,
            targetCase,
            finding,
            enriched,
            revealRaw ? new Set<string>() : sensitiveColsSet,
            4,
          );
          if (
            targetCase.findingId?.startsWith("nonai-dup-pk-") &&
            session.ws &&
            enriched.columns[0] &&
            Array.isArray(enriched.conflictSamples) &&
            enriched.conflictSamples.length > 0
          ) {
            const dupKeyCol = enriched.columns[0];
            const seedEntries = enriched.conflictSamples
              .map((r) => Number(r._row_id))
              .filter((id) => Number.isInteger(id) && id > 0)
              .map((id) => ({ rowId: String(id) }));
            const findingMatched = session.findingsById.get(targetCase.findingId)?.matchedIds ?? [];
            const allEntries =
              findingMatched.length > 0
                ? findingMatched.map((id) => ({ rowId: String(id) }))
                : seedEntries;
            const pairedSamples = await selectPairedDupPkRows(session.ws, dupKeyCol, allEntries, 6);
            if (pairedSamples && pairedSamples.entries.length > 0) {
              const orderedRows = pairedSamples.entries
                .map((e) => pairedSamples.rowsByRowId.get(String(e.rowId)))
                .filter((r): r is Record<string, unknown> => Boolean(r));
              if (orderedRows.length > 0) {
                enriched.conflictSamples = orderedRows;
              }
            }
          }
          if (revealRaw) {
            if (session.ws && Array.isArray(enriched.conflictSamples) && enriched.conflictSamples.length > 0) {
              const rawIds = enriched.conflictSamples
                .map((r) => Number(r._row_id))
                .filter((id) => Number.isInteger(id) && id > 0);
              if (rawIds.length > 0) {
                try {
                  const resRaw = await session.ws.query(
                    `SELECT * FROM dataset WHERE _row_id IN (${rawIds.join(",")})`,
                    rawIds.length,
                  );
                  if (resRaw.rows.length > 0) {
                    const rowById = new Map(
                      (resRaw.rows as Record<string, unknown>[]).map((r) => [Number(r._row_id), r]),
                    );
                    const orderedRaw = rawIds
                      .map((id) => rowById.get(id))
                      .filter((r): r is Record<string, unknown> => Boolean(r));
                    enriched.conflictSamples = orderedRaw.length > 0 ? orderedRaw : (resRaw.rows as Record<string, unknown>[]);
                  }
                } catch {
                  // Keep existing conflictSamples if SQLite lookup fails
                }
              }
            }
            if (enriched.conflictSamples) {
              enriched.conflictDiffColumns = computeConflictDiffColumns(
                enriched.conflictSamples,
                new Set<string>(),
              );
            }
            if (rawNormalRows && rawNormalRows.length > 0) {
              enriched.normalSamples = rawNormalRows;
            }
            enriched.trialDiffs = await deriveRedactedTrialDiffs(session, targetCase, enriched, { unmasked: true });
            enriched.rawUnmasked = true;
          } else {
            if (rawNormalRows && rawNormalRows.length > 0) {
              const scrubbedNormal = await scrubRowList(rawNormalRows);
              if (scrubbedNormal && scrubbedNormal.length > 0) {
                enriched.normalSamples = scrubbedNormal;
              }
            }

            if (enriched.conflictSamples) {
              enriched.conflictSamples = await scrubRowList(enriched.conflictSamples);
              enriched.conflictDiffColumns = computeConflictDiffColumns(
                enriched.conflictSamples,
                sensitiveColsSet,
              );
            }
            if (enriched.counterExampleRows) {
              enriched.counterExampleRows = await scrubRowList(enriched.counterExampleRows);
            }
            if (enriched.rootCause || enriched.suggestion) {
              const safeProse = await redactReplayData(
                {
                  rootCause: enriched.rootCause ?? "",
                  suggestion: enriched.suggestion ?? "",
                },
                { pseudonymKey: summaryPseudonymKey, nerBackend: evNerBackend },
              );
              if (enriched.rootCause) enriched.rootCause = safeProse.data.rootCause;
              if (enriched.suggestion) enriched.suggestion = safeProse.data.suggestion;
            }
            if (Array.isArray(enriched.recommendedOps) && enriched.recommendedOps.length > 0) {
              for (const opSummary of enriched.recommendedOps) {
                const colName = typeof opSummary.params?.column === "string" ? opSummary.params.column : "";
                const isSensitiveTarget = colName ? sensitiveColsSet.has(colName) && !allowedExposeColsSet.has(colName) : false;
                if (Array.isArray(opSummary.params?.mappingPreview)) {
                  if (isSensitiveTarget) {
                    opSummary.params.mappingPreview = (opSummary.params.mappingPreview as Array<{ from: string; to: string }>).map(
                      () => ({ from: "[REDACTED]", to: "[REDACTED]" }),
                    );
                  } else {
                    const redactedPreview = await redactReplayData(
                      { rows: opSummary.params.mappingPreview as Array<Record<string, unknown>> },
                      { pseudonymKey: summaryPseudonymKey, nerBackend: evNerBackend },
                    );
                    opSummary.params.mappingPreview = redactedPreview.data.rows;
                  }
                }
                if (typeof opSummary.params?.reason === "string" && opSummary.params.reason) {
                  const safeReason = await redactReplayData(
                    { reason: opSummary.params.reason },
                    { pseudonymKey: summaryPseudonymKey, nerBackend: evNerBackend },
                  );
                  opSummary.params.reason = safeReason.data.reason;
                }
              }
            }
            enriched.trialDiffs = await deriveRedactedTrialDiffs(session, targetCase, enriched);
          }

          const explicitCol =
            typeof targetCase.uiHints?.column === "string" && targetCase.uiHints.column.trim()
              ? targetCase.uiHints.column.trim()
              : undefined;
          const primaryCol = explicitCol ?? enriched.columns[0] ?? resolveColumnHintForCase(session, targetCase);
          const columnSummary = await computeColumnSummary({
            ws: session.ws,
            profile: session.profile,
            targetCase,
            primaryCol,
            finding,
            excludedColumns: session.latestExcludedColumns,
            extraSensitiveColumns: session.extraSensitiveColumns,
            rules: session.ruleStore.read().rules,
            includeCanary: session.includeCanary,
            isCompiled: isGateCompiledForCurrentManifest(session),
            compiledOpsJson:
              (targetCase.findingId ? session.lastCompiledOpsByFindingId.get(targetCase.findingId) : undefined) ??
              session.lastCompiledOpsByCaseId.get(targetCase.caseId),
            pseudonymKey: summaryPseudonymKey,
            nerBackend: options.nerBackend ?? evNerBackend,
          });
          if (columnSummary) {
            enriched.columnSummary = columnSummary;
          }
          return {
            status: 200,
            body: {
              ...env,
              data: {
                ...(env.data as Record<string, unknown>),
                view: enriched,
                ...(columnSummary ? { columnSummary } : {}),
              },
            },
          };
        });
        sendJson(res, evResp.status, evResp.body);
        return;
      }

      const decideMatch = pathname.match(/^\/api\/cases\/([^/]+)\/decide$/);
      if (method === "POST" && decideMatch) {
        const expectedEpoch = sessionEpoch;
        const expectedSessionId = activeSession?.sessionId ?? null;
        requireSession();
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
              to,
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

        const env = await withSessionLock(async () => {
          const session = assertSessionEpoch(expectedEpoch, expectedSessionId);
          assertRequestedSessionMatch(session, req, body, { requireIdentityWhenSwitched: true });
          if (typeof sourceSha256 === "string" && sourceSha256.length > 0) {
            const existsInSession = session.caseStore.read().some((item) => item.caseId === caseId);
            if (!existsInSession && computeActualSourceSha256(session, sourceSha256) !== sourceSha256) {
              throw new ContractError(
                "SOURCE_HASH_DRIFT",
                "Submitted sourceSha256 does not match active Studio session; reload and retry",
              );
            }
          }
          const currentCase = session.caseStore.read().find((item) => item.caseId === caseId);
          let effectiveCommand = command;
          if (currentCase?.uiHints?.privacyReview) {
            if (to === "APPROVED") {
              const token = authority.issue(
                {
                  purpose: "allow_expose",
                  caseId,
                  sourceSha256,
                  caseVersion: expectedVersion,
                  to: "APPROVED",
                },
                "human-operator",
              );
              effectiveCommand = {
                ...command,
                to: "APPROVED",
                privacyDecision: "allow_expose",
                capabilityToken: token,
              };
            } else if (to === "QUARANTINED") {
              effectiveCommand = {
                ...command,
                to: "APPROVED",
                privacyDecision: "force_exclude",
              };
            }
          }
          return (await session.engine.execute(effectiveCommand, "human-operator")) as Envelope<{
            caseVersion: string;
            status: CaseStatus;
          }>;
        });
        if (!env.ok) {
          sendJson(
            res,
            httpStatusForErrorCode(env.error.code),
            scrubErrorEnvelope(env, activeSession?.outDir, runsDir, repoRoot),
          );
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
        const rulesPayload = await withSessionLock(async () => {
          if (!activeSession) {
            return {
              ok: true,
              version: 0,
              rulesSha256: computeRulesetSha256([]),
              rules: [],
              backtests: {},
            };
          }
          const session = activeSession;
          assertRequestedSessionMatch(session, req);
          const rulesFile = session.ruleStore.read();
          const backtests: Record<string, BacktestReport> = {};
          for (const [id, report] of session.backtestCache.entries()) {
            backtests[id] = report;
          }
          return {
            ok: true,
            version: rulesFile.version,
            rulesSha256: rulesFile.rules_sha256,
            rules: rulesFile.rules,
            backtests,
          };
        });
        sendJson(res, 200, rulesPayload);
        return;
      }

      if (method === "POST" && pathname === "/api/rules/distill") {
        const expectedEpoch = sessionEpoch;
        const expectedSessionId = activeSession?.sessionId ?? null;
        requireSession();
        const body = await readJsonBody(req);
        const caseId = typeof body.caseId === "string" ? body.caseId : "";
        const reason = typeof body.reason === "string" ? body.reason.trim() : "";
        const rejectFirst = body.rejectFirst === true;
        const explicitAutoBacktest = body.autoBacktest;
        const suppliedSourceSha = typeof body.sourceSha256 === "string" ? body.sourceSha256 : "";
        const suppliedCaseVersion = typeof body.caseVersion === "string" ? body.caseVersion : "";

        const distillResp = await withSessionLock(async () => {
          const session = assertSessionEpoch(expectedEpoch, expectedSessionId);
          assertRequestedSessionMatch(session, req, body, { requireIdentityWhenSwitched: true });
          if (suppliedSourceSha.length > 0) {
            const existsInSession = session.caseStore.read().some((item) => item.caseId === caseId);
            if (!existsInSession && computeActualSourceSha256(session, suppliedSourceSha) !== suppliedSourceSha) {
              throw new ContractError(
                "SOURCE_HASH_DRIFT",
                "Submitted sourceSha256 does not match active Studio session; reload and retry",
              );
            }
          }
          const autoBacktest =
            explicitAutoBacktest === undefined ? Boolean(session.ws) : explicitAutoBacktest === true;

          if (rejectFirst) {
            // Atomic pre-flight BEFORE mutating case status to REJECTED: validate optimistic lock,
            // distill rule draft, and check semantic duplicates so a distill error never leaves the case half-committed.
            const targetCase = session.caseStore.read().find((item) => item.caseId === caseId);
            if (!targetCase) {
              return {
                status: 400,
                body: {
                  ok: false,
                  error: { code: "SCHEMA_INVALID", message: `Unknown case '${caseId}'` },
                },
              };
            }
            const actualSha = computeActualSourceSha256(session, targetCase.sourceSha256);
            if (actualSha !== targetCase.sourceSha256) {
              session.caseStore.transition(targetCase.caseId, "REJECTED", {
                actualSourceSha256: actualSha,
                expectedSourceSha256: suppliedSourceSha,
                expectedCaseVersion: suppliedCaseVersion,
                reason,
              });
            }
            if (!suppliedSourceSha || suppliedSourceSha !== targetCase.sourceSha256) {
              return {
                status: 409,
                body: {
                  ok: false,
                  error: { code: "SOURCE_HASH_DRIFT", message: "Client source binding is missing or stale" },
                },
              };
            }
            if (!suppliedCaseVersion || suppliedCaseVersion !== caseVersion(targetCase)) {
              return {
                status: 409,
                body: {
                  ok: false,
                  error: { code: "STALE_CASE_VERSION", message: "Case changed; reload before deciding" },
                },
              };
            }
            if (!ALLOWED_TRANSITIONS[targetCase.status]?.includes("REJECTED")) {
              return {
                status: 400,
                body: {
                  ok: false,
                  error: {
                    code: "ILLEGAL_TRANSITION",
                    message: `${targetCase.status} -> REJECTED`,
                  },
                },
              };
            }
            if (!reason) {
              return {
                status: 400,
                body: {
                  ok: false,
                  error: { code: "ILLEGAL_TRANSITION", message: "Rejection requires a reason" },
                },
              };
            }
            if (!session.profile) {
              return {
                status: 400,
                body: {
                  ok: false,
                  error: { code: "SCHEMA_INVALID", message: "Table profile is required to distill rules" },
                },
              };
            }

            const finding = targetCase.findingId ? session.findingsById.get(targetCase.findingId) : undefined;
            const columnHint = resolveColumnHintForCase(session, targetCase);
            const preDistilled =
              session.distillMode === "offline"
                ? {
                    rule: distillRuleOffline({
                      profile: session.profile,
                      finding,
                      caseId: targetCase.caseId,
                      rationale: reason,
                      columnHint,
                    }),
                  }
                : await distillRule({
                    profile: session.profile,
                    finding,
                    caseId: targetCase.caseId,
                    rationale: reason,
                    columnHint,
                    mode: session.distillMode,
                    modelId: session.modelId,
                    endpoint: getEffectiveLlmEndpoint(),
                    apiKey: getEffectiveLlmApiKey(),
                    allowCustomEndpoint: llmAllowCustomEndpoint,
                    outboundPayloadPath: session.outDir
                      ? path.join(session.outDir, "distill_outbound_payload.json")
                      : undefined,
                  });
            const preFp = ruleFingerprint(preDistilled.rule);
            const existingRules = session.ruleStore.read().rules;
            if (existingRules.some((r) => r.id === preDistilled.rule.id)) {
              throw new ContractError("SCHEMA_INVALID", `Rule id '${preDistilled.rule.id}' already exists`);
            }
            const preDup = existingRules.find((r) => r.stage !== "archived" && ruleFingerprint(r) === preFp);
            if (preDup) {
              throw new ContractError(
                "SCHEMA_INVALID",
                `Semantically duplicate rule already exists ('${preDup.id}', fingerprint ${preFp})`,
              );
            }
            session.prefetchedDistill = { caseId, reason, rule: preDistilled.rule };
          } else {
            // M2: Enforce sourceSha256 + caseVersion optimistic lock before executing distill
            const targetCase = session.caseStore.read().find((item) => item.caseId === caseId);
            if (!targetCase) {
              return {
                status: 400,
                body: {
                  ok: false,
                  error: { code: "SCHEMA_INVALID", message: `Unknown case '${caseId}'` },
                },
              };
            }
            const actualSha = computeActualSourceSha256(session, targetCase.sourceSha256);
            if (actualSha !== targetCase.sourceSha256) {
              return {
                status: 409,
                body: {
                  ok: false,
                  error: { code: "SOURCE_HASH_DRIFT", message: "Source changed; rescan required" },
                },
              };
            }
            if (!suppliedSourceSha || suppliedSourceSha !== targetCase.sourceSha256) {
              return {
                status: 409,
                body: {
                  ok: false,
                  error: { code: "SOURCE_HASH_DRIFT", message: "Client source binding is missing or stale" },
                },
              };
            }
            if (!suppliedCaseVersion || suppliedCaseVersion !== caseVersion(targetCase)) {
              return {
                status: 409,
                body: {
                  ok: false,
                  error: { code: "STALE_CASE_VERSION", message: "Case changed; reload before distilling" },
                },
              };
            }
          }

          let distillEnv: Envelope<{ ruleId: string }>;
          try {
            if (rejectFirst) {
              const rejectEnv = await session.engine.execute(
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
                return {
                  status: httpStatusForErrorCode(rejectEnv.error.code),
                  body: scrubErrorEnvelope(rejectEnv, session.outDir, runsDir, repoRoot),
                };
              }
              broadcast("case_updated", {
                caseId,
                status: "REJECTED",
                caseVersion: rejectEnv.caseVersion,
                auditSeq: rejectEnv.audit.seq,
              });
            }

            distillEnv = (await session.engine.execute(
              { type: "distill", caseId, reason },
              "human-operator",
            )) as Envelope<{ ruleId: string }>;
          } finally {
            session.prefetchedDistill = undefined;
          }

          if (!distillEnv.ok) {
            return {
              status: httpStatusForErrorCode(distillEnv.error.code),
              body: scrubErrorEnvelope(distillEnv, session.outDir, runsDir, repoRoot),
            };
          }

          const ruleId = distillEnv.data.ruleId;
          broadcast("rule_distilled", { caseId, ruleId, auditSeq: distillEnv.audit.seq });

          let backtestSummary: { passed: number; failed: number; contradictions: number } | null = null;
          let finalAudit = distillEnv.audit;
          if (autoBacktest) {
            const btEnv = (await session.engine.execute(
              { type: "backtest", ruleId },
              "human-operator",
            )) as Envelope<{ passed: number; failed: number; contradictions: number }>;
            if (!btEnv.ok) {
              return {
                status: httpStatusForErrorCode(btEnv.error.code),
                body: scrubErrorEnvelope(btEnv, session.outDir, runsDir, repoRoot),
              };
            }
            backtestSummary = btEnv.data;
            finalAudit = btEnv.audit;
            broadcast("rule_backtested", { ruleId, summary: btEnv.data, auditSeq: btEnv.audit.seq });
          }

          const updatedCase = session.caseStore.read().find((item) => item.caseId === caseId);
          const updatedRule = session.ruleStore.getRule(ruleId) as ClinicRule;

          return {
            status: 200,
            body: {
              ok: true,
              data: {
                ruleId,
                rule: updatedRule,
                backtestSummary,
                backtest: session.backtestCache.get(ruleId) ?? null,
                caseStatus: updatedCase?.status ?? null,
                caseVersion: updatedCase ? caseVersion(updatedCase) : null,
              },
              ...(updatedCase ? { caseVersion: caseVersion(updatedCase) } : {}),
              audit: finalAudit,
            },
          };
        });

        sendJson(res, distillResp.status, distillResp.body);
        return;
      }

      const backtestMatch = pathname.match(/^\/api\/rules\/([^/]+)\/backtest$/);
      if (method === "POST" && backtestMatch) {
        const expectedEpoch = sessionEpoch;
        const expectedSessionId = activeSession?.sessionId ?? null;
        requireSession();
        const ruleId = safeDecodePathParam(backtestMatch[1]);
        const body = await readJsonBody(req);
        const btResp = await withSessionLock(async () => {
          const session = assertSessionEpoch(expectedEpoch, expectedSessionId);
          assertRequestedSessionMatch(session, req, body, { requireIdentityWhenSwitched: true });
          const env = (await session.engine.execute({ type: "backtest", ruleId }, "human-operator")) as Envelope<{
            passed: number;
            failed: number;
            contradictions: number;
          }>;
          if (!env.ok) {
            return {
              status: httpStatusForErrorCode(env.error.code),
              body: scrubErrorEnvelope(env, session.outDir, runsDir, repoRoot),
            };
          }
          broadcast("rule_backtested", { ruleId, summary: env.data, auditSeq: env.audit.seq });
          return {
            status: 200,
            body: {
              ok: true,
              data: {
                summary: env.data,
                report: session.backtestCache.get(ruleId) ?? null,
                rule: session.ruleStore.getRule(ruleId) ?? null,
              },
              audit: env.audit,
            },
          };
        });
        sendJson(res, btResp.status, btResp.body);
        return;
      }

      const commitMatch = pathname.match(/^\/api\/rules\/([^/]+)\/commit$/);
      if (method === "POST" && commitMatch) {
        const expectedEpoch = sessionEpoch;
        const expectedSessionId = activeSession?.sessionId ?? null;
        requireSession();
        const ruleId = safeDecodePathParam(commitMatch[1]);
        const body = await readJsonBody(req);
        const caseId = body.caseId as string;
        const sourceSha256 = body.sourceSha256 as string;
        const expectedVersion = body.caseVersion as string;
        const stage = body.stage as RuleStage;
        const force = body.force === true ? true : undefined;
        const suppliedCapabilityToken =
          typeof body.capabilityToken === "string" ? body.capabilityToken : undefined;

        const commitResp = await withSessionLock(async () => {
          const session = assertSessionEpoch(expectedEpoch, expectedSessionId);
          assertRequestedSessionMatch(session, req, body, { requireIdentityWhenSwitched: true });
          const existingRule = session.ruleStore.getRule(ruleId);
          const isForcedCanaryEnforce =
            stage === "enforced" && force === true && existingRule?.stage === "canary";

          let capabilityToken = suppliedCapabilityToken;
          if (!capabilityToken && body.confirmCapability === true && (force || stage === "enforced")) {
            const purpose: CapabilityBinding["purpose"] =
              isForcedCanaryEnforce || stage === "enforced" ? "enforce_rule" : "force_commit";
            capabilityToken = authority.issue(
              {
                purpose,
                caseId,
                sourceSha256,
                caseVersion: expectedVersion,
                ruleId,
                stage,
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
            ...(!isForcedCanaryEnforce && force !== undefined ? { force } : {}),
            ...(capabilityToken !== undefined ? { capabilityToken } : {}),
          };

          let env: Envelope<{ ruleId: string; stage: RuleStage }>;
          if (isForcedCanaryEnforce) {
            session.pendingForceEnforce = { ruleId, caseId, caseVersion: expectedVersion };
          }
          try {
            env = (await session.engine.execute(command, "human-operator")) as Envelope<{
              ruleId: string;
              stage: RuleStage;
            }>;
          } finally {
            session.pendingForceEnforce = undefined;
          }
          if (!env.ok) {
            return {
              status: httpStatusForErrorCode(env.error.code),
              body: scrubErrorEnvelope(env, session.outDir, runsDir, repoRoot),
            };
          }

          if (env.data.stage === "enforced" || (env.data.stage === "canary" && session.includeCanary)) {
            await reconcileAndPersistSessionCases(session);
          }

          const updatedCase = session.caseStore.read().find((item) => item.caseId === caseId);
          broadcast("rule_committed", {
            ruleId,
            stage: env.data.stage,
            caseId,
            caseStatus: updatedCase?.status ?? null,
            auditSeq: env.audit.seq,
          });
          return {
            status: 200,
            body: {
              ok: true,
              data: {
                ...env.data,
                rule: session.ruleStore.getRule(ruleId) ?? null,
                caseStatus: updatedCase?.status ?? null,
                caseVersion: updatedCase ? caseVersion(updatedCase) : null,
              },
              ...(updatedCase ? { caseVersion: caseVersion(updatedCase) } : {}),
              audit: env.audit,
            },
          };
        });
        sendJson(res, commitResp.status, commitResp.body);
        return;
      }

      const archiveMatch = pathname.match(/^\/api\/rules\/([^/]+)\/archive$/);
      if (method === "POST" && archiveMatch) {
        const expectedEpoch = sessionEpoch;
        const expectedSessionId = activeSession?.sessionId ?? null;
        requireSession();
        const ruleId = safeDecodePathParam(archiveMatch[1]);
        const body = await readJsonBody(req);
        const archiveResp = await withSessionLock(async () => {
          const session = assertSessionEpoch(expectedEpoch, expectedSessionId);
          assertRequestedSessionMatch(session, req, body, { requireIdentityWhenSwitched: true });
          const existingRule = session.ruleStore.getRule(ruleId);
          const allCases = session.caseStore.read();
          const requestedCaseId =
            typeof body.caseId === "string" && body.caseId.trim() ? body.caseId.trim() : undefined;
          const linkedCase =
            (requestedCaseId ? allCases.find((c) => c.caseId === requestedCaseId) : undefined) ??
            (existingRule?.sourceCaseId
              ? allCases.find((c) => c.caseId === existingRule.sourceCaseId)
              : undefined);
          const candidateSha =
            linkedCase?.sourceSha256 ?? session.sourceSha256 ?? session.profile?.sourceHash;
          const auditSourceSha =
            typeof candidateSha === "string" && /^[a-f0-9]{64}$/.test(candidateSha)
              ? candidateSha
              : "0".repeat(64);
          const auditCaseId =
            linkedCase?.caseId ??
            (existingRule?.sourceCaseId?.trim() || "studio-rule-archive");
          const auditCaseVersion = linkedCase
            ? caseVersion(linkedCase)
            : caseVersion({ sourceSha256: auditSourceSha });

          const command = {
            type: "commit_rule" as const,
            caseId: auditCaseId,
            sourceSha256: auditSourceSha,
            caseVersion: auditCaseVersion,
            ruleId,
            stage: "archived" as const,
          };

          let env: Envelope<{ ruleId: string; stage: RuleStage }>;
          if (!linkedCase) {
            session.pendingStandaloneArchiveRuleId = ruleId;
          }
          try {
            env = (await session.engine.execute(command, "human-operator")) as Envelope<{
              ruleId: string;
              stage: RuleStage;
            }>;
          } finally {
            session.pendingStandaloneArchiveRuleId = undefined;
          }

          if (!env.ok) {
            return {
              status: httpStatusForErrorCode(env.error.code),
              body: scrubErrorEnvelope(env, session.outDir, runsDir, repoRoot),
            };
          }

          await reconcileAndPersistSessionCases(session);

          const updatedRule = session.ruleStore.getRule(ruleId) ?? null;
          const file = session.ruleStore.read();
          broadcast("rule_archived", {
            ruleId: env.data.ruleId,
            stage: "archived",
            auditSeq: env.audit.seq,
          });
          return {
            status: 200,
            body: {
              ok: true,
              data: {
                ruleId: env.data.ruleId,
                rule: updatedRule,
                rules: file.rules,
              },
              audit: env.audit,
            },
          };
        });
        sendJson(res, archiveResp.status, archiveResp.body);
        return;
      }

      if (method === "POST" && pathname === "/api/tamper-drill") {
        const expectedEpoch = sessionEpoch;
        const expectedSessionId = activeSession?.sessionId ?? null;
        requireSession();
        const body = await readJsonBody(req);
        const drillResp = await withSessionLock(async () => {
          const session = assertSessionEpoch(expectedEpoch, expectedSessionId);
          assertRequestedSessionMatch(session, req, body, { requireIdentityWhenSwitched: true });
          const outDir = session.outDir;
          const duckdbPath = outDir ? path.join(outDir, "verified_gate.duckdb") : undefined;
          const receiptPath = outDir ? path.join(outDir, "gate_receipt.json") : undefined;
          if (!outDir || !duckdbPath || !receiptPath || !fs.existsSync(duckdbPath) || !fs.existsSync(receiptPath)) {
            throw new ContractError(
              "SCHEMA_INVALID",
              "Tamper drill requires compiled verified_gate.duckdb and gate_receipt.json; compile gate first",
            );
          }
          assertNoSymlinkPathInside(outDir, duckdbPath);
          assertNoSymlinkPathInside(outDir, receiptPath);

          const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dataclinic-tamper-drill-"));
          try {
            const tmpDbPath = path.join(tmpDir, "verified_gate.duckdb");
            const tmpReceiptPath = path.join(tmpDir, "gate_receipt.json");
            fs.copyFileSync(duckdbPath, tmpDbPath);
            fs.copyFileSync(receiptPath, tmpReceiptPath);

            const steps: StudioTamperDrillStep[] = [];
            // Step 1: verify intact temporary copy; if baseline fails, stop immediately and report honestly
            const beforeRes = await verifyGateSafe({
              duckdbPath: tmpDbPath,
              receiptPath: tmpReceiptPath,
            });
            if (!beforeRes.ok) {
              const baselineErr = scrubLocalPathsMulti(beforeRes.message, [
                tmpDir,
                outDir,
                runsDir,
                repoRoot,
              ]);
              steps.push({
                step: "clean_copy_verify",
                status: "fail",
                detail: baselineErr,
              });
              const failedResult: StudioTamperDrillResult = {
                intactBefore: false,
                tamperedDetected: false,
                dataTamperDetected: false,
                originalHeadHash: null,
                errorCode: beforeRes.code,
                errorMessage: baselineErr,
                steps,
              };
              return { ok: true, data: failedResult };
            }
            const originalHeadHash = beforeRes.report.chain.headHash;
            steps.push({
              step: "clean_copy_verify",
              status: "pass",
              detail: `隔离副本首次独立验真通过，链头哈希 ${originalHeadHash.slice(0, 12)}`,
            });

            // Step 2: inject data tamper ONLY inside temp copy (live gate files & temp receipt remain untouched)
            let tamperDetail = "未能在隔离副本中找到可篡改的目标单元格";
            let tamperTarget: { table: string; column: string; rowId: number | null } | undefined;
            let mutated = false;
            const instance = await DuckDBInstance.create(tmpDbPath);
            try {
              const conn = await instance.connect();
              try {
                const tryMutateTableCell = async (
                  tableName: "_repaired_stage_table" | "raw_immutable_snapshot",
                  visibleCols?: ReadonlySet<string>,
                  excludeQuarantined = false,
                ): Promise<boolean> => {
                  const rowQuery = excludeQuarantined
                    ? `SELECT _row_id FROM ${tableName} WHERE _row_id NOT IN (SELECT _row_id FROM quarantine_conflicts) ORDER BY _row_id ASC LIMIT 1;`
                    : `SELECT _row_id FROM ${tableName} ORDER BY _row_id ASC LIMIT 1;`;
                  const rowReader = await conn.runAndReadAll(rowQuery);
                  const firstRow = rowReader.getRowObjectsJson()[0] as { _row_id?: unknown } | undefined;
                  rowReader.closeSync();
                  if (!firstRow || firstRow._row_id === undefined) return false;
                  const targetRowId = Number(firstRow._row_id);
                  if (!Number.isFinite(targetRowId)) return false;

                  const descReader = await conn.runAndReadAll(`DESCRIBE ${tableName};`);
                  const cols = descReader.getRowObjectsJson() as Array<{
                    column_name?: string;
                    column_type?: string;
                  }>;
                  descReader.closeSync();
                  const targetCol = cols.find(
                    (col) =>
                      typeof col.column_name === "string" &&
                      col.column_name !== "_row_id" &&
                      col.column_name !== "_source_sha256" &&
                      (!visibleCols || visibleCols.has(col.column_name)),
                  );
                  if (!targetCol?.column_name) return false;
                  const colIdent = quoteIdent(targetCol.column_name);
                  const colType = String(targetCol.column_type ?? "").toUpperCase();
                  if (colType.includes("CHAR") || colType.includes("TEXT") || colType.includes("STRING")) {
                    await conn.run(
                      `UPDATE ${tableName} SET ${colIdent} = CASE WHEN ${colIdent} = '__TAMPERED__' THEN '__TAMPERED_2__' ELSE '__TAMPERED__' END WHERE _row_id = ${targetRowId};`,
                    );
                    tamperTarget = { table: tableName, column: targetCol.column_name, rowId: targetRowId };
                    tamperDetail = `已在隔离副本中篡改 ${tableName} 列「${targetCol.column_name}」首行记录（原件未改动）`;
                    return true;
                  }
                  if (
                    colType.includes("INT") ||
                    colType.includes("DOUBLE") ||
                    colType.includes("FLOAT") ||
                    colType.includes("DECIMAL") ||
                    colType.includes("NUMERIC")
                  ) {
                    await conn.run(
                      `UPDATE ${tableName} SET ${colIdent} = COALESCE(${colIdent}, 0) + 1 WHERE _row_id = ${targetRowId};`,
                    );
                    tamperTarget = { table: tableName, column: targetCol.column_name, rowId: targetRowId };
                    tamperDetail = `已在隔离副本中篡改 ${tableName} 数值列「${targetCol.column_name}」首行记录（原件未改动）`;
                    return true;
                  }
                  if (colType.includes("BOOL")) {
                    await conn.run(
                      `UPDATE ${tableName} SET ${colIdent} = NOT COALESCE(${colIdent}, false) WHERE _row_id = ${targetRowId};`,
                    );
                    tamperTarget = { table: tableName, column: targetCol.column_name, rowId: targetRowId };
                    tamperDetail = `已在隔离副本中翻转 ${tableName} 布尔列「${targetCol.column_name}」首行记录（原件未改动）`;
                    return true;
                  }
                  return false;
                };

                try {
                  const viewDesc = await conn.runAndReadAll("DESCRIBE clean_verified_view;");
                  const viewCols = new Set(
                    (viewDesc.getRowObjectsJson() as Array<{ column_name?: string }>)
                      .map((c) => c.column_name)
                      .filter((n): n is string => typeof n === "string" && n.length > 0),
                  );
                  viewDesc.closeSync();
                  mutated = await tryMutateTableCell("_repaired_stage_table", viewCols, true);
                } catch {
                  mutated = false;
                }
                if (!mutated) {
                  try {
                    mutated = await tryMutateTableCell("raw_immutable_snapshot", undefined, false);
                  } catch {
                    mutated = false;
                  }
                }
                if (!mutated) {
                  await conn.run(
                    "UPDATE audit_lineage_log SET affected_rows = affected_rows + 1 WHERE seq = (SELECT MAX(seq) FROM audit_lineage_log);",
                  );
                  mutated = true;
                  tamperTarget = { table: "audit_lineage_log", column: "affected_rows", rowId: null };
                  tamperDetail = "已在隔离副本中篡改 audit_lineage_log 尾节点受影响行数（原件未改动）";
                }
              } finally {
                conn.closeSync();
              }
            } finally {
              (instance as unknown as { closeSync?: () => void }).closeSync?.();
            }
            steps.push({
              step: "inject_data_tamper",
              status: mutated ? "pass" : "fail",
              detail: tamperDetail,
            });

            // Step 3: re-verify data-tampered temp copy honestly (never silently tamper receipt to fake data detection)
            const afterRes = await verifyGateSafe({
              duckdbPath: tmpDbPath,
              receiptPath: tmpReceiptPath,
            });
            const dataTamperDetected = !afterRes.ok;
            const errorCode = afterRes.ok ? null : afterRes.code;
            const errorMessage = afterRes.ok
              ? null
              : scrubLocalPathsMulti(afterRes.message, [tmpDir, outDir, runsDir, repoRoot]);
            steps.push({
              step: "verify_data_tamper",
              status: dataTamperDetected ? "blocked" : "fail",
              detail: dataTamperDetected
                ? `独立验真成功拦截数据篡改 (${errorCode}): ${errorMessage}`
                : "独立验真未拦截到数据副本篡改",
            });

            const result: StudioTamperDrillResult = {
              intactBefore: true,
              tamperedDetected: dataTamperDetected,
              dataTamperDetected,
              originalHeadHash,
              errorCode,
              errorMessage,
              ...(tamperTarget ? { tamperTarget } : {}),
              beforeContentHashes: {
                raw_immutable_snapshot: beforeRes.report.contentHashes.raw_immutable_snapshot,
                clean_verified_view: beforeRes.report.contentHashes.clean_verified_view,
                quarantine_conflicts: beforeRes.report.contentHashes.quarantine_conflicts,
              },
              steps,
            };
            return { ok: true, data: result };
          } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
          }
        });
        sendJson(res, 200, drillResp);
        return;
      }

      if (method === "POST" && pathname === "/api/privacy/ner-sandbox") {
        const expectedEpoch = sessionEpoch;
        const expectedSessionId = activeSession?.sessionId ?? null;
        const body = await readJsonBody(req);
        const useActiveTableSample = body.useActiveTableSample === true;
        if (!useActiveTableSample && (typeof body.text !== "string" || body.text.trim().length === 0 || body.text.length > 8192)) {
          throw new ContractError(
            "SCHEMA_INVALID",
            "text must be a non-empty string with length <= 8192 characters",
          );
        }
        let sensitiveCols: string[] = [];
        if (body.sensitiveCols !== undefined) {
          if (!Array.isArray(body.sensitiveCols) || body.sensitiveCols.some((x) => typeof x !== "string")) {
            throw new ContractError("SCHEMA_INVALID", "sensitiveCols must be an array of strings");
          }
          sensitiveCols = body.sensitiveCols
            .map((s) => s.trim())
            .filter(Boolean)
            .slice(0, 64);
        }
        const sandboxResp = await withSessionLock(async () => {
          let boundSession: ActiveSession | null = null;
          if (expectedSessionId !== null) {
            boundSession = assertSessionEpoch(expectedEpoch, expectedSessionId);
          } else if (activeSession) {
            if (sessionEpoch !== expectedEpoch) {
              throw new ContractError(
                "STALE_CASE_VERSION",
                "Active Studio session changed while request was queued; reload and retry",
              );
            }
            boundSession = activeSession;
          }
          if (boundSession) {
            assertRequestedSessionMatch(boundSession, req, body, { requireIdentityWhenSwitched: true });
          } else {
            const rawHeaderSession = req.headers["x-studio-session-id"];
            const rawHeaderRun = req.headers["x-studio-run-id"];
            const suppliedSession =
              (typeof rawHeaderSession === "string" && rawHeaderSession.trim()) ||
              (typeof body.sessionId === "string" && body.sessionId.trim()) ||
              (typeof rawHeaderRun === "string" && rawHeaderRun.trim()) ||
              (typeof body.runId === "string" && body.runId.trim());
            if (suppliedSession) {
              throw new ContractError(
                "STALE_CASE_VERSION",
                "Request targets an inactive Studio session; reload and retry",
              );
            }
          }

          if (useActiveTableSample && (!boundSession || !boundSession.profile)) {
            throw new ContractError("SCHEMA_INVALID", "Active session table profile is required for real-table sample testing");
          }

          const startedAt = Date.now();
          const { backend, engine, nerLoaded } = await getOrLoadNerBackend();

          let text = typeof body.text === "string" ? body.text : "";
          let sourceColumn: string | undefined;
          let sourceRowId: number | undefined;
          let targetColName = "";
          let targetFreeText = true;

          if (useActiveTableSample && boundSession?.profile) {
            const prof = boundSession.profile;
            const rules = boundSession.ruleStore.read().rules;
            const allowedExposeSet = rules
              .filter(
                (r): r is Extract<ClinicRule, { type: "column_privacy_policy" }> =>
                  r.enabled &&
                  r.type === "column_privacy_policy" &&
                  r.decision === "allow_expose" &&
                  r.stage === "enforced",
              )
              .map((r) => r.column);
            const autoFree = detectAutoFreeTextColumns(prof, {
              allowedExposedColumns: allowedExposeSet,
            });
            const allSens = resolveChartSensitiveColumns({
              profile: prof,
              excludedColumns: boundSession.latestExcludedColumns,
              extraSensitiveColumns: boundSession.extraSensitiveColumns,
              rules,
              includeCanary: boundSession.includeCanary,
            });
            if (sensitiveCols.length === 0) {
              sensitiveCols = [...allSens];
            }

            const probeChain = new PrivacyChain(backend);
            for (const row of prof.sampleRows.slice(0, 16)) {
              for (const sc of sensitiveCols) {
                const v = row[sc];
                if (v !== null && v !== undefined && String(v).trim()) {
                  await probeChain.seed(String(v), sc);
                }
              }
            }

            const candidateCols = prof.columns
              .map((c) => c.name)
              .filter((n) => n !== "_row_id");
            const freeCols = candidateCols.filter(
              (n) => freeTextColumn.test(n) || autoFree.has(n),
            );
            const orderedCols = [
              ...freeCols.filter((n) => !allSens.has(n)),
              ...freeCols.filter((n) => allSens.has(n)),
              ...candidateCols.filter((n) => !freeCols.includes(n) && allSens.has(n)),
              ...candidateCols.filter((n) => !freeCols.includes(n) && !allSens.has(n)),
            ];

            let bestHit: { text: string; col: string; rowId: number; isFree: boolean; hits: number } | undefined;
            let firstNonEmpty: { text: string; col: string; rowId: number; isFree: boolean } | undefined;

            const sampleSourceRows: Array<Record<string, unknown>> = [...prof.sampleRows];
            if (boundSession.ws && sampleSourceRows.length < 30) {
              try {
                const extraQ = await boundSession.ws.query("SELECT * FROM dataset LIMIT 30", 30);
                for (const r of extraQ.rows as Array<Record<string, unknown>>) {
                  if (!sampleSourceRows.some((x) => x._row_id === r._row_id)) {
                    sampleSourceRows.push(r);
                  }
                }
              } catch {
                // Keep profile.sampleRows fallback
              }
            }

            for (const colName of orderedCols) {
              const isFree = freeCols.includes(colName);
              for (let idx = 0; idx < sampleSourceRows.length; idx += 1) {
                const row = sampleSourceRows[idx];
                const rawCell = row?.[colName];
                if (rawCell === null || rawCell === undefined) continue;
                const cellStr = String(rawCell).trim();
                if (!cellStr) continue;
                const rowId = typeof row._row_id === "number" ? row._row_id : idx + 1;
                if (!firstNonEmpty) {
                  firstNonEmpty = { text: cellStr, col: colName, rowId, isFree };
                }
                const dets = await probeChain.detect(cellStr, colName, isFree, Boolean(backend && isFree));
                if (dets.length > 0 && (!bestHit || dets.length > bestHit.hits)) {
                  bestHit = { text: cellStr, col: colName, rowId, isFree, hits: dets.length };
                  if (isFree) break;
                }
              }
              if (bestHit && freeCols.includes(bestHit.col)) break;
            }

            const chosen = bestHit ?? firstNonEmpty;
            if (!chosen) {
              throw new ContractError("SCHEMA_INVALID", "Active table has no non-empty cell for privacy scan");
            }
            text = chosen.text.slice(0, 8192);
            sourceColumn = chosen.col;
            sourceRowId = chosen.rowId;
            targetColName = chosen.col;
            targetFreeText = chosen.isFree;
          }

          const seedChainFromProfile = async (targetChain: PrivacyChain): Promise<void> => {
            if (sensitiveCols.length === 0 || !boundSession?.profile) return;
            const sensSet = new Set(sensitiveCols);
            for (const col of boundSession.profile.columns) {
              if (!sensSet.has(col.name)) continue;
              for (const tv of col.topValues.slice(0, 16)) {
                if (tv.value) await targetChain.seed(tv.value, col.name);
              }
            }
            for (const row of boundSession.profile.sampleRows.slice(0, 16)) {
              for (const colName of sensSet) {
                const rawVal = row[colName];
                if (rawVal !== null && rawVal !== undefined && String(rawVal).trim()) {
                  await targetChain.seed(String(rawVal), colName);
                }
              }
            }
          };

          const chain = new PrivacyChain(backend);
          await seedChainFromProfile(chain);

          let effectiveEngine = engine;
          let effectiveNerLoaded = nerLoaded;
          type SandboxSpan = {
            start: number;
            end: number;
            kind: Parameters<typeof pseudonymWithDigest>[0];
            by: string;
            suspected?: boolean;
            confidence?: number;
          };
          let spans: SandboxSpan[];
          try {
            spans = await chain.detect(text, targetColName, targetFreeText, true);
          } catch {
            if (!options.nerBackend) {
              lazyNerFailed = true;
              effectiveEngine = "regex-fallback";
              effectiveNerLoaded = false;
              const fallbackChain = new PrivacyChain(undefined);
              await seedChainFromProfile(fallbackChain);
              spans = await fallbackChain.detect(text, targetColName, targetFreeText, true);
            } else {
              throw new ContractError("OUTBOUND_BLOCKED", "Local NER backend inference failed");
            }
          }

          const warnings: string[] = [];
          if (effectiveEngine === "regex-fallback") {
            warnings.push(
              "本地 AstrLink ONNX NER 模型未加载，当前已降级为规则与中文标签联系人兜底检测（regex-fallback），无标签自由文本实体可能无法完整检出。",
            );
            const fallbackNames = detectFallbackLabeledChineseNames(text);
            if (fallbackNames.length > 0) {
              const merged: SandboxSpan[] = [...spans];
              for (const fb of fallbackNames) {
                const overlaps = merged.some((s) => fb.start < s.end && fb.end > s.start);
                if (!overlaps) {
                  merged.push(fb);
                }
              }
              merged.sort((a, b) => a.start - b.start || b.end - a.end);
              spans = merged;
            }
          }

          const entities: StudioNerSandboxEntity[] = [];
          const byKind: Record<string, number> = {};
          const byDetector: Record<string, number> = {};

          let maskedText = "";
          let cursor = 0;
          for (const span of spans) {
            if (span.start < cursor || span.end > text.length || span.end <= span.start) continue;
            if (span.start > cursor) {
              maskedText += text.slice(cursor, span.start);
            }
            const rawSlice = text.slice(span.start, span.end);
            const { placeholder: maskedToken } = pseudonymWithDigest(
              span.kind,
              rawSlice,
              summaryPseudonymKey,
            );
            maskedText += maskedToken;
            cursor = span.end;

            entities.push({
              kind: span.kind,
              detector: span.by,
              start: span.start,
              end: span.end,
              maskedToken,
              suspected: Boolean(span.suspected),
              ...(typeof span.confidence === "number"
                ? { confidence: Number(span.confidence.toFixed(4)) }
                : {}),
            });
            byKind[span.kind] = (byKind[span.kind] ?? 0) + 1;
            byDetector[span.by] = (byDetector[span.by] ?? 0) + 1;
          }
          if (cursor < text.length) {
            maskedText += text.slice(cursor);
          }

            const resultMaskedText =
              useActiveTableSample &&
              targetColName &&
              sensitiveCols.includes(targetColName) &&
              entities.length === 0
                ? "[REDACTED]"
                : maskedText;

          const result: StudioNerSandboxResult = {
            maskedText: resultMaskedText,
            redactedText: resultMaskedText,
            entities,
            stats: {
              totalSpans: entities.length,
              byKind,
              byDetector,
            },
            detectorCounts: { ...byDetector },
            engine: effectiveEngine,
            nerLoaded: effectiveNerLoaded,
            warnings,
            latencyMs: Math.max(0, Date.now() - startedAt),
            ...(sourceColumn ? { sourceColumn } : {}),
            ...(sourceRowId !== undefined ? { sourceRowId } : {}),
          };
          return { ok: true, data: result };
        });
        sendJson(res, 200, sandboxResp);
        return;
      }

      if (method === "POST" && pathname === "/api/batch-recheck") {
        const expectedEpoch = sessionEpoch;
        const expectedSessionId = activeSession?.sessionId ?? null;
        requireSession();
        const body = await readJsonBody(req);
        const rawTargetPath = typeof body.targetPath === "string" && body.targetPath.trim() ? body.targetPath.trim() : undefined;
        const recheckTaskId = beginTaskProgress(
          "recheck",
          rawTargetPath ? "跨期规则离线复诊" : "批量复检历史工作表",
          rawTargetPath ? `加载对照表 ${path.basename(rawTargetPath)}…` : "准备扫描多工作表/历史任务…",
          2,
        );
        let batchResp: { ok: true; data: StudioBatchRecheckResult };
        try {
          batchResp = await withSessionLock(async () => {
            const session = assertSessionEpoch(expectedEpoch, expectedSessionId);
            assertRequestedSessionMatch(session, req, body, { requireIdentityWhenSwitched: true });
            const activeRules = session.ruleStore.getActiveRules({ includeCanary: session.includeCanary });

            if (rawTargetPath) {
              const { absPath: targetAbs } = validateLocalSourcePath(runsDir, rawTargetPath);
              if (!isSupportedTableExtension(targetAbs)) {
                throw new ContractError(
                  "SCHEMA_INVALID",
                  `Unsupported file extension. Supported: ${SUPPORTED_TABLE_EXTENSIONS.join(", ")}`,
                );
              }
              updateTaskProgress(recheckTaskId, {
                stepIndex: 2,
                percent: 50,
                stageLabel: "跨期离线回测",
                detailLabel: `正在无外联对比 ${path.basename(targetAbs)}…`,
                log: `加载跨期对照文件 ${path.basename(targetAbs)}`,
              });
            const t0 = Date.now();
            let tempWs: Workspace | undefined;
            try {
              tempWs = await createWorkspace({ sourcePath: targetAbs });
              const baseline = await runDeterministicProbes(tempWs, {
                rules: [],
                includeCanary: false,
              });
              const applied = await runDeterministicProbes(tempWs, {
                rules: activeRules,
                includeCanary: session.includeCanary,
              });
              const elapsedMs = Math.max(1, Date.now() - t0);
              const beforeHealth = computeDataHealthIndex(tempWs.profile, baseline.findings);
              const afterHealth = computeDataHealthIndex(tempWs.profile, applied.findings);

              const sumAffected = (fsList: readonly VerifiedFinding[]): number =>
                fsList.reduce((acc, f) => acc + (typeof f.affectedCount === "number" ? f.affectedCount : 0), 0);
              const beforeAffectedRows = sumAffected(baseline.findings);
              const afterAffectedRows = sumAffected(applied.findings);

              const afterById = new Map(applied.findings.map((f) => [f.id, f]));
              const eliminatedFindings: StudioCrossPeriodRecheck["eliminatedFindings"] = [];
              for (const bf of baseline.findings) {
                const af = afterById.get(bf.id);
                const afterRows = af?.affectedCount ?? 0;
                if (afterRows < bf.affectedCount) {
                  eliminatedFindings.push({
                    findingId: bf.id,
                    title: bf.title,
                    beforeRows: bf.affectedCount,
                    afterRows,
                  });
                }
              }

              const crossPeriod: StudioCrossPeriodRecheck = {
                targetFile: path.basename(targetAbs),
                rowCount: tempWs.profile.rowCount,
                activeRulesCount: activeRules.length,
                beforeFindingCount: baseline.findings.length,
                afterFindingCount: applied.findings.length,
                beforeAffectedRows,
                afterAffectedRows,
                eliminatedFalsePositiveRows: Math.max(0, beforeAffectedRows - afterAffectedRows),
                eliminatedFindings,
                elapsedMs,
                outboundBytes: 0,
                tokensUsed: 0,
              };

              const items: StudioBatchRecheckItem[] = [
                {
                  label: `${path.basename(targetAbs)} (无规则基线)`,
                  sheetName: tempWs.profile.sheetName ?? null,
                  rowCount: tempWs.profile.rowCount,
                  healthScore: beforeHealth.data_health_index,
                  grade: beforeHealth.grade,
                  findingCount: baseline.findings.length,
                  status: beforeHealth.grade === "A" ? "pass" : beforeHealth.data_health_index >= 60 ? "warn" : "fail",
                },
                {
                  label: `${path.basename(targetAbs)} (应用 ${activeRules.length} 条规则后)`,
                  sheetName: tempWs.profile.sheetName ?? null,
                  rowCount: tempWs.profile.rowCount,
                  healthScore: afterHealth.data_health_index,
                  grade: afterHealth.grade,
                  findingCount: applied.findings.length,
                  status:
                    afterHealth.grade === "A" || (applied.findings.length === 0 && afterHealth.data_health_index >= 75)
                      ? "pass"
                      : afterHealth.data_health_index >= 60
                        ? "warn"
                        : "fail",
                },
              ];
              const summary: StudioBatchRecheckSummary = {
                total: items.length,
                passed: items.filter((i) => i.status === "pass").length,
                warned: items.filter((i) => i.status === "warn").length,
                failed: items.filter((i) => i.status === "fail").length,
              };
              const result: StudioBatchRecheckResult = { items, summary, crossPeriod };
              return { ok: true, data: result };
            } finally {
              if (tempWs) {
                try {
                  await tempWs.close();
                } catch {
                  // Ignore workspace close errors
                }
              }
            }
          }

          if (!session.sourcePath) {
            throw new ContractError("SCHEMA_INVALID", "Active session has no sourcePath for batch recheck");
          }
          const { absPath: activeSourceAbs } = validateLocalSourcePath(runsDir, session.sourcePath);
          const insp = await inspectTableSource(activeSourceAbs);

          interface BatchTarget {
            label: string;
            sourcePath: string;
            sheetName: string | null;
          }
          const targets: BatchTarget[] = [];
          const seenTargets = new Set<string>();
          const pushTarget = (t: BatchTarget): void => {
            if (targets.length >= 12) return;
            const key = `${path.resolve(t.sourcePath)}::${t.sheetName ?? ""}`;
            if (seenTargets.has(key)) return;
            seenTargets.add(key);
            targets.push(t);
          };

          if (insp.sheets.length > 1) {
            const base = path.basename(activeSourceAbs);
            for (const sheetName of insp.sheets.slice(0, 12)) {
              pushTarget({
                label: `${base} [${sheetName}]`,
                sourcePath: activeSourceAbs,
                sheetName,
              });
            }
          } else {
            const activeSheet = insp.sheets[0] ?? session.sheetName ?? null;
            pushTarget({
              label: path.basename(activeSourceAbs),
              sourcePath: activeSourceAbs,
              sheetName: activeSheet,
            });

            const recentRuns = listRecentRuns(runsDir, 20);
            let addedRecent = 0;
            for (const recent of recentRuns) {
              if (addedRecent >= 10 || targets.length >= 12) break;
              try {
                const { runDir } = resolveSafeRunDir(runsDir, recent.runId);
                let runSourcePath: string | undefined;
                let runSheetName: string | null = recent.sheetName ?? null;
                const reportPath = path.join(runDir, "report.json");
                if (fs.existsSync(reportPath)) {
                  assertNoSymlinkInside(runsDir, reportPath);
                  const rep = JSON.parse(fs.readFileSync(reportPath, "utf8")) as {
                    sourcePath?: string;
                    sheetName?: string | null;
                    profile?: { sheetName?: string };
                  };
                  if (typeof rep.sourcePath === "string" && rep.sourcePath.trim()) {
                    runSourcePath = path.resolve(rep.sourcePath);
                  }
                  const preserved =
                    preserveSheetName(rep.sheetName) ?? preserveSheetName(rep.profile?.sheetName);
                  if (preserved) runSheetName = preserved;
                }
                if (!runSourcePath) {
                  const sourceDir = path.join(runDir, "source");
                  if (assertNoSymlinkPathInside(runsDir, sourceDir).exists) {
                    runSourcePath = findUploadedSourceFile(runsDir, runDir);
                  }
                }
                if (!runSourcePath || !isSupportedTableExtension(runSourcePath)) continue;
                const { absPath: validAbs } = validateLocalSourcePath(runsDir, runSourcePath);
                const dedupKey = `${validAbs}::${runSheetName ?? ""}`;
                if (seenTargets.has(dedupKey)) continue;
                const label = runSheetName
                  ? `${path.basename(validAbs)} [${runSheetName}]`
                  : path.basename(validAbs);
                pushTarget({
                  label,
                  sourcePath: validAbs,
                  sheetName: runSheetName,
                });
                addedRecent += 1;
              } catch {
                // Skip invalid or missing historical run sources safely
              }
            }
          }

          const items: StudioBatchRecheckItem[] = [];
          for (const target of targets) {
            let tempWs: Workspace | undefined;
            try {
              tempWs = await createWorkspace({
                sourcePath: target.sourcePath,
                sheet: target.sheetName ?? undefined,
              });
              const probes = await runDeterministicProbes(tempWs, {
                rules: activeRules,
                includeCanary: session.includeCanary,
              });
              const health = computeDataHealthIndex(tempWs.profile, probes.findings);
              const healthScore = health.data_health_index;
              const grade = health.grade;
              const findingCount = probes.findings.length;
              const status: "pass" | "warn" | "fail" =
                grade === "A" || (findingCount === 0 && healthScore >= 75)
                  ? "pass"
                  : healthScore >= 60
                    ? "warn"
                    : "fail";
              items.push({
                label: target.label,
                sheetName: tempWs.profile.sheetName ?? target.sheetName ?? null,
                rowCount: tempWs.profile.rowCount,
                healthScore,
                grade,
                findingCount,
                status,
              });
            } catch {
              items.push({
                label: target.label,
                sheetName: target.sheetName ?? null,
                rowCount: 0,
                healthScore: 0,
                grade: "D",
                findingCount: 0,
                status: "fail",
              });
            } finally {
              if (tempWs) {
                try {
                  await tempWs.close();
                } catch {
                  // Ignore workspace close errors
                }
              }
            }
          }

          const summary: StudioBatchRecheckSummary = {
            total: items.length,
            passed: items.filter((i) => i.status === "pass").length,
            warned: items.filter((i) => i.status === "warn").length,
            failed: items.filter((i) => i.status === "fail").length,
          };
          const result: StudioBatchRecheckResult = { items, summary };
          return { ok: true as const, data: result };
        });
          finishTaskProgress(
            recheckTaskId,
            "复检完成",
            `共检测 ${batchResp.data.summary.total} 项`,
            "跨期 / 批量复检完成",
          );
        } catch (err) {
          failTaskProgress(recheckTaskId, err);
          throw err;
        }
        sendJson(res, 200, batchResp);
        return;
      }

      if (method === "POST" && pathname === "/api/export-delivery") {
        const expectedEpoch = sessionEpoch;
        const expectedSessionId = activeSession?.sessionId ?? null;
        requireSession();
        const body = await readJsonBody(req);
        const rawFormat = body.format === undefined ? "all" : body.format;
        if (
          rawFormat !== "xlsx" &&
          rawFormat !== "csv" &&
          rawFormat !== "both" &&
          rawFormat !== "replay" &&
          rawFormat !== "all"
        ) {
          throw new ContractError(
            "SCHEMA_INVALID",
            "format must be one of: xlsx, csv, both, replay, all",
          );
        }
        const format: StudioDeliveryExportFormat = rawFormat;
        const escapeFormulas = body.escapeFormulas !== false;

        const exportResp = await withSessionLock(async () => {
          const session = assertSessionEpoch(expectedEpoch, expectedSessionId);
          assertRequestedSessionMatch(session, req, body, { requireIdentityWhenSwitched: true });
          const outDir = session.outDir;
          const duckdbPath = outDir ? path.join(outDir, "verified_gate.duckdb") : undefined;
          if (!outDir || !duckdbPath || !fs.existsSync(duckdbPath)) {
            throw new ContractError(
              "SCHEMA_INVALID",
              "Gate not compiled yet; compile verified_gate.duckdb before exporting delivery pack",
            );
          }
          assertNoSymlinkPathInside(outDir, duckdbPath);

          // Blocker #3: verify live source hash has NOT drifted and compiled gate matches live cases/rules
          const rawCases = session.caseStore.read();
          const pinnedHash =
            rawCases[0]?.sourceSha256 ?? session.sourceSha256 ?? session.profile?.sourceHash;
          if (pinnedHash || session.sourcePath || session.getSourceSha256) {
            const actualHash = computeActualSourceSha256(session, pinnedHash);
            if (
              (pinnedHash && actualHash !== pinnedHash) ||
              (session.profile?.sourceHash && actualHash !== session.profile.sourceHash) ||
              rawCases.some((c) => c.sourceSha256 !== actualHash)
            ) {
              throw new ContractError(
                "SOURCE_HASH_DRIFT",
                "Source file changed since last compile; rescan and recompile before exporting delivery pack",
              );
            }
          }
          if (!isGateCompiledForCurrentManifest(session)) {
            throw new ContractError(
              "STALE_CASE_VERSION",
              "Cases or rules changed since the last gate compile; recompile gate before exporting delivery pack",
            );
          }

          // Blocker #6: lazily initialize local AstrLink NER when available, and fail closed if required
          const { backend: nerBackend } = await getOrLoadNerBackend();
          if (options.requireNerOnReplay === true && !nerBackend) {
            throw new ContractError(
              "OUTBOUND_BLOCKED",
              "Local NER backend is required for delivery export when requireNerOnReplay=true",
            );
          }

          const deliveryDir = path.join(outDir, "delivery-pack");
          assertNoSymlinkPathInside(outDir, deliveryDir);
          fs.mkdirSync(deliveryDir, { recursive: true, mode: 0o700 });
          assertNoSymlinkInside(outDir, deliveryDir);

          const files: StudioDeliveryFileItem[] = [];
          const wantPack = format === "xlsx" || format === "csv" || format === "both" || format === "all";
          const wantReplay = format === "replay" || format === "all";
          const privacyWarnings: string[] = [];

          let packRes: Awaited<ReturnType<typeof exportDeliveryPack>> | undefined;
          if (wantPack) {
            const packFormat: DeliveryExportFormat =
              format === "xlsx" || format === "csv" ? format : "both";
            packRes = await exportDeliveryPack({
              runDir: outDir,
              format: packFormat,
              out: deliveryDir,
              overwrite: true,
              escapeFormulas,
              pseudonymKey: summaryPseudonymKey,
              nerBackend,
            });
            if (!packRes.freeTextNerApplied && !nerBackend) {
              privacyWarnings.push(
                "交付包自由文本隔离表未使用本地 ONNX NER，仅执行规则与已知值脱敏。",
              );
            }
            if (packRes.xlsxPath) {
              const fileName = path.basename(packRes.xlsxPath);
              files.push({
                kind: "xlsx",
                fileName,
                sizeBytes: fs.statSync(packRes.xlsxPath).size,
                downloadUrl: `/api/export-delivery/download?file=${encodeURIComponent(fileName)}`,
              });
            }
            if (packRes.csvPath) {
              const fileName = path.basename(packRes.csvPath);
              files.push({
                kind: "csv",
                fileName,
                sizeBytes: fs.statSync(packRes.csvPath).size,
                downloadUrl: `/api/export-delivery/download?file=${encodeURIComponent(fileName)}`,
              });
            }
          }

          const liveHealth = buildLiveHealthSummary(session, rawCases);
          let replaySha256: string | null = null;
          if (wantReplay) {
            const replayCases = await enrichCasesForReplay(session, rawCases, nerBackend);
            const replayResult = await buildReplayPayload(
              {
                cases: replayCases,
                auditEntries: session.engine.auditEntries,
                conservation: computeConservation(session, rawCases),
                excludedColumns: session.latestExcludedColumns,
                meteringSummary: readLiveMeteringSummary(session),
              },
              {
                pseudonymKey: summaryPseudonymKey,
                nerBackend,
                requireNer: options.requireNerOnReplay,
              },
            );
            for (const w of replayResult.privacyWarnings) {
              if (w && !privacyWarnings.includes(w)) privacyWarnings.push(w);
            }
            replaySha256 = replayResult.payloadSha256;
            const safeHeader = await redactReplayData(
              { sourceFile: session.sourceDisplayName },
              { pseudonymKey: summaryPseudonymKey, nerBackend },
            );
            const html = renderReplayHtml(replayResult.payload, {
              sourceFile: safeHeader.data.sourceFile,
              healthScore: liveHealth?.score ?? session.latestHealthIndex?.score,
              healthGrade: liveHealth?.grade ?? session.latestHealthIndex?.grade,
            });
            const replayFileName = "replay.html";
            const replayTarget = path.join(deliveryDir, replayFileName);
            assertNoSymlinkPathInside(outDir, replayTarget);
            writeFileAtomic(replayTarget, html);
            files.push({
              kind: "replay",
              fileName: replayFileName,
              sizeBytes: Buffer.byteLength(html, "utf8"),
              downloadUrl: `/api/export-delivery/download?file=${encodeURIComponent(replayFileName)}`,
            });
          }

          session.lastDeliveryPackManifestSig = currentManifestSig(session);
          session.deliveryPackWasExported = true;

          const conservation: Replay["conservation"] = packRes
            ? {
                raw:
                  packRes.cleanRowCount +
                  packRes.quarantinedRowCount +
                  packRes.deduplicatedRowCount,
                clean: packRes.cleanRowCount,
                quarantined: packRes.quarantinedRowCount,
                deduplicated: packRes.deduplicatedRowCount,
              }
            : computeConservation(session, rawCases);

          const healthBefore = packRes
            ? { score: packRes.beforeHealthScore, grade: packRes.beforeHealthGrade }
            : liveHealth
              ? { score: liveHealth.score, grade: liveHealth.grade }
              : null;
          const healthAfter = packRes
            ? { score: packRes.afterHealthScore, grade: packRes.afterHealthGrade }
            : liveHealth?.afterEstimate
              ? { score: liveHealth.afterEstimate.score, grade: liveHealth.afterEstimate.grade }
              : healthBefore;

          const allowedExposedColumns = session.ruleStore
            .read()
            .rules.filter(
              (r): r is Extract<ClinicRule, { type: "column_privacy_policy" }> =>
                r.enabled &&
                r.type === "column_privacy_policy" &&
                r.decision === "allow_expose" &&
                r.stage === "enforced",
            )
            .map((r) => r.column)
            .filter((col) => !session.latestExcludedColumns.includes(col));

          const purificationManifest: StudioPurificationManifest = {
            excludedColumns: packRes
              ? [...packRes.excludedSensitiveColumns]
              : [...session.latestExcludedColumns],
            allowedExposedColumns,
            freeTextNerApplied: packRes ? packRes.freeTextNerApplied : Boolean(nerBackend),
            freeTextNerStatus: packRes
              ? packRes.freeTextNerStatus
              : nerBackend
                ? "ONNX 本地模型就绪"
                : "规则与已知值兜底",
            quarantinedRowCount: conservation.quarantined,
            escapeFormulas,
            staticBoundaryNote: "静态表格脱离查询期护栏，已于出厂前完成敏感列剥离、自由文本脱敏与公式转义。",
          };

          const result: StudioDeliveryExportResult = {
            files,
            conservation,
            replaySha256,
            healthBefore,
            healthAfter,
            privacyWarnings,
            purificationManifest,
          };
          return { ok: true, data: result };
        });
        sendJson(res, 200, exportResp);
        return;
      }

      if (method === "GET" && pathname === "/api/export-delivery/download") {
        const expectedEpoch = sessionEpoch;
        const expectedSessionId = activeSession?.sessionId ?? null;
        requireSession();
        const rawFile = parsedUrl.searchParams.get("file") ?? "";
        if (
          !rawFile ||
          path.basename(rawFile) !== rawFile ||
          rawFile.includes("..") ||
          !SAFE_DELIVERY_FILE_RE.test(rawFile)
        ) {
          throw new ContractError("SCHEMA_INVALID", "Invalid delivery file name");
        }

        const downloadResp = await withSessionLock(async () => {
          const session = assertSessionEpoch(expectedEpoch, expectedSessionId);
          assertRequestedSessionMatch(session, req, undefined, { requireIdentityWhenSwitched: true });
          const outDir = session.outDir;
          if (!outDir) {
            throw new ContractError("SCHEMA_INVALID", "Active session has no output directory");
          }

          // Check live source hash drift and delivery pack freshness before serving any artifact
          const rawCases = session.caseStore.read();
          const pinnedHash =
            rawCases[0]?.sourceSha256 ?? session.sourceSha256 ?? session.profile?.sourceHash;
          if (pinnedHash || session.sourcePath || session.getSourceSha256) {
            const actualHash = computeActualSourceSha256(session, pinnedHash);
            if (
              (pinnedHash && actualHash !== pinnedHash) ||
              (session.profile?.sourceHash && actualHash !== session.profile.sourceHash) ||
              rawCases.some((c) => c.sourceSha256 !== actualHash)
            ) {
              throw new ContractError(
                "SOURCE_HASH_DRIFT",
                "Source file changed since delivery export; rescan, recompile and re-export",
              );
            }
          }
          const liveSig = currentManifestSig(session);
          if (
            !isGateCompiledForCurrentManifest(session) ||
            (session.lastDeliveryPackManifestSig !== null &&
              session.lastDeliveryPackManifestSig !== liveSig) ||
            (session.deliveryPackWasExported && session.lastDeliveryPackManifestSig === null)
          ) {
            throw new ContractError(
              "STALE_CASE_VERSION",
              "Delivery artifact is stale after cases, rules, or settings changed; recompile and re-export",
            );
          }

          const deliveryDir = path.join(outDir, "delivery-pack");
          const dirCheck = assertNoSymlinkPathInside(outDir, deliveryDir);
          if (!dirCheck.exists) {
            return { found: false as const };
          }
          const targetPath = path.resolve(deliveryDir, rawFile);
          if (path.dirname(targetPath) !== path.resolve(deliveryDir)) {
            throw new ContractError("SCHEMA_INVALID", "Delivery file escapes delivery directory");
          }
          const fileCheck = assertNoSymlinkPathInside(deliveryDir, targetPath);
          if (!fileCheck.exists || !fileCheck.isFile) {
            return { found: false as const };
          }
          if (session.lastDeliveryPackManifestSig !== liveSig) {
            throw new ContractError(
              "STALE_CASE_VERSION",
              "Delivery artifact predates current session export; re-export delivery pack first",
            );
          }
          const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
          let fd: number | undefined;
          let buf: Buffer;
          try {
            fd = fs.openSync(targetPath, openFlags);
            const st = fs.fstatSync(fd);
            if (!st.isFile()) {
              throw new ContractError("SCHEMA_INVALID", "Delivery artifact must be a regular file");
            }
            buf = fs.readFileSync(fd);
          } finally {
            if (fd !== undefined) {
              try {
                fs.closeSync(fd);
              } catch {
                // Ignore close failure
              }
            }
          }
          const ext = path.extname(rawFile).toLowerCase();
          const contentType =
            ext === ".xlsx"
              ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              : ext === ".csv"
                ? "text/csv; charset=utf-8"
                : "text/html; charset=utf-8";
          return {
            found: true as const,
            fileName: rawFile,
            contentType,
            buf,
            isHtml: ext === ".html",
          };
        });

        if (!downloadResp.found) {
          sendJson(res, 404, {
            ok: false,
            error: { code: "SCHEMA_INVALID", message: "Delivery artifact not found" },
          });
          return;
        }

        res.writeHead(200, {
          "Content-Type": downloadResp.contentType,
          "Content-Disposition": `attachment; filename="${downloadResp.fileName}"`,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
          "Cross-Origin-Resource-Policy": "same-origin",
          ...(downloadResp.isHtml
            ? {
                "Content-Security-Policy":
                  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'",
              }
            : {}),
        });
        res.end(downloadResp.buf);
        return;
      }

      if (method === "GET" && pathname === "/api/session/raw-rows") {
        if (options.allowNonLoopback) {
          throw new ContractError(
            "CAPABILITY_REQUIRED",
            "Raw source inspection is only permitted in local loopback Studio mode",
          );
        }
        const expectedEpoch = sessionEpoch;
        const expectedSessionId = activeSession?.sessionId ?? null;
        const rawOffset = Number.parseInt(parsedUrl.searchParams.get("offset") ?? "0", 10);
        const rawLimit = Number.parseInt(parsedUrl.searchParams.get("limit") ?? "50", 10);
        const rawRowIdParam = parsedUrl.searchParams.get("rowId");
        const parsedRowId =
          rawRowIdParam !== null && /^\d+$/.test(rawRowIdParam.trim())
            ? Number.parseInt(rawRowIdParam.trim(), 10)
            : null;
        const qParam = (parsedUrl.searchParams.get("q") ?? "").trim().slice(0, 120);
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, rawLimit)) : 50;
        const requestedOffset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0;

        const pageData = await withSessionLock(async () => {
          const session = assertSessionEpoch(expectedEpoch, expectedSessionId);
          assertRequestedSessionMatch(session, req);
          const excludedColumns = [...session.latestExcludedColumns];
          const hasLocalFile = Boolean(
            session.sourcePath && fs.existsSync(session.sourcePath) && !fs.lstatSync(session.sourcePath).isSymbolicLink(),
          );
          const escapeSqlLit = (val: string): string => `'${val.replaceAll("'", "''")}'`;

          if (session.ws) {
            const cols = session.ws.profile.columns.map((c) => c.name).filter((n) => n !== "_row_id");
            const totalRows = Math.max(0, session.ws.profile.rowCount);
            const effectiveOffset =
              parsedRowId && parsedRowId >= 1 && !qParam
                ? Math.max(0, parsedRowId - 1)
                : requestedOffset;

            if (!cols.length || totalRows === 0) {
              return {
                sourceFile: session.sourceDisplayName,
                totalRows,
                filteredRows: 0,
                offset: 0,
                limit,
                columns: cols,
                excludedColumns,
                hasLocalFile,
                rows: [] as Array<Record<string, unknown>>,
              };
            }

            let whereClause = "";
            let filteredRows = totalRows;
            if (qParam) {
              const needleLit = escapeSqlLit(qParam.toLowerCase());
              const preds = cols.map((col) => `instr(lower(coalesce(${quoteIdent(col)}, '')), ${needleLit}) > 0`);
              whereClause = `WHERE (${preds.join(" OR ")})`;
              const cntRes = await session.ws.query(`SELECT COUNT(*) AS cnt FROM dataset ${whereClause}`, 1);
              filteredRows = Number(cntRes.rows[0]?.cnt ?? 0);
            }
            const clampedOffset =
              filteredRows === 0 ? 0 : Math.min(effectiveOffset, Math.max(0, filteredRows - 1));
            const rowsRes = await session.ws.query(
              `SELECT * FROM dataset ${whereClause} ORDER BY _row_id ASC LIMIT ${limit} OFFSET ${clampedOffset}`,
              limit,
            );
            return {
              sourceFile: session.sourceDisplayName,
              totalRows,
              filteredRows,
              offset: clampedOffset,
              limit,
              columns: cols,
              excludedColumns,
              hasLocalFile,
              rows: rowsRes.rows as Array<Record<string, unknown>>,
            };
          }

          const duckdbPath = session.outDir ? path.join(session.outDir, "verified_gate.duckdb") : undefined;
          if (!duckdbPath || !fs.existsSync(duckdbPath)) {
            throw new ContractError(
              "SCHEMA_INVALID",
              "No readable raw snapshot workspace or DuckDB archive for this session",
            );
          }
          const instance = await DuckDBInstance.create(duckdbPath, {
            access_mode: "READ_ONLY",
            autoinstall_known_extensions: "false",
            autoload_known_extensions: "false",
          });
          try {
            const conn = await instance.connect();
            try {
              const totalRes = await conn.runAndReadAll("SELECT COUNT(*)::BIGINT AS cnt FROM raw_immutable_snapshot");
              const totalRows = Number(totalRes.getRowObjectsJS()[0]?.cnt ?? 0);
              totalRes.closeSync();

              const colRes = await conn.runAndReadAll(
                "SELECT * EXCLUDE (_row_id, _source_sha256) FROM raw_immutable_snapshot LIMIT 0",
              );
              const cols = colRes.columnNames();
              colRes.closeSync();

              const effectiveOffset =
                parsedRowId && parsedRowId >= 1 && !qParam
                  ? Math.max(0, parsedRowId - 1)
                  : requestedOffset;

              let whereClause = "";
              let filteredRows = totalRows;
              if (qParam && cols.length > 0) {
                const needleLit = escapeSqlLit(qParam.toLowerCase());
                const preds = cols.map(
                  (col) => `instr(lower(coalesce(CAST(${quoteIdent(col)} AS VARCHAR), '')), ${needleLit}) > 0`,
                );
                whereClause = `WHERE (${preds.join(" OR ")})`;
                const cntReader = await conn.runAndReadAll(
                  `SELECT COUNT(*)::BIGINT AS cnt FROM raw_immutable_snapshot ${whereClause}`,
                );
                filteredRows = Number(cntReader.getRowObjectsJS()[0]?.cnt ?? 0);
                cntReader.closeSync();
              }
              const clampedOffset =
                filteredRows === 0 ? 0 : Math.min(effectiveOffset, Math.max(0, filteredRows - 1));
              const pageReader = await conn.runAndReadAll(
                `SELECT * EXCLUDE (_source_sha256) FROM raw_immutable_snapshot ${whereClause} ORDER BY _row_id ASC LIMIT ${limit} OFFSET ${clampedOffset}`,
              );
              const pageRows = pageReader.getRowObjectsJS().map((r) => {
                const copy: Record<string, unknown> = {};
                for (const [k, v] of Object.entries(r)) {
                  copy[k] = typeof v === "bigint" ? Number(v) : v;
                }
                return copy;
              });
              pageReader.closeSync();
              return {
                sourceFile: session.sourceDisplayName,
                totalRows,
                filteredRows,
                offset: clampedOffset,
                limit,
                columns: cols,
                excludedColumns,
                hasLocalFile,
                rows: pageRows,
              };
            } finally {
              conn.closeSync();
            }
          } finally {
            instance.closeSync();
          }
        });
        sendJson(res, 200, { ok: true, data: pageData });
        return;
      }

      if (method === "GET" && pathname === "/api/session/raw-source") {
        if (options.allowNonLoopback) {
          throw new ContractError(
            "CAPABILITY_REQUIRED",
            "Raw source download is only permitted in local loopback Studio mode",
          );
        }
        const expectedEpoch = sessionEpoch;
        const expectedSessionId = activeSession?.sessionId ?? null;
        const downloadMeta = await withSessionLock(async () => {
          const session = assertSessionEpoch(expectedEpoch, expectedSessionId);
          assertRequestedSessionMatch(session, req);
          if (!session.sourcePath) {
            throw new ContractError("SCHEMA_INVALID", "Original source file path is not attached to this run");
          }
          const resolved = path.resolve(session.sourcePath);
          if (isLexicallyInside(runsDir, resolved)) {
            assertNoSymlinkInside(runsDir, resolved);
          }
          let st: fs.Stats;
          try {
            st = fs.lstatSync(resolved);
          } catch {
            throw new ContractError("SCHEMA_INVALID", "Original source file not found on disk");
          }
          if (st.isSymbolicLink() || !st.isFile()) {
            throw new ContractError("SCHEMA_INVALID", "Original source path is not a regular file");
          }
          return {
            resolvedPath: resolved,
            filename: session.sourceDisplayName || path.basename(resolved),
            size: st.size,
          };
        });

        const safeAscii = downloadMeta.filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(downloadMeta.size),
          "Content-Disposition": `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(downloadMeta.filename)}`,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
          "Cross-Origin-Resource-Policy": "same-origin",
        });
        await new Promise<void>((resolveStream, rejectStream) => {
          const rs = fs.createReadStream(downloadMeta.resolvedPath);
          rs.on("error", rejectStream);
          res.on("close", () => rs.destroy());
          rs.on("end", resolveStream);
          rs.pipe(res);
        });
        return;
      }

      if (method === "POST" && pathname === "/api/session/open-source") {
        if (options.allowNonLoopback) {
          throw new ContractError(
            "CAPABILITY_REQUIRED",
            "Opening local files is only permitted in local loopback Studio mode",
          );
        }
        const body = await readJsonBody(req);
        const action: "open" | "reveal" = body.action === "reveal" ? "reveal" : "open";
        const expectedEpoch = sessionEpoch;
        const expectedSessionId = activeSession?.sessionId ?? null;
        const openTarget = await withSessionLock(async () => {
          const session = assertSessionEpoch(expectedEpoch, expectedSessionId);
          assertRequestedSessionMatch(session, req, body);
          if (!session.sourcePath) {
            throw new ContractError("SCHEMA_INVALID", "Original source file path is not attached to this run");
          }
          const resolved = path.resolve(session.sourcePath);
          if (isLexicallyInside(runsDir, resolved)) {
            assertNoSymlinkInside(runsDir, resolved);
          }
          let st: fs.Stats;
          try {
            st = fs.lstatSync(resolved);
          } catch {
            throw new ContractError("SCHEMA_INVALID", "Original source file not found on disk");
          }
          if (st.isSymbolicLink() || !st.isFile()) {
            throw new ContractError("SCHEMA_INVALID", "Original source path is not a regular file");
          }
          return {
            resolvedPath: resolved,
            filename: session.sourceDisplayName || path.basename(resolved),
          };
        });

        if (options.openLocalFileImpl) {
          await options.openLocalFileImpl(openTarget.resolvedPath, action);
        } else {
          await new Promise<void>((resolveExec, rejectExec) => {
            const cmd =
              process.platform === "darwin"
                ? { bin: "open", args: action === "reveal" ? ["-R", openTarget.resolvedPath] : [openTarget.resolvedPath] }
                : process.platform === "win32"
                  ? {
                      bin: "explorer.exe",
                      args: action === "reveal" ? [`/select,${openTarget.resolvedPath}`] : [openTarget.resolvedPath],
                    }
                  : {
                      bin: "xdg-open",
                      args: [action === "reveal" ? path.dirname(openTarget.resolvedPath) : openTarget.resolvedPath],
                    };
            execFile(cmd.bin, cmd.args, (err) => {
              if (err) rejectExec(err);
              else resolveExec();
            });
          });
        }
        sendJson(res, 200, {
          ok: true,
          data: {
            action,
            filename: openTarget.filename,
          },
        });
        return;
      }

      if (method === "GET" && pathname === "/api/demo-presets") {
        const expectedEpoch = sessionEpoch;
        const expectedSessionId = activeSession?.sessionId ?? null;
        const presetsResp = await withSessionLock(async () => {
          let boundSession: ActiveSession | null = null;
          if (expectedSessionId !== null) {
            boundSession = assertSessionEpoch(expectedEpoch, expectedSessionId);
          } else if (activeSession) {
            if (sessionEpoch !== expectedEpoch) {
              throw new ContractError(
                "STALE_CASE_VERSION",
                "Active Studio session changed while request was queued; reload and retry",
              );
            }
            boundSession = activeSession;
          }
          if (boundSession) {
            assertRequestedSessionMatch(boundSession, req);
          } else {
            const rawHeaderSession = req.headers["x-studio-session-id"];
            const rawHeaderRun = req.headers["x-studio-run-id"];
            const suppliedSession =
              (typeof rawHeaderSession === "string" && rawHeaderSession.trim()) ||
              (typeof rawHeaderRun === "string" && rawHeaderRun.trim());
            if (suppliedSession) {
              throw new ContractError(
                "STALE_CASE_VERSION",
                "Request targets an inactive Studio session; reload and retry",
              );
            }
          }
          const datasets = discoverDemoDatasets(repoRoot);
          const findings = boundSession ? [...boundSession.findingsById.values()] : [];
          const sqlProbes = buildDemoSqlProbes(boundSession, findings);
          const result: StudioDemoPresetsResult = { datasets, sqlProbes };
          return { ok: true, data: result };
        });
        sendJson(res, 200, presetsResp);
        return;
      }

      if (method === "POST" && pathname === "/api/capabilities/issue") {
        const body = await readJsonBody(req);
        const binding: CapabilityBinding = {
          purpose: body.purpose as CapabilityBinding["purpose"],
          caseId: body.caseId as string,
          sourceSha256: body.sourceSha256 as string,
          caseVersion: body.caseVersion as string,
          ...(typeof body.ruleId === "string" && body.ruleId.trim() ? { ruleId: body.ruleId.trim() } : {}),
          ...(typeof body.stage === "string" && body.stage.trim() ? { stage: body.stage.trim() } : {}),
          ...(typeof body.to === "string" && body.to.trim() ? { to: body.to.trim() } : {}),
          ...(typeof body.column === "string" && body.column.trim() ? { column: body.column.trim() } : {}),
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
          if (currentTaskProgress.taskId) {
            res.write(
              `event: task_progress\ndata: ${JSON.stringify({ timestamp: new Date().toISOString(), payload: buildTaskProgressSnapshot() })}\n\n`,
            );
          }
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
        const expectedEpoch = sessionEpoch;
        const expectedSessionId = activeSession?.sessionId ?? null;
        const exportFormat = parsedUrl.searchParams.get("format");
        const exportIdentityBody: Record<string, unknown> =
          method === "POST"
            ? await readJsonBody(req)
            : {
                ...(parsedUrl.searchParams.get("sessionId")
                  ? { sessionId: parsedUrl.searchParams.get("sessionId") }
                  : {}),
                ...(parsedUrl.searchParams.get("runId")
                  ? { runId: parsedUrl.searchParams.get("runId") }
                  : {}),
              };
        const exported = await withSessionLock(async () => {
          const session = assertSessionEpoch(expectedEpoch, expectedSessionId);
          assertRequestedSessionMatch(session, req, exportIdentityBody, {
            requireIdentityWhenSwitched: true,
          });
          const rawCases = session.caseStore.read();
          const { backend: nerBackend } = await getOrLoadNerBackend();
          const replayCases = await enrichCasesForReplay(session, rawCases, nerBackend);
          const replayResult = await buildReplayPayload(
            {
              cases: replayCases,
              auditEntries: session.engine.auditEntries,
              conservation: computeConservation(session, rawCases),
              excludedColumns: session.latestExcludedColumns,
              meteringSummary: readLiveMeteringSummary(session),
            },
            {
              nerBackend,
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

          const warningHeader: Record<string, string> =
            replayResult.privacyWarnings.length > 0
              ? { "X-Privacy-Warnings": encodeURIComponent(replayResult.privacyWarnings.join(" | ")) }
              : {};

          if (exportFormat === "json") {
            return {
              kind: "json" as const,
              warningHeader,
              body: JSON.stringify(replayResult.payload),
            };
          }

          const safeHeader = await redactReplayData({ sourceFile: session.sourceDisplayName });
          const html = renderReplayHtml(replayResult.payload, {
            sourceFile: safeHeader.data.sourceFile,
            healthScore: session.latestHealthIndex?.score,
            healthGrade: session.latestHealthIndex?.grade,
          });
          return {
            kind: "html" as const,
            warningHeader,
            body: html,
          };
        });

        if (exported.kind === "json") {
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "X-Frame-Options": "DENY",
            "Cross-Origin-Resource-Policy": "same-origin",
            ...exported.warningHeader,
          });
          res.end(exported.body);
          return;
        }

        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Disposition": 'attachment; filename="replay.html"',
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
          "Cross-Origin-Resource-Policy": "same-origin",
          ...exported.warningHeader,
          "Content-Security-Policy":
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'",
        });
        res.end(exported.body);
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
      if (err instanceof PayloadTooLargeError) {
        sendJson(res, 413, {
          ok: false,
          error: { code: "SCHEMA_INVALID", message: err.message },
        });
        return;
      }
      const errorRoots = [activeSession?.outDir, runsDir, repoRoot];
      const scrubErrorMsg = (rawMsg: string): string => scrubLocalPathsMulti(rawMsg, errorRoots);
      if (err instanceof ContractError) {
        sendJson(res, httpStatusForErrorCode(err.code), {
          ok: false,
          error: {
            code: err.code,
            message: scrubErrorMsg(err.message),
            ...(err.detail !== undefined
              ? { detail: scrubErrorValue(err.detail, errorRoots) }
              : {}),
          },
        });
        return;
      }
      const message = scrubErrorMsg(err instanceof Error ? err.message : String(err));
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
    get engine() {
      return activeSession?.engine ?? launcherEngine;
    },
    authority,
    get caseStore() {
      return activeSession?.caseStore ?? fallbackCaseStore;
    },
    get ruleStore() {
      return activeSession?.ruleStore ?? fallbackRuleStore;
    },
    getActiveSession() {
      if (!activeSession) return null;
      return {
        runId: activeSession.runId,
        outDir: activeSession.outDir,
        sourceFile: activeSession.sourceDisplayName,
        sourceFormat: activeSession.sourceFormat,
        sheetName: activeSession.sheetName,
        availableSheets: [...activeSession.availableSheets],
        distillMode: activeSession.distillMode,
        modelId: activeSession.modelId,
      };
    },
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
      await withSessionLock(async () => {
        if (activeSession?.ownsWs && activeSession.ws) {
          try {
            await activeSession.ws.close();
          } catch {
            // Ignore workspace close errors
          }
        }
        if (lazyNerInitPromise) {
          try {
            await lazyNerInitPromise;
          } catch {
            // Ignore pending NER init failure on shutdown
          }
        }
        if (ownedNerRuntime) {
          try {
            await ownedNerRuntime.close();
          } catch {
            // Ignore NER runtime close errors
          }
          ownedNerRuntime = undefined;
        }
      });
    },
  };
}
