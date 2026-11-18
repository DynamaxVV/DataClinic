import type { AgentTool } from "@mariozechner/pi-agent-core";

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

export type Selector =
  | { type: "sql"; query: string }
  | { type: "ids"; rowIds: (string | number)[] };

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
  criticAction?: "PASS" | "NARROW" | "DOWNGRADE";
  criticNote?: string;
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

export interface TableProfile {
  tableName: string;
  sourcePath: string;
  sourceHash: string;
  rowCount: number;
  malformedRowCount: number;
  primaryKey: string;
  columns: ColumnStats[];
  sampleRows: Record<string, unknown>[];
  attachedTables?: string[];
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
  mountReferenceTable(tableName: string, filePath: string): Promise<void>;
  attachDatabase(alias: string, dbPath: string): Promise<void>;
  getAttachedTables(): string[];
  verifyDraft(draft: FindingDraft): Promise<VerifiedFinding>;
  fetchRowsByIds(ids: (string | number)[], limit?: number): Promise<Record<string, unknown>[]>;
  createBaseTools(
    onAccept: (finding: VerifiedFinding) => void,
    options?: { allowSubmit?: boolean; onReject?: (reason: string) => void },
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

export interface DiagnosticReport {
  generatedAt: string;
  strategyId: string;
  sourcePath: string;
  sourceHash: string;
  pluginName?: string;
  taskGoal?: string;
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
