import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { after, describe, it } from "node:test";
import { DuckDBInstance } from "@duckdb/node-api";
import { AuditChainBuilder, verifyAuditChain, type AuditChain } from "../src/audit/index.js";
import { buildGateCaseFiles } from "../src/state-machine.js";
import { compileVerifiedDuckDbGate } from "../src/gate/duckdb-compiler.js";
import { computeDataHealthIndex } from "../src/health-index.js";
import { runDeterministicProbes } from "../src/inspect/index.js";
import { createWorkspace } from "../src/workspace.js";
import { verifyGate, verifyGateSafe, type VerifyGateReport } from "../src/verify/verifier.js";
import { verifyExportFile, verifyExportJsonText } from "../src/verify/verify-export.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "dc-gate-verify-"));

after(() => {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

const CHAIN_BROKEN = (err: unknown) => (err as { code?: string }).code === "CHAIN_BROKEN";

function writeSyntheticCsv(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    [
      "id,设施名称,联系电话,开始时间,结束时间,备注",
      "1,示例设施一号,13800138000,2026-06-10,2026-06-01,暂无信息",
      "2,示例设施二号,13900139000,2026-05-01,2026-05-10,正常开放",
      "3,示例设施三号,13700137000,2026-07-01,2026-07-15,正常开放",
    ].join("\n"),
    "utf8",
  );
}

interface CompiledFixture {
  duckdbPath: string;
  receiptPath: string;
  report: VerifyGateReport;
  receipt: Record<string, unknown>;
  metaJson: Record<string, unknown>;
}

let fixturePromise: Promise<CompiledFixture> | undefined;

async function compiledFixture(): Promise<CompiledFixture> {
  fixturePromise ??= (async () => {
    const sourcePath = path.join(TEST_ROOT, "source", "tamper-source.csv");
    writeSyntheticCsv(sourcePath);
    const ws = await createWorkspace({
      sourcePath,
      cacheDir: path.join(TEST_ROOT, "cache"),
    });
    try {
      const probes = await runDeterministicProbes(ws);
      const cases = buildGateCaseFiles(ws.profile, probes.findings);
      assert.ok(
        cases.some((c) => c.status === "quarantined"),
        "synthetic time inversion must quarantine one row",
      );
      const compiled = await compileVerifiedDuckDbGate({
        sqlitePath: ws.sqlitePath,
        profile: ws.profile,
        healthIndex: computeDataHealthIndex(ws.profile, probes.findings),
        cases,
        privacyMode: "offline",
        duckdbPath: path.join(TEST_ROOT, "gate", "verified_gate.duckdb"),
      });
      const report = await verifyGate({
        duckdbPath: compiled.duckdbPath,
        receiptPath: compiled.receiptPath,
      });
      const metaJson = JSON.parse(
        (
          await (async () => {
            const instance = await DuckDBInstance.create(compiled.duckdbPath, {
              access_mode: "READ_ONLY",
            });
            const conn = await instance.connect();
            try {
              const reader = await conn.runAndReadAll(
                "SELECT meta_json FROM _gate_metadata LIMIT 1;",
              );
              return String(
                (reader.getRowObjectsJson()[0] as { meta_json?: unknown }).meta_json ?? "{}",
              );
            } finally {
              conn.closeSync();
              (instance as unknown as { closeSync?: () => void }).closeSync?.();
            }
          })()
        ) as string,
      ) as Record<string, unknown>;
      return {
        duckdbPath: compiled.duckdbPath,
        receiptPath: compiled.receiptPath,
        report,
        receipt: JSON.parse(fs.readFileSync(compiled.receiptPath, "utf8")) as Record<string, unknown>,
        metaJson,
      };
    } finally {
      await ws.close();
    }
  })();
  return fixturePromise;
}

async function tamperAuditLog(duckdbPath: string): Promise<void> {
  const instance = await DuckDBInstance.create(duckdbPath);
  const conn = await instance.connect();
  try {
    await conn.run(
      "UPDATE audit_lineage_log SET detail_json = detail_json || ' tampered' WHERE seq = 2;",
    );
    await conn.run("CHECKPOINT;");
  } finally {
    conn.closeSync();
    (instance as unknown as { closeSync?: () => void }).closeSync?.();
  }
}

async function mutateDuckDb(
  duckdbPath: string,
  mutate: (conn: Awaited<ReturnType<DuckDBInstance["connect"]>>) => Promise<void>,
): Promise<void> {
  const instance = await DuckDBInstance.create(duckdbPath);
  const conn = await instance.connect();
  try {
    await mutate(conn);
    await conn.run("CHECKPOINT;");
  } finally {
    conn.closeSync();
    (instance as unknown as { closeSync?: () => void }).closeSync?.();
  }
}

function copyFixtureDb(fixture: CompiledFixture, name: string): string {
  const target = path.join(TEST_ROOT, "tamper", name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(fixture.duckdbPath, target);
  return target;
}

const VERIFY_ERROR = (code: string) => (err: unknown) => (err as { code?: string }).code === code;

function auditChainFixture(): AuditChain {
  const builder = new AuditChainBuilder();
  builder.append({
    timestamp: "2026-12-04T00:00:00.000Z",
    principal: "human-operator",
    command: "scan",
    requestHash: "a".repeat(64),
    ok: true,
  });
  builder.append({
    timestamp: "2026-12-04T00:00:01.000Z",
    principal: "agent-scanner",
    command: "compile",
    requestHash: "b".repeat(64),
    ok: false,
    errorCode: "SCHEMA_INVALID",
  });
  return builder.toJSON();
}

describe("independent verification and offline export (S6)", () => {
  it("keeps src/verify physically isolated from src/gate and DuckDB export checking", () => {
    const verifyDir = path.join(REPO_ROOT, "src/verify");
    for (const file of fs.readdirSync(verifyDir).filter((f) => f.endsWith(".ts"))) {
      const source = fs.readFileSync(path.join(verifyDir, file), "utf8");
      assert.doesNotMatch(source, /from\s+["'][^"']*gate\//, `${file} must not import src/gate`);
      assert.doesNotMatch(
        source,
        /import\s*\(\s*["'][^"']*gate\//,
        `${file} must not dynamically import src/gate`,
      );
    }
    const exportSource = fs.readFileSync(path.join(verifyDir, "verify-export.ts"), "utf8");
    assert.doesNotMatch(exportSource, /@duckdb/, "verify-export must have zero DuckDB dependency");
  });

  it("compiles a hash-chained gate, writes a receipt, and passes independent verification", async () => {
    const fixture = await compiledFixture();
    assert.ok(fs.existsSync(fixture.receiptPath));
    assert.match(String(fixture.receipt.chain_head_hash), /^[a-f0-9]{64}$/);
    assert.match(String(fixture.receipt.rules_sha256), /^[a-f0-9]{64}$/);
    assert.equal(fixture.receipt.source_sha256, fixture.metaJson.source_sha256);
    assert.equal(fixture.receipt.chain_head_hash, fixture.metaJson.chain_head_hash);
    assert.deepEqual(fixture.receipt.row_conservation, {
      raw: 3,
      clean: 2,
      quarantined: 1,
      deduplicated: 0,
      balanced: true,
    });

    assert.equal(fixture.report.ok, true);
    assert.equal(fixture.report.chain.valid, true);
    assert.ok(fixture.report.chain.entryCount >= 3);
    assert.equal(fixture.report.conservation.raw, 3);
    assert.equal(fixture.report.conservation.clean, 2);
    assert.equal(fixture.report.conservation.quarantined, 1);
    assert.equal(fixture.report.conservation.deduplicated, 0);
    assert.ok(fixture.report.strippedSensitiveColumns.includes("联系电话"));
    assert.ok(fixture.report.checks.includes("audit_lineage_log hash chain"));
    assert.ok(fixture.report.receipt?.checked);

    const instance = await DuckDBInstance.create(fixture.duckdbPath, {
      access_mode: "READ_ONLY",
    });
    const conn = await instance.connect();
    try {
      const reader = await conn.runAndReadAll(
        "SELECT seq, prev_hash, entry_hash FROM audit_lineage_log ORDER BY seq ASC;",
      );
      const rows = reader.getRowObjectsJson() as {
        seq?: unknown;
        prev_hash?: unknown;
        entry_hash?: unknown;
      }[];
      assert.equal(String(rows[0].prev_hash), "GENESIS");
      assert.equal(String(rows.at(-1)?.entry_hash), fixture.metaJson.chain_head_hash);
      rows.forEach((row, index) => {
        assert.equal(Number(row.seq), index + 1);
        if (index > 0) assert.equal(String(row.prev_hash), String(rows[index - 1].entry_hash));
      });
    } finally {
      conn.closeSync();
      (instance as unknown as { closeSync?: () => void }).closeSync?.();
    }
  });

  it("detects tampering in audit_lineage_log and gate_receipt.json", async () => {
    const fixture = await compiledFixture();

    const tamperedDb = path.join(TEST_ROOT, "tamper", "audit-tampered.duckdb");
    fs.mkdirSync(path.dirname(tamperedDb), { recursive: true });
    fs.copyFileSync(fixture.duckdbPath, tamperedDb);
    await tamperAuditLog(tamperedDb);
    await assert.rejects(
      () => verifyGate({ duckdbPath: tamperedDb }),
      CHAIN_BROKEN,
      "mutating a lineage row must break the recomputed chain",
    );

    const tamperedReceipt = path.join(TEST_ROOT, "tamper", "gate_receipt.tampered.json");
    const receipt = JSON.parse(JSON.stringify(fixture.receipt)) as Record<string, unknown>;
    receipt.chain_head_hash = "0".repeat(64);
    receipt.rules_sha256 = "1".repeat(64);
    fs.writeFileSync(tamperedReceipt, JSON.stringify(receipt, null, 2));
    await assert.rejects(
      () => verifyGate({ duckdbPath: fixture.duckdbPath, receiptPath: tamperedReceipt }),
      CHAIN_BROKEN,
      "receipt anchors must be compared against the DuckDB file",
    );
  });

  it("detects row deletion and stage-table deletion as CONSERVATION_VIOLATED", async () => {
    const fixture = await compiledFixture();

    const rawDeleted = copyFixtureDb(fixture, "raw-deleted.duckdb");
    await mutateDuckDb(rawDeleted, async (conn) => {
      await conn.run("DELETE FROM raw_immutable_snapshot WHERE _row_id = 1;");
    });
    await assert.rejects(
      () => verifyGate({ duckdbPath: rawDeleted }),
      VERIFY_ERROR("CONSERVATION_VIOLATED"),
    );

    const stageDeleted = copyFixtureDb(fixture, "stage-deleted.duckdb");
    await mutateDuckDb(stageDeleted, async (conn) => {
      await conn.run("DELETE FROM _repaired_stage_table WHERE _row_id = 2;");
    });
    await assert.rejects(
      () => verifyGate({ duckdbPath: stageDeleted }),
      VERIFY_ERROR("CONSERVATION_VIOLATED"),
    );
  });

  it("detects view redefinition exposing PII, metadata edits, cell edits, and audit truncation/reorder", async () => {
    const fixture = await compiledFixture();

    const viewLeak = copyFixtureDb(fixture, "view-leak.duckdb");
    await mutateDuckDb(viewLeak, async (conn) => {
      await conn.run("DROP VIEW clean_verified_view;");
      await conn.run("CREATE VIEW clean_verified_view AS SELECT * FROM _repaired_stage_table;");
      await conn.run(
        "UPDATE _gate_metadata SET meta_json = replace(meta_json, '\"raw_row_count\":3', '\"raw_row_count\":999');",
      );
    });
    await assert.rejects(() => verifyGate({ duckdbPath: viewLeak }), CHAIN_BROKEN);

    const cellEdit = copyFixtureDb(fixture, "cell-edit.duckdb");
    await mutateDuckDb(cellEdit, async (conn) => {
      await conn.run(
        "UPDATE raw_immutable_snapshot SET \"设施名称\" = 'tampered' WHERE id = '2';",
      );
    });
    await assert.rejects(() => verifyGate({ duckdbPath: cellEdit }), CHAIN_BROKEN);

    const tailTruncated = copyFixtureDb(fixture, "tail-truncated.duckdb");
    await mutateDuckDb(tailTruncated, async (conn) => {
      await conn.run("DELETE FROM audit_lineage_log WHERE stage = 'COMPILE_VIEW';");
    });
    await assert.rejects(() => verifyGate({ duckdbPath: tailTruncated }), CHAIN_BROKEN);

    const reordered = copyFixtureDb(fixture, "reordered.duckdb");
    await mutateDuckDb(reordered, async (conn) => {
      await conn.run("UPDATE audit_lineage_log SET seq = 99 WHERE seq_id = 2;");
    });
    await assert.rejects(() => verifyGate({ duckdbPath: reordered }), CHAIN_BROKEN);
  });

  it("rejects empty audit chains and forged replay.html blocks", () => {
    assert.throws(
      () =>
        verifyAuditChain({
          schema: "dataclinic.audit-chain/v1",
          entries: [],
        }),
      CHAIN_BROKEN,
    );
    assert.throws(
      () =>
        verifyExportJsonText(
          JSON.stringify({ schema: "dataclinic.audit-chain/v1", entries: [] }),
        ),
      CHAIN_BROKEN,
    );

    const chain = auditChainFixture();
    const replay = {
      schema: "dataclinic.replay/v1" as const,
      cases: [],
      auditChain: chain,
      conservation: { raw: 1, clean: 1, quarantined: 0, deduplicated: 0 },
      excludedColumns: [],
      meteringSummary: {},
    };
    const valid = JSON.stringify(replay);
    const filePath = path.join(TEST_ROOT, "export", "forged-replay.html");
    fs.mkdirSync(path.dirname(filePath), { recursive: true });

    const commentDecoy = `<!-- <script id="dataclinic-replay-data" type="application/json">${valid}</script> -->` +
      `<script id="dataclinic-replay-data" type="application/json">${valid}</script>`;
    fs.writeFileSync(filePath, commentDecoy);
    assert.throws(() => verifyExportFile(filePath), CHAIN_BROKEN);

    const duplicateBlocks = `<script id="dataclinic-replay-data" type="application/json">${valid}</script>` +
      `<script type="application/json" id="dataclinic-replay-data">${valid}</script>`;
    fs.writeFileSync(filePath, duplicateBlocks);
    assert.throws(() => verifyExportFile(filePath), CHAIN_BROKEN);

    const dataIdDecoy = `<script data-id="dataclinic-replay-data" type="application/json">${valid}</script>`;
    fs.writeFileSync(filePath, dataIdDecoy);
    assert.throws(() => verifyExportFile(filePath), CHAIN_BROKEN);

    const missingType = `<script id="dataclinic-replay-data">${valid}</script>`;
    fs.writeFileSync(filePath, missingType);
    assert.throws(() => verifyExportFile(filePath), CHAIN_BROKEN);
  });

  it("verifyGateSafe never throws on corrupt or missing-table DuckDB files", async () => {
    const corruptPath = path.join(TEST_ROOT, "tamper", "corrupt.duckdb");
    fs.mkdirSync(path.dirname(corruptPath), { recursive: true });
    const instance = await DuckDBInstance.create(corruptPath);
    const conn = await instance.connect();
    try {
      await conn.run("CREATE TABLE unrelated(x INTEGER);");
    } finally {
      conn.closeSync();
      (instance as unknown as { closeSync?: () => void }).closeSync?.();
    }
    const safe = await verifyGateSafe({ duckdbPath: corruptPath });
    assert.equal(safe.ok, false);
    assert.equal(safe.code, "CHAIN_BROKEN");

    const missing = await verifyGateSafe({
      duckdbPath: path.join(TEST_ROOT, "tamper", "does-not-exist.duckdb"),
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "CHAIN_BROKEN");
  });

  it("detects tampering in an exported dataclinic.audit-chain/v1 JSON file", () => {
    const chain = auditChainFixture();
    const filePath = path.join(TEST_ROOT, "export", "audit-chain.json");
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(chain, null, 2));
    const verified = verifyExportFile(filePath);
    assert.equal(verified.kind, "audit-chain");
    assert.equal(verified.entryCount, 2);

    const tampered = JSON.parse(JSON.stringify(chain)) as AuditChain;
    tampered.entries[1].command = "tampered";
    fs.writeFileSync(filePath, JSON.stringify(tampered, null, 2));
    assert.throws(() => verifyExportFile(filePath), CHAIN_BROKEN);
  });

  it("detects tampering inside a replay.html embedded data block", () => {
    const chain = auditChainFixture();
    const replay = {
      schema: "dataclinic.replay/v1" as const,
      cases: [],
      auditChain: chain,
      conservation: { raw: 1, clean: 1, quarantined: 0, deduplicated: 0 },
      excludedColumns: ["联系电话"],
      meteringSummary: { totalRowsReturned: 0 },
    };
    const filePath = path.join(TEST_ROOT, "export", "replay.html");
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const render = (payload: unknown) =>
      `<!doctype html><html><body><script id="dataclinic-replay-data" type="application/json">${JSON.stringify(payload)}</script></body></html>`;
    fs.writeFileSync(filePath, render(replay));
    assert.equal(verifyExportFile(filePath).kind, "replay");

    const tampered = JSON.parse(JSON.stringify(replay)) as typeof replay;
    tampered.auditChain.entries[0].ok = false;
    fs.writeFileSync(filePath, render(tampered));
    assert.throws(() => verifyExportFile(filePath), CHAIN_BROKEN);
  });

  it("verifies clean_verified_view when excluded/dropped column names contain ASCII parentheses or commas", async () => {
    const dir = path.join(TEST_ROOT, "paren-comma-cols");
    fs.mkdirSync(dir, { recursive: true });
    const csvPath = path.join(dir, "special_headers.csv");
    fs.writeFileSync(
      csvPath,
      [
        '主键id,项目名称,"实施主体(中文)","空列A,B",联系电话',
        '1,示范项目一,,,13800138000',
        '2,示范项目二,,,13900139000',
      ].join("\n"),
      "utf8",
    );
    const ws = await createWorkspace({
      sourcePath: csvPath,
      cacheDir: path.join(dir, "cache"),
    });
    try {
      const probes = await runDeterministicProbes(ws);
      const health = computeDataHealthIndex(ws.profile, probes.findings);
      const cases = buildGateCaseFiles(ws.profile, probes.findings, {
        autoApproveDeterministic: true,
        autoQuarantineConflicts: true,
      });
      const duckdbPath = path.join(dir, "verified_gate.duckdb");
      const compiled = await compileVerifiedDuckDbGate({
        sqlitePath: ws.sqlitePath,
        profile: ws.profile,
        healthIndex: health,
        cases,
        privacyMode: "offline",
        duckdbPath,
        findings: probes.findings,
        policyOverlays: probes.policyOverlays,
      });
      const verified = await verifyGateSafe({ duckdbPath, receiptPath: compiled.receiptPath });
      assert.equal(verified.ok, true, verified.ok ? "" : `${verified.code}: ${verified.message}`);
    } finally {
      await ws.close();
    }
  });

  it("detects extra tables/views, quarantine_summary_view tamper, metadata tamper, row overlap, and case-insensitive PII re-exposure", async () => {
    const fixture = await compiledFixture();

    const copyAndMutate = async (name: string, fn: (conn: Awaited<ReturnType<DuckDBInstance["connect"]>>) => Promise<void>) => {
      const copyPath = path.join(TEST_ROOT, "tamper-hardening", `${name}.duckdb`);
      fs.mkdirSync(path.dirname(copyPath), { recursive: true });
      fs.copyFileSync(fixture.duckdbPath, copyPath);
      const inst = await DuckDBInstance.create(copyPath);
      const conn = await inst.connect();
      try {
        await fn(conn);
      } finally {
        conn.closeSync();
        inst.closeSync();
      }
      return copyPath;
    };

    // 1. Unexpected extra table in main schema
    const extraTableDb = await copyAndMutate("extra-table", async (conn) => {
      await conn.run("CREATE TABLE shadow_leak(secret VARCHAR); INSERT INTO shadow_leak VALUES ('pwn');");
    });
    await assert.rejects(() => verifyGate({ duckdbPath: extraTableDb }), CHAIN_BROKEN);

    // 2. Replacing quarantine_summary_view with a BASE TABLE
    const qTableDb = await copyAndMutate("q-as-table", async (conn) => {
      await conn.run("DROP VIEW quarantine_summary_view;");
      await conn.run("CREATE TABLE quarantine_summary_view AS SELECT _row_id, primary_key_value, finding_id, conflict_kind, quarantine_reason, quarantined_at FROM quarantine_conflicts;");
    });
    await assert.rejects(() => verifyGate({ duckdbPath: qTableDb }), CHAIN_BROKEN);

    // 3. Tampering anchored DataGateMeta fields (data_health_index / estimated_raw_csv_tokens)
    const metaTamperDb = await copyAndMutate("meta-health-tamper", async (conn) => {
      const meta = structuredClone(fixture.metaJson);
      meta.data_health_index = 100;
      meta.health_grade = "A";
      await conn.run("UPDATE _gate_metadata SET meta_json = $1", [JSON.stringify(meta)]);
    });
    await assert.rejects(() => verifyGate({ duckdbPath: metaTamperDb }), CHAIN_BROKEN);

    const tokenTamperDb = await copyAndMutate("meta-token-tamper", async (conn) => {
      await conn.run("UPDATE _gate_metadata SET estimated_raw_csv_tokens = 999999");
    });
    await assert.rejects(() => verifyGate({ duckdbPath: tokenTamperDb }), CHAIN_BROKEN);

    // 4. Case-insensitive PII column re-exposure in clean_verified_view
    const caseCsv = path.join(TEST_ROOT, "source", "case-pii.csv");
    fs.writeFileSync(caseCsv, "id,phone,name\n1,13800138000,Alpha\n2,13900139000,Beta\n", "utf8");
    const ws = await createWorkspace({ sourcePath: caseCsv, cacheDir: path.join(TEST_ROOT, "cache-case-pii") });
    try {
      const probes = await runDeterministicProbes(ws);
      const cases = buildGateCaseFiles(ws.profile, probes.findings);
      const caseDb = path.join(TEST_ROOT, "tamper-hardening", "case-pii.duckdb");
      await compileVerifiedDuckDbGate({
        sqlitePath: ws.sqlitePath,
        profile: ws.profile,
        healthIndex: computeDataHealthIndex(ws.profile, probes.findings),
        cases,
        privacyMode: "offline",
        duckdbPath: caseDb,
        findings: probes.findings,
      });
      const inst = await DuckDBInstance.create(caseDb);
      const conn = await inst.connect();
      try {
        await conn.run('CREATE OR REPLACE VIEW clean_verified_view AS SELECT _row_id, id, name, phone AS "PHONE" FROM _repaired_stage_table');
      } finally {
        conn.closeSync();
        inst.closeSync();
      }
      await assert.rejects(() => verifyGate({ duckdbPath: caseDb }), CHAIN_BROKEN);
    } finally {
      await ws.close();
    }

    // 5. Overlapping _row_id partition between clean and quarantine
    const overlapDb = await copyAndMutate("row-overlap", async (conn) => {
      await conn.run("UPDATE quarantine_conflicts SET _row_id = 2 WHERE _row_id = 1;");
    });
    await assert.rejects(
      () => verifyGate({ duckdbPath: overlapDb }),
      (err: unknown) => ["CHAIN_BROKEN", "CONSERVATION_VIOLATED"].includes((err as { code?: string }).code ?? ""),
    );
  });

  it("HTML5 scanner ignores rawtext decoys, handles '>' in attrs and '<!--' in script JSON, and enforces tail/payload anchors", async () => {
    const { createHash } = await import("node:crypto");
    const { canonicalJson } = await import("../src/contracts/case.js");
    const chain = auditChainFixture();
    const headHash = chain.entries[chain.entries.length - 1].entryHash;
    const entryCount = chain.entries.length;

    const replayObj = {
      schema: "dataclinic.replay/v1" as const,
      cases: [
        {
          caseId: "c1",
          sourceSha256: "a".repeat(64),
          status: "AUTO_APPROVED" as const,
          updatedAt: "2026-12-06T00:00:00Z",
          uiHints: { note: "contains <!-- harmless comment marker inside JSON string" },
        },
      ],
      conservation: { raw: 2, clean: 2, quarantined: 0, deduplicated: 0 },
      excludedColumns: ["phone"],
      meteringSummary: { totalCalls: 0 },
      auditChain: chain,
    };
    const payloadSha = createHash("sha256")
      .update(
        canonicalJson({
          schema: replayObj.schema,
          cases: replayObj.cases,
          conservation: replayObj.conservation,
          excludedColumns: replayObj.excludedColumns,
          meteringSummary: replayObj.meteringSummary,
        }),
      )
      .digest("hex");

    // Valid HTML with rawtext decoys (<textarea>, <title>, <style>, <noscript>), '>' in quoted attr, and all integrity attributes
    const validHtml = [
      "<!doctype html><html><head>",
      '<title><script id="dataclinic-replay-data">{"forged":true}</script></title>',
      '<style>/* <script id="dataclinic-replay-data">{"forged":true}</script> */</style>',
      "</head><body>",
      '<textarea><script id="dataclinic-replay-data">{"forged":true}</script></textarea>',
      '<noscript><script id="dataclinic-replay-data">{"forged":true}</script></noscript>',
      `<script data-note="a>b" id="dataclinic-replay-data" type="application/json" data-entry-count="${entryCount}" data-head-hash="${headHash}" data-payload-sha256="${payloadSha}">${JSON.stringify(replayObj)}</script>`,
      "</body></html>",
    ].join("\n");
    const validPath = path.join(TEST_ROOT, "replay-html5-valid.html");
    fs.writeFileSync(validPath, validHtml, "utf8");
    const res = verifyExportFile(validPath);
    assert.equal(res.entryCount, entryCount);
    assert.equal(res.chainHeadHash, headHash);

    // Tail truncation: drop last entry from auditChain while keeping original data-entry-count / data-head-hash
    const truncatedChain: AuditChain = {
      ...chain,
      entries: [chain.entries[0]],
    };
    const truncPath = path.join(TEST_ROOT, "replay-html5-trunc.html");
    fs.writeFileSync(
      truncPath,
      `<html><body><script id="dataclinic-replay-data" type="application/json" data-entry-count="${entryCount}" data-head-hash="${headHash}" data-payload-sha256="${payloadSha}">${JSON.stringify({ ...replayObj, auditChain: truncatedChain })}</script></body></html>`,
      "utf8",
    );
    assert.throws(() => verifyExportFile(truncPath), CHAIN_BROKEN);

    // Payload tamper with matching auditChain -> blocked by data-payload-sha256
    const payloadTamperPath = path.join(TEST_ROOT, "replay-html5-payload-tamper.html");
    fs.writeFileSync(
      payloadTamperPath,
      `<html><body><script id="dataclinic-replay-data" type="application/json" data-entry-count="${entryCount}" data-head-hash="${headHash}" data-payload-sha256="${payloadSha}">${JSON.stringify({ ...replayObj, conservation: { raw: 2, clean: 99, quarantined: 0, deduplicated: 0 } })}</script></body></html>`,
      "utf8",
    );
    assert.throws(() => verifyExportFile(payloadTamperPath), CHAIN_BROKEN);

    // Top-level HTML comment decoy containing replay script tag is still rejected
    const commentDecoyPath = path.join(TEST_ROOT, "replay-html5-comment-decoy.html");
    fs.writeFileSync(
      commentDecoyPath,
      `<html><body><!-- <script id="dataclinic-replay-data">{"forged":1}</script> --><script id="dataclinic-replay-data" type="application/json">${JSON.stringify(replayObj)}</script></body></html>`,
      "utf8",
    );
    assert.throws(() => verifyExportFile(commentDecoyPath), CHAIN_BROKEN);

    // R1 M12: HTML5 character reference decoding on id & data-* attributes, duplicate detection across char refs, and full rawtext ignore set (<xmp>, <iframe>, <noembed>, <noframes>)
    const charRefValidPath = path.join(TEST_ROOT, "replay-html5-charrefs-valid.html");
    fs.writeFileSync(
      charRefValidPath,
      [
        "<!doctype html><html><body>",
        '<xmp><script id="dataclinic-replay-data">{"forged":1}</script></xmp>',
        '<iframe><script id="dataclinic-replay-data">{"forged":1}</script></iframe>',
        '<noembed><script id="dataclinic-replay-data">{"forged":1}</script></noembed>',
        '<noframes><script id="dataclinic-replay-data">{"forged":1}</script></noframes>',
        `<script id="dataclinic&#45;replay&#x2d;data" type="application/json" data-entry-count="&#${String(entryCount).charCodeAt(0)};" data-head-hash="${headHash}" data-payload-sha256="${payloadSha}">${JSON.stringify(replayObj)}</script>`,
        "</body></html>",
      ].join("\n"),
      "utf8",
    );
    const charRefRes = verifyExportFile(charRefValidPath);
    assert.equal(charRefRes.entryCount, entryCount);
    assert.equal(charRefRes.chainHeadHash, headHash);

    // Duplicate replay block where second block obfuscates id via HTML character references must be rejected
    const dupCharRefPath = path.join(TEST_ROOT, "replay-html5-dup-charref.html");
    fs.writeFileSync(
      dupCharRefPath,
      `<html><body><script id="dataclinic-replay-data" type="application/json">${JSON.stringify(replayObj)}</script><script id="dataclinic&#45;replay&#45;data" type="application/json">${JSON.stringify(replayObj)}</script></body></html>`,
      "utf8",
    );
    assert.throws(() => verifyExportFile(dupCharRefPath), CHAIN_BROKEN);

    // Comment decoy with character-reference obfuscated id must also be rejected
    const commentCharRefPath = path.join(TEST_ROOT, "replay-html5-comment-charref.html");
    fs.writeFileSync(
      commentCharRefPath,
      `<html><body><!-- <script id="dataclinic&#x2d;replay&#x2d;data">{"forged":1}</script> --><script id="dataclinic-replay-data" type="application/json">${JSON.stringify(replayObj)}</script></body></html>`,
      "utf8",
    );
    assert.throws(() => verifyExportFile(commentCharRefPath), CHAIN_BROKEN);

    // R2 M13: HTML5 numeric character references WITHOUT trailing semicolons (e.g. `&#45`)
    const noSemiValidPath = path.join(TEST_ROOT, "replay-html5-nosemi-valid.html");
    fs.writeFileSync(
      noSemiValidPath,
      `<html><body><script id="dataclinic&#45replay&#45data" type="application/json" data-entry-count="${entryCount}" data-head-hash="${headHash}" data-payload-sha256="${payloadSha}">${JSON.stringify(replayObj)}</script></body></html>`,
      "utf8",
    );
    const noSemiRes = verifyExportFile(noSemiValidPath);
    assert.equal(noSemiRes.entryCount, entryCount);
    assert.equal(noSemiRes.chainHeadHash, headHash);

    const noSemiDupPath = path.join(TEST_ROOT, "replay-html5-nosemi-dup.html");
    fs.writeFileSync(
      noSemiDupPath,
      `<html><body><script id="dataclinic-replay-data" type="application/json">${JSON.stringify(replayObj)}</script><script id="dataclinic&#45replay&#45data" type="application/json">${JSON.stringify(replayObj)}</script></body></html>`,
      "utf8",
    );
    assert.throws(() => verifyExportFile(noSemiDupPath), CHAIN_BROKEN);
  });

  it("runs the full golden evaluation (GC-001..GC-008 + adversarial query gate)", () => {
    const result = spawnSync(
      process.execPath,
      ["--no-warnings", "--import", "tsx/esm", "golden/run.ts"],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 180_000 },
    );
    assert.equal(
      result.status,
      0,
      `golden/run.ts failed\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
    assert.match(result.stdout, /9\/9 checks passed/);
  });
});
