import { execFile } from "node:child_process";
import {createHash} from 'node:crypto';
import {DataClinicEngine} from '../engine.js';
import {caseVersion} from '../contracts/index.js';
import { ContractError } from '../contracts/envelope.js';
import type { Case } from '../contracts/case.js';
import { Value } from 'typebox/value';
import { CaseSchema } from '../contracts/case.js';
import { assertCompileReadiness } from '../cases/state-machine.js';
import { writeManifest } from '../cases/store.js';
import { RuleStore } from '../rules/store.js';
import { computeRulesetSha256 } from '../rules/schema.js';
import { isDeterministicProbeFinding } from '../inspect/agent-scan.js';
import {
  queryActiveCdcRiskRowIds,
  runDeterministicProbes,
  type ProbePolicyOverlays,
} from '../inspect/probes.js';
import { discoverCrossTableRelations } from '../inspect/cross-table.js';
import type { AgentScanResult } from '../inspect/agent-scan.js';
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { runBenchmark } from "../bench.js";
import { previewRepairOpsWithSavepoint } from "../dsl.js";
import { compileVerifiedDuckDbGate, sanitizeAuditOpAndDiffs } from "../gate/duckdb-compiler.js";
import { computeDataHealthIndex } from "../health-index.js";
import { buildReadyMcpConfigSnippet } from "../mcp/config-snippet.js";
import type { LocalKeyEntry, GatewaySeamSettingsInput } from "../mcp/billing.js";
import { startGateHttpMcpServer, type HttpMcpDatasetSpec } from "../mcp/http-server.js";
import { runStdioGateMcpServer, type McpToolProfile } from "../mcp/read-only-server.js";
import { mergeFindings } from "../merger.js";
import { buildReportArtifact, renderMarkdownReport, writeReportArtifacts } from "../reporter.js";
import {
  appendHumanGoldenRegression,
  applyHumanDecisions,
  buildGateCaseFiles,
  collectApprovedRepairOps,
  createDecisionManifest,
  toStudioCases,
  reconcileStudioCases,
} from "../state-machine.js";
import { createNonAiStrategy } from "../strategies/non-ai.js";
import { createSingleAgentStrategy } from "../strategies/single-agent.js";
import { readOutboundPayloadHash } from "../strategies/shared.js";
import { createJsonlTraceWriter } from "../trace.js";
import type {
  DataGateMeta,
  DiagnosticPlugin,
  DiagnosticReport,
  DiagnosticStrategy,
  GateCaseFile,
  GateDecisionManifest,
  HumanCaseDecisionInput,
  PrivacyMode,
  StrategyContext,
  VerifiedFinding,
} from "../types.js";
import { computeDatasetKey } from "../ingest/csv-loader.js";
import { exportDeliveryPack, type DeliveryExportFormat } from "../export/index.js";
import { createWorkspace } from "../workspace.js";
import { verifyGateSafe, verifyExportFile, ExportVerifyError } from "../verify/index.js";
import {
  createLocalAstrLinkNer,
  resolveAstrLinkModelDir,
  type LocalNerBackend,
  type LocalNerRuntime,
} from "../privacy/index.js";
import { startStudioServer } from "./studio/index.js";

const SCAN_OPTIONS = {
      plugin: { type: "string" },
      mode: { type: "string", default: "offline" },
      strategy: { type: "string", default: "non-ai" },
      model: { type: "string", default: "deepseek-flash" },
      catalog: { type: "string" },
      goal: { type: "string" },
      pk: { type: "string" },
      out: { type: "string" },
      baseline: { type: "string" },
      ignore: { type: "string" },
      "max-turns": { type: "string", default: "10" },
      "cache-dir": { type: "string" },
      resume: { type: "boolean", default: false },
      rules: { type: "string" },
      "include-canary": { type: "boolean", default: false },
      sheet: { type: "string" },
      ref: { type: "string", multiple: true },
      ai: { type: "boolean", default: false },
    } as const;

const COMPILE_OPTIONS = {
      plugin: { type: "string" },
      mode: { type: "string", default: "offline" },
      strategy: { type: "string", default: "non-ai" },
      report: { type: "string" },
      decisions: { type: "string" },
      catalog: { type: "string" },
      model: { type: "string", default: "deepseek-flash" },
      goal: { type: "string" },
      pk: { type: "string" },
      out: { type: "string" },
      "regression-out": { type: "string" },
      "sensitive-cols": { type: "string" },
      "pseudonym-key": { type: "string" },
      "no-auto-approve": { type: "boolean", default: false },
      "fail-on-pending": { type: "boolean", default: false },
      "max-turns": { type: "string", default: "10" },
      "cache-dir": { type: "string" },
      rules: { type: "string" },
      "include-canary": { type: "boolean", default: false },
      sheet: { type: "string" },
      ref: { type: "string", multiple: true },
      ai: { type: "boolean", default: false },
    } as const;

const SAFE_PLUGIN_NAME_RE = /^[A-Za-z0-9_-]+$/;

async function mountCliReferenceTables(
  ws: Awaited<ReturnType<typeof createWorkspace>>,
  refPaths: readonly string[],
): Promise<void> {
  if (refPaths.length === 0) return;
  if (refPaths.length > 10) {
    throw new Error(`At most 10 reference tables can be attached (received ${refPaths.length}).`);
  }
  const seen = new Set<string>();
  let idx = 1;
  for (const rawPath of refPaths) {
    const absPath = path.resolve(rawPath);
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
      throw new Error(`Reference table not found: ${rawPath}`);
    }
    if (seen.has(absPath)) continue;
    seen.add(absPath);
    await ws.mountReferenceTable(`ref_${idx}`, absPath);
    idx += 1;
  }
  if (idx > 1) {
    await discoverCrossTableRelations(ws);
  }
}

async function loadPlugin(name?: string): Promise<DiagnosticPlugin | undefined> {
  if (!name || name === "none") return undefined;
  if (!SAFE_PLUGIN_NAME_RE.test(name)) {
    throw new Error(
      `Invalid plugin name '${name}': only alphanumeric, hyphen, and underscore characters are allowed`,
    );
  }
  const pluginsRoot = path.resolve("plugins");
  const pluginsPrefix = pluginsRoot.endsWith(path.sep) ? pluginsRoot : `${pluginsRoot}${path.sep}`;
  const candidateTs = path.resolve(pluginsRoot, name, "index.ts");
  const candidateJs = path.resolve(pluginsRoot, name, "index.js");
  if (!candidateTs.startsWith(pluginsPrefix) || !candidateJs.startsWith(pluginsPrefix)) {
    throw new Error(`Invalid plugin path for '${name}': path escapes plugins directory`);
  }
  const target = fs.existsSync(candidateTs)
    ? candidateTs
    : fs.existsSync(candidateJs)
      ? candidateJs
      : null;
  if (!target) {
    throw new Error(`Unknown plugin '${name}': missing plugins/${name}/index.ts`);
  }
  const realRoot = fs.realpathSync(pluginsRoot);
  const realRootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  const realTarget = fs.realpathSync(target);
  if (!realTarget.startsWith(realRootPrefix)) {
    throw new Error(`Invalid plugin path for '${name}': symlink target escapes plugins directory`);
  }
  const mod = (await import(pathToFileURL(realTarget).href)) as Record<string, unknown>;
  const plugin = (mod.default ?? mod[`${name}Plugin`] ?? Object.values(mod)[0]) as
    | DiagnosticPlugin
    | undefined;
  if (!plugin || typeof plugin.name !== "string") {
    throw new Error(`Invalid plugin module: ${target}`);
  }
  return plugin;
}

function deriveHealthDimensions(
  healthIndex: ReturnType<typeof computeDataHealthIndex>,
): Array<{ key: string; label: string; score: number }> {
  return [
    { key: "metadata_alignment", label: "元数据规范", score: healthIndex.sub_metrics.metadata_alignment },
    { key: "schema_completeness", label: "结构完整度", score: healthIndex.sub_metrics.schema_completeness },
    { key: "format_consistency", label: "格式一致性", score: healthIndex.sub_metrics.format_consistency },
    { key: "topology_integrity", label: "拓扑与约束", score: healthIndex.sub_metrics.topology_integrity },
  ];
}

async function ensureRunAuditEntry(params: {
  outDir: string;
  sourcePath: string;
  sourceSha256: string;
  meta: DataGateMeta;
  cleanViewDdl: string;
  dryRun: Record<string, unknown>;
  duckdbPath: string;
  chainHeadHash: string;
  conservation: { raw: number; clean: number; quarantined: number; deduplicated: number };
}): Promise<void> {
  const runAuditPath = path.join(params.outDir, "engine_audit.jsonl");
  const runEngine = new DataClinicEngine({
    auditPath: runAuditPath,
    handlers: {
      compile: async () => ({
        meta: params.meta,
        cleanViewDdl: params.cleanViewDdl,
        dryRun: params.dryRun,
        duckdbPath: path.basename(params.duckdbPath),
        chainHeadHash: params.chainHeadHash,
        conservation: params.conservation,
      }),
    },
  });
  const execResult = await runEngine.execute(
    {
      type: "compile",
      sourcePath: path.resolve(params.sourcePath),
      caseId: "cli-gate",
      sourceSha256: params.sourceSha256,
      caseVersion: caseVersion({ sourceSha256: params.sourceSha256 }),
    },
    "human-operator",
  );
  if (!execResult.ok) {
    throw new Error(
      `Failed to write run audit entry (${execResult.error?.code ?? "UNKNOWN"}): ${execResult.error?.message ?? "unknown error"}`,
    );
  }
}

function defaultRunDir(sourcePath: string, strategyId: string): string {
  const stem = path.basename(sourcePath, path.extname(sourcePath));
  const safeStrategy = strategyId.replaceAll(/[^A-Za-z0-9_-]+/g, "_");
  const stamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
  return path.resolve("runs", `${stem}-${safeStrategy}-${stamp}`);
}

function parsePrivacyMode(raw?: string): PrivacyMode {
  const mode = (raw ?? "offline").trim().toLowerCase();
  if (mode === "offline" || mode === "redacted" || mode === "local-llm") {
    return mode;
  }
  throw new Error(
    `Invalid --mode '${String(raw)}'. Expected one of: offline, redacted, local-llm`,
  );
}

