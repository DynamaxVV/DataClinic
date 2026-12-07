import type { AgentTool } from "@mariozechner/pi-agent-core";
import type { PiiKind } from "./contracts/privacy.js";

export type IssueKind =
  | "schema_slice"
  | "format_type"
  | "field_pollution"
  | "entity_topology"
  | "constraint_ref";

export type EvidenceTier =
  | "deterministic"
  | "reference_backed"
  | "hypothesis";

export type Severity = "high" | "medium" | "low";

export type PrivacyMode = "offline" | "redacted" | "local-llm";

export type RoutingGate = "auto_recommend" | "hold_for_human";

export type Selector =
  | { type: "sql"; query: string }
  | { type: "ids"; rowIds: (string | number)[] };

export interface NonAdditiveGuardSpec {
  dimension: string;
  values: string[];
  equivalentValues?: Record<string, string[]>;
  forbiddenAggregates?: string[];
  reason?: string;
}

export interface MetricMixSemanticSpec {
  valueColumn: string;
  dimensions: Array<string | string[]>;
  nonAdditive?: NonAdditiveGuardSpec[];
}

export interface FindingDraft {
  id: string;
  kind: IssueKind;
  tier: EvidenceTier;
  severity: Severity;
  columns: string[];
  title: string;
  selector: Selector;
  rootCause: string;
  suggestion: string;
  externalRef?: { source: string; detail: string };
  counterExamples?: (string | number)[];
  metricMixSpec?: MetricMixSemanticSpec;
}

export interface BaselineDelta {
  previousCount: number | null;
  currentCount: number;
  delta: number | null;
  status: "improved" | "regressed" | "unchanged" | "new" | "resolved";
}

export interface VerifiedFinding extends FindingDraft {
  affectedCount: number;
  affectedRatio: number;
  matchedIds: (string | number)[];
  sampleRows: Record<string, unknown>[];
  counterExampleRows?: Record<string, unknown>[];
  baselineDelta?: BaselineDelta;
  sourceRoles?: string[];
  routingGate?: RoutingGate;
  premaskedReview?: {
    column: string;
    kind: PiiKind;
    distinctNonEmpty: number;
    weakMaskCount: number;
    sampleValues: string[];
  };
}

export interface PatternBucket {
  pattern: string;
  count: number;
  ratio: number;
  examples: string[];
}

export interface ColumnStats {
  name: string;
  inferredType: "int" | "float" | "text" | "empty";
  nullCount: number;
  emptyCount: number;
  distinctCount: number;
  uniqueRatio: number;
  topValues: { value: string; count: number }[];
  patternSketch: PatternBucket[];
}

export type TableFormat = "csv" | "tsv" | "jsonl" | "xlsx" | "parquet";

export interface TableSourceInspection {
  sourcePath: string;
  format: TableFormat;
  sheets: string[];
  defaultSheet?: string;
}

export interface ReferenceTableProfile {
  alias: string;
  sourcePath: string;
  sourceFile: string;
  sourceHash: string;
  sheetName?: string;
  rowCount: number;
  columns: ColumnStats[];
  sampleRows: Record<string, unknown>[];
}

export interface CrossTableJoinKey {
  primaryColumn: string;
  refColumn: string;
  overlapCount: number;
  primaryCoverage: number;
  refCoverage: number;
  nameScore: number;
}

export interface CrossTableRelation {
  refAlias: string;
  refFile: string;
  relationKind:
    | "homogeneous_shard"
    | "foreign_key_candidate"
    | "shared_entity_key"
    | "domain_companion";
  schemaOverlapRatio: number;
  joinKeys: CrossTableJoinKey[];
}

export interface TableProfile {
  tableName: string;
  sourcePath: string;
  sourceHash: string;
  sourceFormat?: TableFormat;
  sheetName?: string;
  availableSheets?: string[];
  detectedEncoding?: string;
  rowCount: number;
  malformedRowCount: number;
  primaryKey: string;
  columns: ColumnStats[];
  sampleRows: Record<string, unknown>[];
  attachedTables?: string[];
  referenceTables?: Array<{
    alias: string;
    sourceFile: string;
    sourceHash: string;
    sheetName?: string;
    rowCount: number;
    columnNames: string[];
  }>;
  crossTableRelations?: CrossTableRelation[];
}

