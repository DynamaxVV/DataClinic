import {createHash} from 'node:crypto';
import {DataClinicEngine} from '../engine.js';
import {caseVersion} from '../contracts/index.js';
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { runBenchmark } from "../bench.js";
import { compileVerifiedDuckDbGate } from "../gate/duckdb-compiler.js";
import { computeDataHealthIndex } from "../health-index.js";
import { runStdioGateMcpServer } from "../mcp/read-only-server.js";
import { mergeFindings } from "../merger.js";
import { writeReportArtifacts } from "../reporter.js";
import {
  appendHumanGoldenRegression,
  applyHumanDecisions,
  buildGateCaseFiles,
  createDecisionManifest,
} from "../state-machine.js";
import { createNonAiStrategy } from "../strategies/non-ai.js";
import { createSingleAgentStrategy } from "../strategies/single-agent.js";
import { createJsonlTraceWriter } from "../trace.js";
import type {
  DiagnosticPlugin,
  DiagnosticReport,
  DiagnosticStrategy,
  GateDecisionManifest,
  HumanCaseDecisionInput,
  PrivacyMode,
  StrategyContext,
  VerifiedFinding,
} from "../types.js";
import { createWorkspace } from "../workspace.js";
import { verifyGateSafe, verifyExportFile, ExportVerifyError } from "../verify/index.js";
import { startStudioServer } from "./studio/index.js";

const SCAN_OPTIONS = {
      plugin: { type: "string" },
      mode: { type: "string", default: "offline" },
      strategy: { type: "string", default: "non-ai" },
      model: { type: "string", default: "opencode-go/deepseek-v4.1-flash" },
      "critic-model": { type: "string", default: "opencode-go/deepseek-v4.1-flash" },
      catalog: { type: "string" },
      goal: { type: "string" },
      pk: { type: "string" },
      out: { type: "string" },
      baseline: { type: "string" },
      ignore: { type: "string" },
      "max-turns": { type: "string", default: "10" },
      "cache-dir": { type: "string" },
      resume: { type: "boolean", default: false },
    } as const;

const COMPILE_OPTIONS = {
      plugin: { type: "string" },
      mode: { type: "string", default: "offline" },
      strategy: { type: "string", default: "non-ai" },
      report: { type: "string" },
      decisions: { type: "string" },
      catalog: { type: "string" },
      model: { type: "string", default: "opencode-go/deepseek-v4.1-flash" },
      "critic-model": { type: "string", default: "opencode-go/deepseek-v4.1-flash" },
      goal: { type: "string" },
      pk: { type: "string" },
      out: { type: "string" },
      "regression-out": { type: "string" },
      "sensitive-cols": { type: "string" },
      "no-auto-approve": { type: "boolean", default: false },
      "max-turns": { type: "string", default: "10" },
      "cache-dir": { type: "string" },
    } as const;