function resolveCliPrivacyAndStrategy(
  values: { mode?: string; strategy: string; ai?: boolean },
  tokens: ReadonlyArray<{ kind: string; name?: string }>,
): { privacyMode: PrivacyMode; strategyName: string } {
  const hasExplicitMode = tokens.some((t) => t.kind === "option" && t.name === "mode");
  const hasExplicitStrategy = tokens.some((t) => t.kind === "option" && t.name === "strategy");
  let privacyMode = parsePrivacyMode(values.mode);
  let strategyName = values.strategy;
  if (values.ai) {
    if (hasExplicitMode && privacyMode === "offline") {
      throw new Error(
        "Cannot combine '--ai' with explicit '--mode offline'. Use '--ai' (defaults to '--mode redacted --strategy single') or omit '--mode offline'.",
      );
    }
    if (!hasExplicitMode) {
      privacyMode = "redacted";
    }
    if (!hasExplicitStrategy) {
      strategyName = "single";
    }
  }
  return { privacyMode, strategyName };
}

async function resolveStrategy(
  spec: string,
  opts: {
    plugin?: DiagnosticPlugin;
    model: string;
    rules?: ReturnType<RuleStore['getActiveRules']>;
    includeCanary?: boolean;
    outDir?: string;
    nerBackend?: LocalNerBackend;
    privacyMode?: "offline" | "redacted" | "local-llm";
  },
): Promise<DiagnosticStrategy> {
  if (spec === "non-ai") {
    return createNonAiStrategy(opts.plugin, {rules: opts.rules, includeCanary: opts.includeCanary});
  }
  if (spec === "single") {
    return createSingleAgentStrategy(opts.model, opts.plugin, undefined, {
      rules: opts.rules,
      includeCanary: opts.includeCanary,
      nerBackend: opts.nerBackend,
      privacyMode: opts.privacyMode,
      outboundPayloadPath: opts.outDir ? path.join(opts.outDir, 'outbound_payload.json') : undefined,
    });
  }
  throw new Error(
    `Unknown strategy '${spec}'. Available: non-ai, single`,
  );
}

function parseHumanDecisionsFile(filePath: string): {
  pinnedSha256?: string;
  datasetKey?: string;
  sheetName?: string;
  hasMissingDatasetKey?: boolean;
  hasMissingSheetName?: boolean;
  decisions: HumanCaseDecisionInput[];
  studioCases?: Case[];
} {
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
  if (Array.isArray(raw)) {
    if (raw.length && raw.every((c) => Value.Check(CaseSchema, c))) {
      const cases = raw as Case[];
      if (new Set(cases.map((c) => c.sourceSha256)).size !== 1) throw new Error('Manifest contains multiple source hashes');
      const datasetKeys = new Set(
        cases
          .map((c) => {
            const dk = (c.uiHints as Record<string, unknown> | undefined)?.datasetKey;
            return typeof dk === "string" && dk.length > 0 ? dk : "";
          })
          .filter(Boolean),
      );
      if (datasetKeys.size > 1) throw new Error("Manifest contains multiple dataset keys");
      const sheetNames = new Set(
        cases
          .map((c) => {
            const sn = (c.uiHints as Record<string, unknown> | undefined)?.sheetName;
            return typeof sn === "string" && sn.length > 0 ? sn : "";
          })
          .filter(Boolean),
      );
      if (sheetNames.size > 1) throw new Error("Manifest contains multiple sheet names");
      const hasMissingDatasetKey = cases.some((c) => {
        const dk = (c.uiHints as Record<string, unknown> | undefined)?.datasetKey;
        return typeof dk !== "string" || dk.length === 0;
      });
      const hasMissingSheetName = cases.some((c) => {
        const sn = (c.uiHints as Record<string, unknown> | undefined)?.sheetName;
        return typeof sn !== "string" || sn.length === 0;
      });
      return {
        pinnedSha256: cases[0].sourceSha256,
        datasetKey: [...datasetKeys][0],
        sheetName: [...sheetNames][0],
        hasMissingDatasetKey,
        hasMissingSheetName,
        decisions: [],
        studioCases: cases,
      };
    }
    return { decisions: raw as HumanCaseDecisionInput[] };
  }
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    const datasetKey =
      typeof obj.datasetKey === "string" && obj.datasetKey.length > 0 ? obj.datasetKey : undefined;
    const sheetName =
      typeof obj.sheetName === "string" && obj.sheetName.length > 0 ? obj.sheetName : undefined;
    if (Array.isArray(obj.decisions)) {
      return {
        pinnedSha256:
          typeof obj.sourceSha256 === "string" ? obj.sourceSha256 : undefined,
        datasetKey,
        sheetName,
        decisions: obj.decisions as HumanCaseDecisionInput[],
      };
    }
    if (Array.isArray(obj.cases)) {
      const manifest = raw as GateDecisionManifest;
      return {
        pinnedSha256: manifest.sourceSha256,
        datasetKey,
        sheetName,
        decisions: manifest.cases
          .filter((c) => c.selectedOptionKey !== null)
          .map((c) => ({
            caseId: c.caseId,
            findingId: c.findingId,
            choiceKey: c.selectedOptionKey!,
            customOps:
              c.selectedOptionKey === "CUSTOM" ? c.approvedOps : undefined,
            note: c.note,
          })),
      };
    }
  }
  throw new Error(
    `Unrecognized decisions file format in ${filePath}. Provide HumanCaseDecisionInput[] or a GateDecisionManifest.`,
  );
}

function activeRules(file: string | undefined, includeCanary: boolean) {
  if (!file) return [];
  const store = new RuleStore(file);
  if (!fs.existsSync(store.rulesPath)) throw new Error(`Rules file not found: ${store.rulesPath}`);
  return store.getActiveRules({includeCanary});
}

function mergeScanFindings(findings: VerifiedFinding[]): VerifiedFinding[] {
  // Different deterministic probes can select the same rows but require different
  // repairs (for example, an empty column and an exact duplicate). Do not merge them.
  return [
    ...findings.filter((f) => isDeterministicProbeFinding(f)),
    ...mergeFindings(findings.filter((f) => !isDeterministicProbeFinding(f))),
  ];
}

function renderGateSummaryMarkdown(params: {
  sourcePath: string;
  duckdbPath: string;
  mcpConfigPath: string;
  manifest: GateDecisionManifest;
  gateResult: Awaited<ReturnType<typeof compileVerifiedDuckDbGate>>;
}): string {
  const { duckdbPath, mcpConfigPath, manifest, gateResult } = params;
  const { meta, cleanViewDdl, dryRun } = gateResult;
  const lines: string[] = [];

  lines.push("# DataClinic 可信数据闸门（Trusted Data Gate）编译摘要");
  lines.push("");
  lines.push("| 指标项 | 实测结果 |");
  lines.push("| :--- | :--- |");
  lines.push(`| 源文件与钉版哈希 | \`${meta.source_file}\` (\`${meta.source_sha256.slice(0, 16)}...\`) |`);
  lines.push(
    `| 数据健康度指数 | **${meta.data_health_index}** (${meta.health_grade} 级) ｜ 隐私档位 \`${meta.privacy_mode}\` |`,
  );
  lines.push(
    `| 行级守恒核验 | 原始 ${meta.raw_row_count.toLocaleString()} 行 = 洁净供数 **${meta.clean_row_count.toLocaleString()}** 行 + 冲突隔离 **${meta.quarantined_conflict_rows.toLocaleString()}** 行 + 精确去重 **${gateResult.deduplicatedRows.toLocaleString()}** 行（另语法坏行 ${meta.malformed_syntax_rows}） |`,
  );
  if ((meta.pending_review_case_count ?? 0) > 0) {
    const pkNote = meta.pending_pk_conflict_findings?.length
      ? `（含未自动隔离的主键冲突: [${meta.pending_pk_conflict_findings.join(", ")}]，按保守策略待人工裁决）`
      : "";
    lines.push(
      `| 待人工复核案卷 | 共 ${meta.pending_review_case_count} 件待裁决${pkNote} |`,
    );
  }
  lines.push(
    `| 视图物理剥离列 | 敏感 PII 列: [${meta.excluded_sensitive_columns.join(", ") || "无"}] ｜ 冗余/技术列: [${meta.dropped_redundant_columns.join(", ") || "无"}] |`,
  );
  if (meta.transformed_sensitive_columns && meta.transformed_sensitive_columns.length > 0) {
    const formatted = meta.transformed_sensitive_columns
      .map((t) =>
        `${t.column} (${t.decision}:${t.kind}${
          t.key_scope
            ? `, key=${t.key_scope}${t.key_fingerprint ? `:${t.key_fingerprint}` : ""}`
            : ""
        })`,
      )
      .join(" / ");
    lines.push(`| 特征保留脱敏列 | ${formatted} |`);
  }
  lines.push(`| DuckDB 单文件产物 | \`${duckdbPath}\` |`);
  lines.push(`| MCP 客户端配置片段 | \`${mcpConfigPath}\`（强制 \`READ_ONLY\` + 单次上限 ${meta.max_rows_cap} 行 + 调用计量账本） |`);
  lines.push("");
  lines.push("## 受控供数视图 DDL（DuckDB 原生 EXCLUDE 契约）");
  lines.push("");
  lines.push("```sql");
  lines.push(cleanViewDdl);
  lines.push("```");
  lines.push("");
  lines.push("## 处方三分法与案卷裁决清单");
  lines.push("");
  lines.push("| 案卷编号 | 路由门禁 | 处置状态 | 命中行数 | 执行算子摘要 |");
  lines.push("| :--- | :--- | :--- | ---: | :--- |");
  for (const c of manifest.cases) {
    const opSummary =
      c.approvedOps.length === 0
        ? "仅审计留痕"
        : c.approvedOps.map((o) => o.op).join(", ");
    lines.push(
      `| \`${c.caseId}\` | \`${c.routingGate}\` | \`${c.status}\` (${c.actor}) | ${c.affectedCount.toLocaleString()} | ${opSummary} |`,
    );
  }

  const excludedSensitiveSet = new Set([
    ...meta.excluded_sensitive_columns,
    ...(meta.transformed_sensitive_columns?.map((c) => c.column) ?? []),
  ]);
  const diffOps = dryRun.opPreviews.filter((p) => p.cellDiffSamples.length > 0);
  if (diffOps.length > 0) {
    lines.push("");
    lines.push("## SAVEPOINT 沙盒试算样本 Diff");
    lines.push("");
    for (const p of diffOps) {
      const { sampleDiffs } = sanitizeAuditOpAndDiffs(
        p.op,
        p.cellDiffSamples,
        excludedSensitiveSet,
        meta.primary_key,
      );
      lines.push(`- **${p.op.op}** (\`${p.op.findingId}\`, 实际变更 ${p.affectedRows.toLocaleString()} 行):`);
      for (const s of sampleDiffs.slice(0, 3)) {
        lines.push(
          `  - 主键 \`${s.primaryKeyValue}\` 列 \`${s.column}\`: \`${JSON.stringify(s.before)}\` → \`${JSON.stringify(s.after)}\``,
        );
      }
    }
  }

  return lines.join("\n");
}

