import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { createWorkspace } from "../../src/workspace.js";
import { runCompile, runScan } from "../../src/surfaces/cli.js";
import { startStudioServer } from "../../src/surfaces/studio/index.js";
import { verifyGateSafe } from "../../src/verify/index.js";
import type { DiagnosticReport } from "../../src/types.js";
import type { ClinicRule } from "../../src/contracts/rule.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const RUN_ROOT = path.join(REPO_ROOT, "runs/demos/rule-flywheel");

const DATA_DIR =
  process.env.DATACLINIC_COMPETITION_DATA_DIR || path.resolve(REPO_ROOT, "../第五元素创新赛");
const MODEL_DISTILL = process.env.DATACLINIC_DEMO_MODEL || "auto/deepseek-v4.1-flash";

const PATHS = {
  coopEdu: path.join(
    DATA_DIR,
    "data_poster/数据集-民生-浙江省中外合作办学项目信息表.csv",
  ),
  bidding01: path.join(
    DATA_DIR,
    "data_poster/数据集-招投标-公共资源交易工程招投标合同信息-01.csv",
  ),
  bidding02: path.join(
    DATA_DIR,
    "data_poster/数据集-招投标-公共资源交易工程招投标合同信息-02.csv",
  ),
} as const;

async function studioApi<T = Record<string, unknown>>(
  baseUrl: string,
  token: string,
  method: "GET" | "POST",
  route: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; json: T }> {
  const resp = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      "X-Studio-Token": token,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = (await resp.json()) as T;
  return { status: resp.status, json };
}

