export type CaseStatus =
  | "DETECTED"
  | "TRIALED"
  | "AWAITING_HUMAN"
  | "AUTO_APPROVED"
  | "APPROVED"
  | "QUARANTINED"
  | "REJECTED"
  | "RULE_DRAFTED"
  | "COMPILED"
  | "ARCHIVED"
  | "STALE";

export type PrivacyMode = "offline" | "redacted" | "local-llm";

export type StudioTab = "launcher" | "overview" | "review" | "delivery";

export interface HealthDimension {
  key?: string;
  label: string;
  score: number;
  weight?: number;
}

export interface HealthSummary {
  score: number;
  grade: string;
  subMetrics?: {
    metadata_alignment: number;
    schema_completeness: number;
    format_consistency: number;
    topology_integrity: number;
  };
  dimensions?: HealthDimension[];
  afterEstimate?: { score: number; grade: string; lift: number };
  potentialAfterAllResolved?: { score: number; grade: string; lift: number };
  complianceNotice?: string;
}

export interface ConservationCounts {
  raw: number;
  clean: number;
  quarantined: number;
  deduplicated: number;
}

export interface ColumnMatrixItem {
  name: string;
  inferredType: string;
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

export interface TablePreview {
  columns: string[];
  excludedColumns: string[];
  freeTextColumns: string[];
  rawRedactedRows: Array<Record<string, unknown>>;
  cleanColumns: string[];
  cleanPreviewRows: Array<Record<string, unknown>>;
}

export interface TrialDiffItem {
  rowId?: string | number;
  rawRowId?: number;
  column?: string;
  before?: unknown;
  after?: unknown;
  reason?: string;
  rowCells?: Record<string, unknown>;
}

export interface CaseSummary {
  caseId: string;
  sourceSha256: string;
  status: CaseStatus;
  findingId?: string;
  updatedAt: string;
  uiHints?: Record<string, unknown>;
  caseVersion: string;
  allowedTransitions: readonly CaseStatus[];
  canApprove: boolean;
  canQuarantine: boolean;
  title: string;
  affectedCount?: number;
  columns: string[];
  evidenceTier?: string;
  issueKind?: string;
  severity?: string;
  evidenceCount: number;
  trialDiffs: TrialDiffItem[];
  runbookExcerpts?: Array<{ file: string; line: number; text: string; score?: number }>;
}

export interface GroupCaseItem extends CaseSummary {
  runId: string;
  fileName: string;
  isActiveTable: boolean;
}

export interface GroupCasesResponse {
  groupId: string | null;
  activeRunId: string | null;
  totalPendingCount: number;
  cases: GroupCaseItem[];
}

export interface CaseEvidenceDetail extends CaseSummary {
  evidence?: Array<Record<string, unknown>>;
  rootCause?: string;
  suggestion?: string;
  selectorSql?: string;
  recommendedOps?: Array<{ op: string; summary: string; params: Record<string, unknown> }>;
  conservationImpact?: {
    approve: { cleanDelta: number; quarantinedDelta: number; deduplicatedDelta: number };
    quarantine: { cleanDelta: number; quarantinedDelta: number; deduplicatedDelta: number };
  };
  conflictDiffColumns?: string[];
  conflictSamples?: Array<Record<string, unknown>>;
  normalSamples?: Array<Record<string, unknown>>;
  counterExampleRows?: Array<Record<string, unknown>>;
  rawUnmasked?: boolean;
  columnSummary?: {
    column: string;
    isSensitive: boolean;
    qualityBar: {
      validPct: number;
      anomalyPct: number;
      missingOrSentinelPct: number;
      totalRows: number;
    };
    distribution:
      | {
          kind: "numeric";
          totalNumeric: number;
          min: number;
          max: number;
          p1: number;
          p99: number;
          hasAfterDelta: boolean;
          afterMode: "trial_preview" | "applied";
          bins: Array<{ label: string; beforeCount: number; afterCount: number }>;
        }
      | {
          kind: "categorical";
          topValues: Array<{ value: string; count: number; isSentinel: boolean }>;
        };
  };
}

export interface ClinicRuleItem {
  id: string;
  type: string;
  stage: "draft" | "backtested" | "canary" | "enforced" | "archived";
  enabled: boolean;
  description?: string;
  column?: string;
  rationale?: string;
  sourceCaseId?: string;
  createdAt?: string;
  updatedAt?: string;
  backtestSummary?: {
    passed?: boolean;
    affectedRows?: number;
    contradictions?: number;
  };
}

export interface ProbePreset {
  id: string;
  label: string;
  kind: "deny" | "allow";
  sql: string;
}

export interface DemoSqlProbe {
  id: string;
  category: "safe" | "pii" | "raw_or_mix" | "dml";
  label: string;
  sql: string;
  expectBlocked: boolean;
  description: string;
}

export interface DemoDatasetPreset {
  id: string;
  label: string;
  fileName: string;
  path: string;
  format: string;
  source: "examples" | "competition";
  sizeBytes: number;
}

export interface DeliveryReadiness {
  gateAvailable: boolean;
  gateMatchesCurrentManifest: boolean;
  excludedColumns: string[];
  allowedExposedColumns: string[];
  quarantinedRows: number;
  nerAvailable: boolean;
  nerEngine: "onnx-local" | "regex-fallback";
  escapeFormulasDefault: boolean;
}

export interface RecentRunSummary {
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

export interface RecentSourceSummary {
  id: string;
  sourcePath: string;
  fileName: string;
  format: string;
  sizeBytes: number;
  updatedAt: string;
}

export interface TaskProgress {
  active: boolean;
  taskId: string | null;
  kind: "scan" | "restore" | "compile" | "recheck" | null;
  status: "idle" | "running" | "done" | "error" | "cancelled";
  stepIndex: number;
  stepTotal: number;
  percent: number;
  stageLabel: string;
  detailLabel: string;
  elapsedMs: number;
  logs: Array<{ seq: number; time: string; message: string }>;
  diagnostic: {
    code: string;
    title: string;
    message: string;
    hint: string;
  } | null;
}

export interface LlmConfig {
  mode: PrivacyMode;
  distillMode: PrivacyMode;
  defaultPrivacyMode: PrivacyMode;
  privacyMode: PrivacyMode;
  modelId: string;
  endpoint: string;
  endpointSource: string;
  allowCustomEndpoint: boolean;
  hasApiKey: boolean;
  apiKeyMasked: string;
  apiKeySource: string;
  complianceValid: boolean;
  complianceError: string | null;
  presets: Array<{
    id: string;
    label: string;
    endpoint: string;
    modelId: string;
    recommendedMode: PrivacyMode;
  }>;
}

export interface StudioState {
  hasSession: boolean;
  sessionId: string | null;
  runId: string | null;
  sourceFile: string;
  sourceFormat: string | null;
  sheetName: string | null;
  availableSheets: string[];
  referenceTables: Array<{
    alias: string;
    sourceFile: string;
    rowCount: number;
    columnCount: number;
  }>;
  crossTableRelations: Array<{
    refAlias: string;
    refFile: string;
    relationKind: string;
    schemaOverlapRatio: number;
  }>;
  tableGroup: {
    groupId: string;
    activeRunId: string;
    tables: Array<{
      runId: string;
      fileName: string;
      sourceFormat?: string | null;
      sheetName?: string | null;
      rowCount: number | null;
      healthScore: number | null;
      healthGrade: string | null;
      pendingCount: number;
      relationCount?: number;
      scanFallback?: boolean;
      privacyExclusions?: string[];
    }>;
  } | null;
  distillMode: PrivacyMode;
  modelId: string;
  sourceSha256: string;
  sourceDrift: boolean;
  privacyMode: PrivacyMode;
  includeCanary: boolean;
  llmConfig: LlmConfig;
  gateAvailable: boolean;
  mcpSnippet: unknown;
  probePresets: ProbePreset[];
  healthIndex: HealthSummary | null;
  pendingCount: number;
  pendingCaseIds: string[];
  datasetKey: string | null;
  nerStatus: {
    available: boolean;
    modelDirPresent: boolean;
    engine: "onnx-local" | "regex-fallback";
  };
  conservation: ConservationCounts;
  cases: CaseSummary[];
  rules: ClinicRuleItem[];
  rulesSha256: string;
  backtests: Record<string, unknown>;
  excludedColumns: string[];
  columnSummaries: ColumnMatrixItem[];
  tableLevelCaseIds: string[];
  tablePreview: TablePreview | null;
  deliveryReadiness: DeliveryReadiness;
  meteringSummary: Record<string, number>;
  auditSummary: {
    entryCount: number;
    headHash: string | null;
    valid: boolean;
  };
}

export interface ProbeQueryResult {
  allowed: boolean;
  code?: string;
  stage?: string;
  message?: string;
  humanReason?: string;
  bareTableRisk?: string;
  suggestedSafeSql?: string;
  columns?: string[];
  rows?: Array<Record<string, unknown>>;
  rowCount?: number;
  elapsedMs?: number;
  astPipeline: Array<{
    id: string;
    label: string;
    status: "pass" | "blocked" | "skipped";
  }>;
}

export interface VerifyGateResult {
  ok: boolean;
  allChecksPassed: boolean;
  checks: Array<{
    name: string;
    label: string;
    status: "pass" | "failed" | "missing" | "unverified";
    passed: boolean;
  }>;
  error?: string;
}

export interface TamperDrillResult {
  intactBefore: boolean;
  tamperedDetected: boolean;
  dataTamperDetected: boolean;
  originalHeadHash: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  steps: Array<{
    step: string;
    status: "pass" | "blocked" | "fail";
    detail: string;
  }>;
}

export interface DeliveryExportResult {
  files: Array<{
    kind: "xlsx" | "csv" | "replay";
    fileName: string;
    sizeBytes: number;
    downloadUrl: string;
  }>;
  conservation: ConservationCounts;
  replaySha256: string | null;
  healthBefore: { score: number; grade: string } | null;
  healthAfter: { score: number; grade: string } | null;
  privacyWarnings: string[];
}

export interface RawRowsPage {
  columns: string[];
  sensitiveColumns: string[];
  rows: Array<Record<string, unknown>>;
  totalRows: number;
  offset: number;
  limit: number;
  unmasked: boolean;
}

export interface McpClientConfigFormat {
  id: string;
  label: string;
  fileName: string;
  language: "json" | "toml" | string;
  hint: string;
  content: string;
}

export interface PerfMetrics {
  cacheHits: number;
  cacheMisses: number;
  hitRatio: number;
  avgLatencyMs: number;
  lastServerTimingMs: number;
}