export async function runScan(argv: string[], quiet=false): Promise<unknown> {
  const { values, positionals, tokens } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: SCAN_OPTIONS,
    tokens: true,
  });

  const filePath = positionals[0];
  if (!filePath) {
    throw new Error(
      "Usage: diagnose <csv-or-jsonl-path> [--mode offline|redacted|local-llm] [--ai] [--plugin yamibo] [--strategy non-ai|...] [--out dir]",
    );
  }
  if (!fs.existsSync(filePath)) {
    throw new Error(`Dataset not found: ${filePath}`);
  }

  const { privacyMode, strategyName } = resolveCliPrivacyAndStrategy(values, tokens);
  if (privacyMode === "offline" && strategyName !== "non-ai") {
    throw new Error(
      `Privacy mode 'offline' forbids network/LLM strategy '${strategyName}'. Pass --mode redacted (or --ai) to enable single-agent diagnosis.`,
    );
  }

  const plugin = await loadPlugin(values.plugin);
  const ws = await createWorkspace({
    sourcePath: filePath,
    cacheDir: values["cache-dir"],
    preferredPk: values.pk,
    plugin,
    sheet: values.sheet !== undefined && values.sheet.length > 0 ? values.sheet : undefined,
  });

  const outDir = values.out ? path.resolve(values.out) : defaultRunDir(filePath, strategyName);
  const rules = activeRules(values.rules, values['include-canary']);
  const trace = createJsonlTraceWriter(path.join(outDir, "trace.jsonl"));
  let nerRuntime: LocalNerRuntime | undefined;

  try {
    if (strategyName === "single" && privacyMode === "redacted") {
      const resolvedNerDir = resolveAstrLinkModelDir();
      if (resolvedNerDir) {
        nerRuntime = await createLocalAstrLinkNer({ modelDir: resolvedNerDir, mode: "offline" }).catch(
          () => undefined,
        );
      }
    }
    await mountCliReferenceTables(ws, [...(values.ref ?? []), ...positionals.slice(1)]);
    const setupRes = (await plugin?.setup?.(ws)) ?? {};
    const pluginTools = setupRes.tools ?? [];
    const strategy = await resolveStrategy(strategyName, {
      plugin,
      model: values.model,
      rules,
      includeCanary: values['include-canary'],
      outDir,
      nerBackend: nerRuntime,
      privacyMode,
    });

    const findingsAcc = [] as ReturnType<typeof mergeFindings>;
    const baseTools = ws.createBaseTools(
      (verified) => {
        findingsAcc.push(verified);
      },
      { redactSensitive: privacyMode !== "local-llm" },
    );
    let rejectedCount = 0;

    const ctx: StrategyContext = {
      ws,
      tools: [...baseTools, ...pluginTools],
      pluginTools,
      taskGoal: values.goal,
      promptHint: setupRes.promptHint,
      budget: { maxTurnsPerAgent: Number(values["max-turns"]) || 10 },
      trace,
      onRejectedSubmission: () => {
        rejectedCount += 1;
      },
    };

    const result = await strategy.run(ctx);
    const merged = mergeScanFindings(result.findings);
    const metrics = {
      ...result.metrics,
      ...(rejectedCount > 0 ? { rejectedSubmissions: rejectedCount } : {}),
    };

    const { report, jsonPath, mdPath } = await writeReportArtifacts(outDir, {
      ws,
      strategyId: strategy.id,
      pluginName: plugin?.name,
      taskGoal: values.goal,
      metrics,
      findings: merged,
      baselinePath: values.baseline,
      ignorePath: values.ignore,
    });

    report.privacyMode = privacyMode;
    if (strategyName === 'single') report.outboundPayloadHash = (result as AgentScanResult).outboundAudit.payloadSha256;
    report.healthIndex = computeDataHealthIndex(
      ws.profile,
      report.findings,
      values.catalog,
    );
    const enrichedScanReport = {
      ...report,
      datasetKey: computeDatasetKey(ws.profile),
      sheetName: ws.profile.sheetName ?? null,
      availableSheets: ws.profile.availableSheets ?? [],
    };
    fs.writeFileSync(jsonPath, JSON.stringify(enrichedScanReport, null, 2), "utf8");

    if(!quiet) console.log(
      `Done [${report.strategyId} | health=${report.healthIndex.data_health_index} (${report.healthIndex.grade})]: ${report.findings.length} findings -> ${mdPath} & ${jsonPath}`,
    );
    return report;
  } finally {
    await nerRuntime?.close().catch(() => {});
    await trace.close();
    await ws.close();
  }
}

