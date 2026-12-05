import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { CaseStore, writeManifest } from "../../cases/store.js";
import { compileVerifiedDuckDbGate } from "../../gate/duckdb-compiler.js";
import { computeDataHealthIndex } from "../../health-index.js";
import { runDeterministicProbes } from "../../inspect/probes.js";
import { computeRulesetSha256 } from "../../rules/schema.js";
import { buildGateCaseFiles, reconcileStudioCases, toStudioCases } from "../../state-machine.js";
import { readOutboundPayloadHash } from "../../strategies/shared.js";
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
import type { LocalNerBackend } from "../../privacy/index.js";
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

/** Full detail view returned on demand by `/api/cases/:caseId/evidence`. */
export interface StudioCaseView extends Case {
  caseVersion: string;
  allowedTransitions: readonly CaseStatus[];
  title: string;
  affectedCount?: number;
  columns: string[];
  columnProfile?: ColumnStats;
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

  /** Build redacted summary for `/api/state` and `/api/cases` (raw `evidence` and `conflictSamples` excluded). */
  const enrichCaseSummary = async (c: Case): Promise<StudioCaseSummary> => {
    const detail = enrichCaseDetail(c);
    const {
      evidence: rawEvidence,
      conflictSamples: _rawSamples,
      uiHints: rawUiHints,
      ...rest
    } = detail;

    let safeColumnProfile: ColumnStats | undefined;
    if (rest.columnProfile) {
      const colName = rest.columnProfile.name;
      const redactedValues = await redactReplayData(
        {
          topValues: rest.columnProfile.topValues.map((tv) => ({ [colName]: tv.value })),
          patternExamples: rest.columnProfile.patternSketch.map((p) =>
            p.examples.map((ex) => ({ [colName]: ex })),
          ),
        },
        { pseudonymKey: summaryPseudonymKey },
      );
      safeColumnProfile = {
        ...rest.columnProfile,
        topValues: rest.columnProfile.topValues.map((orig, idx) => ({
          value: String(redactedValues.data.topValues[idx]?.[colName] ?? ""),
          count: orig.count,
        })),
        patternSketch: rest.columnProfile.patternSketch.map((p, idx) => ({
          ...p,
          examples: redactedValues.data.patternExamples[idx].map((item) => String(item[colName] ?? "")),
        })),
      };
    }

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
          const findings = [...probes.findings, ...(options.findings ?? []).filter((f) => f.tier !== 'deterministic')];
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
  const sourceDisplayName =
    options.sourceFile ??
    (options.sourcePath ? path.basename(options.sourcePath) : profile?.tableName ?? "dataset");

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

    return {
      sourceFile: sourceDisplayName,
      sourceSha256: liveSourceSha256,
      sourceDrift,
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

      // B1: Strict Origin check on all POST requests against CSRF
      if (method === "POST" && !isValidLoopbackOrigin(req.headers.origin, actualPort, allowedHostnames)) {
        sendJson(res, 403, {
          ok: false,
          error: { code: "CAPABILITY_REQUIRED", message: "Forbidden cross-origin POST request" },
        });
        return;
      }

      // M1: Always parse request path against a fixed valid base URL (safe for IPv6 ::1)
      const parsedUrl = new URL(req.url ?? "/", "http://localhost");
      const pathname = parsedUrl.pathname;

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
        const sourceHash = profile?.sourceHash ?? "0".repeat(64);
        const env = await engine.execute({type: "compile", sourcePath: options.sourcePath ?? "missing-source", caseId: "studio-run", sourceSha256: sourceHash, caseVersion: caseVersion({sourceSha256: sourceHash})}, "human-operator");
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

      const evidenceMatch = pathname.match(/^\/api\/cases\/([^/]+)\/evidence$/);
      if (method === "GET" && evidenceMatch) {
        const caseId = safeDecodePathParam(evidenceMatch[1]);
        const env = await engine.execute({ type: "get_case_evidence", caseId }, "human-operator");
        if (!env.ok) {
          sendJson(res, httpStatusForErrorCode(env.error.code), env);
          return;
        }
        const enriched = enrichCaseDetail((env.data as { case: Case }).case);
        sendJson(res, 200, {
          ...env,
          data: {
            ...(env.data as Record<string, unknown>),
            view: enriched,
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
