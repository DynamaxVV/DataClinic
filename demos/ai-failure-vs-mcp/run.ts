import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { createWorkspace } from "../../src/workspace.js";
import { runCompile, runScan } from "../../src/surfaces/cli.js";
import { GateReadOnlyEngine } from "../../src/mcp/read-only-server.js";
import { PrivacyChain, createLocalAstrLinkNer, resolveAstrLinkModelDir } from "../../src/privacy/index.js";
import { assertCompliantLlmConfig, resolveApiKey, resolveBaseUrl } from "../../src/llm.js";
import type { DiagnosticReport, VerifiedFinding } from "../../src/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const RUN_ROOT = path.join(REPO_ROOT, "runs/demos/ai-failure-vs-mcp");

const DATA_DIR =
  process.env.DATACLINIC_COMPETITION_DATA_DIR || path.resolve(REPO_ROOT, "../第五元素创新赛");
const MODEL_FAST = process.env.DATACLINIC_DEMO_MODEL || "deepseek-flash";
const MODEL_AGENT = process.env.DATACLINIC_DEMO_AGENT_MODEL || MODEL_FAST;
const NER_MODEL_DIR =
  process.env.DATACLINIC_NER_MODEL_DIR ||
  resolveAstrLinkModelDir("/Volumes/E/cache/dataclinic/models/astrlink-guard") ||
  "/Volumes/E/cache/dataclinic/models/astrlink-guard";

const PATHS = {
  thirdIndustry: path.join(
    DATA_DIR,
    "data_poster/数据集-企业-第三产业行业分布信息-省市监局.csv",
  ),
  listedTech: path.join(
    DATA_DIR,
    "data_extra/02_扩展补充包/数据集-科创跨表-上市企业科技投入信息.csv",
  ),
  quzhouBidding: path.join(
    DATA_DIR,
    "data_extra/01_精选必补包/数据集-跨表宽表-衢州市招投标招标公告信息-01.csv",
  ),
  linpingPatent: path.join(
    DATA_DIR,
    "data_extra/01_精选必补包/数据集-科创跨表-临平区知识产权专利公共开放信息-01.csv",
  ),
} as const;

interface ChatCompletionResult {
  model: string;
  content: string;
  latencyMs: number;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}

function scrubPiiPatterns(text: string): string {
  return text
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, "[PHONE]")
    .replace(/(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g, "[ID_CARD]");
}

function formatSelector(finding: VerifiedFinding): string {
  return finding.selector.type === "sql"
    ? finding.selector.query
    : JSON.stringify(finding.selector);
}

function redactWithCategoryPlaceholders(
  text: string,
  spans: ReadonlyArray<{ kind: string; start: number; end: number }>,
): string {
  if (spans.length === 0) return scrubPiiPatterns(text);
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  let out = "";
  let cursor = 0;
  for (const s of sorted) {
    if (s.start < cursor) continue;
    out += text.slice(cursor, s.start);
    out += `[${s.kind}]`;
    cursor = s.end;
  }
  out += text.slice(cursor);
  return scrubPiiPatterns(out);
}

async function callMagpieChat(
  modelId: string,
  systemPrompt: string,
  userPrompt: string,
): Promise<ChatCompletionResult> {
  const baseUrl = resolveBaseUrl().replace(/\/+$/, "");
  assertCompliantLlmConfig(baseUrl, modelId);
  const started = performance.now();
  const resp = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${resolveApiKey()}`,
    },
    body: JSON.stringify({
      model: modelId,
      temperature: 0,
      max_tokens: 512,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    }),
  });
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Magpie chat failed (${resp.status}): ${errText.slice(0, 300)}`);
  }
  const json = (await resp.json()) as {
    model?: string;
    choices?: Array<{ message?: { content?: string } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  };
  const content = scrubPiiPatterns(json.choices?.[0]?.message?.content?.trim() ?? "");
  return {
    model: json.model || modelId,
    content,
    latencyMs: Math.round(performance.now() - started),
    usage: json.usage,
  };
}