export async function runCompile(argv: string[], quiet=false): Promise<unknown> {
  const { values, positionals, tokens } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: COMPILE_OPTIONS,
    tokens: true,
  });

  const filePath = positionals[0];
  if (!filePath) {
    throw new Error(
      "Usage: gate <csv-or-jsonl-path> [--mode offline|redacted|local-llm] [--ai] [--report existing-report.json] [--decisions decisions.json] [--pseudonym-key path] [--out dir]",
    );
  }
  if (!fs.existsSync(filePath)) {
    throw new Error(`Dataset not found: ${filePath}`);
  }

  const { privacyMode, strategyName } = resolveCliPrivacyAndStrategy(values, tokens);
  if (privacyMode === "offline" && !values.report && strategyName !== "non-ai") {
    throw new Error(
      `Privacy mode 'offline' forbids running live LLM strategy '${strategyName}'. Use --strategy non-ai, pass an existing --report, or switch to --mode redacted.`,
    );
  }

  const plugin = await loadPlugin(values.plugin);
  const ws = await createWorkspace({
    sourcePath: filePath,
    cacheDir: values["cache-dir"],
    preferredPk: values.pk,
    plugin,
    sheet: values.sheet !== undefined && values.sheet.length > 0 ? values.sheet : undefined,
  });

  const outDir = values.out
    ? path.resolve(values.out)
    : defaultRunDir(filePath, `gate-${strategyName}`);
  const rules = activeRules(values.rules, values['include-canary']);
  let policyOverlays: ProbePolicyOverlays | undefined;
  let outboundPayloadHash: string | undefined;
  let stageOutDir: string | undefined;
  let stageCompileDir: string | undefined;
  let singleAgentOutboundPath: string | undefined;
  let stagedOutboundPath: string | undefined;
  let publishedOutbound = false;
  let nerRuntime: LocalNerRuntime | undefined;

  try {
    await mountCliReferenceTables(ws, [...(values.ref ?? []), ...positionals.slice(1)]);
    const setupRes = (await plugin?.setup?.(ws)) ?? {};
    const expectedDatasetKey = computeDatasetKey(ws.profile);
    let findings: VerifiedFinding[];
    let reportToPersist: DiagnosticReport & {
      datasetKey?: string;
      sheetName?: string | null;
      availableSheets?: string[];
    };
    let shouldWriteReportMd = false;
    if (values.report) {
      const existingReport = JSON.parse(
        fs.readFileSync(path.resolve(values.report), "utf8"),
      ) as DiagnosticReport & { datasetKey?: string; sheetName?: string | null; availableSheets?: string[] };
      if (existingReport.sourceHash !== ws.profile.sourceHash) {
        throw new Error(
          `SOURCE_HASH_DRIFT: --report hash (${existingReport.sourceHash.slice(0, 12)}) does not match dataset (${ws.profile.sourceHash.slice(0, 12)}).`,
        );
      }
      const reportDatasetKey =
        typeof existingReport.datasetKey === "string" && existingReport.datasetKey.length > 0
          ? existingReport.datasetKey
          : undefined;
      if (reportDatasetKey && reportDatasetKey !== expectedDatasetKey) {
        throw new Error(
          `SOURCE_HASH_DRIFT: SHEET_MISMATCH: --report datasetKey (${reportDatasetKey}) does not match current sheet (${expectedDatasetKey}).`,
        );
      }
      const reportSheet =
        typeof existingReport.sheetName === "string" && existingReport.sheetName.length > 0
          ? existingReport.sheetName
          : existingReport.profile?.sheetName;
      if (reportSheet && reportSheet !== ws.profile.sheetName) {
        throw new Error(
          `SOURCE_HASH_DRIFT: SHEET_MISMATCH: --report sheet '${reportSheet}' does not match current sheet '${ws.profile.sheetName ?? ""}'.`,
        );
      }
      if (ws.profile.sheetName && !reportDatasetKey && !reportSheet) {
        throw new Error(
          `SOURCE_HASH_DRIFT: SHEET_MISMATCH: --report is missing datasetKey/sheetName metadata for multi-sheet workbook sheet '${ws.profile.sheetName}'.`,
        );
      }
      if (existingReport.outboundPayloadHash) {
        const auditPath = path.join(path.dirname(path.resolve(values.report)), 'outbound_payload.json');
        outboundPayloadHash = readOutboundPayloadHash(auditPath, ws.profile.sourceHash, existingReport.outboundPayloadHash);
        stagedOutboundPath = auditPath;
      }
      const probes = await runDeterministicProbes(ws, {plugin, rules, includeCanary: values['include-canary']});
      const probeIds = new Set(probes.findings.map((f) => f.id));
      findings = [
        ...probes.findings,
        ...existingReport.findings.filter((f) => !isDeterministicProbeFinding(f) && !probeIds.has(f.id)),
      ];
      policyOverlays = probes.policyOverlays;
      reportToPersist = { ...existingReport };
    } else {
      const pluginTools = setupRes.tools ?? [];
      if (strategyName === "single") {
        stageOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "dataclinic-compile-stage-"));
        singleAgentOutboundPath = path.join(stageOutDir, "outbound_payload.json");
        if (privacyMode === "redacted") {
          const resolvedNerDir = resolveAstrLinkModelDir();
          if (resolvedNerDir) {
            nerRuntime = await createLocalAstrLinkNer({ modelDir: resolvedNerDir, mode: "offline" }).catch(
              () => undefined,
            );
          }
        }
      }
      const strategy = await resolveStrategy(strategyName, {
        plugin,
        model: values.model,
        rules,
        includeCanary: values['include-canary'],
        outDir: stageOutDir ?? outDir,
        nerBackend: nerRuntime,
        privacyMode,
      });
      const baseTools = ws.createBaseTools(() => {}, {
        redactSensitive: privacyMode !== "local-llm",
      });
      const res = await strategy.run({
        ws,
        tools: [...baseTools, ...pluginTools],
        pluginTools,
        taskGoal: values.goal,
        promptHint: setupRes.promptHint,
        budget: { maxTurnsPerAgent: Number(values["max-turns"]) || 10 },
      });
      findings = mergeScanFindings(res.findings);
      if (strategyName === 'single') {
        policyOverlays = (res as AgentScanResult).policyOverlays;
        outboundPayloadHash = (res as AgentScanResult).outboundAudit.payloadSha256;
        if (singleAgentOutboundPath && fs.existsSync(singleAgentOutboundPath)) {
          stagedOutboundPath = singleAgentOutboundPath;
        }
      } else {
        policyOverlays = (res as typeof res & {policyOverlays: ProbePolicyOverlays}).policyOverlays;
      }

      reportToPersist = await buildReportArtifact({
        ws,
        strategyId: strategy.id,
        pluginName: plugin?.name,
        taskGoal: values.goal,
        metrics: res.metrics,
        findings,
      });
      shouldWriteReportMd = true;
    }

    const healthIndex = computeDataHealthIndex(ws.profile, findings, values.catalog);
    const dimensions = deriveHealthDimensions(healthIndex);
    const datasetKey = computeDatasetKey(ws.profile);
    reportToPersist.sourcePath = path.resolve(filePath);
    reportToPersist.findings = findings;
    reportToPersist.privacyMode = privacyMode;
    if (outboundPayloadHash) reportToPersist.outboundPayloadHash = outboundPayloadHash;
    reportToPersist.healthIndex = healthIndex;
    reportToPersist.datasetKey = datasetKey;
    reportToPersist.sheetName = ws.profile.sheetName ?? null;
    reportToPersist.availableSheets = ws.profile.availableSheets ?? [];
    let cases = buildGateCaseFiles(ws.profile, findings, {
      autoApproveDeterministic: !values["no-auto-approve"],
      autoQuarantineConflicts: !values["no-auto-approve"],
      rules,
    });

    let deferredRegressionTarget: string | undefined;
    if (values.decisions) {
      const parsedDec = parseHumanDecisionsFile(path.resolve(values.decisions));
      if (parsedDec.studioCases && parsedDec.pinnedSha256 !== ws.profile.sourceHash) throw new Error('SOURCE_HASH_DRIFT: decision manifest does not match source');
      if (parsedDec.datasetKey && parsedDec.datasetKey !== expectedDatasetKey) {
        throw new Error(
          `SOURCE_HASH_DRIFT: SHEET_MISMATCH: --decisions datasetKey (${parsedDec.datasetKey}) does not match current sheet (${expectedDatasetKey}).`,
        );
      }
      if (parsedDec.sheetName && parsedDec.sheetName !== ws.profile.sheetName) {
        throw new Error(
          `SOURCE_HASH_DRIFT: SHEET_MISMATCH: --decisions sheet '${parsedDec.sheetName}' does not match current sheet '${ws.profile.sheetName ?? ""}'.`,
        );
      }
      if (ws.profile.sheetName) {
        if (parsedDec.studioCases) {
          if (
            parsedDec.hasMissingDatasetKey ||
            parsedDec.hasMissingSheetName ||
            parsedDec.datasetKey !== expectedDatasetKey ||
            parsedDec.sheetName !== ws.profile.sheetName
          ) {
            throw new Error(
              `SOURCE_HASH_DRIFT: SHEET_MISMATCH: every case in --decisions must carry matching datasetKey (${expectedDatasetKey}) and sheetName ('${ws.profile.sheetName}').`,
            );
          }
        } else if (!parsedDec.datasetKey && !parsedDec.sheetName) {
          throw new Error(
            `SOURCE_HASH_DRIFT: SHEET_MISMATCH: --decisions is missing datasetKey/sheetName metadata for multi-sheet workbook sheet '${ws.profile.sheetName}'.`,
          );
        }
      }
      if (parsedDec.studioCases) {
        const readinessCases: Case[] = parsedDec.studioCases.map((c): Case => {
          if (c.status !== "COMPILED") return c;
          const transition = [...(c.evidence ?? [])]
            .reverse()
            .find(
              (entry) =>
                entry &&
                typeof entry === "object" &&
                (entry as { transition?: unknown }).transition === "COMPILED",
            ) as { from?: unknown } | undefined;
          const hints = c.uiHints as Record<string, unknown> | undefined;
          const prior = hints?.actor;
          const selected = hints?.selectedOptionKey;
          if (
            transition?.from === "AUTO_APPROVED" ||
            transition?.from === "APPROVED" ||
            transition?.from === "QUARANTINED"
          ) {
            return { ...c, status: transition.from };
          }
          if (prior === "deterministic-auto" && typeof selected === "string") {
            return { ...c, status: "AUTO_APPROVED" as const };
          }
          if (prior === "human-operator" && typeof selected === "string") {
            const ops = hints?.approvedOps as Array<{ op?: string }> | undefined;
            return {
              ...c,
              status: ops?.some((op) => op.op === "QuarantineRows")
                ? ("QUARANTINED" as const)
                : ("APPROVED" as const),
            };
          }
          return c;
        });
        assertCompileReadiness(readinessCases, {
          allowPending: !values["fail-on-pending"],
          actualSourceSha256: ws.profile.sourceHash,
        });
      }
      cases = parsedDec.studioCases
        ? reconcileStudioCases(parsedDec.studioCases, cases, { activeRules: rules }).cases
        : applyHumanDecisions(
            ws.profile,
            cases,
            parsedDec.decisions,
            parsedDec.pinnedSha256,
          );
      deferredRegressionTarget = values["regression-out"]
        ? path.resolve(values["regression-out"])
        : path.join(outDir, "golden_regression.jsonl");
    }

    // Directly query active soft-delete / mirror CDC risk rows on ws independent of conflict_routing_policy rules.
    const activeCdcRiskRowIds = await queryActiveCdcRiskRowIds(ws);

    // Pre-compile fail-closed SAVEPOINT guard: verify EVERY active soft-deleted/mirror CDC row is isolated
    // BEFORE invoking compileVerifiedDuckDbGate so failing runs never write verified_gate.duckdb or gate_receipt.json.
    if (activeCdcRiskRowIds.length > 0) {
      const approvedOps = collectApprovedRepairOps(cases);
      const hasAnyQuarantineOp = approvedOps.some((op) => op.op === "QuarantineRows");
      if (!hasAnyQuarantineOp) {
        throw new ContractError(
          "ILLEGAL_TRANSITION",
          `Active soft-deleted/mirror CDC rows (${activeCdcRiskRowIds.length}) cannot enter clean_verified_view unquarantined.`,
          { activeCdcRiskRowCount: activeCdcRiskRowIds.length },
        );
      }
      const preCheckDryRun = previewRepairOpsWithSavepoint(ws.sqlitePath, ws.profile, approvedOps);
      if (!preCheckDryRun.ok) {
        throw new ContractError(
          "ILLEGAL_TRANSITION",
          `Pre-compile SAVEPOINT check failed while verifying active CDC isolation: ${preCheckDryRun.error ?? "unknown error"}`,
          { activeCdcRiskRowCount: activeCdcRiskRowIds.length },
        );
      }
      const preIsolatedRowIds = new Set<number>([
        ...preCheckDryRun.quarantineEntries.map((e) => e.rowId),
        ...preCheckDryRun.deduplicatedRowIds,
      ]);
      const preEscapedRowIds = activeCdcRiskRowIds.filter((rid) => !preIsolatedRowIds.has(rid));
      if (preEscapedRowIds.length > 0) {
        throw new ContractError(
          "ILLEGAL_TRANSITION",
          `Active soft-deleted/mirror CDC rows cannot enter clean_verified_view unquarantined (${preEscapedRowIds.length} row(s) escaped).`,
          { escapedRowCount: preEscapedRowIds.length },
        );
      }
    }

    const pendingCaseIds = cases
      .filter((c) => c.status === "pending_review")
      .map((c) => c.caseId);
    const pendingCaseCount = pendingCaseIds.length;
    const hasPendingReviews = pendingCaseCount > 0;
    if (values["fail-on-pending"] && hasPendingReviews) {
      throw new ContractError(
        "ILLEGAL_TRANSITION",
        `PENDING_REVIEWS: ${pendingCaseCount} case(s) remain pending_review under --fail-on-pending: [${pendingCaseIds.join(", ")}].`,
        { caseIds: pendingCaseIds },
      );
    }

    const manifest = createDecisionManifest(ws.profile, privacyMode, cases);

    const extraSensitiveColumns = values["sensitive-cols"]
      ? values["sensitive-cols"]
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

    // Stage DuckDB compilation and all derived artifacts inside a same-FS temp directory under `outDir`
    // so any compilation, CDC verification, or regression-ledger failure leaves existing `outDir` files untouched.
    fs.mkdirSync(outDir, { recursive: true });
    stageCompileDir = fs.mkdtempSync(path.join(outDir, ".compile-stage-"));
    const existingSemanticPath = path.join(outDir, "clinic.semantic.yaml");
    if (fs.existsSync(existingSemanticPath)) {
      fs.copyFileSync(existingSemanticPath, path.join(stageCompileDir, "clinic.semantic.yaml"));
    }

    const finalDuckdbPath = path.join(outDir, "verified_gate.duckdb");
    const finalReceiptPath = path.join(outDir, "gate_receipt.json");
    const finalMcpConfigPath = path.join(outDir, "mcp_config.snippet.json");
    const stagedDuckdbPath = path.join(stageCompileDir, "verified_gate.duckdb");

    const rawGateResult = await compileVerifiedDuckDbGate({
      sqlitePath: ws.sqlitePath,
      profile: ws.profile,
      healthIndex,
      cases,
      privacyMode,
      duckdbPath: stagedDuckdbPath,
      extraSensitiveColumns,
      pseudonymKeyPath: values["pseudonym-key"] ? path.resolve(values["pseudonym-key"]) : undefined,
      findings,
      policyOverlays,
      outboundPayloadHash,
      rulesSha256: computeRulesetSha256(rules),
      nerBackend: nerRuntime,
    });

    // Post-compile verification in stageCompileDir: confirm EVERY active soft-deleted/mirror CDC row was isolated.
    if (activeCdcRiskRowIds.length > 0) {
      const isolatedRowIds = new Set<number>([
        ...rawGateResult.dryRun.quarantineEntries.map((e) => e.rowId),
        ...rawGateResult.dryRun.deduplicatedRowIds,
      ]);
      const escapedRowIds = activeCdcRiskRowIds.filter((rid) => !isolatedRowIds.has(rid));
      if (escapedRowIds.length > 0) {
        throw new ContractError(
          "ILLEGAL_TRANSITION",
          `Active soft-deleted/mirror CDC rows cannot enter clean_verified_view unquarantined (${escapedRowIds.length} row(s) escaped).`,
          { escapedRowCount: escapedRowIds.length },
        );
      }
    }

    const gateResult = {
      ...rawGateResult,
      duckdbPath: finalDuckdbPath,
      receiptPath: finalReceiptPath,
    };

    // Stage all metadata & manifest artifacts into stageCompileDir before validating/appending regression ledger.
    const finalOutboundPath = path.join(outDir, "outbound_payload.json");
    if (stagedOutboundPath && path.resolve(stagedOutboundPath) !== finalOutboundPath) {
      fs.copyFileSync(stagedOutboundPath, path.join(stageCompileDir, "outbound_payload.json"));
    }
    fs.writeFileSync(
      path.join(stageCompileDir, "report.json"),
      JSON.stringify(reportToPersist, null, 2),
      "utf8",
    );
    if (shouldWriteReportMd) {
      fs.writeFileSync(
        path.join(stageCompileDir, "report.md"),
        renderMarkdownReport(reportToPersist),
        "utf8",
      );
    }

    // Attach strictly redacted SAVEPOINT trialDiffs and sheet/dataset metadata into cases_manifest.json
    const excludedSensitiveSet = new Set([
      ...gateResult.meta.excluded_sensitive_columns,
      ...(gateResult.meta.transformed_sensitive_columns?.map((c) => c.column) ?? []),
    ]);
    const trialDiffsByFinding = new Map<
      string,
      Array<{ rowId: string | number; column: string; before: unknown; after: unknown }>
    >();
    for (const preview of gateResult.dryRun.opPreviews) {
      if (preview.cellDiffSamples.length === 0) continue;
      const sanitized = sanitizeAuditOpAndDiffs(
        preview.op,
        preview.cellDiffSamples,
        excludedSensitiveSet,
        gateResult.meta.primary_key,
      );
      const list = trialDiffsByFinding.get(preview.op.findingId) ?? [];
      for (const s of sanitized.sampleDiffs) {
        list.push({
          rowId: s.primaryKeyValue,
          column: s.column,
          before: s.before,
          after: s.after,
        });
      }
      trialDiffsByFinding.set(preview.op.findingId, list);
    }
    const studioCases = toStudioCases(cases).map((c) => {
      const diffs = c.findingId ? trialDiffsByFinding.get(c.findingId) : undefined;
      const nextHints: Record<string, unknown> = {
        ...(c.uiHints ?? {}),
        datasetKey,
        ...(ws.profile.sheetName !== undefined ? { sheetName: ws.profile.sheetName } : {}),
        ...(diffs && diffs.length > 0 ? { trialDiffs: diffs } : {}),
      };
      return { ...c, uiHints: nextHints };
    });
    writeManifest(path.join(stageCompileDir, "cases_manifest.json"), studioCases);

    const mcpSnippet = buildReadyMcpConfigSnippet({
      sourceFile: filePath,
      duckdbPath: finalDuckdbPath,
    });
    fs.writeFileSync(
      path.join(stageCompileDir, "mcp_config.snippet.json"),
      JSON.stringify(mcpSnippet, null, 2),
      "utf8",
    );

    const deduplicatedRows = gateResult.meta.deduplicated_rows ?? gateResult.deduplicatedRows ?? 0;
    fs.writeFileSync(
      path.join(stageCompileDir, "gate_summary.json"),
      JSON.stringify(
        {
          meta: {
            ...gateResult.meta,
            deduplicated_rows: deduplicatedRows,
          },
          healthIndex: {
            ...healthIndex,
            dimensions,
          },
          dimensions,
          datasetKey,
          sheetName: ws.profile.sheetName ?? null,
          availableSheets: ws.profile.availableSheets ?? [],
          pendingCaseCount,
          pendingCaseIds,
          hasPendingReviews,
          extraSensitiveColumns,
          ...(values.rules ? {rulesPath: new RuleStore(values.rules).rulesPath} : {}),
          includeCanary: values['include-canary'],
          cleanViewDdl: gateResult.cleanViewDdl,
          duckdbPath: finalDuckdbPath,
          mcpConfigPath: finalMcpConfigPath,
        },
        null,
        2,
      ),
      "utf8",
    );

    fs.writeFileSync(
      path.join(stageCompileDir, "gate_summary.md"),
      renderGateSummaryMarkdown({
        sourcePath: filePath,
        duckdbPath: finalDuckdbPath,
        mcpConfigPath: finalMcpConfigPath,
        manifest,
        gateResult,
      }),
      "utf8",
    );

    // Validate/append human golden regression ledger BEFORE atomically publishing staged files into `outDir`
    // so a corrupt/malformed `golden_regression.jsonl` aborts without modifying any existing file in `outDir`.
    if (deferredRegressionTarget) {
      (
        appendHumanGoldenRegression as (
          filePath: string,
          cases: GateCaseFile[],
          opts?: { datasetKey?: string },
        ) => number
      )(deferredRegressionTarget, cases, { datasetKey });
    }

    // Atomically publish staged artifacts into `outDir` (same filesystem).
    fs.rmSync(`${finalDuckdbPath}.wal`, { force: true });
    for (const name of [
      "verified_gate.duckdb",
      "gate_receipt.json",
      "clinic.semantic.yaml",
      "outbound_payload.json",
      "report.json",
      "report.md",
      "cases_manifest.json",
      "mcp_config.snippet.json",
      "gate_summary.json",
      "gate_summary.md",
    ]) {
      const stagedFile = path.join(stageCompileDir, name);
      const finalFile = path.join(outDir, name);
      if (fs.existsSync(stagedFile)) {
        fs.renameSync(stagedFile, finalFile);
        if (name === "outbound_payload.json") publishedOutbound = true;
      } else if (name === "clinic.semantic.yaml") {
        fs.rmSync(finalFile, { force: true });
      }
    }
    if (!stagedOutboundPath || path.resolve(stagedOutboundPath) === finalOutboundPath) {
      publishedOutbound = true;
    }

    if (!quiet) {
      await ensureRunAuditEntry({
        outDir,
        sourcePath: filePath,
        sourceSha256: ws.profile.sourceHash,
        meta: gateResult.meta,
        cleanViewDdl: gateResult.cleanViewDdl,
        dryRun: gateResult.dryRun as unknown as Record<string, unknown>,
        duckdbPath: finalDuckdbPath,
        chainHeadHash: gateResult.chainHeadHash,
        conservation: {
          raw: gateResult.meta.raw_row_count,
          clean: gateResult.meta.clean_row_count,
          quarantined: gateResult.meta.quarantined_conflict_rows,
          deduplicated: deduplicatedRows,
        },
      });
    }

    if(!quiet) console.log(
      `Gate ready [health=${gateResult.meta.data_health_index} (${gateResult.meta.health_grade}) | clean=${gateResult.meta.clean_row_count}/${gateResult.meta.raw_row_count} | quarantined=${gateResult.meta.quarantined_conflict_rows}] -> ${finalDuckdbPath}`,
    );
    return gateResult;
  } catch (err) {
    // Preserve actually-dispatched single-agent outbound audit to a non-destructive timestamped file
    // when compile fails, without overwriting any previous successful run's outbound_payload.json.
    if (!publishedOutbound && singleAgentOutboundPath && fs.existsSync(singleAgentOutboundPath)) {
      try {
        fs.mkdirSync(outDir, { recursive: true });
        const ts = new Date().toISOString().replace(/[:.]/g, "-");
        let seq = 0;
        let failedAuditPath = path.join(outDir, `outbound_payload.failed-${ts}.json`);
        while (fs.existsSync(failedAuditPath)) {
          seq += 1;
          failedAuditPath = path.join(outDir, `outbound_payload.failed-${ts}-${seq}.json`);
        }
        fs.copyFileSync(singleAgentOutboundPath, failedAuditPath);
      } catch {
        // Best-effort audit preservation; never mask the original compile error.
      }
    }
    throw err;
  } finally {
    await nerRuntime?.close().catch(() => {});
    if (stageCompileDir) {
      fs.rmSync(stageCompileDir, { recursive: true, force: true });
    }
    if (stageOutDir) {
      fs.rmSync(stageOutDir, { recursive: true, force: true });
    }
    await ws.close();
  }
}