export interface QueryResult {
  columns: string[];
  rows: Record<string, unknown>[];
  totalReturned: number;
  truncated: boolean;
}

export interface Workspace {
  readonly profile: TableProfile;
  readonly sqlitePath: string;
  query(sql: string, maxRows?: number): Promise<QueryResult>;
  queryIds(sql: string): Promise<(string | number)[]>;
  mountReferenceTable(
    tableName: string,
    filePath: string,
    options?: { sheet?: string | number },
  ): Promise<void>;
  attachDatabase(alias: string, dbPath: string): Promise<void>;
  getAttachedTables(): string[];
  getReferenceProfiles(): ReferenceTableProfile[];
  verifyDraft(draft: FindingDraft): Promise<VerifiedFinding>;
  fetchRowsByIds(ids: (string | number)[], limit?: number): Promise<Record<string, unknown>[]>;
  createBaseTools(
    onAccept: (finding: VerifiedFinding) => void,
    options?: { allowSubmit?: boolean; redactSensitive?: boolean; onReject?: (reason: string) => void },
  ): AgentTool<any>[];
  close(): Promise<void>;
}

export interface DiagnosticPlugin {
  name: string;
  description: string;
  cacheVersion?: string;
  setup?(ws: Workspace): Promise<{
    tools?: AgentTool<any>[];
    promptHint?: string;
  }>;
  runChecks?(ws: Workspace): Promise<FindingDraft[]>;
}

export interface RoleMetrics {
  model: string;
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  toolCalls: number;
  wallTimeMs: number;
}

export interface RunMetrics {
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  wallTimeMs: number;
  toolCalls: number;
  rejectedSubmissions?: number;
  byRole?: Record<string, RoleMetrics>;
}

export interface BudgetConfig {
  maxTurnsPerAgent: number;
  maxToolCallsPerTurn?: number;
  maxCostUsd?: number;
}

export interface TraceEvent {
  timestamp: string;
  role: string;
  type: string;
  detail: Record<string, unknown>;
}

export interface TraceWriter {
  write(event: TraceEvent): void;
  close(): Promise<void>;
}

export interface StrategyContext {
  ws: Workspace;
  tools: AgentTool<any>[];
  pluginTools: AgentTool<any>[];
  taskGoal?: string;
  promptHint?: string;
  budget: BudgetConfig;
  trace?: TraceWriter;
  onRejectedSubmission?: () => void;
}

export interface StrategyResult {
  findings: VerifiedFinding[];
  metrics: RunMetrics;
}

export interface DiagnosticStrategy {
  id: string;
  run(ctx: StrategyContext): Promise<StrategyResult>;
}

export interface SchemaDrift {
  addedColumns: string[];
  removedColumns: string[];
  typeChangedColumns: { column: string; before: string; after: string }[];
  rowCountBefore: number;
  rowCountAfter: number;
}

export interface DataHealthIndex {
  data_health_index: number;
  grade: "A" | "B" | "C" | "D";
  sub_metrics: {
    metadata_alignment: number;
    schema_completeness: number;
    format_consistency: number;
    topology_integrity: number;
  };
  after_governance_estimate?: {
    score: number;
    grade: "A" | "B" | "C" | "D";
  };
  metadata_check?: {
    catalog_matched: boolean;
    declared_row_count?: number;
    actual_row_count: number;
    row_count_diff?: number;
    header_mismatches: string[];
    stale_warning?: string;
  };
  compliance_notice: string;
}

export interface DiagnosticReport {
  generatedAt: string;
  strategyId: string;
  sourcePath: string;
  sourceHash: string;
  pluginName?: string;
  taskGoal?: string;
  privacyMode?: PrivacyMode;
  outboundPayloadHash?: string;
  healthIndex?: DataHealthIndex;
  profile: TableProfile;
  metrics: RunMetrics;
  findings: VerifiedFinding[];
  schemaDrift?: SchemaDrift;
  baselineComparisons?: {
    previousTitle: string;
    previousKind: IssueKind;
    previousCount: number;
    currentCount: number;
    delta: number;
    status: "improved" | "regressed" | "unchanged" | "error";
    error?: string;
  }[];
  ignoredCount?: number;
}

