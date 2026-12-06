import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DuckDBInstance } from "@duckdb/node-api";
import { DataClinicEngine } from "../../src/engine.js";
import { runCompile } from "../../src/surfaces/cli.js";
import { startStudioServer } from "../../src/surfaces/studio/index.js";
import { createWorkspace } from "../../src/workspace.js";
import { createLocalAstrLinkNer, resolveAstrLinkModelDir } from "../../src/privacy/index.js";
import {
  ExportVerifyError,
  verifyExportFile,
  verifyGateSafe,
} from "../../src/verify/index.js";
import type { DiagnosticReport } from "../../src/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const RUN_ROOT = path.join(REPO_ROOT, "runs/demos/tamper-verify");

const NER_MODEL_DIR =
  process.env.DATACLINIC_NER_MODEL_DIR ||
  resolveAstrLinkModelDir("/Volumes/E/cache/dataclinic/models/astrlink-guard") ||
  "/Volumes/E/cache/dataclinic/models/astrlink-guard";

const DATA_DIR =
  process.env.DATACLINIC_COMPETITION_DATA_DIR || path.resolve(REPO_ROOT, "../第五元素创新赛");

const PATHS = {
  zhenhaiDisguisedXls: path.join(
    DATA_DIR,
    "data_poster/数据集-城市-镇海区全域旅游系统城市公厕信息.csv",
  ),
  jiangshanToilets: path.join(
    DATA_DIR,
    "data_poster/数据集-城市-江山市城市公厕信息.csv",
  ),
} as const;

async function tamperDuckDb(dbPath: string, sql: string): Promise<void> {
  const instance = await DuckDBInstance.create(dbPath);
  const conn = await instance.connect();
  try {
    await conn.run(sql);
  } finally {
    conn.closeSync();
    const maybeClose = (instance as unknown as { closeSync?: () => void }).closeSync;
    maybeClose?.call(instance);
  }
}