async function resolveOptionalCliNerRuntime(opts: {
  ner?: boolean;
  noNer?: boolean;
  nerModelDir?: string;
}): Promise<LocalNerRuntime | undefined> {
  const explicit = Boolean(opts.ner || opts.nerModelDir);
  if (explicit && opts.noNer) {
    throw new Error("Conflicting flags: cannot combine --ner/--ner-model-dir with --no-ner.");
  }
  if (opts.noNer) return undefined;
  const resolvedDir = opts.nerModelDir
    ? path.resolve(opts.nerModelDir)
    : resolveAstrLinkModelDir();
  if (!resolvedDir) {
    if (explicit) {
      throw new Error(
        "Local NER requested (--ner), but no verified AstrLink Guard model directory was found. Pass --ner-model-dir or run scripts/pull-ner-model.ts first.",
      );
    }
    return undefined;
  }
  return createLocalAstrLinkNer({ modelDir: resolvedDir, mode: "offline" });
}

function parseMcpProfileArg(raw?: string, fallback: McpToolProfile = "local"): McpToolProfile {
  const mode = (raw ?? fallback).trim().toLowerCase();
  if (mode === "local" || mode === "commerce") return mode;
  throw new Error(`Invalid --profile '${String(raw)}'. Expected one of: local, commerce`);
}