async function loadPlugin(name?: string): Promise<DiagnosticPlugin | undefined> {
  if (!name || name === "none") return undefined;
  const candidateTs = path.resolve("plugins", name, "index.ts");
  const candidateJs = path.resolve("plugins", name, "index.js");
  const target = fs.existsSync(candidateTs)
    ? candidateTs
    : fs.existsSync(candidateJs)
      ? candidateJs
      : null;
  if (!target) {
    throw new Error(`Unknown plugin '${name}': missing plugins/${name}/index.ts`);
  }
  const mod = (await import(pathToFileURL(target).href)) as Record<string, unknown>;
  const plugin = (mod.default ?? mod[`${name}Plugin`] ?? Object.values(mod)[0]) as
    | DiagnosticPlugin
    | undefined;
  if (!plugin || typeof plugin.name !== "string") {
    throw new Error(`Invalid plugin module: ${target}`);
  }
  return plugin;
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

async function resolveStrategy(
  spec: string,
  opts: {
    plugin?: DiagnosticPlugin;
    model: string;
  },
): Promise<DiagnosticStrategy> {
  if (spec === "non-ai") {
    return createNonAiStrategy(opts.plugin);
  }
  if (spec === "single") {
    return createSingleAgentStrategy(opts.model, opts.plugin);
  }
  throw new Error(
    `Unknown strategy '${spec}'. Available: non-ai, single`,
  );
}

function parseHumanDecisionsFile(filePath: string): {
  pinnedSha256?: string;
  decisions: HumanCaseDecisionInput[];
} {
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
  if (Array.isArray(raw)) {
    return { decisions: raw as HumanCaseDecisionInput[] };
  }
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.decisions)) {
      return {
        pinnedSha256:
          typeof obj.sourceSha256 === "string" ? obj.sourceSha256 : undefined,
        decisions: obj.decisions as HumanCaseDecisionInput[],
      };
    }
    if (Array.isArray(obj.cases)) {
      const manifest = raw as GateDecisionManifest;
      return {
        pinnedSha256: manifest.sourceSha256,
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
    `| 行级守恒核验 | 原始 ${meta.raw_row_count.toLocaleString()} 行 = 洁净供数 **${meta.clean_row_count.toLocaleString()}** 行 + 冲突物理隔离 **${meta.quarantined_conflict_rows.toLocaleString()}** 行（另语法坏行 ${meta.malformed_syntax_rows}） |`,
  );
  lines.push(
    `| 视图物理剥离列 | 敏感 PII 列: [${meta.excluded_sensitive_columns.join(", ") || "无"}] ｜ 冗余/技术列: [${meta.dropped_redundant_columns.join(", ") || "无"}] |`,
  );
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

  const diffOps = dryRun.opPreviews.filter((p) => p.cellDiffSamples.length > 0);
  if (diffOps.length > 0) {
    lines.push("");
    lines.push("## SAVEPOINT 沙盒试算样本 Diff");
    lines.push("");
    for (const p of diffOps) {
      lines.push(`- **${p.op.op}** (\`${p.op.findingId}\`, 实际变更 ${p.affectedRows.toLocaleString()} 行):`);
      for (const s of p.cellDiffSamples.slice(0, 3)) {
        lines.push(
          `  - 主键 \`${s.primaryKeyValue}\` 列 \`${s.column}\`: \`${JSON.stringify(s.before)}\` → \`${JSON.stringify(s.after)}\``,
        );
      }
    }
  }

  return lines.join("\n");
}

export async function runScan(argv: string[], quiet=false): Promise<unknown> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: SCAN_OPTIONS,
  });

  const filePath = positionals[0];
  if (!filePath) {
    throw new Error(
      "Usage: diagnose <csv-or-jsonl-path> [--mode offline|redacted|local-llm] [--plugin yamibo] [--strategy non-ai|...] [--out dir]",
    );
  }
  if (!fs.existsSync(filePath)) {
    throw new Error(`Dataset not found: ${filePath}`);
  }

  const privacyMode = parsePrivacyMode(values.mode);
  if (privacyMode === "offline" && values.strategy !== "non-ai") {
    throw new Error(
      `Privacy mode 'offline' forbids network/LLM strategy '${values.strategy}'. Pass --mode redacted or --mode local-llm to enable LLM lenses.`,
    );
  }

  const plugin = await loadPlugin(values.plugin);
  const ws = await createWorkspace({
    sourcePath: filePath,
    cacheDir: values["cache-dir"],
    preferredPk: values.pk,
    plugin,
  });

  const outDir = values.out ? path.resolve(values.out) : defaultRunDir(filePath, values.strategy);
  const trace = createJsonlTraceWriter(path.join(outDir, "trace.jsonl"));

  try {
    const setupRes = (await plugin?.setup?.(ws)) ?? {};
    const pluginTools = setupRes.tools ?? [];
    const strategy = await resolveStrategy(values.strategy, {
      plugin,
      model: values.model,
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
    const merged = mergeFindings(result.findings);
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
    report.healthIndex = computeDataHealthIndex(
      ws.profile,
      report.findings,
      values.catalog,
    );
    fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), "utf8");

    if(!quiet) console.log(
      `Done [${report.strategyId} | health=${report.healthIndex.data_health_index} (${report.healthIndex.grade})]: ${report.findings.length} findings -> ${mdPath} & ${jsonPath}`,
    );
    return report;
  } finally {
    await trace.close();
    await ws.close();
  }
}

