import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { DuckDBInstance } from "@duckdb/node-api";
import { compileVerifiedDuckDbGate } from "../src/gate/duckdb-compiler.js";
import { computeDataHealthIndex } from "../src/health-index.js";
import { isStrongMaskedValue } from "../src/privacy/detectors/column-rules.js";
import { createWorkspace } from "../src/workspace.js";
import { runDeterministicProbes } from "../src/inspect/probes.js";
import {
  applyHumanDecisions,
  buildGateCaseFiles,
  studioCasesToGate,
  toStudioCases,
  withCasePrivacyOverlays,
} from "../src/state-machine.js";
import {
  renderStudioHtml,
  startStudioServer,
  type StudioServerHandle,
} from "../src/surfaces/studio/index.js";

describe("pre-masked whole-column privacy review", () => {
  it("accepts only strong masks", () => {
    for (const value of ["杭州********", "陈**", "************", "浙江********杭州"]) {
      assert.equal(isStrongMaskedValue(value), true, value);
    }
    for (const value of ["李*", "138****5678", "张三", "330106********1234"]) {
      assert.equal(isStrongMaskedValue(value), false, value);
    }
  });

  it("routes a fully pre-masked PII header to human review and applies the chosen privacy disposition", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dataclinic-premasked-review-"));
    const csvPath = path.join(dir, "patent_open_masked.csv");
    fs.writeFileSync(
      csvPath,
      [
        "数据主键,公司名称,发明人,申请人,公开公告号",
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaa0001,浙江**********,陈**,杭州********,CN112345678A",
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaa0002,杭州************,王**,浙江**********,CN300809847",
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaa0003,杭州****************,李**,宁波**********,CN213456789U",
      ].join("\n") + "\n",
      "utf8",
    );

    const ws = await createWorkspace({ sourcePath: csvPath });
    try {
      const result = await runDeterministicProbes(ws);
      const privacy = result.findings.find((finding) => finding.id === "privacy-premasked-申请人");
      assert.ok(privacy, "申请人 must produce a privacy review finding");
      assert.equal(privacy.premaskedReview?.distinctNonEmpty, 3);
      assert.equal(privacy.premaskedReview?.weakMaskCount, 0);
      assert.deepEqual(privacy.premaskedReview?.sampleValues, [
        "杭州********",
        "浙江**********",
        "宁波**********",
      ]);
      assert.equal(privacy.sampleRows.length, 3, "review case must carry masked sample rows");
      assert.ok(
        privacy.sampleRows.every(
          (row) => typeof row["申请人"] === "string" && /\*/.test(row["申请人"]),
        ),
        "sample rows may only contain the already-masked review column",
      );
      assert.equal(
        result.findings.some((finding) => finding.id === "privacy-premasked-公司名称"),
        false,
        "company names are not header-level NAME PII",
      );

      const cases = buildGateCaseFiles(ws.profile, [privacy], { autoApproveDeterministic: false });
      assert.equal(cases.length, 1);
      assert.equal(cases[0].status, "pending_review");
      assert.deepEqual(cases[0].privacyReview?.column, "申请人");
      assert.equal(cases[0].privacyReview?.distinctNonEmpty, 3);
      assert.equal(cases[0].privacyReview?.weakMaskCount, 0);
      assert.deepEqual(cases[0].options.map((option) => option.key), ["A", "B"]);
      assert.equal(cases[0].options[0].privacyDecision, "allow_expose");
      assert.equal(cases[0].options[1].privacyDecision, "force_exclude");

      const allowed = applyHumanDecisions(ws.profile, cases, [
        { caseId: cases[0].caseId, choiceKey: "A", note: "源表已充分掩码" },
      ]);
      assert.equal(allowed[0].status, "approved_human");
      assert.equal(
        withCasePrivacyOverlays(undefined, allowed).columnPrivacy["申请人"]?.decision,
        "allow_expose",
      );

      const kept = applyHumanDecisions(ws.profile, cases, [
        { caseId: cases[0].caseId, choiceKey: "B", note: "保持剥离" },
      ]);
      assert.equal(
        withCasePrivacyOverlays(undefined, kept).columnPrivacy["申请人"]?.decision,
        "force_exclude",
      );

      const studioCases = toStudioCases(cases);
      const approvedCase = {
        ...studioCases[0],
        status: "APPROVED" as const,
        uiHints: {
          ...(studioCases[0].uiHints ?? {}),
          selectedOptionKey: "A",
        },
      };
      const projected = studioCasesToGate([approvedCase], cases);
      assert.equal(projected[0].status, "approved_human");
      assert.equal(projected[0].selectedOptionKey, "A");
      assert.equal(
        withCasePrivacyOverlays(undefined, projected).columnPrivacy["申请人"]?.decision,
        "allow_expose",
      );

      const duckdbPath = path.join(dir, "allowed.duckdb");
      const compiled = await compileVerifiedDuckDbGate({
        sqlitePath: ws.sqlitePath,
        profile: ws.profile,
        healthIndex: computeDataHealthIndex(ws.profile, result.findings),
        cases: allowed,
        findings: result.findings,
        policyOverlays: result.policyOverlays,
        privacyMode: "offline",
        duckdbPath,
      });
      assert.equal(compiled.meta.excluded_sensitive_columns.includes("申请人"), false);
      const instance = await DuckDBInstance.create(duckdbPath, { access_mode: "READ_ONLY" });
      try {
        const conn = await instance.connect();
        const reader = await conn.runAndReadAll(
          'SELECT "申请人" FROM clean_verified_view ORDER BY _row_id LIMIT 1',
        );
        const rows = reader.getRowsJson() as unknown[][];
        reader.closeSync();
        assert.equal(rows[0]?.[0], "杭州********");
      } finally {
        instance.closeSync();
      }
    } finally {
      await ws.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not route a mixed masked/unmasked PII column to review", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dataclinic-premasked-mixed-"));
    const csvPath = path.join(dir, "patent_mixed.csv");
    fs.writeFileSync(
      csvPath,
      ["数据主键,申请人", "1,杭州********", "2,张三"].join("\n") + "\n",
      "utf8",
    );
    const ws = await createWorkspace({ sourcePath: csvPath });
    try {
      const result = await runDeterministicProbes(ws);
      assert.equal(
        result.findings.some((finding) => finding.id === "privacy-premasked-申请人"),
        false,
      );
    } finally {
      await ws.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats inventor columns as NAME PII and routes short-surname masks to human review", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dataclinic-premasked-inventor-"));
    const csvPath = path.join(dir, "patent_inventor.csv");
    fs.writeFileSync(
      csvPath,
      [
        "数据主键,发明人,申请人",
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaa0001,施*,杭州********",
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaa0002,彭**,浙江********",
      ].join("\n") + "\n",
      "utf8",
    );
    const ws = await createWorkspace({ sourcePath: csvPath });
    try {
      const result = await runDeterministicProbes(ws);
      const inventor = result.findings.find((finding) => finding.id === "privacy-premasked-发明人");
      assert.ok(inventor, "发明人 must be treated as a NAME PII header");
      assert.ok(inventor.rootCause.includes("弱掩码"), "weak masks must be disclosed to the reviewer");
      assert.equal(inventor.premaskedReview?.distinctNonEmpty, 2);
      assert.equal(inventor.premaskedReview?.weakMaskCount, 1);
      const cases = buildGateCaseFiles(ws.profile, [inventor], { autoApproveDeterministic: false });
      assert.equal(cases[0]?.status, "pending_review");
      assert.deepEqual(cases[0]?.privacyReview?.column, "发明人");
      assert.equal(cases[0]?.privacyReview?.distinctNonEmpty, 2);
      assert.equal(cases[0]?.privacyReview?.weakMaskCount, 1);
    } finally {
      await ws.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("shows masked review samples and plain decision guidance in Studio", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dataclinic-premasked-studio-"));
    const runsDir = path.join(dir, "runs");
    const csvPath = path.join(dir, "applicants.csv");
    fs.mkdirSync(runsDir);
    fs.writeFileSync(
      csvPath,
      [
        "数据主键,申请人",
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaa0001,杭州********",
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaa0002,浙江**********",
      ].join("\n") + "\n",
      "utf8",
    );
    let studio: StudioServerHandle | undefined;
    try {
      studio = await startStudioServer({ runsDir, disableAutoNer: true });
      const auth = { "X-Studio-Token": studio.sessionToken };
      const opened = await fetch(studio.url + "/api/session/open", {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "path",
          path: csvPath,
          privacyMode: "offline",
          strategy: "non-ai",
        }),
      }).then((r) => r.json()) as { ok: boolean };
      assert.equal(opened.ok, true);

      const state = await fetch(studio.url + "/api/state", { headers: auth }).then((r) =>
        r.json(),
      ) as {
        cases: Array<{
          caseId: string;
          title: string;
          uiHints?: { privacyReview?: Record<string, unknown> & { sampleValues?: string[] } };
        }>;
      };
      const reviewCase = state.cases.find((item) => item.uiHints?.privacyReview);
      assert.ok(reviewCase, "pre-masked 申请人 must be visible in Studio");
      assert.match(reviewCase.title, /保留还是删除/);
      assert.doesNotMatch(reviewCase.title, /前置掩码/);
      assert.deepEqual(
        reviewCase.uiHints?.privacyReview?.sampleValues,
        ["杭州********", "浙江**********"],
        "summary state must carry masked samples so the first screen is not empty",
      );

      const evidence = await fetch(
        studio.url + "/api/cases/" + encodeURIComponent(reviewCase.caseId) + "/evidence",
        { headers: auth },
      ).then((r) => r.json()) as {
        ok: boolean;
        data: {
          view: {
            privacyReview?: { weakMaskCount?: number; sampleValues?: string[] };
            uiHints?: { privacyReview?: { distinctNonEmpty?: number; weakMaskCount?: number } };
            conflictSamples?: Array<Record<string, unknown>>;
          };
        };
      };
      assert.equal(evidence.ok, true);
      const detail = evidence.data.view;
      assert.deepEqual(
        detail.uiHints?.privacyReview?.distinctNonEmpty,
        2,
        "the case count must be the number of distinct masked values",
      );
      assert.equal(detail.uiHints?.privacyReview?.weakMaskCount, 0);
      assert.ok(detail.conflictSamples?.length, "Studio must return masked review samples");
      assert.deepEqual(
        detail.conflictSamples?.map((row) => row["申请人"]),
        ["杭州********", "浙江**********"],
        "pre-masked review values stay visible instead of becoming [REDACTED]",
      );
      assert.equal(detail.conflictSamples?.some((row) => row["申请人"] === "[REDACTED]"), false);

      const html = renderStudioHtml();
      assert.ok(html.includes("源表已有掩码，但掩码不等于一定可以直接外发"));
      assert.ok(html.includes("保留掩码列"));
      assert.ok(html.includes("删除该列"));
      assert.ok(html.includes("源表掩码样本"));
    } finally {
      await studio?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