function parseOptionalNonNegInt(raw: string | undefined, flagName: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`Invalid ${flagName} '${raw}'. Expected a non-negative integer.`);
  }
  return n;
}

async function cmdMcp(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      db: { type: "string" },
      ledger: { type: "string" },
      "max-rows": { type: "string" },
      "max-offset": { type: "string" },
      profile: { type: "string", default: "local" },
      ner: { type: "boolean", default: false },
      "no-ner": { type: "boolean", default: false },
      "ner-model-dir": { type: "string" },
    },
  });

  if (!values.db) {
    throw new Error(
      "Usage: mcp --db <verified_gate.duckdb> [--ledger gate_metering.sqlite] [--profile local|commerce] [--max-rows 50] [--max-offset n] [--ner|--no-ner] [--ner-model-dir <dir>]",
    );
  }

  const profile = parseMcpProfileArg(values.profile, "local");
  const maxOffset = parseOptionalNonNegInt(values["max-offset"], "--max-offset");

  const nerRuntime = await resolveOptionalCliNerRuntime({
    ner: values.ner,
    noNer: values["no-ner"],
    nerModelDir: values["ner-model-dir"],
  });
  process.once("exit", () => {
    void nerRuntime?.close();
  });

  await runStdioGateMcpServer({
    duckdbPath: values.db,
    meteringPath: values.ledger,
    maxRows: values["max-rows"] ? Number(values["max-rows"]) : undefined,
    profile,
    maxOffset,
    nerBackend: nerRuntime,
  });
}