function auditOutboundPayload(filePath: string) {
  const exists = fs.existsSync(filePath);
  const raw = exists ? fs.readFileSync(filePath, "utf8") : "";
  const sha256 = exists ? createHash("sha256").update(raw).digest("hex") : null;
  let parsed: Record<string, unknown> | null = null;
  if (exists) {
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
  }
  const phoneLeaks = (raw.match(/(?<!\d)1[3-9]\d{9}(?!\d)/g) ?? []).length;
  const idCardLeaks = (
    raw.match(
      /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g,
    ) ?? []
  ).length;
  const containsFullRowSamples = /"sampleRows"\s*:\s*\[\s*\{/.test(raw);
  const purpose = typeof parsed?.purpose === "string" ? parsed.purpose : null;
  const modelId = typeof parsed?.model === "string" ? parsed.model : null;
  const zeroRawRowsAsserted = parsed?.zero_raw_rows_asserted === true;
  const redactedColumns = Array.isArray(parsed?.redacted_columns)
    ? (parsed.redacted_columns as string[])
    : [];
  const distillSource: "llm" | "offline-template" =
    exists && purpose === "rule_distill" && Boolean(modelId) ? "llm" : "offline-template";

  return {
    exists,
    distillSource,
    purpose,
    modelId,
    bytes: Buffer.byteLength(raw, "utf8"),
    sha256,
    zeroRawRowsAsserted,
    redactedColumnsCount: redactedColumns.length,
    payloadContentsNote:
      "Redacted column metadata & non-PII top values with PII columns masked; zero full business rows",
    phoneLeaks,
    idCardLeaks,
    containsFullRowSamples,
  };
}

async function runStudioGovernedFlywheel(params: {
  sourcePath: string;
  outDir: string;
  preferredFindingIds: readonly string[];
  buildRationale: (columnName: string) => string;
  recompileAndVerify: boolean;
}) {
  const { sourcePath, outDir, preferredFindingIds, buildRationale, recompileAndVerify } = params;
  fs.rmSync(outDir, { recursive: true, force: true });

  // 1. Real initial gate compile (--no-auto-approve so cases stay pending for Studio governance)
  await runCompile([sourcePath, "--mode", "offline", "--no-auto-approve", "--out", outDir], true);
  const initialReport = JSON.parse(
    fs.readFileSync(path.join(outDir, "report.json"), "utf8"),
  ) as DiagnosticReport;
  const initialFindingCount = initialReport.findings.length;

  const targetFinding = preferredFindingIds
    .map((id) => initialReport.findings.find((f) => f.id === id))
    .find((f) => f !== undefined);
  if (!targetFinding) {
    throw new Error(
      `Expected target finding [${preferredFindingIds.join(", ")}] not found in ${path.basename(sourcePath)}; refusing to silently fall back to an unrelated column`,
    );
  }
  const targetColumn = targetFinding.columns[0] ?? "";
  const rationale = buildRationale(targetColumn);

  console.log(
    `Initial findings: ${initialFindingCount}; target=${targetFinding.id} (col=${targetColumn}, affected=${targetFinding.affectedCount})`,
  );

  // 2. Start Local Studio with real workspace & live Magpie domestic LLM (redacted mode)
  const ws = await createWorkspace({ sourcePath });
  const handle = await startStudioServer({
    manifestPath: path.join(outDir, "cases_manifest.json"),
    rulesDirOrPath: outDir,
    sourcePath,
    ws,
    findings: initialReport.findings,
    healthIndex: initialReport.healthIndex
      ? { score: initialReport.healthIndex.data_health_index, grade: initialReport.healthIndex.grade }
      : undefined,
    outDir,
    privacyMode: "offline",
    distillMode: "redacted",
    modelId: MODEL_DISTILL,
  });

  try {
    const stateRes = await studioApi<{
      ok: boolean;
      cases: Array<{
        caseId: string;
        findingId?: string;
        sourceSha256: string;
        caseVersion: string;
        status: string;
      }>;
    }>(handle.url, handle.sessionToken, "GET", "/api/state");
    const targetCase = stateRes.json.cases.find((c) => c.findingId === targetFinding.id);
    if (!targetCase) {
      throw new Error(`Case for finding ${targetFinding.id} not found in Studio state`);
    }

    // 3. Reject real case via /api/cases/:id/decide (records entry into golden_regression.jsonl)
    const decideRes = await studioApi<{
      ok: boolean;
      data?: { caseVersion: string; status: string };
      error?: { code: string; message: string };
    }>(
      handle.url,
      handle.sessionToken,
      "POST",
      `/api/cases/${encodeURIComponent(targetCase.caseId)}/decide`,
      {
        sourceSha256: targetCase.sourceSha256,
        caseVersion: targetCase.caseVersion,
        to: "REJECTED",
        reason: rationale,
      },
    );
    if (!decideRes.json.ok || !decideRes.json.data) {
      throw new Error(`Studio decide REJECTED failed: ${JSON.stringify(decideRes.json)}`);
    }

    // 4. Distill closed ClinicRule draft via live Magpie LLM (/api/rules/distill)
    const tDistill = performance.now();
    const distillRes = await studioApi<{
      ok: boolean;
      data?: {
        ruleId: string;
        rule: ClinicRule;
        caseStatus: string;
        caseVersion: string;
      };
      error?: { code: string; message: string };
    }>(handle.url, handle.sessionToken, "POST", "/api/rules/distill", {
      caseId: targetCase.caseId,
      sourceSha256: targetCase.sourceSha256,
      caseVersion: decideRes.json.data.caseVersion,
      reason: rationale,
      rejectFirst: false,
      autoBacktest: false,
    });
    const distillMs = Math.round(performance.now() - tDistill);
    if (!distillRes.json.ok || !distillRes.json.data) {
      throw new Error(`Studio distill failed: ${JSON.stringify(distillRes.json)}`);
    }
    const { ruleId, caseVersion: vAfterDistill } = distillRes.json.data;

    // Inspect real outbound payload written by Studio distill path
    const outboundAudit = auditOutboundPayload(path.join(outDir, "distill_outbound_payload.json"));
    if (outboundAudit.distillSource !== "llm") {
      throw new Error(`Expected live LLM distill audit, got: ${JSON.stringify(outboundAudit)}`);
    }
    if (outboundAudit.phoneLeaks > 0 || outboundAudit.idCardLeaks > 0 || outboundAudit.containsFullRowSamples) {
      throw new Error(`Outbound payload audit failed: ${JSON.stringify(outboundAudit)}`);
    }

    // 5. Explicit backtest via /api/rules/:ruleId/backtest against real snapshot + real golden_regression.jsonl
    const backtestRes = await studioApi<{
      ok: boolean;
      data?: {
        summary: { passed: number; failed: number; contradictions: number };
        rule: ClinicRule;
      };
      error?: { code: string; message: string };
    }>(
      handle.url,
      handle.sessionToken,
      "POST",
      `/api/rules/${encodeURIComponent(ruleId)}/backtest`,
      {},
    );
    if (!backtestRes.json.ok || !backtestRes.json.data) {
      throw new Error(`Studio backtest failed: ${JSON.stringify(backtestRes.json)}`);
    }
    const backtestSummary = backtestRes.json.data.summary;
    if (backtestSummary.passed < 1 || backtestSummary.contradictions !== 0) {
      throw new Error(
        `Expected real golden_regression.jsonl backtest with passed>=1 and contradictions===0, got: ${JSON.stringify(backtestSummary)}`,
      );
    }
    console.log(
      `Live LLM (${outboundAudit.modelId}) distilled ${ruleId} (${backtestRes.json.data.rule.type}) in ${distillMs}ms; backtest=${JSON.stringify(backtestSummary)}; outbound sha256=${outboundAudit.sha256?.slice(0, 16)}...`,
    );

    // 6. Commit backtested -> canary
    const canaryRes = await studioApi<{
      ok: boolean;
      data?: { ruleId: string; stage: string; caseVersion: string };
      error?: { code: string; message: string };
    }>(
      handle.url,
      handle.sessionToken,
      "POST",
      `/api/rules/${encodeURIComponent(ruleId)}/commit`,
      {
        caseId: targetCase.caseId,
        sourceSha256: targetCase.sourceSha256,
        caseVersion: vAfterDistill,
        stage: "canary",
      },
    );
    if (!canaryRes.json.ok || !canaryRes.json.data) {
      throw new Error(`Commit to canary failed: ${JSON.stringify(canaryRes.json)}`);
    }

    // 7. Issue one-time enforce_rule capability & commit canary -> enforced
    const capRes = await studioApi<{ ok: boolean; data?: { capabilityToken: string } }>(
      handle.url,
      handle.sessionToken,
      "POST",
      "/api/capabilities/issue",
      {
        purpose: "enforce_rule",
        caseId: targetCase.caseId,
        sourceSha256: targetCase.sourceSha256,
        caseVersion: canaryRes.json.data.caseVersion,
        ruleId,
        stage: "enforced",
      },
    );
    if (!capRes.json.ok || !capRes.json.data?.capabilityToken) {
      throw new Error(`Capability issue failed: ${JSON.stringify(capRes.json)}`);
    }

    const enforceRes = await studioApi<{
      ok: boolean;
      data?: { ruleId: string; stage: string; rule: ClinicRule };
      error?: { code: string; message: string };
    }>(
      handle.url,
      handle.sessionToken,
      "POST",
      `/api/rules/${encodeURIComponent(ruleId)}/commit`,
      {
        caseId: targetCase.caseId,
        sourceSha256: targetCase.sourceSha256,
        caseVersion: canaryRes.json.data.caseVersion,
        stage: "enforced",
        capabilityToken: capRes.json.data.capabilityToken,
      },
    );
    if (!enforceRes.json.ok || !enforceRes.json.data) {
      throw new Error(`Commit to enforced failed: ${JSON.stringify(enforceRes.json)}`);
    }
    console.log(`Rule ${ruleId} committed to stage=${enforceRes.json.data.stage}`);

    // 8. Optional Studio re-compile + verifyGateSafe --receipt
    let verifyOk = false;
    let verifyChecksPassed: string[] = [];
    let conservation: { raw: number; clean: number; quarantined: number; deduplicated: number } | null = null;
    if (recompileAndVerify) {
      const compileRes = await studioApi<{ ok: boolean; error?: { code: string; message: string } }>(
        handle.url,
        handle.sessionToken,
        "POST",
        "/api/compile",
        {},
      );
      if (!compileRes.json.ok) {
        throw new Error(`Studio re-compile failed: ${JSON.stringify(compileRes.json)}`);
      }
      const verifyRes = await verifyGateSafe({
        duckdbPath: path.join(outDir, "verified_gate.duckdb"),
        receiptPath: path.join(outDir, "gate_receipt.json"),
      });
      if (!verifyRes.ok) {
        throw new Error(`verifyGateSafe failed after recompile: ${JSON.stringify(verifyRes)}`);
      }
      verifyOk = verifyRes.ok;
      verifyChecksPassed = verifyRes.report.checks;
      conservation = verifyRes.report.conservation;
    }

    return {
      dataset: path.basename(sourcePath),
      caseId: targetCase.caseId,
      targetFindingId: targetFinding.id,
      targetColumn,
      targetAffectedBefore: targetFinding.affectedCount,
      rationale,
      distillMs,
      distillSource: outboundAudit.distillSource,
      model: outboundAudit.modelId ?? MODEL_DISTILL,
      rule: enforceRes.json.data.rule,
      backtestSummary,
      outboundAudit,
      findingsBefore: initialFindingCount,
      verifyOk,
      verifyChecksPassed,
      conservation,
      rulesFilePath: path.join(outDir, "clinic.rules.json"),
      regressionFilePath: path.join(outDir, "golden_regression.jsonl"),
    };
  } finally {
    await handle.close();
    await ws.close();
  }
}

async function runTrack1() {
  console.log("\n=== Track 1: Live LLM Distill + Studio Backtest & Recompile (中外合作办学项目信息表) ===");
  const outDir = path.join(RUN_ROOT, "track1-coop");
  const result = await runStudioGovernedFlywheel({
    sourcePath: PATHS.coopEdu,
    outDir,
    preferredFindingIds: ["nonai-sentinel-外方英文名称", "nonai-sentinel-外方颁发证书"],
    buildRationale: (col) =>
      `「无」在「${col}」列表示该项目没有单独对应的外方信息，是合法业务值而非缺失值，请保留原值不要转为空`,
    recompileAndVerify: true,
  });

  // Confirm offline rescan with enforced clinic.rules.json suppresses target finding
  const rescanDir = path.join(RUN_ROOT, "track1-coop-rescan");
  fs.rmSync(rescanDir, { recursive: true, force: true });
  await runScan(
    [
      PATHS.coopEdu,
      "--mode",
      "offline",
      "--strategy",
      "non-ai",
      "--rules",
      result.rulesFilePath,
      "--out",
      rescanDir,
    ],
    true,
  );
  const rescanReport = JSON.parse(
    fs.readFileSync(path.join(rescanDir, "report.json"), "utf8"),
  ) as DiagnosticReport;
  const stillHasTarget = rescanReport.findings.some((f) => f.id === result.targetFindingId);
  console.log(
    `Track 1 verify ok=${result.verifyOk}; offline rescan findings: ${result.findingsBefore} -> ${rescanReport.findings.length} (target suppressed=${!stillHasTarget})`,
  );

  return {
    ...result,
    findingsAfter: rescanReport.findings.length,
    targetSuppressed: !stillHasTarget,
  };
}

async function runTrack2() {
  console.log("\n=== Track 2: Governed Studio Flywheel on Shard 01 -> Offline Re-Diagnosis on Shard 02 ===");
  const shard01Dir = path.join(RUN_ROOT, "track2-shard01-gate");
  const shard02BeforeDir = path.join(RUN_ROOT, "track2-shard02-before");
  const shard02AfterDir = path.join(RUN_ROOT, "track2-shard02-after");
  fs.rmSync(shard02BeforeDir, { recursive: true, force: true });
  fs.rmSync(shard02AfterDir, { recursive: true, force: true });

  // 1. Run real governed Studio flywheel on shard 01 (real cases, real golden_regression.jsonl, capability token)
  const shard01 = await runStudioGovernedFlywheel({
    sourcePath: PATHS.bidding01,
    outDir: shard01Dir,
    preferredFindingIds: ["nonai-sentinel-质量要求"],
    buildRationale: (col) =>
      `「无」在招投标合同表的「${col}」列中表示合同未额外约定特殊质量条款，是合法业务取值而非缺失占位符，请保留原值不要转为空`,
    recompileAndVerify: false,
  });

  // 2. Run shard 02 offline BEFORE rules vs AFTER rules (0 network / 0 LLM tokens)
  const tBefore = performance.now();
  await runScan(
    [PATHS.bidding02, "--mode", "offline", "--strategy", "non-ai", "--out", shard02BeforeDir],
    true,
  );
  const shard02BeforeMs = Math.round(performance.now() - tBefore);
  const shard02Before = JSON.parse(
    fs.readFileSync(path.join(shard02BeforeDir, "report.json"), "utf8"),
  ) as DiagnosticReport;

  const tAfter = performance.now();
  await runScan(
    [
      PATHS.bidding02,
      "--mode",
      "offline",
      "--strategy",
      "non-ai",
      "--rules",
      shard01.rulesFilePath,
      "--out",
      shard02AfterDir,
    ],
    true,
  );
  const shard02AfterMs = Math.round(performance.now() - tAfter);
  const shard02After = JSON.parse(
    fs.readFileSync(path.join(shard02AfterDir, "report.json"), "utf8"),
  ) as DiagnosticReport;

  const beforeIds = shard02Before.findings.map((f) => f.id);
  const afterIds = shard02After.findings.map((f) => f.id);
  const eliminatedIds = beforeIds.filter((id) => !afterIds.includes(id));
  const shard02BeforeTargetAffected =
    shard02Before.findings.find((f) => f.id === shard01.targetFindingId)?.affectedCount ?? 0;
  const shard02AfterTargetAffected =
    shard02After.findings.find((f) => f.id === shard01.targetFindingId)?.affectedCount ?? 0;
  if (shard02AfterTargetAffected !== 0 || !eliminatedIds.includes(shard01.targetFindingId)) {
    throw new Error(
      `Expected shard 02 offline rescan to eliminate ${shard01.targetFindingId}, but remaining affectedCount=${shard02AfterTargetAffected}`,
    );
  }

  console.log(
    `Shard 02 offline re-diagnosis: findings ${beforeIds.length} -> ${afterIds.length}, targetAffected=${shard02BeforeTargetAffected} -> ${shard02AfterTargetAffected}, eliminated=${JSON.stringify(eliminatedIds)}, wallTime=${shard02AfterMs}ms (0 LLM tokens)`,
  );

  return {
    shard01: shard01.dataset,
    shard02: path.basename(PATHS.bidding02),
    caseId: shard01.caseId,
    targetColumn: shard01.targetColumn,
    targetFindingId: shard01.targetFindingId,
    model: shard01.model,
    rationale: shard01.rationale,
    distillMs: shard01.distillMs,
    distillSource: shard01.distillSource,
    enforcedRule: shard01.rule,
    backtestSummary: shard01.backtestSummary,
    outboundAudit: shard01.outboundAudit,
    shard02Before: {
      rowCount: shard02Before.profile.rowCount,
      findingCount: shard02Before.findings.length,
      findingIds: beforeIds,
      targetAffected: shard02BeforeTargetAffected,
      wallTimeMs: shard02BeforeMs,
    },
    shard02After: {
      rowCount: shard02After.profile.rowCount,
      findingCount: shard02After.findings.length,
      findingIds: afterIds,
      targetAffected: shard02AfterTargetAffected,
      eliminatedFindingIds: eliminatedIds,
      appliedRuleIds: [shard01.rule.id],
      llmTokensUsed: 0,
      wallTimeMs: shard02AfterMs,
    },
    rulesFilePath: shard01.rulesFilePath,
  };
}

function renderResultsMarkdown(data: {
  generatedAt: string;
  track1: Awaited<ReturnType<typeof runTrack1>>;
  track2: Awaited<ReturnType<typeof runTrack2>>;
}): string {
  const { track1, track2 } = data;
  const lines: string[] = [];
  lines.push("# Demo 2: 规则飞轮（实调国产 LLM 提炼 + 离线跨分片复诊）实测结果");
  lines.push("");
  lines.push(`- 复现命令：\`source /Volumes/E/cache-env.sh && npx tsx demos/rule-flywheel/run.ts\``);
  lines.push(`- 实测时间：\`${data.generatedAt}\``);
  lines.push(`- 提炼模型：\`${track1.model}\`（经 Magpie 本地网关，\`redacted\` 模式下仅传输脱敏列画像与人工中文业务理由，PII 列已屏蔽、零完整业务行）`);
  lines.push("");

  lines.push("## Track 1：Local Studio 驳回提炼 → 真快照回测 → 能力令牌生效 → 重编译验真");
  lines.push("");
  lines.push(`- 数据集：\`${track1.dataset}\`（175 行）`);
  lines.push(`- 目标案卷与病灶：\`${track1.caseId}\` / \`${track1.targetFindingId}\`（列 \`${track1.targetColumn}\`，初始命中 **${track1.targetAffectedBefore}** 行）`);
  lines.push(`- 人工中文驳回理由（无任何英文规则名或字段提示）：${track1.rationale}`);
  lines.push(`- 实时提炼结果：\`source=${track1.distillSource}\`，耗时 **${track1.distillMs} ms**，生成封闭规则 \`${track1.rule.id}\`（类型 \`${track1.rule.type}\`）`);
  lines.push(`- 真快照 + \`golden_regression.jsonl\` 回测：\`passed=${track1.backtestSummary.passed}, failed=${track1.backtestSummary.failed}, contradictions=${track1.backtestSummary.contradictions}\``);
  lines.push(`- 生命周期流转：\`draft -> backtested -> canary -> enforced\`（经一次性 \`enforce_rule\` 能力令牌签发核销）`);
  lines.push(`- Studio 重编译 + 独立验真（\`verifyGateSafe --receipt\`）：\`ok=${track1.verifyOk}\`，通过全部 **${track1.verifyChecksPassed.length}** 项检查`);
  lines.push(`- 生效前后病灶对比：**${track1.findingsBefore} → ${track1.findingsAfter}**（目标伪空值误报已消除：**${track1.targetSuppressed}**）`);
  lines.push(`- 出域审计 \`distill_outbound_payload.json\`：SHA-256=\`${track1.outboundAudit.sha256}\`，大小 ${track1.outboundAudit.bytes} bytes，\`zeroRawRowsAsserted=${track1.outboundAudit.zeroRawRowsAsserted}\`，手机号/身份证泄露=**${track1.outboundAudit.phoneLeaks}/${track1.outboundAudit.idCardLeaks}**（注：出域载荷仅含脱敏列元数据、非 PII 高频值与人工理由，不含完整业务行）`);
  lines.push("");

  lines.push("## Track 2：分片 01 真实 Studio 治理提炼 → 拔网线离线复诊分片 02（零 LLM Token）");
  lines.push("");
  lines.push(`- 训练分片：\`${track2.shard01}\`（50,000 行）｜真实案卷：\`${track2.caseId}\``);
  lines.push(`- 复诊分片：\`${track2.shard02}\`（${track2.shard02Before.rowCount.toLocaleString()} 行）`);
  lines.push(`- 人工中文驳回理由（无任何英文规则名或字段提示）：${track2.rationale}`);
  lines.push(`- 分片 01 Studio 实时提炼与治理：\`source=${track2.distillSource}\`，耗时 **${track2.distillMs} ms**，规则 \`${track2.enforcedRule.id}\`（\`${track2.enforcedRule.type}\`），真快照 + \`golden_regression.jsonl\` 回测 \`passed=${track2.backtestSummary.passed}, failed=${track2.backtestSummary.failed}, contradictions=${track2.backtestSummary.contradictions}\`，经一次性 \`enforce_rule\` 能力令牌晋升至 \`enforced\``);
  lines.push("");
  lines.push("| 指标项 | 分片 02（无规则离线扫描） | 分片 02（加载分片 01 规则离线复诊） |");
  lines.push("| :--- | ---: | ---: |");
  lines.push(`| 模式 / 网络调用 / LLM Token | \`offline\` / 0 / 0 | \`offline\` / 0 / **0** |`);
  lines.push(`| 病灶总数 | ${track2.shard02Before.findingCount} | **${track2.shard02After.findingCount}** |`);
  const afterTargetText =
    track2.shard02After.targetAffected === 0
      ? `**0**（已消除：\`${track2.shard02After.eliminatedFindingIds.join(", ")}\`）`
      : `**${track2.shard02After.targetAffected.toLocaleString()}**（未消除）`;
  lines.push(`| 「${track2.targetColumn}」伪空值误报行数 | ${track2.shard02Before.targetAffected.toLocaleString()} | ${afterTargetText} |`);
  lines.push(`| 离线扫描耗时 | ${track2.shard02Before.wallTimeMs} ms | **${track2.shard02After.wallTimeMs} ms** |`);
  lines.push("");

  return lines.join("\n");
}

async function main() {
  fs.mkdirSync(RUN_ROOT, { recursive: true });
  const track1 = await runTrack1();
  const track2 = await runTrack2();

  const sampleRulesRaw = fs.readFileSync(track2.rulesFilePath, "utf8");
  const sampleRulesPath = path.join(__dirname, "clinic.rules.sample.json");
  fs.writeFileSync(sampleRulesPath, sampleRulesRaw, "utf8");

  const outboundSummaryPath = path.join(__dirname, "outbound_audit.summary.json");
  fs.writeFileSync(
    outboundSummaryPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        track1: {
          dataset: track1.dataset,
          caseId: track1.caseId,
          targetColumn: track1.targetColumn,
          model: track1.model,
          distillSource: track1.distillSource,
          ruleId: track1.rule.id,
          ruleType: track1.rule.type,
          backtestSummary: track1.backtestSummary,
          outboundAudit: track1.outboundAudit,
        },
        track2: {
          shard01: track2.shard01,
          shard02: track2.shard02,
          caseId: track2.caseId,
          model: track2.model,
          distillSource: track2.distillSource,
          ruleId: track2.enforcedRule.id,
          ruleType: track2.enforcedRule.type,
          backtestSummary: track2.backtestSummary,
          outboundAudit: track2.outboundAudit,
          shard02EliminatedFindings: track2.shard02After.eliminatedFindingIds,
          shard02LlmTokensUsed: 0,
        },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );

  const mdPath = path.join(__dirname, "RESULTS.md");
  fs.writeFileSync(
    mdPath,
    renderResultsMarkdown({
      generatedAt: new Date().toISOString(),
      track1,
      track2,
    }),
    "utf8",
  );

  console.log(
    `\n[Demo 2 complete] Wrote ${path.relative(REPO_ROOT, mdPath)}, ${path.relative(REPO_ROOT, sampleRulesPath)}, and ${path.relative(REPO_ROOT, outboundSummaryPath)}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
