import fs from "node:fs";
import path from "node:path";
import {
  PLACEHOLDER_EXACT_RE,
  columnKind,
  isMaskedValue,
  isPrivacySentinel,
  mergeSpans,
  valueRules,
} from "./privacy/index.js";
import { detectSensitiveColumns, redactRows, scrubInlinePii } from "./redaction.js";
import type {
  DiagnosticReport,
  IgnoreRule,
  RunMetrics,
  SchemaDrift,
  TableProfile,
  VerifiedFinding,
  Workspace,
} from "./types.js";

export function loadIgnoreRules(ignorePath?: string): IgnoreRule[] {
  const candidates = ignorePath
    ? [ignorePath]
    : [path.resolve(".dataclinicignore"), path.resolve(process.cwd(), ".dataclinicignore")];
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    const raw = fs.readFileSync(p, "utf8").trim();
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed as IgnoreRule[];
      if (parsed && typeof parsed === "object" && Array.isArray((parsed as { ignore?: unknown }).ignore)) {
        return (parsed as { ignore: IgnoreRule[] }).ignore;
      }
    } catch {
      // Fallback: newline-delimited finding IDs or comments
      return raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"))
        .map((id) => ({ id }));
    }
  }
  return [];
}

export function applyIgnoreRules(
  findings: VerifiedFinding[],
  rules: IgnoreRule[],
): { active: VerifiedFinding[]; ignoredCount: number } {
  if (rules.length === 0) return { active: findings, ignoredCount: 0 };
  const active: VerifiedFinding[] = [];
  let ignoredCount = 0;

  for (const f of findings) {
    const matched = rules.some((r) => {
      if (r.id && f.id !== r.id) return false;
      if (r.kind && f.kind !== r.kind) return false;
      if (r.titleContains && !f.title.includes(r.titleContains)) return false;
      if (r.column && !f.columns.includes(r.column)) return false;
      return Boolean(r.id || r.kind || r.titleContains || r.column);
    });
    if (matched) {
      ignoredCount += 1;
    } else {
      active.push(f);
    }
  }
  return { active, ignoredCount };
}