function deriveDatasetIdFromDbPath(dbPath: string, existing: Set<string>): string {
  const resolved = path.resolve(dbPath);
  const base = path.basename(resolved, path.extname(resolved));
  const candidateRaw =
    base === "verified_gate" ? path.basename(path.dirname(resolved)) : base;
  const clean =
    candidateRaw.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) ||
    "dataset";
  let candidate = clean;
  let suffix = 2;
  while (existing.has(candidate)) {
    candidate = `${clean.slice(0, 56)}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

function loadRegistryDatasets(registryPath: string): HttpMcpDatasetSpec[] {
  const abs = path.resolve(registryPath);
  if (!fs.existsSync(abs)) throw new Error(`Registry file not found: ${registryPath}`);
  const parsed = JSON.parse(fs.readFileSync(abs, "utf8")) as unknown;
  const baseDir = path.dirname(abs);
  const normalizeSpec = (id: string, raw: Record<string, unknown>): HttpMcpDatasetSpec => {
    const dbVal = typeof raw.duckdbPath === "string" ? raw.duckdbPath : typeof raw.db === "string" ? raw.db : "";
    if (!dbVal) throw new Error(`Registry dataset '${id}' missing duckdbPath`);
    const resolveRel = (p?: unknown) =>
      typeof p === "string" && p.trim() ? path.resolve(baseDir, p.trim()) : undefined;
    return {
      id,
      duckdbPath: path.resolve(baseDir, dbVal),
      semanticPath: resolveRel(raw.semanticPath),
      meteringPath: resolveRel(raw.meteringPath),
      receiptPath: resolveRel(raw.receiptPath),
    };
  };
  if (Array.isArray(parsed)) {
    return parsed.map((item) => {
      const obj = item as Record<string, unknown>;
      if (typeof obj.id !== "string" || !obj.id.trim()) {
        throw new Error("Each entry in registry array must have an 'id'");
      }
      return normalizeSpec(obj.id.trim(), obj);
    });
  }
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.datasets)) {
      return (obj.datasets as Array<Record<string, unknown>>).map((item) => {
        if (typeof item.id !== "string" || !item.id.trim()) {
          throw new Error("Each entry in registry.datasets must have an 'id'");
        }
        return normalizeSpec(item.id.trim(), item);
      });
    }
    if (obj.gates && typeof obj.gates === "object" && !Array.isArray(obj.gates)) {
      return Object.entries(obj.gates as Record<string, unknown>).map(([id, val]) => {
        if (typeof val === "string") return { id, duckdbPath: path.resolve(baseDir, val) };
        return normalizeSpec(id, val as Record<string, unknown>);
      });
    }
  }
  throw new Error(`Unrecognized registry JSON format in ${registryPath}`);
}

function loadCallerKeysFile(keysPath: string): LocalKeyEntry[] {
  const abs = path.resolve(keysPath);
  if (!fs.existsSync(abs)) throw new Error(`Keys file not found: ${keysPath}`);
  const parsed = JSON.parse(fs.readFileSync(abs, "utf8")) as unknown;
  if (Array.isArray(parsed)) return parsed as LocalKeyEntry[];
  if (parsed && typeof parsed === "object" && Array.isArray((parsed as { keys?: unknown }).keys)) {
    return (parsed as { keys: LocalKeyEntry[] }).keys;
  }
  throw new Error(`Unrecognized keys JSON format in ${keysPath}`);
}

async function cmdMcpHttp(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      registry: { type: "string" },
      db: { type: "string", multiple: true },
      keys: { type: "string" },
      key: { type: "string", multiple: true },
      "gateway-config": { type: "string" },
      profile: { type: "string" },
      host: { type: "string", default: "127.0.0.1" },
      port: { type: "string", default: "4320" },
      "allow-remote": { type: "boolean", default: false },
      "max-rows": { type: "string" },
      "max-offset": { type: "string" },
      "max-concurrent": { type: "string" },
      "max-rpm": { type: "string" },
      "max-daily-calls": { type: "string" },
      "max-daily-rows": { type: "string" },
      ner: { type: "boolean", default: false },
      "no-ner": { type: "boolean", default: false },
      "ner-model-dir": { type: "string" },
    },
  });

  let gwFileConfig: GatewaySeamSettingsInput = {};
  if (values["gateway-config"]) {
    const absGw = path.resolve(values["gateway-config"]);
    if (!fs.existsSync(absGw)) throw new Error(`Gateway config not found: ${values["gateway-config"]}`);
    gwFileConfig = JSON.parse(fs.readFileSync(absGw, "utf8")) as GatewaySeamSettingsInput;
  }

  const datasets: HttpMcpDatasetSpec[] = [];
  const usedIds = new Set<string>();
  if (values.registry) {
    for (const spec of loadRegistryDatasets(values.registry)) {
      usedIds.add(spec.id);
      datasets.push(spec);
    }
  }
  for (const rawDb of values.db ?? []) {
    const eqIdx = rawDb.indexOf("=");
    if (eqIdx > 0) {
      const id = rawDb.slice(0, eqIdx).trim();
      const dbPath = rawDb.slice(eqIdx + 1).trim();
      usedIds.add(id);
      datasets.push({ id, duckdbPath: path.resolve(dbPath) });
    } else {
      const id = deriveDatasetIdFromDbPath(rawDb, usedIds);
      usedIds.add(id);
      datasets.push({ id, duckdbPath: path.resolve(rawDb) });
    }
  }
  if (datasets.length === 0) {
    throw new Error(
      "Usage: mcp-http (--registry <gates.json> | --db <id=verified_gate.duckdb> ...) [--keys <keys.json> | --key <token>] [--profile commerce|local] [--host 127.0.0.1] [--port 4320] [--allow-remote] [--max-rows 50] [--max-offset 100] [--max-concurrent 2] [--max-rpm 60] [--max-daily-calls 200] [--max-daily-rows 500]",
    );
  }

  const keys: LocalKeyEntry[] = [];
  if (values.keys) keys.push(...loadCallerKeysFile(values.keys));
  for (const tok of values.key ?? []) {
    if (tok.trim()) keys.push({ token: tok.trim(), allowedDatasets: ["*"] });
  }

  const profile = parseMcpProfileArg(values.profile ?? gwFileConfig.profile, "commerce");
  const portNum = Number(values.port ?? "4320");
  if (!Number.isInteger(portNum) || portNum < 0 || portNum > 65535) {
    throw new Error(`Invalid --port '${values.port}'`);
  }

  const nerRuntime = await resolveOptionalCliNerRuntime({
    ner: values.ner,
    noNer: values["no-ner"],
    nerModelDir: values["ner-model-dir"],
  });

  const handle = await startGateHttpMcpServer({
    datasets,
    host: values.host ?? "127.0.0.1",
    port: portNum,
    allowRemote: Boolean(values["allow-remote"]),
    profile,
    billingMode: gwFileConfig.billingMode,
    maxRows: parseOptionalNonNegInt(values["max-rows"], "--max-rows") ?? gwFileConfig.maxRows,
    maxOffset: parseOptionalNonNegInt(values["max-offset"], "--max-offset") ?? gwFileConfig.maxOffset,
    maxConcurrentPerCaller:
      parseOptionalNonNegInt(values["max-concurrent"], "--max-concurrent") ??
      gwFileConfig.maxConcurrentPerCaller,
    maxRequestsPerMinute:
      parseOptionalNonNegInt(values["max-rpm"], "--max-rpm") ??
      gwFileConfig.maxRequestsPerMinute,
    maxDailyCalls:
      parseOptionalNonNegInt(values["max-daily-calls"], "--max-daily-calls") ??
      gwFileConfig.maxDailyCalls,
    maxDailyRows:
      parseOptionalNonNegInt(values["max-daily-rows"], "--max-daily-rows") ??
      gwFileConfig.maxDailyRows,
    keys: keys.length > 0 ? keys : undefined,
    nerBackend: nerRuntime,
  });

  console.log(
    JSON.stringify(
      {
        ok: true,
        url: handle.url,
        profile: handle.profile,
        billingMode: handle.billingMode,
        datasets: handle.datasetIds.map((id) => ({ id, endpoint: `${handle.url}/mcp/${id}` })),
        ...(handle.demoToken ? { demoBearerToken: handle.demoToken } : {}),
      },
      null,
      2,
    ),
  );

  const shutdown = async () => {
    await handle.close();
    await nerRuntime?.close();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

async function cmdBench(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      plugin: { type: "string" },
      gold: { type: "string" },
      strategies: {
        type: "string",
        default: "non-ai,single:deepseek",
      },
      model: { type: "string", default: "deepseek-flash" },
      goal: { type: "string" },
      pk: { type: "string" },
      out: { type: "string", default: "runs/bench" },
      "max-turns": { type: "string", default: "10" },
      "cache-dir": { type: "string" },
      resume: { type: "boolean", default: false },
    },
  });

  const filePath = positionals[0];
  if (!filePath || !values.gold) {
    throw new Error(
      "Usage: bench <csv-path> --gold <gold.jsonl> [--plugin yamibo] [--strategies non-ai,single:deepseek,...] [--out dir]",
    );
  }
  if (!fs.existsSync(filePath)) {
    throw new Error(`Dataset not found: ${filePath}`);
  }
  if (!fs.existsSync(values.gold)) {
    throw new Error(`Gold set not found: ${values.gold}`);
  }

  const plugin = await loadPlugin(values.plugin);
  const ws = await createWorkspace({
    sourcePath: filePath,
    cacheDir: values["cache-dir"],
    preferredPk: values.pk,
    plugin,
  });

  try {
    const setupRes = (await plugin?.setup?.(ws)) ?? {};
    const pluginTools = setupRes.tools ?? [];

    const specs = values.strategies
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    const strategies: DiagnosticStrategy[] = specs.map((spec) => {
      if (spec === "non-ai") return createNonAiStrategy(plugin);
      if (spec === "single") return createSingleAgentStrategy(values.model, plugin);
      if (spec === "single:deepseek") {
        return createSingleAgentStrategy("deepseek-flash", plugin, "single:deepseek");
      }
      if (spec.startsWith("single:")) {
        return createSingleAgentStrategy(spec.slice("single:".length), plugin, spec);
      }
      throw new Error(`Unknown bench strategy spec: ${spec}. Available: non-ai, single, single:<model>`);
    });

    const { mdPath, jsonPath, rows } = await runBenchmark({
      ws,
      plugin,
      pluginTools,
      promptHint: setupRes.promptHint,
      taskGoal: values.goal,
      strategies,
      goldPath: values.gold,
      outDir: path.resolve(values.out),
      maxTurns: Number(values["max-turns"]) || 10,
      resume: Boolean(values.resume),
    });

    console.log(`Benchmark complete (${rows.length} strategies) -> ${mdPath} & ${jsonPath}`);
    for (const r of rows) {
      console.log(
        `  ${r.strategyId}: P=${(r.precision * 100).toFixed(1)}% R=${(r.recall * 100).toFixed(1)}% F1=${(r.f1 * 100).toFixed(1)}% FPR=${(r.cleanFpr * 100).toFixed(1)}% kappa=${r.kappa.toFixed(3)} time=${(r.metrics.wallTimeMs / 1000).toFixed(1)}s`,
      );
    }
  } finally {
    await ws.close();
  }
}

export function executeCliCommand(engine: DataClinicEngine, command: unknown) {
  return engine.execute(command, 'human-operator');
}
/** Extract the first positional using the same valued/boolean flags as the legacy command. */
export function parseLegacyIngestArgs(cmd:'diagnose'|'gate',args:string[]) {
 const parsed=parseArgs({args,allowPositionals:true,tokens:true,options:cmd==='diagnose'?SCAN_OPTIONS:COMPILE_OPTIONS});
 const positionals=parsed.tokens.filter(token=>token.kind==='positional');
 const source=positionals[0];
 const extraIndexes=new Set(positionals.slice(1).map(token=>token.index));
 const forwarded: string[] = [];
 args.forEach((arg, index) => {
  if (index === source?.index) return;
  if (extraIndexes.has(index)) {
   forwarded.push('--ref', arg);
  } else {
   forwarded.push(arg);
  }
 });
 return {sourcePath:source?.value,args:forwarded};
}
async function cmdVerify(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      receipt: { type: "string" },
    },
  });
  const duckdbPath = positionals[0];
  if (!duckdbPath) {
    console.error("Usage: dataclinic verify <verified_gate.duckdb> [--receipt gate_receipt.json]");
    process.exitCode = 1;
    return;
  }
  const result = await verifyGateSafe({
    duckdbPath: path.resolve(duckdbPath),
    receiptPath: values.receipt ? path.resolve(values.receipt) : undefined,
  });
  if (result.ok) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.error(JSON.stringify(result, null, 2));
    process.exitCode = 1;
  }
}

async function cmdVerifyExport(argv: string[]): Promise<void> {
  const filePath = argv[0];
  if (!filePath) {
    console.error("Usage: dataclinic verify-export <audit-chain.json|replay.json|replay.html>");
    process.exitCode = 1;
    return;
  }
  try {
    const result = verifyExportFile(path.resolve(filePath));
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    const code = err instanceof ExportVerifyError ? err.code : "CHAIN_BROKEN";
    const message = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({ ok: false, code, message }, null, 2));
    process.exitCode = 1;
  }
}

function openUrlInBrowser(url: string): void {
  try {
    if (process.platform === "darwin") {
      execFile("open", [url], () => {});
    } else if (process.platform === "win32") {
      execFile("cmd", ["/c", "start", "", url], () => {});
    } else {
      execFile("xdg-open", [url], () => {});
    }
  } catch {
    // Ignore browser launch errors in headless environments
  }
}

async function startStudioWithPortFallback(
  options: Parameters<typeof startStudioServer>[0],
  explicitPort: number | undefined,
): Promise<Awaited<ReturnType<typeof startStudioServer>>> {
  if (explicitPort !== undefined) {
    return startStudioServer({ ...options, port: explicitPort });
  }
  try {
    return await startStudioServer({ ...options, port: 4318 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EADDRINUSE") {
      return startStudioServer({ ...options, port: 0 });
    }
    throw err;
  }
}

async function cmdStudio(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      run: { type: "string" },
      rules: { type: "string" },
      source: { type: "string" },
      "runs-dir": { type: "string" },
      "distill-mode": { type: "string" },
      model: { type: "string" },
      "include-canary": { type: "boolean", default: false },
      "ner-model-dir": { type: "string" },
      runbooks: { type: "string" },
      port: { type: "string" },
      host: { type: "string", default: "127.0.0.1" },
      ref: { type: "string", multiple: true },
      open: { type: "boolean", default: false },
    },
  });

  let explicitPort: number | undefined;
  if (values.port !== undefined) {
    const parsedPort = Number(values.port);
    if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
      throw new Error(`Invalid --port '${values.port}'. Expected an integer between 0 and 65535.`);
    }
    explicitPort = parsedPort;
  }

  const distillMode = values["distill-mode"] ? parsePrivacyMode(values["distill-mode"]) : undefined;
  const explicitModelId = typeof values.model === "string" && values.model.trim() ? values.model.trim() : undefined;
  const runsDir = values["runs-dir"] ? path.resolve(values["runs-dir"]) : path.resolve("runs");
  const runbooksDir = values.runbooks ? path.resolve(values.runbooks) : undefined;
  let nerRuntime: LocalNerRuntime | undefined;
  const resolvedNerDir = values["ner-model-dir"]
    ? path.resolve(values["ner-model-dir"])
    : resolveAstrLinkModelDir();
  if (resolvedNerDir) {
    nerRuntime = await createLocalAstrLinkNer({ modelDir: resolvedNerDir, mode: "offline" });
  }

  const manifestPath = positionals[0] ?? (values.run ? path.join(values.run, "cases_manifest.json") : undefined);

  let ws: Awaited<ReturnType<typeof createWorkspace>> | undefined;
  let handle: Awaited<ReturnType<typeof startStudioServer>>;
  try {
    if (!manifestPath) {
      handle = await startStudioWithPortFallback(
        {
          runsDir,
          runbooksDir,
          ...(distillMode !== undefined ? { distillMode } : {}),
          ...(explicitModelId !== undefined ? { modelId: explicitModelId } : {}),
          includeCanary: values["include-canary"],
          nerBackend: nerRuntime,
          host: values.host,
        },
        explicitPort,
      );
    } else {
      const absManifest = path.resolve(manifestPath);
      const outDir = values.run ? path.resolve(values.run) : path.dirname(absManifest);
      const reportPath = path.join(outDir, "report.json");
      const report = fs.existsSync(reportPath)
        ? (JSON.parse(fs.readFileSync(reportPath, "utf8")) as DiagnosticReport & {
            sourceHash?: string;
            sheetName?: string | null;
          })
        : undefined;
      const summaryPath = path.join(outDir, "gate_summary.json");
      const summary = fs.existsSync(summaryPath)
        ? (JSON.parse(fs.readFileSync(summaryPath, "utf8")) as {
            rulesPath?: string;
            includeCanary?: boolean;
            extraSensitiveColumns?: string[];
            meta?: {
              raw_row_count: number;
              clean_row_count: number;
              quarantined_conflict_rows: number;
              deduplicated_rows: number;
              excluded_sensitive_columns: string[];
            };
          })
        : undefined;
      const rulesDirOrPath = values.rules ? path.resolve(values.rules) : (summary?.rulesPath ?? outDir);
      const source = values.source ?? report?.sourcePath;
      const sourcePath = source ? path.resolve(source) : undefined;
      const pinnedSourceSha256 = report?.profile?.sourceHash ?? report?.sourceHash;
      const reportSheet =
        typeof report?.sheetName === "string" && report.sheetName.length > 0
          ? report.sheetName
          : report?.profile?.sheetName;
      const plugin = await loadPlugin(report?.pluginName);
      const sourceExistsOnDisk = Boolean(
        sourcePath && fs.existsSync(sourcePath) && fs.statSync(sourcePath).isFile(),
      );
      ws =
        sourcePath && sourceExistsOnDisk
          ? await createWorkspace({
              sourcePath,
              preferredPk: report?.profile?.primaryKey,
              plugin,
              sheet: reportSheet,
            })
          : undefined;
      if (ws) {
        await mountCliReferenceTables(ws, values.ref ?? []);
        await plugin?.setup?.(ws);
      }

      handle = await startStudioWithPortFallback(
        {
          manifestPath: absManifest,
          rulesDirOrPath,
          runsDir,
          sourcePath,
          sourceSha256: pinnedSourceSha256,
          profile: ws?.profile ?? report?.profile,
          runbooksDir,
          ws,
          ownsInitialWorkspace: Boolean(ws),
          plugin,
          findings: report?.findings,
          healthIndex: report?.healthIndex
            ? {
                score: report.healthIndex.data_health_index,
                grade: report.healthIndex.grade,
                dimensions: deriveHealthDimensions(report.healthIndex),
              }
            : undefined,
          excludedColumns: summary?.meta?.excluded_sensitive_columns,
          extraSensitiveColumns: summary?.extraSensitiveColumns,
          conservation: summary?.meta
            ? {
                raw: summary.meta.raw_row_count,
                clean: summary.meta.clean_row_count,
                quarantined: summary.meta.quarantined_conflict_rows,
                deduplicated: summary.meta.deduplicated_rows ?? 0,
              }
            : undefined,
          outDir,
          privacyMode: report?.privacyMode ?? "offline",
          outboundPayloadHash: report?.outboundPayloadHash,
          ...(distillMode !== undefined ? { distillMode } : {}),
          ...(explicitModelId !== undefined ? { modelId: explicitModelId } : {}),
          includeCanary: values["include-canary"] || summary?.includeCanary,
          nerBackend: nerRuntime,
          host: values.host,
        },
        explicitPort,
      );
    }
  } catch (err) {
    await nerRuntime?.close();
    await ws?.close();
    throw err;
  }

  console.log(
    `DataClinic Local Studio listening on ${handle.url} (Local NER: ${nerRuntime ? "AstrLink Guard CPU" : "off"})`,
  );
  if (values.open) {
    openUrlInBrowser(handle.url);
  }
  const shutdown = async () => {
    await handle.close();
    await nerRuntime?.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

async function cmdDeliver(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      run: { type: "string" },
      format: { type: "string", default: "both" },
      out: { type: "string" },
      force: { type: "boolean", default: false },
      ner: { type: "boolean", default: false },
      "no-ner": { type: "boolean", default: false },
      "ner-model-dir": { type: "string" },
      "no-escape-formulas": { type: "boolean", default: false },
    },
  });
  if (!values.run) {
    throw new Error(
      "Usage: deliver --run <gate-run-dir> [--format xlsx|csv|both] [--out <path>] [--force] [--ner|--no-ner] [--ner-model-dir <dir>] [--no-escape-formulas]",
    );
  }
  const fmt = (values.format ?? "both").trim().toLowerCase();
  if (fmt !== "xlsx" && fmt !== "csv" && fmt !== "both") {
    throw new Error(`Invalid --format '${values.format}'. Expected one of: xlsx, csv, both`);
  }
  const nerRuntime = await resolveOptionalCliNerRuntime({
    ner: values.ner,
    noNer: values["no-ner"],
    nerModelDir: values["ner-model-dir"],
  });
  try {
    const result = await exportDeliveryPack({
      runDir: values.run,
      format: fmt as DeliveryExportFormat,
      out: values.out,
      overwrite: values.force,
      escapeFormulas: !values["no-escape-formulas"],
      nerBackend: nerRuntime,
    });
    console.log(JSON.stringify({ ok: true, ...result }, null, 2));
  } finally {
    await nerRuntime?.close();
  }
}

const CLI_USAGE = [
  "Usage: dataclinic <diagnose|gate|deliver|verify|verify-export|studio|mcp|mcp-http|bench|execute> ...",
  "Commands:",
  "  diagnose <file> [--out <dir>] [--mode offline|redacted|local-llm] [--rules <dir>]",
  "  gate <file> [--out <dir>] [--sensitive-cols <cols>] [--decisions <manifest.json>]",
  "  deliver --run <dir> [--format xlsx|csv|both] [--out <path>]",
  "  verify <verified_gate.duckdb> [--receipt gate_receipt.json]",
  "  verify-export <audit-chain.json|replay.json|replay.html>",
  "  studio [--run <dir> | --runs-dir <dir>] [--port 4318]",
  "  mcp <verified_gate.duckdb> [--profile commerce|local] [--max-offset <n>]",
  "  mcp-http --registry <registry.json> [--port 4320] [--keys <keys.json>]",
].join("\n");

function extractExplicitOutDir(cmd: "diagnose" | "gate", args: string[]): string | undefined {
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    options: cmd === "diagnose" ? SCAN_OPTIONS : COMPILE_OPTIONS,
  });
  const rawOut = typeof parsed.values.out === "string" ? parsed.values.out.trim() : "";
  return rawOut ? path.resolve(rawOut) : undefined;
}

export async function main(argv=process.argv.slice(2)): Promise<void> {
 const [cmd,...rest]=argv;
 if(!cmd || cmd==='--help' || cmd==='-h' || cmd==='help') {
  if(!cmd) {
   console.error(CLI_USAGE);
   process.exitCode=1;
  } else {
   console.log(CLI_USAGE);
  }
  return;
 }
 // Read-only MCP, verify, deliver and benchmark processes must not need a writable current directory.
 if(cmd==='mcp'){await cmdMcp(rest);return;}
 if(cmd==='mcp-http'){await cmdMcpHttp(rest);return;}
 if(cmd==='bench'){await cmdBench(rest);return;}
 if(cmd==='verify'){await cmdVerify(rest);return;}
 if(cmd==='verify-export'){await cmdVerifyExport(rest);return;}
 if(cmd==='studio'){await cmdStudio(rest);return;}
 if(cmd==='deliver'){await cmdDeliver(rest);return;}
 if(cmd!=='execute' && cmd!=='diagnose' && cmd!=='gate') {
  console.error(CLI_USAGE);
  process.exitCode=1;return;
 }
 if(cmd==='diagnose' || cmd==='gate') {
  let parsedArgs: { sourcePath: string | undefined; args: string[] };
  try {
   parsedArgs = parseLegacyIngestArgs(cmd, rest);
  } catch (err) {
   console.error(err instanceof Error ? err.message : String(err));
   process.exitCode = 1;
   return;
  }
  const explicitOutDir = extractExplicitOutDir(cmd, parsedArgs.args);
  const auditDir = explicitOutDir ?? path.resolve('runs');
  fs.mkdirSync(auditDir,{recursive:true});
  const auditPath = path.join(auditDir,'engine_audit.jsonl');
  const engine=new DataClinicEngine({auditPath});
  const {sourcePath,args}=parsedArgs;
  let command:unknown;
  let resolvedSourceSha256: string | undefined;
  const isRegularSource = Boolean(
   sourcePath && fs.existsSync(sourcePath) && fs.statSync(sourcePath).isFile(),
  );
  if(!isRegularSource) {
   command = { type: cmd === 'diagnose' ? 'scan' : 'compile', ...(sourcePath ? { sourcePath } : {}), args };
  } else if(cmd==='diagnose') {
   command={type:'scan',sourcePath,args};
  } else {
   resolvedSourceSha256=createHash('sha256').update(fs.readFileSync(sourcePath!)).digest('hex');
   command={type:'compile',sourcePath,args,caseId:'legacy-run',sourceSha256:resolvedSourceSha256,caseVersion:caseVersion({sourceSha256:resolvedSourceSha256}),allowPending:!args.includes('--fail-on-pending')};
  }
  const result=await executeCliCommand(engine,command);
  if(cmd==='gate' && result.ok && sourcePath && resolvedSourceSha256) {
   const gateData = result.data as {
    duckdbPath?: string;
    chainHeadHash?: string;
    deduplicatedRows?: number;
    cleanViewDdl?: string;
    dryRun?: Record<string, unknown>;
    meta?: DataGateMeta & { deduplicated_rows?: number };
   } | undefined;
   if(gateData?.duckdbPath && gateData.meta && typeof gateData.cleanViewDdl === 'string' && gateData.dryRun) {
    const outDir = path.resolve(path.dirname(gateData.duckdbPath));
    const expectedRunAuditPath = path.join(outDir, 'engine_audit.jsonl');
    if (expectedRunAuditPath !== auditPath) {
     await ensureRunAuditEntry({
      outDir,
      sourcePath,
      sourceSha256: resolvedSourceSha256,
      meta: gateData.meta,
      cleanViewDdl: gateData.cleanViewDdl,
      dryRun: gateData.dryRun,
      duckdbPath: gateData.duckdbPath,
      chainHeadHash: gateData.chainHeadHash ?? '',
      conservation: {
       raw: gateData.meta.raw_row_count,
       clean: gateData.meta.clean_row_count,
       quarantined: gateData.meta.quarantined_conflict_rows,
       deduplicated: gateData.meta.deduplicated_rows ?? gateData.deduplicatedRows ?? 0,
      },
     });
    }
   }
  }
  if(result.ok) console.log(JSON.stringify(result));
  else console.error(JSON.stringify(result));
  if(!result.ok) process.exitCode=1;
  return;
 }
 fs.mkdirSync('runs',{recursive:true});
 const engine=new DataClinicEngine({auditPath:path.resolve('runs','engine_audit.jsonl')});
 const raw=rest.join(' ');
 let command:unknown;
 try {command=JSON.parse(raw);} catch {command=raw;}
 const result=await executeCliCommand(engine,command);
 console.log(JSON.stringify(result));
 if(!result.ok) process.exitCode=1;
}
