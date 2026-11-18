import fs from "node:fs";
import path from "node:path";
import { mergeFindings } from "./merger.js";
import { writeReportArtifacts } from "./reporter.js";
import { createJsonlTraceWriter } from "./trace.js";
import type {
  DiagnosticPlugin,
  DiagnosticStrategy,
  RunMetrics,
  StrategyContext,
  VerifiedFinding,
  Workspace,
} from "./types.js";

export interface GoldItem {
  id: string | number;
  label: "dirty" | "clean";
  category: string;
  note?: string;
}

export interface BenchRow {
  strategyId: string;
  findingsCount: number;
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  precision: number;
  recall: number;
  f1: number;
  cleanFpr: number;
  kappa: number;
  byCategory: Record<string, { total: number; flagged: number; rate: number }>;
  metrics: RunMetrics;
  reportMdPath: string;
}

export function loadGoldSet(goldPath: string): GoldItem[] {
  const raw = fs.readFileSync(goldPath, "utf8");
  const items: GoldItem[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const obj = JSON.parse(t) as Record<string, unknown>;
    const id = (obj.id ?? obj.tid) as string | number;
    const label = obj.label as "dirty" | "clean";
    const category = String(obj.category ?? "uncategorized");
    if (id === undefined || (label !== "dirty" && label !== "clean")) {
      throw new Error(`Invalid gold.jsonl row: ${t}`);
    }
    items.push({ id, label, category, note: obj.note ? String(obj.note) : undefined });
  }
  return items;
}

export function evaluateFindingsAgainstGold(
  findings: VerifiedFinding[],
  gold: GoldItem[],
): Omit<BenchRow, "strategyId" | "metrics" | "reportMdPath"> {
  const flagged = new Set<string>();
  for (const f of findings) {
    for (const id of f.matchedIds) {
      flagged.add(String(id));
    }
  }

  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  const catStats = new Map<string, { total: number; flagged: number }>();

  for (const g of gold) {
    const hit = flagged.has(String(g.id));
    if (g.label === "dirty") {
      if (hit) tp += 1;
      else fn += 1;
    } else {
      if (hit) fp += 1;
      else tn += 1;
    }
    const cs = catStats.get(g.category) ?? { total: 0, flagged: 0 };
    cs.total += 1;
    if (hit) cs.flagged += 1;
    catStats.set(g.category, cs);
  }

  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const cleanFpr = fp + tn > 0 ? fp / (fp + tn) : 0;

  const n = gold.length;
  const po = n > 0 ? (tp + tn) / n : 0;
  const pe =
    n > 0
      ? ((tp + fp) * (tp + fn) + (tn + fn) * (tn + fp)) / (n * n)
      : 0;
  const kappa = 1 - pe > 1e-9 ? (po - pe) / (1 - pe) : 0;

  const byCategory: Record<string, { total: number; flagged: number; rate: number }> = {};
  for (const [k, v] of catStats.entries()) {
    byCategory[k] = {
      total: v.total,
      flagged: v.flagged,
      rate: v.total > 0 ? Number((v.flagged / v.total).toFixed(4)) : 0,
    };
  }

  return {
    findingsCount: findings.length,
    tp,
    fp,
    fn,
    tn,
    precision: Number(precision.toFixed(4)),
    recall: Number(recall.toFixed(4)),
    f1: Number(f1.toFixed(4)),
    cleanFpr: Number(cleanFpr.toFixed(4)),
    kappa: Number(kappa.toFixed(4)),
    byCategory,
  };
}

