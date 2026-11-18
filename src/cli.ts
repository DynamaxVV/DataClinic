import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { runBenchmark } from "./bench.js";
import { mergeFindings } from "./merger.js";
import { writeReportArtifacts } from "./reporter.js";
import { createMaLensesStrategy } from "./strategies/ma-lenses.js";
import { createNonAiStrategy } from "./strategies/non-ai.js";
import { createSingleAgentStrategy } from "./strategies/single-agent.js";
import { withCritic } from "./strategies/with-critic.js";
import { createJsonlTraceWriter } from "./trace.js";
import type { DiagnosticPlugin, DiagnosticStrategy, StrategyContext } from "./types.js";
import { createWorkspace } from "./workspace.js";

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

async function resolveStrategy(
  spec: string,
  opts: {
    plugin?: DiagnosticPlugin;
    model: string;
    criticModel: string;
  },
): Promise<DiagnosticStrategy> {
  if (spec === "non-ai") {
    return createNonAiStrategy(opts.plugin);
  }
  if (spec === "single") {
    return createSingleAgentStrategy(opts.model, opts.plugin);
  }
  if (spec === "lenses") {
    return createMaLensesStrategy(opts.model, opts.plugin);
  }
  if (spec === "single+critic") {
    return withCritic(
      createSingleAgentStrategy(opts.model, opts.plugin),
      opts.criticModel,
    );
  }
  if (spec === "lenses+critic") {
    return withCritic(
      createMaLensesStrategy(opts.model, opts.plugin),
      opts.criticModel,
    );
  }
  throw new Error(
    `Unknown strategy '${spec}'. Available: non-ai, single, lenses, single+critic, lenses+critic`,
  );
}

async function cmdDiagnose(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      plugin: { type: "string" },
      strategy: { type: "string", default: "non-ai" },
      model: { type: "string", default: "opencode-go/deepseek-v4.1-flash" },
      "critic-model": { type: "string", default: "antigravity/gemini-3.8-flash" },
      goal: { type: "string" },
      pk: { type: "string" },
      out: { type: "string" },
      baseline: { type: "string" },
      ignore: { type: "string" },
      "max-turns": { type: "string", default: "10" },
      "cache-dir": { type: "string" },
      resume: { type: "boolean", default: false },
    },
  });

  const filePath = positionals[0];
  if (!filePath) {
    throw new Error(
      "Usage: diagnose <csv-or-jsonl-path> [--plugin yamibo] [--strategy non-ai|...] [--goal '...'] [--out dir]",
    );
  }
  if (!fs.existsSync(filePath)) {
    throw new Error(`Dataset not found: ${filePath}`);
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
      criticModel: values["critic-model"],
    });

    const findingsAcc = [] as ReturnType<typeof mergeFindings>;
    const baseTools = ws.createBaseTools((verified) => {
      findingsAcc.push(verified);
    });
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

    console.log(
      `Done [${report.strategyId}]: ${report.findings.length} findings -> ${mdPath} & ${jsonPath}`,
    );
  } finally {
    await trace.close();
    await ws.close();
  }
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
        default: "non-ai,single:deepseek,single:gemini,single+critic,lenses+critic",
      },
      model: { type: "string", default: "opencode-go/deepseek-v4.1-flash" },
      "critic-model": { type: "string", default: "antigravity/gemini-3.8-flash" },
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
      if (spec === "single:gemini") {
        return createSingleAgentStrategy("antigravity/gemini-3.8-flash", plugin, "single:gemini");
      }
      if (spec === "lenses") return createMaLensesStrategy(values.model, plugin);
      if (spec === "single+critic" || spec === "single:deepseek+critic:gemini") {
        return withCritic(
          createSingleAgentStrategy("opencode-go/deepseek-v4.1-flash", plugin, "single:deepseek"),
          values["critic-model"],
        );
      }
      if (spec === "lenses+critic" || spec === "lenses:deepseek+critic:gemini") {
        return withCritic(
          createMaLensesStrategy("opencode-go/deepseek-v4.1-flash", plugin),
          values["critic-model"],
        );
      }
      if (spec.startsWith("single:")) {
        return createSingleAgentStrategy(spec.slice("single:".length), plugin, spec);
      }
      if (spec.startsWith("lenses:")) {
        return createMaLensesStrategy(spec.slice("lenses:".length), plugin);
      }
      throw new Error(`Unknown bench strategy spec: ${spec}`);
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

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "diagnose") {
    await cmdDiagnose(rest);
    return;
  }
  if (cmd === "bench") {
    await cmdBench(rest);
    return;
  }
  console.error("Usage: tsx src/cli.ts <diagnose|bench> ...");
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
});