async function main() {
  fs.rmSync(RUN_ROOT, { recursive: true, force: true });
  fs.mkdirSync(RUN_ROOT, { recursive: true });

  // Step 1: Disguised OLE2 .xls rejected by magic-byte guard in audited envelope
  console.log("\n=== Step 1: Disguised OLE2 .xls Magic-Byte Guard (镇海区城市公厕信息) ===");
  const auditPath = path.join(RUN_ROOT, "engine_audit.jsonl");
  const engine = new DataClinicEngine({ auditPath });
  const step1Env = await engine.execute(
    {
      type: "scan",
      sourcePath: PATHS.zhenhaiDisguisedXls,
      args: ["--mode", "offline", "--strategy", "non-ai", "--out", path.join(RUN_ROOT, "step1-zhenhai")],
    },
    "human-operator",
  );
  if (step1Env.ok || step1Env.error.code !== "SCHEMA_INVALID") {
    throw new Error(`Expected SCHEMA_INVALID for disguised XLS, got: ${JSON.stringify(step1Env)}`);
  }
  console.log(
    `Disguised XLS rejected: ok=${step1Env.ok}, code=${step1Env.error.code}, audit.seq=${step1Env.audit.seq}, audit.hash=${step1Env.audit.entryHash.slice(0, 16)}...`,
  );

  // Step 2: Compile Jiangshan GB18030 table and verify intact gate with receipt
  console.log("\n=== Step 2: GB18030 Auto-Fallback Compile & 6-Check Verify (江山市城市公厕信息) ===");
  const gateDir = path.join(RUN_ROOT, "step2-jiangshan-gate");
  await runCompile([PATHS.jiangshanToilets, "--mode", "offline", "--out", gateDir], true);
  const report = JSON.parse(
    fs.readFileSync(path.join(gateDir, "report.json"), "utf8"),
  ) as DiagnosticReport;
  const duckdbPath = path.join(gateDir, "verified_gate.duckdb");
  const receiptPath = path.join(gateDir, "gate_receipt.json");

  const intactVerify = await verifyGateSafe({ duckdbPath, receiptPath });
  if (!intactVerify.ok) {
    throw new Error(`Expected intact verifyGateSafe to pass, got: ${JSON.stringify(intactVerify)}`);
  }
  const intactReport = intactVerify.report;
  console.log(
    `Intact gate verify: ok=${intactVerify.ok}, encoding=${report.profile.detectedEncoding}, checks=${intactReport.checks.length} [${intactReport.checks.join(", ")}], conservation=${intactReport.conservation.raw} = ${intactReport.conservation.clean} + ${intactReport.conservation.quarantined} + ${intactReport.conservation.deduplicated}`,
  );

  // Step 3: Tamper 1 cell & delete 1 row in copies of verified_gate.duckdb
  console.log("\n=== Step 3: Single-Cell Tamper & Single-Row Deletion Detection ===");
  const cellTamperDb = path.join(RUN_ROOT, "tampered_cell.duckdb");
  fs.copyFileSync(duckdbPath, cellTamperDb);
  await tamperDuckDb(
    cellTamperDb,
    `UPDATE raw_immutable_snapshot SET "建筑面积" = '999999' WHERE _row_id = 1`,
  );
  const cellTamperVerify = await verifyGateSafe({ duckdbPath: cellTamperDb, receiptPath });
  if (cellTamperVerify.ok) {
    throw new Error("Expected cell tamper verification to fail!");
  }
  console.log(
    `Single-cell tamper caught: ok=${cellTamperVerify.ok}, code=${cellTamperVerify.code}, message=${cellTamperVerify.message}`,
  );

  const rowDeleteDb = path.join(RUN_ROOT, "tampered_delete.duckdb");
  fs.copyFileSync(duckdbPath, rowDeleteDb);
  await tamperDuckDb(rowDeleteDb, `DELETE FROM raw_immutable_snapshot WHERE _row_id = 1`);
  const rowDeleteVerify = await verifyGateSafe({ duckdbPath: rowDeleteDb, receiptPath });
  if (rowDeleteVerify.ok) {
    throw new Error("Expected row deletion verification to fail!");
  }
  console.log(
    `Single-row delete caught: ok=${rowDeleteVerify.ok}, code=${rowDeleteVerify.code}, message=${rowDeleteVerify.message}`,
  );

  // Step 4: Export zero-external-resource replay.html from Studio (with AstrLink ONNX NER active)
  console.log("\n=== Step 4: Offline replay.html Export (AstrLink ONNX NER) & 1-Byte Tamper Detection ===");
  const ws = await createWorkspace({ sourcePath: PATHS.jiangshanToilets });
  const ner = await createLocalAstrLinkNer({ modelDir: NER_MODEL_DIR, mode: "offline" });
  const studio = await startStudioServer({
    manifestPath: path.join(gateDir, "cases_manifest.json"),
    rulesDirOrPath: gateDir,
    sourcePath: PATHS.jiangshanToilets,
    ws,
    findings: report.findings,
    healthIndex: report.healthIndex
      ? { score: report.healthIndex.data_health_index, grade: report.healthIndex.grade }
      : undefined,
    outDir: gateDir,
    privacyMode: "offline",
    nerBackend: ner,
  });

  let replayHtml = "";
  try {
    // Trigger a Studio compile so the Studio engine audit chain has a verified entry before export
    const compileResp = await fetch(`${studio.url}/api/compile`, {
      method: "POST",
      headers: {
        "X-Studio-Token": studio.sessionToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
    if (!compileResp.ok) {
      throw new Error(`Studio /api/compile failed (${compileResp.status}): ${await compileResp.text()}`);
    }
    const resp = await fetch(`${studio.url}/api/export-replay`, {
      method: "GET",
      headers: { "X-Studio-Token": studio.sessionToken },
    });
    if (!resp.ok) {
      throw new Error(`Studio /api/export-replay failed (${resp.status}): ${await resp.text()}`);
    }
    replayHtml = await resp.text();
  } finally {
    await studio.close();
    await ner.close();
    await ws.close();
  }

  const replayPath = path.join(RUN_ROOT, "replay.html");
  fs.writeFileSync(replayPath, replayHtml, "utf8");
  const hasExternalResources = /https?:\/\/|src="\/\/|href="\/\//.test(
    replayHtml.replace(/<script[^>]*id="dataclinic-replay-data"[^>]*>[\s\S]*?<\/script>/i, ""),
  );
  const intactReplay = verifyExportFile(replayPath);
  console.log(
    `Intact replay.html verified: ok=${intactReplay.ok}, bytes=${Buffer.byteLength(replayHtml, "utf8")}, zeroExternalResources=${!hasExternalResources}, entries=${intactReplay.entryCount}`,
  );

  // Tamper 1 byte inside the embedded replay JSON (flip a character in the headHash or audit chain)
  const tamperedReplayPath = path.join(RUN_ROOT, "replay_tampered.html");
  const marker = '"headHash":"';
  const idx = replayHtml.indexOf(marker);
  let tamperedHtml: string;
  if (idx !== -1) {
    const pos = idx + marker.length;
    const origChar = replayHtml[pos];
    const flipped = origChar === "a" ? "b" : "a";
    tamperedHtml = replayHtml.slice(0, pos) + flipped + replayHtml.slice(pos + 1);
  } else {
    // Fallback: flip a digit in entryHash
    const eh = '"entryHash":"';
    const eIdx = replayHtml.indexOf(eh);
    if (eIdx === -1) throw new Error("Could not locate hash anchor in replay.html for 1-byte tamper test");
    const pos = eIdx + eh.length;
    const flipped = replayHtml[pos] === "a" ? "b" : "a";
    tamperedHtml = replayHtml.slice(0, pos) + flipped + replayHtml.slice(pos + 1);
  }
  fs.writeFileSync(tamperedReplayPath, tamperedHtml, "utf8");

  let tamperedReplayResult: { ok: boolean; code: string; message: string };
  try {
    verifyExportFile(tamperedReplayPath);
    throw new Error("Expected tampered replay.html to fail verifyExportFile!");
  } catch (err) {
    if (err instanceof ExportVerifyError) {
      tamperedReplayResult = { ok: false, code: err.code, message: err.message };
    } else {
      throw err;
    }
  }
  console.log(
    `1-byte replay.html tamper caught: ok=${tamperedReplayResult.ok}, code=${tamperedReplayResult.code}, message=${tamperedReplayResult.message}`,
  );

  // Write RESULTS.md
  const lines: string[] = [
    "# Demo 3: 魔数拦截、哈希链防篡改验真与离线 `replay.html` 实测结果",
    "",
    `- 复现命令：\`source /Volumes/E/cache-env.sh && npx tsx demos/tamper-verify/run.ts\``,
    `- 实测时间：\`${new Date().toISOString()}\``,
    "",
    "## Step 1：伪装二进制 `.xls` 魔数拦截（镇海区城市公厕信息）",
    "",
    `- 输入文件：\`${path.basename(PATHS.zhenhaiDisguisedXls)}\`（实为 OLE2 二进制 \`.xls\` 改后缀）`,
    `- 引擎返回：\`ok=${step1Env.ok}\`，错误码 \`${step1Env.error.code}\``,
    `- 拒绝说明：${step1Env.error.message}`,
    `- 审计链留痕：\`audit.seq=${step1Env.audit.seq}\`，\`entryHash=${step1Env.audit.entryHash}\``,
    "",
    "## Step 2：GB18030 自动回退编译与 10 项独立只读验真（江山市城市公厕信息）",
    "",
    `- 输入文件：\`${path.basename(PATHS.jiangshanToilets)}\`（自动识别编码：\`${report.profile.detectedEncoding}\`）`,
    `- 行级守恒核验：**${intactReport.conservation.raw} = ${intactReport.conservation.clean} + ${intactReport.conservation.quarantined} + ${intactReport.conservation.deduplicated}**`,
    `- 独立验真结果（\`verifyGateSafe --receipt\`）：\`ok=${intactVerify.ok}\`，通过全部 **${intactReport.checks.length}** 项检查（\`${intactReport.checks.join(", ")}\`）`,
    `- 审计链头哈希：\`${intactReport.chain.headHash}\``,
    "",
    "## Step 3：DuckDB 单单元格篡改 & 单行删除检测",
    "",
    "| 篡改操作 | 独立验真结果 | 错误码 | 定位信息 |",
    "| :--- | :---: | :--- | :--- |",
    `| 修改 \`raw_immutable_snapshot\` 1 个单元格（\`_row_id = 1\`） | \`ok=${cellTamperVerify.ok}\` | \`${cellTamperVerify.code}\` | ${cellTamperVerify.message} |`,
    `| 删除 \`raw_immutable_snapshot\` 1 行（\`_row_id = 1\`） | \`ok=${rowDeleteVerify.ok}\` | \`${rowDeleteVerify.code}\` | ${rowDeleteVerify.message} |`,
    "",
    "## Step 4：零外链离线 `replay.html` 导出（含 AstrLink ONNX NER）与 1 字节篡改检测",
    "",
    `- 导出体积：${Buffer.byteLength(replayHtml, "utf8").toLocaleString()} bytes｜零外部资源依赖：**${!hasExternalResources}**｜审计链条目数：${intactReplay.entryCount}`,
    `- 原件验真（\`verifyExportFile\`）：\`ok=${intactReplay.ok}\``,
    `- 篡改 1 字节后验真：\`ok=${tamperedReplayResult.ok}\`，错误码 \`${tamperedReplayResult.code}\`（${tamperedReplayResult.message}）`,
    "",
  ];

  const mdPath = path.join(__dirname, "RESULTS.md");
  fs.writeFileSync(mdPath, lines.join("\n"), "utf8");
  console.log(`\n[Demo 3 complete] Wrote ${path.relative(REPO_ROOT, mdPath)}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