export async function runCompile(argv: string[], quiet=false): Promise<unknown> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: COMPILE_OPTIONS,
  });

  const filePath = positionals[0];
  if (!filePath) {
    throw new Error(
      "Usage: gate <csv-or-jsonl-path> [--mode offline|redacted|local-llm] [--report existing-report.json] [--decisions decisions.json] [--out dir]",
    );
  }
  if (!fs.existsSync(filePath)) {
    throw new Error(`Dataset not found: ${filePath}`);
  }

  const privacyMode = parsePrivacyMode(values.mode);
  if (privacyMode === "offline" && !values.report && values.strategy !== "non-ai") {
    throw new Error(
      `Privacy mode 'offline' forbids running live LLM strategy '${values.strategy}'. Use --strategy non-ai, pass an existing --report, or switch to --mode redacted.`,
    );
  }

  const plugin = await loadPlugin(values.plugin);
  const ws = await createWorkspace({
    sourcePath: filePath,
    cacheDir: values["cache-dir"],
    preferredPk: values.pk,
    plugin,
  });

  const outDir = values.out
    ? path.resolve(values.out)
    : defaultRunDir(filePath, `gate-${values.strategy}`);
  fs.mkdirSync(outDir, { recursive: true });

  try {
    let findings: VerifiedFinding[];
    if (values.report) {
      const existingReport = JSON.parse(
        fs.readFileSync(path.resolve(values.report), "utf8"),
      ) as DiagnosticReport;
      if (existingReport.sourceHash !== ws.profile.sourceHash) {
        throw new Error(
          `SOURCE_HASH_DRIFT: --report hash (${existingReport.sourceHash.slice(0, 12)}) does not match dataset (${ws.profile.sourceHash.slice(0, 12)}).`,
        );
      }
      findings = existingReport.findings;
    } else {
      const setupRes = (await plugin?.setup?.(ws)) ?? {};
      const pluginTools = setupRes.tools ?? [];
      const strategy = await resolveStrategy(values.strategy, {
        plugin,
        model: values.model,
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
      findings = mergeFindings(res.findings);

      await writeReportArtifacts(outDir, {
        ws,
        strategyId: strategy.id,
        pluginName: plugin?.name,
        taskGoal: values.goal,
        metrics: res.metrics,
        findings,
      });
    }

    const healthIndex = computeDataHealthIndex(ws.profile, findings, values.catalog);
    let cases = buildGateCaseFiles(ws.profile, findings, {
      autoApproveDeterministic: !values["no-auto-approve"],
      autoQuarantineConflicts: !values["no-auto-approve"],
    });

    if (values.decisions) {
      const parsedDec = parseHumanDecisionsFile(path.resolve(values.decisions));
      cases = applyHumanDecisions(
        ws.profile,
        cases,
        parsedDec.decisions,
        parsedDec.pinnedSha256,
      );
      const regTarget = values["regression-out"]
        ? path.resolve(values["regression-out"])
        : path.join(outDir, "golden_regression.jsonl");
      appendHumanGoldenRegression(regTarget, cases);
    }

    const manifest = createDecisionManifest(ws.profile, privacyMode, cases);
    const manifestPath = path.join(outDir, "cases_manifest.json");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

    const extraSensitiveColumns = values["sensitive-cols"]
      ? values["sensitive-cols"]
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

    const duckdbPath = path.join(outDir, "verified_gate.duckdb");
    const gateResult = await compileVerifiedDuckDbGate({
      sqlitePath: ws.sqlitePath,
      profile: ws.profile,
      healthIndex,
      cases,
      privacyMode,
      duckdbPath,
      extraSensitiveColumns,
    });

    const mcpConfigPath = path.join(outDir, "mcp_config.snippet.json");
    const cliAbs = path.resolve("src/cli.ts");
    const mcpSnippet = {
      mcpServers: {
        [`dataclinic-${path.basename(filePath, path.extname(filePath))}`]: {
          command: "node",
          args: [
            "--no-warnings",
            "--import",
            "tsx/esm",
            cliAbs,
            "mcp",
            "--db",
            duckdbPath,
          ],
        },
      },
    };
    fs.writeFileSync(mcpConfigPath, JSON.stringify(mcpSnippet, null, 2), "utf8");

    const gateSummaryJsonPath = path.join(outDir, "gate_summary.json");
    fs.writeFileSync(
      gateSummaryJsonPath,
      JSON.stringify(
        {
          meta: gateResult.meta,
          healthIndex,
          cleanViewDdl: gateResult.cleanViewDdl,
          duckdbPath,
          mcpConfigPath,
        },
        null,
        2,
      ),
      "utf8",
    );

    const gateSummaryMdPath = path.join(outDir, "gate_summary.md");
    fs.writeFileSync(
      gateSummaryMdPath,
      renderGateSummaryMarkdown({
        sourcePath: filePath,
        duckdbPath,
        mcpConfigPath,
        manifest,
        gateResult,
      }),
      "utf8",
    );

    if(!quiet) console.log(
      `Gate ready [health=${gateResult.meta.data_health_index} (${gateResult.meta.health_grade}) | clean=${gateResult.meta.clean_row_count}/${gateResult.meta.raw_row_count} | quarantined=${gateResult.meta.quarantined_conflict_rows}] -> ${duckdbPath}`,
    );
    return gateResult;
  } finally {
    await ws.close();
  }
}

async function cmdMcp(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      db: { type: "string" },
      ledger: { type: "string" },
      "max-rows": { type: "string" },
    },
  });

  if (!values.db) {
    throw new Error(
      "Usage: mcp --db <verified_gate.duckdb> [--ledger gate_metering.sqlite] [--max-rows 50]",
    );
  }

  await runStdioGateMcpServer({
    duckdbPath: values.db,
    meteringPath: values.ledger,
    maxRows: values["max-rows"] ? Number(values["max-rows"]) : undefined,
  });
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
      model: { type: "string", default: "opencode-go/deepseek-v4.1-flash" },
      "critic-model": { type: "string", default: "opencode-go/deepseek-v4.1-flash" },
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
        return createSingleAgentStrategy("opencode-go/deepseek-v4.1-flash", plugin, "single:deepseek");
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
 const source=parsed.tokens.find(token=>token.kind==='positional');
 return {sourcePath:source?.value,args:args.filter((_,index)=>index!==source?.index)};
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
    console.error("Usage: tsx src/cli.ts verify <verified_gate.duckdb> [--receipt gate_receipt.json]");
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
    console.error("Usage: tsx src/cli.ts verify-export <audit-chain.json|replay.json|replay.html>");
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