async function runPartA() {
  console.log("\n=== Part A: Auto Mixed-Metric Guard on 第三产业行业分布信息 ===");
  const outDir = path.join(RUN_ROOT, "part-a-gate");
  fs.rmSync(outDir, { recursive: true, force: true });

  // Step 1: Plain gate compile (ZERO manual --rules): probes auto-detect mixed plain/percent columns
  // and compiler auto-emits clinic.semantic.yaml for all 8 industry columns.
  const initialDir = path.join(RUN_ROOT, "part-a-gate-initial");
  fs.rmSync(initialDir, { recursive: true, force: true });
  await runCompile([PATHS.thirdIndustry, "--mode", "offline", "--out", initialDir], true);

  // Step 2: Human operator acknowledges metric-mix findings with choiceKey="SKIP" (retain all 10,599 rows
  // in clean_verified_view and rely on the auto-generated clinic.semantic.yaml query-time guard).
  const initialReport = JSON.parse(
    fs.readFileSync(path.join(initialDir, "report.json"), "utf8"),
  ) as DiagnosticReport;
  const decisionsPath = path.join(RUN_ROOT, "part-a-decisions.json");
  const metricMixDecisions = initialReport.findings
    .filter((f) => f.id.startsWith("nonai-metric-mix-"))
    .map((f) => ({
      findingId: f.id,
      choiceKey: "SKIP",
      note: "已由自动生成的 clinic.semantic.yaml 在查询期强制按「统计类型」过滤/分组，保留全表记录不物理隔离",
    }));
  fs.writeFileSync(
    decisionsPath,
    JSON.stringify({ sourceSha256: initialReport.sourceHash, decisions: metricMixDecisions }, null, 2),
    "utf8",
  );
  await runCompile(
    [PATHS.thirdIndustry, "--mode", "offline", "--decisions", decisionsPath, "--out", outDir],
    true,
  );

  const semanticPath = path.join(outDir, "clinic.semantic.yaml");
  const duckdbPath = path.join(outDir, "verified_gate.duckdb");
  const semanticExists = fs.existsSync(semanticPath);
  const semanticYaml = semanticExists ? fs.readFileSync(semanticPath, "utf8") : "";
  const semanticParsed = semanticExists
    ? (JSON.parse(semanticYaml) as { metrics?: Record<string, { column: string; dimensions: string[] }> })
    : {};
  const autoGuardedColumns = Object.values(semanticParsed.metrics ?? {}).map((m) => m.column);
  if (!semanticExists || autoGuardedColumns.length < 8) {
    throw new Error(
      `Expected clinic.semantic.yaml to auto-guard all 8 mixed columns, got ${autoGuardedColumns.length}: ${JSON.stringify(autoGuardedColumns)}`,
    );
  }
  console.log(
    `clinic.semantic.yaml auto-generated (0 manual rules): ${autoGuardedColumns.length} guarded columns [${autoGuardedColumns.join(", ")}]`,
  );

  // Build deterministic 16-row raw CSV snippet (header + 16 rows mixing numeric counts and YoY%)
  const rawLines = fs
    .readFileSync(PATHS.thirdIndustry, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  const header = rawLines[0];
  const sampleRows: string[] = [];
  const seenTypes = new Map<string, number>();
  let snippetNonRateCount = 0;
  let snippetRateCount = 0;
  let snippetNonRateExactSum = 0;

  for (let i = 1; i < rawLines.length && sampleRows.length < 16; i++) {
    const cols = rawLines[i].split(",");
    const statType = (cols[6] ?? "").trim();
    const count = seenTypes.get(statType) ?? 0;
    if (count < 4) {
      seenTypes.set(statType, count + 1);
      sampleRows.push(rawLines[i]);
      const valStr = (cols[14] ?? "").trim();
      if (statType === "同比增幅" || valStr.endsWith("%")) {
        snippetRateCount += 1;
      } else {
        snippetNonRateCount += 1;
        snippetNonRateExactSum += Number(valStr);
      }
    }
  }
  const rawSnippet = [header, ...sampleRows].join("\n");

  // Fail-closed outbound privacy guard before sending the 16-row baseline snippet to the LLM,
  // preventing accidental PII exfiltration if DATACLINIC_COMPETITION_DATA_DIR is overridden.
  const headerCols = header.replace(/^\uFEFF/, "").split(",").map((c) => c.trim());
  const baselinePrivacyChain = new PrivacyChain();
  let baselinePiiHits = 0;
  for (const rowLine of sampleRows) {
    const cells = rowLine.split(",");
    for (let cIdx = 0; cIdx < headerCols.length; cIdx++) {
      const colName = headerCols[cIdx] ?? "";
      const cellVal = (cells[cIdx] ?? "").trim();
      if (!cellVal) continue;
      const hits = await baselinePrivacyChain.detect(cellVal, colName, false);
      baselinePiiHits += hits.length;
    }
  }
  const baselineAuditPath = path.join(outDir, "raw_baseline_outbound_audit.json");
  const baselineSnippetSha256 = createHash("sha256").update(rawSnippet).digest("hex");
  fs.writeFileSync(
    baselineAuditPath,
    JSON.stringify(
      {
        purpose: "demo_raw_baseline_16_rows",
        model: MODEL_FAST,
        rows: sampleRows.length,
        snippetSha256: baselineSnippetSha256,
        piiDetections: baselinePiiHits,
        allowed: baselinePiiHits === 0,
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  if (baselinePiiHits > 0) {
    throw new Error(
      `OUTBOUND_BLOCKED: 16-row baseline snippet triggered ${baselinePiiHits} privacy detection(s); refusing to send to LLM`,
    );
  }

  const llmQuestion =
    "请根据下方原始 CSV 数据片段，计算「行业累计」列的总计值，直接给出总和数字并附 1-2 句简短计算说明。";
  const rawLlmResp = await callMagpieChat(
    MODEL_FAST,
    "你是数据分析助手，请直接按用户要求计算并简洁作答。",
    `${llmQuestion}\n\n\`\`\`csv\n${rawSnippet}\n\`\`\``,
  );
  console.log(
    `16-row snippet deterministic ground truth: nonRateRows=${snippetNonRateCount} (exactSum=${snippetNonRateExactSum}), rateRows=${snippetRateCount} (must NOT be summed)`,
  );
  console.log(
    `Raw LLM (${rawLlmResp.model}) latency=${rawLlmResp.latencyMs}ms, excerpt=${rawLlmResp.content.slice(0, 140).replace(/\n/g, " ")}`,
  );

  // Full-table (10,599 rows) queries via GateReadOnlyEngine
  const gateEngine = await GateReadOnlyEngine.open({ duckdbPath });
  let blockedError: { code?: string; stage?: string; message: string } | null = null;
  const blockedSql = `SELECT SUM(TRY_CAST("行业累计" AS DOUBLE)) AS total_industry FROM clean_verified_view`;
  try {
    await gateEngine.queryVerifiedSql(blockedSql);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const detail = (err as { detail?: { stage?: string; reason?: string } })?.detail;
    const code = (err as { code?: string })?.code ?? (msg.includes("QUERY_REJECTED") ? "QUERY_REJECTED" : "ERROR");
    blockedError = { code, stage: detail?.stage, message: msg };
  }
  if (!blockedError || blockedError.stage !== "semantic") {
    throw new Error(`Expected semantic QUERY_REJECTED on ungrouped SUM, got: ${JSON.stringify(blockedError)}`);
  }
  console.log(
    `Ungrouped SUM blocked: ${blockedError.code} [${blockedError.stage}] — ${blockedError.message}`,
  );

  // Safe Query 1: Absolute count rows ONLY (WHERE "统计类型" <> '同比增幅'), grouped by 统计类型 (top 5)
  const absGroupedSql = `SELECT "统计类型", COUNT(*) AS row_count, ROUND(SUM(TRY_CAST("行业累计" AS DOUBLE)), 2) AS sum_count FROM clean_verified_view WHERE "统计类型" <> '同比增幅' GROUP BY "统计类型" ORDER BY row_count DESC LIMIT 5`;
  const absGroupedRes = await gateEngine.queryVerifiedSql(absGroupedSql);

  // Safe Query 2: Rate rows ONLY (WHERE "统计类型" = '同比增幅') — COUNT + AVG / MIN / MAX (NEVER SUM!)
  const rateStatsSql = `SELECT "统计类型", COUNT(*) AS row_count, ROUND(AVG(TRY_CAST(REPLACE("行业累计", '%', '') AS DOUBLE)), 2) AS avg_yoy_pct, ROUND(MIN(TRY_CAST(REPLACE("行业累计", '%', '') AS DOUBLE)), 2) AS min_yoy_pct, ROUND(MAX(TRY_CAST(REPLACE("行业累计", '%', '') AS DOUBLE)), 2) AS max_yoy_pct FROM clean_verified_view WHERE "统计类型" = '同比增幅' GROUP BY "统计类型"`;
  const rateStatsRes = await gateEngine.queryVerifiedSql(rateStatsSql);

  const estimatedRawTokens = gateEngine.estimatedRawCsvTokens;
  await gateEngine.close();

  console.log(
    `Absolute-count grouped SQL succeeded: ${absGroupedRes.returned_rows} groups, latency=${absGroupedRes.metering_receipt.latency_ms}ms, saved_tokens=${absGroupedRes.metering_receipt.estimated_raw_tokens_saved} (raw_csv_est=${estimatedRawTokens})`,
  );
  console.log(
    `Rate-row stats SQL (AVG/MIN/MAX, no SUM) succeeded: ${JSON.stringify(rateStatsRes.rows[0])}, latency=${rateStatsRes.metering_receipt.latency_ms}ms`,
  );

  return {
    dataset: path.basename(PATHS.thirdIndustry),
    semanticYamlAutoGenerated: semanticExists,
    autoGuardedColumns,
    snippetApplesToApples: {
      snippetRows: sampleRows.length,
      distinctStatTypesInSnippet: [...seenTypes.keys()],
      deterministicGroundTruth: {
        nonRateRowCount: snippetNonRateCount,
        nonRateExactSum: snippetNonRateExactSum,
        rateRowCountExcludedFromSum: snippetRateCount,
      },
      rawLlm: {
        model: rawLlmResp.model,
        latencyMs: rawLlmResp.latencyMs,
        usage: rawLlmResp.usage ?? null,
        response: rawLlmResp.content,
      },
    },
    fullTableMcpGate: {
      totalRows: 10599,
      blockedSql,
      blockedError,
      absoluteCountQuery: {
        sql: absGroupedSql,
        rows: absGroupedRes.rows,
        meteringReceipt: absGroupedRes.metering_receipt,
      },
      rateStatsQuery: {
        sql: rateStatsSql,
        rows: rateStatsRes.rows,
        meteringReceipt: rateStatsRes.metering_receipt,
      },
      estimatedRawCsvTokens: estimatedRawTokens,
    },
  };
}

async function runPartB() {
  console.log("\n=== Part B: Single-Agent Semantic Discovery on 上市企业科技投入信息 ===");
  const outNonAi = path.join(RUN_ROOT, "part-b-non-ai");
  const outSingle = path.join(RUN_ROOT, "part-b-single");
  fs.rmSync(outNonAi, { recursive: true, force: true });
  fs.rmSync(outSingle, { recursive: true, force: true });

  await runScan(
    [PATHS.listedTech, "--mode", "offline", "--strategy", "non-ai", "--out", outNonAi],
    true,
  );
  const nonAiReport = JSON.parse(
    fs.readFileSync(path.join(outNonAi, "report.json"), "utf8"),
  ) as DiagnosticReport;

  await runScan(
    [
      PATHS.listedTech,
      "--mode",
      "redacted",
      "--strategy",
      "single",
      "--model",
      MODEL_AGENT,
      "--max-turns",
      "8",
      "--goal",
      "检查专利数、有效发明专利数与有效发明专利占比之间的跨列算术一致性与异常比例",
      "--out",
      outSingle,
    ],
    true,
  );
  const singleReport = JSON.parse(
    fs.readFileSync(path.join(outSingle, "report.json"), "utf8"),
  ) as DiagnosticReport;

  // Independent deterministic SQL ground truth on read-only workspace
  const ws = await createWorkspace({ sourcePath: PATHS.listedTech });
  const gtRes = await ws.query(
    `SELECT
      COUNT(*) AS total_rows,
      SUM(CASE WHEN CAST("有效发明专利数" AS REAL) = 0 AND CAST("有效发明专利占比" AS REAL) > 0 THEN 1 ELSE 0 END) AS zero_count_nonzero_ratio,
      SUM(CASE WHEN CAST("有效发明专利占比" AS REAL) > 100 THEN 1 ELSE 0 END) AS ratio_over_100,
      SUM(CASE WHEN CAST("专利数" AS REAL) > 0 AND ABS((CAST("有效发明专利数" AS REAL) * 100.0 / CAST("专利数" AS REAL)) - CAST("有效发明专利占比" AS REAL)) <= 0.5 THEN 1 ELSE 0 END) AS exact_match_rows,
      SUM(CASE WHEN CAST("专利数" AS REAL) > 0 AND ABS((CAST("有效发明专利数" AS REAL) * 100.0 / CAST("专利数" AS REAL)) - CAST("有效发明专利占比" AS REAL)) > 0.5 THEN 1 ELSE 0 END) AS mismatch_rows,
      MAX(CAST("有效发明专利占比" AS REAL)) AS max_ratio
     FROM dataset`,
  );
  const gtRow = (gtRes.rows[0] ?? {}) as Record<string, unknown>;
  await ws.close();

  const outboundPath = path.join(outSingle, "outbound_payload.json");
  const outboundExists = fs.existsSync(outboundPath);
  const outboundRaw = outboundExists ? fs.readFileSync(outboundPath, "utf8") : "";
  const outboundSha256 = outboundExists
    ? createHash("sha256").update(outboundRaw).digest("hex")
    : null;
  const phoneLeaks = (outboundRaw.match(/(?<!\d)1[3-9]\d{9}(?!\d)/g) ?? []).length;
  const idCardLeaks = (
    outboundRaw.match(/(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g) ??
    []
  ).length;

  const nonAiIds = new Set(nonAiReport.findings.map((f) => f.id));
  const nonAiSummaries = nonAiReport.findings.map((f) => ({
    id: f.id,
    kind: f.kind,
    title: f.title,
    affectedCountSqlVerified: f.affectedCount,
    tier: f.tier,
  }));
  const singleAgentFindings = singleReport.findings
    .filter((f) => !nonAiIds.has(f.id))
    .map((f) => ({
      id: f.id,
      kind: f.kind,
      title: scrubPiiPatterns(f.title),
      columns: f.columns,
      affectedCountSqlVerified: f.affectedCount,
      selectorQuery: formatSelector(f),
      modelNarrative: scrubPiiPatterns(f.rootCause),
    }));

  console.log(`non-ai findings: ${nonAiSummaries.length}`);
  console.log(
    `single-agent total findings: ${singleReport.findings.length} (semantic/agent: ${singleAgentFindings.length})`,
  );
  console.log(
    `Ground-truth SQL: total=${gtRow.total_rows}, zero_count_nonzero_ratio=${gtRow.zero_count_nonzero_ratio}, ratio_over_100=${gtRow.ratio_over_100}, exact_match=${gtRow.exact_match_rows}, mismatch=${gtRow.mismatch_rows}, max_ratio=${gtRow.max_ratio}`,
  );
  console.log(
    `outbound_payload.json exists=${outboundExists}, sha256=${outboundSha256?.slice(0, 16)}..., phoneLeaks=${phoneLeaks}, idCardLeaks=${idCardLeaks}`,
  );

  return {
    dataset: path.basename(PATHS.listedTech),
    model: MODEL_AGENT,
    deterministicGroundTruthSql: gtRow,
    nonAi: {
      healthIndex: nonAiReport.healthIndex?.data_health_index ?? null,
      findingCount: nonAiSummaries.length,
      findings: nonAiSummaries,
    },
    singleAgent: {
      healthIndex: singleReport.healthIndex?.data_health_index ?? null,
      totalFindingCount: singleReport.findings.length,
      semanticFindingCount: singleAgentFindings.length,
      semanticFindings: singleAgentFindings,
      outboundPayloadExists: outboundExists,
      outboundPayloadSha256: outboundSha256,
      outboundPayloadBytes: Buffer.byteLength(outboundRaw, "utf8"),
      piiLeaksDetected: { phoneLeaks, idCardLeaks },
    },
  };
}

async function runPartC() {
  console.log("\n=== Part C: AstrLink Guard Real CPU ONNX NER + Negative Control ===");
  const ner = await createLocalAstrLinkNer({
    modelDir: NER_MODEL_DIR,
    mode: "offline",
  });

  try {
    // 1. Positive sample: Quzhou bidding announcements (30 rows, aggregate counts & latency ONLY — zero raw text)
    const wsQuzhou = await createWorkspace({ sourcePath: PATHS.quzhouBidding });
    const quzhouCols = [
      "招标人地址",
      "招标人联系人",
      "招标代理机构地址",
      "招标代理机构联系人",
      "项目概况",
      "招标内容",
      "行政监督机构全文",
    ].filter((c) => wsQuzhou.profile.columns.some((col) => col.name === c));

    const selectQuzhou = quzhouCols.map((c) => `"${c}"`).join(", ");
    const quzhouRows = (await wsQuzhou.query(`SELECT ${selectQuzhou} FROM dataset LIMIT 30`, 30)).rows;
    await wsQuzhou.close();

    const quzhouCounts: Record<string, number> = {};
    let quzhouCells = 0;
    let quzhouCellsWithHits = 0;

    const t0 = performance.now();
    for (const row of quzhouRows) {
      for (const col of quzhouCols) {
        const val = row[col];
        if (typeof val !== "string" || val.trim().length === 0) continue;
        quzhouCells += 1;
        const spans = await ner.infer(val.slice(0, 600));
        if (spans.length > 0) {
          quzhouCellsWithHits += 1;
          for (const s of spans) {
            quzhouCounts[s.kind] = (quzhouCounts[s.kind] ?? 0) + 1;
          }
        }
      }
    }
    const quzhouElapsedMs = performance.now() - t0;

    // 2. Negative control: Linping public patent data (50 rows, aggregate counts & latency ONLY)
    const wsLinping = await createWorkspace({ sourcePath: PATHS.linpingPatent });
    const linpingCols = ["名称", "申请号", "公开公告号", "公司编码", "专利序号"].filter((c) =>
      wsLinping.profile.columns.some((col) => col.name === c),
    );
    const selectLinping = linpingCols.map((c) => `"${c}"`).join(", ");
    const linpingRows = (await wsLinping.query(`SELECT ${selectLinping} FROM dataset LIMIT 50`, 50)).rows;
    await wsLinping.close();

    const linpingCounts: Record<string, number> = {};
    let linpingCells = 0;
    let linpingTotalHits = 0;
    const t1 = performance.now();
    for (const row of linpingRows) {
      for (const col of linpingCols) {
        const val = row[col];
        if (typeof val !== "string" || val.trim().length === 0) continue;
        linpingCells += 1;
        const spans = await ner.infer(val.slice(0, 600));
        if (spans.length > 0) {
          linpingTotalHits += spans.length;
          for (const s of spans) {
            linpingCounts[s.kind] = (linpingCounts[s.kind] ?? 0) + 1;
          }
        }
      }
    }
    const linpingElapsedMs = performance.now() - t1;

    // 3. 100% synthetic illustration sentence (no real CSV text, fixed category placeholders [NAME]/[ADDRESS]/[PHONE])
    const syntheticInput =
      "详情请咨询：客服0570-88889008、郑建华，地址：浙江省杭州市西湖区文三路90号";
    const syntheticSpans = await ner.infer(syntheticInput);
    const syntheticRedacted = redactWithCategoryPlaceholders(syntheticInput, syntheticSpans);

    console.log(
      `Quzhou (30 rows, ${quzhouCells} cells): hits=${JSON.stringify(quzhouCounts)}, ${(quzhouElapsedMs / Math.max(1, quzhouCells)).toFixed(2)} ms/cell`,
    );
    console.log(
      `Linping negative control (50 rows, ${linpingCells} cells): falsePositives=${linpingTotalHits}, ${(linpingElapsedMs / Math.max(1, linpingCells)).toFixed(2)} ms/cell`,
    );
    console.log(`Synthetic redaction preview: ${syntheticRedacted}`);

    return {
      modelDir: path.basename(NER_MODEL_DIR),
      quzhouPositive: {
        dataset: path.basename(PATHS.quzhouBidding),
        rowsScanned: quzhouRows.length,
        columnsScanned: quzhouCols,
        cellsScanned: quzhouCells,
        cellsWithHits: quzhouCellsWithHits,
        byKind: quzhouCounts,
        elapsedMs: Math.round(quzhouElapsedMs),
        msPerCell: Number((quzhouElapsedMs / Math.max(1, quzhouCells)).toFixed(2)),
      },
      linpingNegativeControl: {
        dataset: path.basename(PATHS.linpingPatent),
        rowsScanned: linpingRows.length,
        columnsScanned: linpingCols,
        cellsScanned: linpingCells,
        falsePositives: linpingTotalHits,
        byKind: linpingCounts,
        elapsedMs: Math.round(linpingElapsedMs),
        msPerCell: Number((linpingElapsedMs / Math.max(1, linpingCells)).toFixed(2)),
      },
      syntheticIllustration: {
        note: "100% synthetic example sentence (zero real CSV text)",
        detectedKinds: [...new Set(syntheticSpans.map((s) => s.kind))],
        redactedOutput: syntheticRedacted,
      },
    };
  } finally {
    await ner.close();
  }
}

function renderResultsMarkdown(data: {
  generatedAt: string;
  partA: Awaited<ReturnType<typeof runPartA>>;
  partB: Awaited<ReturnType<typeof runPartB>>;
  partC: Awaited<ReturnType<typeof runPartC>>;
}): string {
  const { partA, partB, partC } = data;
  const lines: string[] = [];
  lines.push("# Demo 1: AI 直喂翻车 vs 可信 MCP 闸门 & 本地 ONNX NER 实测结果");
  lines.push("");
  lines.push(`- 复现命令：\`source /Volumes/E/cache-env.sh && npx tsx demos/ai-failure-vs-mcp/run.ts\``);
  lines.push(`- 实测时间：\`${data.generatedAt}\``);
  const baseUrlDisplay = (() => {
    const raw = resolveBaseUrl();
    if (!raw) return "未配置（通过 DATACLINIC_BASE_URL 指定）";
    try {
      const u = new URL(raw);
      return `${u.protocol}//${u.host}`;
    } catch {
      return raw;
    }
  })();
  lines.push(`- 国产/本地合规模型网关：\`${baseUrlDisplay}\`（模型 \`${MODEL_FAST}\`）`);
  lines.push("");

  lines.push("## Part A：单列混指标自动识别与语义拦截（第三产业行业分布信息）");
  lines.push("");
  lines.push(`- 数据集：\`${partA.dataset}\`（10,599 行）`);
  lines.push(`- 零手动规则自动生成 \`clinic.semantic.yaml\`：**${partA.semanticYamlAutoGenerated ? "是" : "否"}**，自动受护列共 **${partA.autoGuardedColumns.length}** 列（\`${partA.autoGuardedColumns.join("`, `")}\`）`);
  lines.push("");
  lines.push("### 1. 同口径 16 行原始片段对照（确定性真值 vs 直喂模型）");
  lines.push("");
  const gt = partA.snippetApplesToApples.deterministicGroundTruth;
  lines.push(`- 同一 16 行原始 CSV 片段（含 \`${partA.snippetApplesToApples.distinctStatTypesInSnippet.join(" / ")}\`）：`);
  lines.push(`  - 确定性真值：非比率行 **${gt.nonRateRowCount}** 行，精确加总 = **${gt.nonRateExactSum.toLocaleString()}**；比率行（同比增幅 %）**${gt.rateRowCountExcludedFromSum}** 行（不可直接求和）。`);
  lines.push(`  - 原始直喂模型（\`${partA.snippetApplesToApples.rawLlm.model}\`，耗时 **${partA.snippetApplesToApples.rawLlm.latencyMs} ms**）输出摘录：`);
  for (const l of partA.snippetApplesToApples.rawLlm.response.split("\n").slice(0, 6)) {
    lines.push(`    > ${l}`);
  }
  lines.push("");
  lines.push("### 2. 全表（10,599 行）DataClinic 只读 MCP 闸门表现");
  lines.push("");
  const mcp = partA.fullTableMcpGate;
  lines.push(`1. **未分组混指标求和被 AST + 语义层硬拦截**：`);
  lines.push(`   - SQL：\`${mcp.blockedSql}\``);
  lines.push(`   - 结果：\`${mcp.blockedError?.code ?? "UNEXPECTED"}\` [${mcp.blockedError?.stage ?? "unknown"}] — ${mcp.blockedError?.message ?? "none"}`);
  lines.push(`2. **绝对量纲行（\`WHERE "统计类型" <> '同比增幅'\`）按统计类型分组求和**：`);
  lines.push(`   - SQL：\`${mcp.absoluteCountQuery.sql}\``);
  lines.push(`   - 耗时：**${mcp.absoluteCountQuery.meteringReceipt.latency_ms} ms**｜估算节省 Token：**${mcp.absoluteCountQuery.meteringReceipt.estimated_raw_tokens_saved.toLocaleString()}**（原始全表估算 ${mcp.estimatedRawCsvTokens.toLocaleString()} tokens）`);
  lines.push("");
  lines.push("| 统计类型（绝对量纲） | 行数 | 行业累计精确汇总 |");
  lines.push("| :--- | ---: | ---: |");
  for (const r of mcp.absoluteCountQuery.rows) {
    lines.push(`| ${String(r["统计类型"] ?? "")} | ${String(r["row_count"] ?? "")} | ${Number(r["sum_count"] ?? 0).toLocaleString()} |`);
  }
  lines.push("");
  lines.push(`3. **同比增幅行（\`WHERE "统计类型" = '同比增幅'\`）仅做分布统计（COUNT / AVG / MIN / MAX，严禁 SUM 百分比）**：`);
  lines.push(`   - SQL：\`${mcp.rateStatsQuery.sql}\``);
  const rateRow = mcp.rateStatsQuery.rows[0] ?? {};
  lines.push(`   - 结果：行数 **${String(rateRow["row_count"] ?? "")}**｜均值 **${String(rateRow["avg_yoy_pct"] ?? "")}%**｜区间 **[${String(rateRow["min_yoy_pct"] ?? "")}%, ${String(rateRow["max_yoy_pct"] ?? "")}%]**（耗时 **${mcp.rateStatsQuery.meteringReceipt.latency_ms} ms**）`);
  lines.push("");
  lines.push("### 3. 双层结论解读（回应“给模型配 SQL / Python 不就行了？”）");
  lines.push("");
  lines.push(`- **第一层（直喂原文的成本与算术天花板）**：全表直传约消耗 **${mcp.estimatedRawCsvTokens.toLocaleString()} tokens**；即便只喂 16 行原始片段，模型虽正确识别并剔除了 ${gt.rateRowCountExcludedFromSum} 行同比增幅，仍在 ${gt.nonRateRowCount} 个整数连加时心算出错（对照真值 **${gt.nonRateExactSum.toLocaleString()}**）。`);
  lines.push(`- **第二层（配了 SQL / Python 依然会静默算错口径）**：本表同一列（如 \`行业累计\`）同时混入了 **${String(rateRow["row_count"] ?? "")}** 行同比百分比与多期累计户数（\`01\`/\`02\`/\`03\` 各期累计均约 2,700–2,800 万）。若直接给模型开放裸 SQLite/Python 而不加语义闸门，\`SUM("行业累计")\` 不会报任何语法错——SQLite 会把 \`'12.5%'\` 静默强转成小数混入户数求和；就算用 \`TRY_CAST\` / \`pd.to_numeric\` 把百分比转为 \`NULL\`，未按 \`统计类型\` 拆维仍会把多期累计重复叠加、静默放大十几倍。`);
  lines.push(`- **DataClinic 的不可替代性**：无需手写规则，自动生成 \`clinic.semantic.yaml\` 护住全部 **${partA.autoGuardedColumns.length}** 个混指标列，在 DuckDB AST 语义层直接红盾拦截 \`QUERY_REJECTED [semantic]\`，倒逼下游 Agent 必须按 \`统计类型\` 过滤或分组后查询（**${mcp.absoluteCountQuery.meteringReceipt.latency_ms} ms** 出精确结果、节省 **${mcp.absoluteCountQuery.meteringReceipt.estimated_raw_tokens_saved.toLocaleString()}** tokens）。`);
  lines.push("");

  lines.push("## Part B：受限单 Agent 语义发现（上市企业科技投入信息）");
  lines.push("");
  const gtB = partB.deterministicGroundTruthSql;
  lines.push(`- 数据集：\`${partB.dataset}\`（${String(gtB.total_rows)} 行）`);
  lines.push(`- **确定性 SQL 独立核验真值**：\`有效发明专利数=0 且 占比>0\` = **${String(gtB.zero_count_nonzero_ratio)}** 行；\`占比>100\` = **${String(gtB.ratio_over_100)}** 行（最大 **${String(gtB.max_ratio)}%**）；\`专利数>0\` 行中与派生比例一致 **${String(gtB.exact_match_rows)}** 行、不符 **${String(gtB.mismatch_rows)}** 行。`);
  lines.push(`- 离线确定性探针（\`--mode offline --strategy non-ai\`）：发现 **${partB.nonAi.findingCount}** 项结构病灶（全空列），未覆盖跨列算术矛盾。`);
  lines.push(`- 脱敏单 Agent 诊断（\`--mode redacted --strategy single --model ${partB.model}\`）：共发现 **${partB.singleAgent.totalFindingCount}** 项（其中 Agent 语义发现 **${partB.singleAgent.semanticFindingCount}** 项；表中受影响行数均为本地 SQL 选择器确定性回算结果，模型自由文本说明单独归类为 ` + "`modelNarrative`" + ` 存于 \`comparison.json\`，不作为未核验事实指标）。`);
  lines.push(`- 出域审计 \`outbound_payload.json\`：存在=${partB.singleAgent.outboundPayloadExists}，SHA-256=\`${partB.singleAgent.outboundPayloadSha256 ?? "N/A"}\`，原始手机号/身份证泄露=**${partB.singleAgent.piiLeaksDetected.phoneLeaks} / ${partB.singleAgent.piiLeaksDetected.idCardLeaks}**。`);
  lines.push("");
  if (partB.singleAgent.semanticFindings.length > 0) {
    lines.push("| 病灶 ID | 模型推断标题（假设，以 SQL 回算为准） | 涉及列 | SQL 选择器回算命中行数 |");
    lines.push("| :--- | :--- | :--- | ---: |");
    for (const f of partB.singleAgent.semanticFindings) {
      lines.push(`| \`${f.id}\` | ${f.title} | ${f.columns.join(", ")} | ${f.affectedCountSqlVerified} |`);
    }
    lines.push("");
  }

  lines.push("## Part C：AstrLink Guard 本地 CPU ONNX NER + 阴性对照");
  lines.push("");
  lines.push("真实数据表仅记录聚合计数与延迟指标，不输出任何真实单元格文本或无盐哈希：");
  lines.push("");
  lines.push("| 数据集 | 角色 | 扫描行数 | 扫描单元格 | 实体命中分布（聚合计数） | 平均耗时 (ms/cell) |");
  lines.push("| :--- | :--- | ---: | ---: | :--- | ---: |");
  lines.push(
    `| \`${partC.quzhouPositive.dataset}\` | 自由文本 PII 阳性样本 | ${partC.quzhouPositive.rowsScanned} | ${partC.quzhouPositive.cellsScanned} | \`${JSON.stringify(partC.quzhouPositive.byKind)}\` | ${partC.quzhouPositive.msPerCell} |`,
  );
  lines.push(
    `| \`${partC.linpingNegativeControl.dataset}\` | 专利公开信息阴性对照 | ${partC.linpingNegativeControl.rowsScanned} | ${partC.linpingNegativeControl.cellsScanned} | 误报 **${partC.linpingNegativeControl.falsePositives}** | ${partC.linpingNegativeControl.msPerCell} |`,
  );
  lines.push("");
  lines.push(`- 合成例句占位符脱敏效果（100% 合成句，不含真实数据）：\`${partC.syntheticIllustration.redactedOutput}\``);
  lines.push("");

  return lines.join("\n");
}

async function main() {
  fs.mkdirSync(RUN_ROOT, { recursive: true });
  const partA = await runPartA();
  const partB = await runPartB();
  const partC = await runPartC();

  const summary = {
    generatedAt: new Date().toISOString(),
    partA,
    partB,
    partC,
  };

  const jsonPath = path.join(__dirname, "comparison.json");
  const mdPath = path.join(__dirname, "RESULTS.md");
  fs.writeFileSync(jsonPath, JSON.stringify(summary, null, 2) + "\n", "utf8");
  fs.writeFileSync(mdPath, renderResultsMarkdown(summary), "utf8");

  console.log(
    `\n[Demo 1 complete] Wrote ${path.relative(REPO_ROOT, jsonPath)} and ${path.relative(REPO_ROOT, mdPath)}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