export interface IgnoreRule {
  id?: string;
  kind?: IssueKind;
  titleContains?: string;
  column?: string;
}

/**
 * Closed, reversible HITL Repair DSL (4 canonical operators).
 * Cross-row entity/constraint conflicts MUST use QuarantineRows rather than guessing cell values.
 */
export type NormalizeRule =
  | "strip_dot_zero"
  | "trim_whitespace"
  | "sentinel_to_null";

export type RepairOp =
  | {
      op: "DropRedundantColumns";
      findingId: string;
      columns: string[];
      reason: string;
    }
  | {
      op: "NormalizeColumnFormat";
      findingId: string;
      column: string;
      rule: NormalizeRule;
      sentinelValues?: string[];
      excludeSentinels?: string[];
      reason: string;
    }
  | {
      op: "MapDictionaryValue";
      findingId: string;
      column: string;
      mapping: Record<string, string | null>;
      whereSql?: string;
      reason: string;
    }
  | {
      op: "DeduplicateExactRows";
      findingId: string;
      columns: string[];
      reason: string;
    }
  | {
      op: "QuarantineRows";
      findingId: string;
      conflictKind: IssueKind;
      selector: Selector;
      reason: string;
    };

export interface CasePrivacyReview {
  column: string;
  kind: PiiKind;
  distinctNonEmpty: number;
  weakMaskCount?: number;
  sampleValues?: string[];
  recommendedDecision?: "allow_expose" | "force_exclude";
}

export type CaseDispositionStatus =
  | "pending_review"
  | "approved_auto"
  | "approved_human"
  | "quarantined"
  | "skipped";

export interface CaseCandidateOption {
  key: string;
  label: string;
  ops: RepairOp[];
  privacyColumn?: string;
  privacyDecision?: "allow_expose" | "force_exclude";
}

export interface GateCaseFile {
  caseId: string;
  findingId: string;
  sourceSha256: string;
  kind: IssueKind;
  severity: Severity;
  routingGate: RoutingGate;
  status: CaseDispositionStatus;
  title: string;
  columns: string[];
  affectedCount: number;
  findingFingerprint?: string;
  options: CaseCandidateOption[];
  selectedOptionKey: string | null;
  approvedOps: RepairOp[];
  actor: "deterministic-auto" | "human-operator" | "unassigned";
  privacyReview?: CasePrivacyReview;
  note?: string;
  updatedAt: string;
}

export interface HumanCaseDecisionInput {
  caseId?: string;
  findingId?: string;
  choiceKey: string;
  customOps?: RepairOp[];
  note?: string;
}

export interface GateDecisionManifest {
  manifestVersion: "1.0";
  sourcePath: string;
  sourceSha256: string;
  createdAt: string;
  privacyMode: PrivacyMode;
  cases: GateCaseFile[];
}

export interface TransformedSensitiveColumnMeta {
  column: string;
  decision: "pseudonymize" | "mask_partial";
  kind: PiiKind;
  key_scope?: "ephemeral" | "external_key";
  key_fingerprint?: string;
}

export interface DataGateMeta {
  gate_version: string;
  source_sha256: string;
  source_file: string;
  primary_key: string;
  data_health_index: number;
  health_grade: "A" | "B" | "C" | "D";
  raw_row_count: number;
  clean_row_count: number;
  quarantined_conflict_rows: number;
  malformed_syntax_rows: number;
  excluded_sensitive_columns: string[];
  transformed_sensitive_columns?: TransformedSensitiveColumnMeta[];
  allowed_exposed_columns?: string[];
  auto_free_text_columns?: string[];
  dropped_redundant_columns: string[];
  applied_repair_ops: number;
  pending_review_case_count?: number;
  pending_pk_conflict_findings?: string[];
  privacy_mode: PrivacyMode;
  read_only_enforced: boolean;
  max_rows_cap: number;
  verified_at: string;
}

export interface MeteringReceipt {
  provenance: "verified" | "metric" | "free_sql";
  call_id: string;
  tool_name: string;
  dataset_version: string;
  dataset_id?: string;
  caller_id?: string;
  billable?: boolean;
  charge_units?: number;
  payment_ref?: string;
  rows_scanned: number;
  rows_returned: number;
  estimated_tokens: number;
  estimated_raw_tokens_saved: number;
  latency_ms: number;
}