async function cmdStudio(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      rules: { type: "string" },
      source: { type: "string" },
      runbooks: { type: "string" },
      port: { type: "string", default: "0" },
      host: { type: "string", default: "127.0.0.1" },
    },
  });
  const manifestPath = positionals[0];
  if (!manifestPath) {
    console.error("Usage: tsx src/cli.ts studio <cases_manifest.json> [--rules dir-or-file] [--source data.csv] [--port 0]");
    process.exitCode = 1;
    return;
  }
  const absManifest = path.resolve(manifestPath);
  const rulesDirOrPath = values.rules ? path.resolve(values.rules) : path.dirname(absManifest);
  const ws = values.source ? await createWorkspace({ sourcePath: path.resolve(values.source) }) : undefined;
  const handle = await startStudioServer({
    manifestPath: absManifest,
    rulesDirOrPath,
    sourcePath: values.source ? path.resolve(values.source) : undefined,
    runbooksDir: values.runbooks ? path.resolve(values.runbooks) : undefined,
    ws,
    host: values.host,
    port: Number(values.port) || 0,
  });
  console.log(`DataClinic Local Studio listening on ${handle.url}`);
  const shutdown = async () => {
    await handle.close();
    await ws?.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

export async function main(argv=process.argv.slice(2)): Promise<void> {
 const [cmd,...rest]=argv;
 // Read-only MCP, verify and benchmark processes must not need a writable current directory.
 if(cmd==='mcp'){await cmdMcp(rest);return;}
 if(cmd==='bench'){await cmdBench(rest);return;}
 if(cmd==='verify'){await cmdVerify(rest);return;}
 if(cmd==='verify-export'){await cmdVerifyExport(rest);return;}
 if(cmd==='studio'){await cmdStudio(rest);return;}
 if(cmd!=='execute' && cmd!=='diagnose' && cmd!=='gate') {
  console.error('Usage: tsx src/cli.ts <diagnose|gate|verify|verify-export|studio|mcp|bench|execute> ...');
  process.exitCode=1;return;
 }
 fs.mkdirSync('runs',{recursive:true});
 const engine=new DataClinicEngine({auditPath:path.resolve('runs','engine_audit.jsonl')});
 let command:unknown;
 if(cmd==='execute') {
  const raw=rest.join(' ');
  try {command=JSON.parse(raw);} catch {command=raw;}
 } else {
  try {
   const {sourcePath,args}=parseLegacyIngestArgs(cmd,rest);
   if(!sourcePath || !fs.statSync(sourcePath).isFile()) throw new Error('Expected an input file');
   if(cmd==='diagnose') {
    command={type:'scan',sourcePath,args};
   } else {
    const sourceSha256=createHash('sha256').update(fs.readFileSync(sourcePath)).digest('hex');
    command={type:'compile',sourcePath,args,caseId:'legacy-run',sourceSha256,caseVersion:caseVersion({sourceSha256})};
   }
  } catch {command=null;}
 }
 const result=await executeCliCommand(engine,command);
 if(cmd==='execute'||result.ok) console.log(JSON.stringify(result));
 else console.error(JSON.stringify(result));
 if(!result.ok) process.exitCode=1;
}