export async function compareWithBaseline(
  ws: Workspace,
  currentFindings: VerifiedFinding[],
  baselinePath: string,
): Promise<{
  schemaDrift: SchemaDrift;
  comparisons: NonNullable<DiagnosticReport["baselineComparisons"]>;
}> {
  const prev = JSON.parse(fs.readFileSync(baselinePath, "utf8")) as DiagnosticReport;
  const prevCols = new Map(prev.profile.columns.map((c) => [c.name, c]));
  const currCols = new Map(ws.profile.columns.map((c) => [c.name, c]));

  const addedColumns = ws.profile.columns
    .filter((c) => !prevCols.has(c.name))
    .map((c) => c.name);
  const removedColumns = prev.profile.columns
    .filter((c) => !currCols.has(c.name))
    .map((c) => c.name);
  const typeChangedColumns: SchemaDrift["typeChangedColumns"] = [];
  for (const [name, curr] of currCols.entries()) {
    const old = prevCols.get(name);
    if (old && old.inferredType !== curr.inferredType) {
      typeChangedColumns.push({
        column: name,
        before: old.inferredType,
        after: curr.inferredType,
      });
    }
  }

  const schemaDrift: SchemaDrift = {
    addedColumns,
    removedColumns,
    typeChangedColumns,
    rowCountBefore: prev.profile.rowCount,
    rowCountAfter: ws.profile.rowCount,
  };

  const comparisons: NonNullable<DiagnosticReport["baselineComparisons"]> = [];
  const currById = new Map(currentFindings.map((f) => [f.id, f]));

  for (const pf of prev.findings) {
    try {
      let currentCount = 0;
      if (pf.id === "nonai-malformed-rows") {
        currentCount = ws.profile.malformedRowCount;
      } else if (pf.selector.type === "sql") {
        const ids = await ws.queryIds(pf.selector.query);
        currentCount = ids.length;
      } else {
        const ids = pf.selector.rowIds;
        currentCount = ids.length;
      }
      const delta = currentCount - pf.affectedCount;
      const status =
        delta < 0 ? "improved" : delta > 0 ? "regressed" : "unchanged";
      comparisons.push({
        previousTitle: pf.title,
        previousKind: pf.kind,
        previousCount: pf.affectedCount,
        currentCount,
        delta,
        status,
      });
      const matchCurr = currById.get(pf.id);
      if (matchCurr) {
        matchCurr.baselineDelta = {
          previousCount: pf.affectedCount,
          currentCount: matchCurr.affectedCount,
          delta: matchCurr.affectedCount - pf.affectedCount,
          status:
            matchCurr.affectedCount === 0
              ? "resolved"
              : matchCurr.affectedCount < pf.affectedCount
                ? "improved"
                : matchCurr.affectedCount > pf.affectedCount
                  ? "regressed"
                  : "unchanged",
        };
      }
    } catch (err) {
      comparisons.push({
        previousTitle: pf.title,
        previousKind: pf.kind,
        previousCount: pf.affectedCount,
        currentCount: -1,
        delta: 0,
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { schemaDrift, comparisons };
}

const ASCII_WORD_RE = /^[A-Za-z0-9_.-]+$/;
const ASCII_WORD_CHAR_RE = /[A-Za-z0-9_]/;

function collectKnownSensitiveValues(
  report: DiagnosticReport,
  sensitiveCols: ReadonlySet<string>,
): string[] {
  const lowerSensitive = new Set([...sensitiveCols].map((c) => c.toLowerCase()));
  const values = new Set<string>();
  const addCandidate = (raw: unknown): void => {
    if (typeof raw !== "string" && typeof raw !== "number") return;
    const v = String(raw).trim();
    if (v.length < 2) return;
    if (v === "[REDACTED]" || PLACEHOLDER_EXACT_RE.test(v) || isPrivacySentinel(v) || isMaskedValue(v)) {
      return;
    }
    values.add(v);
  };

  for (const col of report.profile.columns) {
    if (!lowerSensitive.has(col.name.toLowerCase())) continue;
    for (const tv of col.topValues) addCandidate(tv.value);
    for (const pb of col.patternSketch) {
      for (const ex of pb.examples) addCandidate(ex);
    }
  }

  const scanRows = (rows?: readonly Record<string, unknown>[]): void => {
    if (!rows) return;
    for (const row of rows) {
      for (const [k, v] of Object.entries(row)) {
        if (lowerSensitive.has(k.toLowerCase()) || columnKind(k)) {
          addCandidate(v);
        }
      }
    }
  };

  scanRows(report.profile.sampleRows);
  for (const f of report.findings) {
    scanRows(f.sampleRows);
    scanRows(f.counterExampleRows);
  }

  return [...values].sort((a, b) => b.length - a.length);
}

function scrubKnownValues(text: string, knownValues: readonly string[]): string {
  if (!text || knownValues.length === 0) return text;
  let out = text;
  for (const needle of knownValues) {
    if (!out.includes(needle)) continue;
    const asciiBoundary = ASCII_WORD_RE.test(needle);
    let idx = 0;
    let next = "";
    while (idx < out.length) {
      const pos = out.indexOf(needle, idx);
      if (pos === -1) {
        next += out.slice(idx);
        break;
      }
      const before = pos > 0 ? out[pos - 1] : "";
      const after = pos + needle.length < out.length ? out[pos + needle.length] : "";
      const boundaryOk =
        !asciiBoundary ||
        ((!before || !ASCII_WORD_CHAR_RE.test(before)) &&
          (!after || !ASCII_WORD_CHAR_RE.test(after)));
      if (boundaryOk) {
        next += out.slice(idx, pos) + "[REDACTED]";
        idx = pos + needle.length;
      } else {
        next += out.slice(idx, pos + 1);
        idx = pos + 1;
      }
    }
    out = next;
  }
  return out;
}

function scrubReportText(
  text: string,
  column = "",
  knownValues: readonly string[] = [],
): string {
  if (!text) return text;
  const spans = mergeSpans(valueRules(text, column));
  let out = text;
  if (spans.length > 0) {
    for (const s of [...spans].reverse()) {
      if (s.end > out.length) continue;
      out = out.slice(0, s.start) + "[REDACTED]" + out.slice(s.end);
    }
  }
  out = scrubKnownValues(out, knownValues);
  return scrubInlinePii(out);
}

function resolveReportSensitiveColumns(profile: TableProfile): Set<string> {
  const sensitive = detectSensitiveColumns(profile);
  if (profile.primaryKey && columnKind(profile.primaryKey)) {
    sensitive.add(profile.primaryKey);
  }
  for (const col of profile.columns) {
    if (columnKind(col.name)) {
      sensitive.add(col.name);
    }
  }
  return sensitive;
}

function escapeCell(val: unknown): string {
  const s = val === null || val === undefined ? "NULL" : String(val);
  const compact = s.replace(/\r?\n/g, " ").replaceAll("|", "\\|");
  return compact.length > 72 ? `${compact.slice(0, 69)}...` : compact;
}

function renderSampleTable(
  rows: Record<string, unknown>[],
  primaryKey: string,
  focusCols: string[],
  sensitiveCols: Set<string>,
  knownValues: readonly string[] = [],
): string {
  if (rows.length === 0) return "_（无样本行）_";
  const redacted = redactRows(rows, sensitiveCols);
  const allKeys = Object.keys(redacted[0]);
  const selected: string[] = [];
  for (const k of [primaryKey, ...focusCols, ...allKeys]) {
    if (allKeys.includes(k) && !selected.includes(k)) {
      selected.push(k);
    }
    if (selected.length >= 6) break;
  }
  const header = `| ${selected.join(" | ")} |`;
  const sep = `| ${selected.map(() => "---").join(" | ")} |`;
  const body = redacted.map(
    (r) =>
      `| ${selected
        .map((k) => {
          const val = r[k];
          if (typeof val === "string" && val !== "[REDACTED]") {
            return escapeCell(scrubReportText(val, k, knownValues));
          }
          return escapeCell(val);
        })
        .join(" | ")} |`,
  );
  return [header, sep, ...body].join("\n");
}

export function renderMarkdownReport(report: DiagnosticReport): string {
  const lines: string[] = [];
  const { profile, metrics, findings } = report;
  const sensitiveCols = resolveReportSensitiveColumns(profile);
  const knownSensitiveValues = collectKnownSensitiveValues(report, sensitiveCols);
  const sevCounts = {
    high: findings.filter((f) => f.severity === "high").length,
    medium: findings.filter((f) => f.severity === "medium").length,
    low: findings.filter((f) => f.severity === "low").length,
  };
  const tierCounts = {
    deterministic: findings.filter((f) => f.tier === "deterministic").length,
    reference_backed: findings.filter((f) => f.tier === "reference_backed").length,
    hypothesis: findings.filter((f) => f.tier === "hypothesis").length,
  };

  lines.push(`# DataClinic 数据质量诊断报告`);
  lines.push("");
  lines.push(`| 项目 | 数值 / 说明 |`);
  lines.push(`| :--- | :--- |`);
  lines.push(`| 数据源 | \`${path.basename(report.sourcePath)}\` (\`${report.sourceHash.slice(0, 12)}\`) |`);
  lines.push(
    `| 规模与主键 | ${profile.rowCount.toLocaleString()} 行 × ${profile.columns.length} 列（隔离坏行 ${profile.malformedRowCount}）｜主键 \`${profile.primaryKey}\` |`,
  );
  lines.push(`| 策略与插件 | \`${report.strategyId}\` ｜ 插件 \`${report.pluginName ?? "none"}\` |`);
  if (report.taskGoal) {
    lines.push(`| 诊断目标 | ${escapeCell(scrubReportText(report.taskGoal, "", knownSensitiveValues))} |`);
  }
  lines.push(
    `| 运行成本 | 耗时 ${(metrics.wallTimeMs / 1000).toFixed(2)}s ｜ LLM ${metrics.llmCalls} 次 (${metrics.inputTokens.toLocaleString()} in / ${metrics.outputTokens.toLocaleString()} out) ｜ \$${metrics.costUsd.toFixed(4)} |`,
  );
  lines.push(
    `| 病灶汇总 | 共 ${findings.length} 项（High ${sevCounts.high} / Medium ${sevCounts.medium} / Low ${sevCounts.low}）｜ 证据档位：实锤 ${tierCounts.deterministic} / 外部库 ${tierCounts.reference_backed} / 存疑 ${tierCounts.hypothesis} |`,
  );
  if (report.ignoredCount && report.ignoredCount > 0) {
    lines.push(`| 已静默忽略 | ${report.ignoredCount} 项（命中 .dataclinicignore） |`);
  }
  lines.push("");

  if (profile.referenceTables && profile.referenceTables.length > 0) {
    const relationsByAlias = new Map(
      (profile.crossTableRelations ?? []).map((rel) => [rel.refAlias, rel]),
    );
    lines.push("## 关联参照表与跨表拓扑");
    lines.push("");
    lines.push("| 别名 | 源文件 | 行数 | 列数 | 跨表关系与连接键 |");
    lines.push("| :--- | :--- | ---: | ---: | :--- |");
    for (const ref of profile.referenceTables) {
      const rel = relationsByAlias.get(ref.alias);
      const relSummary = rel
        ? `${rel.relationKind} (列重合 ${(rel.schemaOverlapRatio * 100).toFixed(0)}%)${
            rel.joinKeys.length > 0
              ? `: ${rel.joinKeys
                  .slice(0, 3)
                  .map((k) => `${k.primaryColumn} ↔ ${k.refColumn} (${(Math.max(k.primaryCoverage, k.refCoverage) * 100).toFixed(1)}%)`)
                  .join(", ")}`
              : ""
          }`
        : "未发现强连接键";
      lines.push(
        `| \`${ref.alias}\` | ${escapeCell(ref.sourceFile)} | ${ref.rowCount.toLocaleString()} | ${ref.columnNames.length} | ${escapeCell(scrubReportText(relSummary, "", knownSensitiveValues))} |`,
      );
    }
    lines.push("");
  }

  if (report.schemaDrift) {
    const d = report.schemaDrift;
    lines.push("## 基线版本对比（--baseline）");
    lines.push("");
    lines.push(
      `- 行数变化：${d.rowCountBefore.toLocaleString()} → ${d.rowCountAfter.toLocaleString()}（${d.rowCountAfter - d.rowCountBefore >= 0 ? "+" : ""}${(d.rowCountAfter - d.rowCountBefore).toLocaleString()}）`,
    );
    lines.push(
      `- 列漂移：新增 [${d.addedColumns.join(", ") || "无"}] ｜ 移除 [${d.removedColumns.join(", ") || "无"}] ｜ 类型变化 [${d.typeChangedColumns.map((x) => `${x.column}: ${x.before}->${x.after}`).join(", ") || "无"}]`,
    );
    if (report.baselineComparisons && report.baselineComparisons.length > 0) {
      lines.push("");
      lines.push("| 原病灶 | 原命中数 | 现命中数 | Delta | 状态 |");
      lines.push("| :--- | ---: | ---: | ---: | :--- |");
      for (const c of report.baselineComparisons) {
        const deltaStr =
          c.status === "error"
            ? "ERR"
            : `${c.delta >= 0 ? "+" : ""}${c.delta.toLocaleString()}`;
        lines.push(
          `| ${escapeCell(scrubReportText(c.previousTitle, "", knownSensitiveValues))} | ${c.previousCount.toLocaleString()} | ${c.currentCount >= 0 ? c.currentCount.toLocaleString() : "N/A"} | ${deltaStr} | ${c.status} |`,
        );
      }
    }
    lines.push("");
  }

  lines.push("## 字段健康速览");
  lines.push("");
  lines.push("| 列名 | 类型 | 空值/空串 | 唯一值 | 关联病灶 |");
  lines.push("| :--- | :--- | ---: | ---: | :--- |");
  for (const col of profile.columns) {
    const emptyTotal = col.nullCount + col.emptyCount;
    const linked = findings
      .filter((f) => f.columns.includes(col.name))
      .map((f) => `\`${f.id}\``)
      .join(", ");
    lines.push(
      `| \`${col.name}\` | ${col.inferredType} | ${emptyTotal.toLocaleString()} | ${col.distinctCount.toLocaleString()} (${(col.uniqueRatio * 100).toFixed(1)}%) | ${linked || "—"} |`,
    );
  }
  lines.push("");

  lines.push("## 病灶卡片");
  lines.push("");
  if (findings.length === 0) {
    lines.push("未检出需要关注的数据质量问题。");
    return lines.join("\n");
  }

  findings.forEach((f, idx) => {
    const pct = (f.affectedRatio * 100).toFixed(2);
    const criticBadge = f.criticAction ? ` ｜ Critic: ${f.criticAction}` : "";
    lines.push(
      `### ${idx + 1}. [${f.severity.toUpperCase()} | ${f.tier} | ${f.kind}] ${scrubReportText(f.title, "", knownSensitiveValues)}`,
    );
    lines.push("");
    lines.push(
      `- **位置与实测规模**：列 \`${f.columns.join(", ") || "表级"}\` ｜ 命中 **${f.affectedCount.toLocaleString()}** 行 (${pct}%) ｜ 来源: ${(f.sourceRoles ?? []).join(", ")}${criticBadge}`,
    );
    lines.push(`- **根因与影响**：${scrubReportText(f.rootCause, "", knownSensitiveValues)}`);
    if (f.externalRef) {
      lines.push(`- **外部参考佐证**（${f.externalRef.source}）：${scrubReportText(f.externalRef.detail, "", knownSensitiveValues)}`);
    }
    if (f.criticNote) {
      lines.push(`- **证伪复核说明**：${scrubReportText(f.criticNote, "", knownSensitiveValues)}`);
    }
    lines.push(`- **建议排查方向**：${scrubReportText(f.suggestion, "", knownSensitiveValues)}`);
    if (f.selector.type === "sql") {
      lines.push(`- **可复现定位 SQL**：\`${scrubReportText(f.selector.query.replace(/\s+/g, " "), "", knownSensitiveValues)}\``);
    }
    lines.push("");
    lines.push("**典型样本：**");
    lines.push("");
    lines.push(renderSampleTable(f.sampleRows, profile.primaryKey, f.columns, sensitiveCols, knownSensitiveValues));
    if (f.counterExampleRows && f.counterExampleRows.length > 0) {
      lines.push("");
      lines.push("**边界反例样本：**");
      lines.push("");
      lines.push(renderSampleTable(f.counterExampleRows, profile.primaryKey, f.columns, sensitiveCols, knownSensitiveValues));
    }
    lines.push("");
  });

  return lines.join("\n");
}

export interface BuildReportArtifactParams {
  ws: Workspace;
  strategyId: string;
  pluginName?: string;
  taskGoal?: string;
  metrics: RunMetrics;
  findings: VerifiedFinding[];
  baselinePath?: string;
  ignorePath?: string;
}

/**
 * Pure in-memory report builder (no disk I/O) shared by `writeReportArtifacts` and deferred CLI compile writes.
 */
export async function buildReportArtifact(
  params: BuildReportArtifactParams,
): Promise<DiagnosticReport> {
  const ignoreRules = loadIgnoreRules(params.ignorePath);
  const { active, ignoredCount } = applyIgnoreRules(params.findings, ignoreRules);

  let schemaDrift: SchemaDrift | undefined;
  let baselineComparisons: DiagnosticReport["baselineComparisons"];
  if (params.baselinePath) {
    const cmp = await compareWithBaseline(params.ws, active, params.baselinePath);
    schemaDrift = cmp.schemaDrift;
    baselineComparisons = cmp.comparisons;
  }

  return {
    generatedAt: new Date().toISOString(),
    strategyId: params.strategyId,
    sourcePath: params.ws.profile.sourcePath,
    sourceHash: params.ws.profile.sourceHash,
    pluginName: params.pluginName,
    taskGoal: params.taskGoal,
    profile: params.ws.profile,
    metrics: params.metrics,
    findings: active,
    ...(schemaDrift ? { schemaDrift, baselineComparisons } : {}),
    ...(ignoredCount > 0 ? { ignoredCount } : {}),
  };
}

export async function writeReportArtifacts(
  outputDir: string,
  params: BuildReportArtifactParams,
): Promise<{ report: DiagnosticReport; jsonPath: string; mdPath: string }> {
  fs.mkdirSync(outputDir, { recursive: true });
  const report = await buildReportArtifact(params);
  const jsonPath = path.join(outputDir, "report.json");
  const mdPath = path.join(outputDir, "report.md");
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), "utf8");
  fs.writeFileSync(mdPath, renderMarkdownReport(report), "utf8");
  return { report, jsonPath, mdPath };
}