export function renderBenchMarkdown(
  sourcePath: string,
  goldPath: string,
  goldCount: number,
  rows: BenchRow[],
): string {
  const lines: string[] = [];
  lines.push("# DataClinic 多策略横向对比报告");
  lines.push("");
  lines.push(`- 数据集：\`${sourcePath}\``);
  lines.push(`- 黄金评测集：\`${goldPath}\`（共 ${goldCount} 条人工核验样本）`);
  lines.push("");
  lines.push("## 总体指标对比");
  lines.push("");
  lines.push(
    "| 策略 | 病灶数 | TP/FP/FN/TN | Precision | Recall | F1 | 干净样本误报率 | Cohen's κ | 驳回 | 耗时 | Token (in/out) |",
  );
  lines.push("| :--- | ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const r of rows) {
    lines.push(
      `| \`${r.strategyId}\` | ${r.findingsCount} | ${r.tp}/${r.fp}/${r.fn}/${r.tn} | ${(r.precision * 100).toFixed(1)}% | ${(r.recall * 100).toFixed(1)}% | ${(r.f1 * 100).toFixed(1)}% | ${(r.cleanFpr * 100).toFixed(1)}% | ${r.kappa.toFixed(3)} | ${r.metrics.rejectedSubmissions ?? 0} | ${(r.metrics.wallTimeMs / 1000).toFixed(1)}s | ${r.metrics.inputTokens.toLocaleString()}/${r.metrics.outputTokens.toLocaleString()} |`,
    );
  }
  lines.push("");

  const categories = [...new Set(rows.flatMap((r) => Object.keys(r.byCategory)))];
  if (categories.length > 0) {
    lines.push("## 分场景命中率（dirty 越高越好 / clean 与 anthology 越低越好）");
    lines.push("");
    lines.push(`| 策略 | ${categories.join(" | ")} |`);
    lines.push(`| :--- | ${categories.map(() => "---:").join(" | ")} |`);
    for (const r of rows) {
      const cells = categories.map((cat) => {
        const c = r.byCategory[cat];
        if (!c) return "—";
        return `${c.flagged}/${c.total} (${(c.rate * 100).toFixed(0)}%)`;
      });
      lines.push(`| \`${r.strategyId}\` | ${cells.join(" | ")} |`);
    }
    lines.push("");
  }

  lines.push("## 各策略完整报告路径");
  lines.push("");
  for (const r of rows) {
    lines.push(`- \`${r.strategyId}\`: [${path.basename(path.dirname(r.reportMdPath))}/report.md](${r.reportMdPath})`);
  }
  lines.push("");
  return lines.join("\n");
}

export async function runBenchmark(params: {
  ws: Workspace;
  plugin?: DiagnosticPlugin;
  pluginTools: StrategyContext["pluginTools"];
  promptHint?: string;
  taskGoal?: string;
  strategies: DiagnosticStrategy[];
  goldPath: string;
  outDir: string;
  maxTurns: number;
  resume?: boolean;
}): Promise<{ rows: BenchRow[]; mdPath: string; jsonPath: string }> {
  const gold = loadGoldSet(params.goldPath);
  fs.mkdirSync(params.outDir, { recursive: true });
  const rows: BenchRow[] = [];

  for (const strat of params.strategies) {
    const safeName = strat.id.replaceAll(/[^A-Za-z0-9._-]+/g, "_");
    const subDir = path.join(params.outDir, safeName);
    const existingJson = path.join(subDir, "report.json");
    const existingMd = path.join(subDir, "report.md");

    if (params.resume && fs.existsSync(existingJson)) {
      const saved = JSON.parse(fs.readFileSync(existingJson, "utf8")) as {
        strategyId?: string;
        findings?: VerifiedFinding[];
        metrics?: RunMetrics;
      };
      if (Array.isArray(saved.findings) && saved.metrics) {
        const evalRes = evaluateFindingsAgainstGold(saved.findings, gold);
        rows.push({
          strategyId: saved.strategyId ?? strat.id,
          ...evalRes,
          metrics: saved.metrics,
          reportMdPath: existingMd,
        });
        continue;
      }
    }

    const trace = createJsonlTraceWriter(path.join(subDir, "trace.jsonl"));
    let rejectedCount = 0;

    try {
      const baseTools = params.ws.createBaseTools(() => {}, {
        onReject: () => {
          rejectedCount += 1;
        },
      });
      const ctx: StrategyContext = {
        ws: params.ws,
        tools: [...baseTools, ...params.pluginTools],
        pluginTools: params.pluginTools,
        taskGoal: params.taskGoal,
        promptHint: params.promptHint,
        budget: { maxTurnsPerAgent: params.maxTurns },
        trace,
        onRejectedSubmission: () => {
          rejectedCount += 1;
        },
      };

      const res = await strat.run(ctx);
      const merged = mergeFindings(res.findings);
      const metrics: RunMetrics = {
        ...res.metrics,
        ...(rejectedCount > 0 ? { rejectedSubmissions: rejectedCount } : {}),
      };

      const { mdPath } = await writeReportArtifacts(subDir, {
        ws: params.ws,
        strategyId: strat.id,
        pluginName: params.plugin?.name,
        taskGoal: params.taskGoal,
        metrics,
        findings: merged,
      });

      const evalRes = evaluateFindingsAgainstGold(merged, gold);
      rows.push({
        strategyId: strat.id,
        ...evalRes,
        metrics,
        reportMdPath: mdPath,
      });
    } finally {
      await trace.close();
    }
  }

  const md = renderBenchMarkdown(
    params.ws.profile.sourcePath,
    params.goldPath,
    gold.length,
    rows,
  );
  const mdPath = path.join(params.outDir, "bench-report.md");
  const jsonPath = path.join(params.outDir, "bench-report.json");
  fs.writeFileSync(mdPath, md, "utf8");
  fs.writeFileSync(jsonPath, JSON.stringify({ goldCount: gold.length, rows }, null, 2), "utf8");
  return { rows, mdPath, jsonPath };
}
