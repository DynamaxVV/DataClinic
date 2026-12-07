import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { startStudioServer, type StudioServerHandle } from "../src/surfaces/studio/index.js";

describe("Studio source history and scan cancellation", () => {
  it("persists recently added sources and combines one with a staged upload", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-source-history-"));
    const runsDir = path.join(dir, "runs");
    const source = path.join(dir, "stations.csv");
    fs.mkdirSync(runsDir);
    fs.writeFileSync(source, "station_id,city\nS1,杭州\nS2,宁波\n");
    let studio: StudioServerHandle | undefined;
    try {
      studio = await startStudioServer({ runsDir, disableAutoNer: true });
      let auth = { "X-Studio-Token": studio.sessionToken };
      const inspect = await fetch(studio.url + "/api/sources/inspect-path", {
        method: "POST", headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ path: source }),
      }).then((r) => r.json()) as { ok: boolean; data: { sourceId: string } };
      assert.equal(inspect.ok, true);
      const upload = await fetch(studio.url + "/api/sources/upload", {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/octet-stream", "X-Upload-Role": "table", "X-Filename": "orders.csv" },
        body: "order_id,station_id,amount\nO1,S1,100\nO2,S2,200\n",
      }).then((r) => r.json()) as { ok: boolean; data: { runId: string; sourceId: string; storedName: string; filename: string } };
      assert.equal(upload.ok, true);
      await studio.close();
      studio = await startStudioServer({ runsDir, disableAutoNer: true });
      auth = { "X-Studio-Token": studio.sessionToken };

      const recentText = await fetch(studio.url + "/api/sources/recent", { headers: auth }).then((r) => r.text());
      assert.equal(recentText.includes(dir), false, "recent-source API does not expose local paths");
      const recent = JSON.parse(recentText) as { data: { sources: Array<{ id: string; fileName: string }> } };
      assert.ok(recent.data.sources.some((item) => item.id === inspect.data.sourceId && item.fileName === "stations.csv"));
      assert.ok(recent.data.sources.some((item) => item.id === upload.data.sourceId && item.fileName === "orders.csv"));
      const post = (url: string, body: unknown) => fetch(studio!.url + url, {
        method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      assert.equal((await post("/api/sources/recent/inspect", { sourceId: "bad" })).ok, false);
      assert.equal((await post("/api/sources/recent/inspect", { sourceId: inspect.data.sourceId })).ok, true);
      const duplicate = await post("/api/session/open", {
        mode: "path", paths: [{ sourceId: inspect.data.sourceId }, { sourceId: inspect.data.sourceId }],
        privacyMode: "offline", strategy: "non-ai",
      });
      assert.equal(duplicate.ok, false);

      const result = await post("/api/session/open", {
        mode: "path",
        paths: [
          { sourceId: inspect.data.sourceId },
          { stagedRunId: upload.data.runId, storedName: upload.data.storedName, filename: upload.data.filename },
        ],
        privacyMode: "offline", strategy: "non-ai",
      }).then((r) => r.json()) as {
        ok: boolean;
        data: { tableGroup: { tables: Array<{ fileName: string }> } };
      };
      assert.equal(result.ok, true);
      assert.deepEqual(result.data.tableGroup.tables.map((item) => item.fileName), ["stations.csv", "orders.csv"]);
      const runs = await fetch(studio.url + "/api/runs", { headers: auth }).then((r) => r.json()) as {
        data: { runs: Array<{ groupFiles?: string[] }> };
      };
      assert.ok(runs.data.runs.some((run) => run.groupFiles?.includes("stations.csv") && run.groupFiles.includes("orders.csv")));
      assert.equal(fs.readFileSync(source, "utf8"), "station_id,city\nS1,杭州\nS2,宁波\n");
    } finally {
      await studio?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deletes recent source entries and historical run collections from the launcher", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-history-delete-"));
    const runsDir = path.join(dir, "runs");
    const source = path.join(dir, "deletable.csv");
    fs.mkdirSync(runsDir);
    fs.writeFileSync(source, "id,city\n1,杭州\n2,宁波\n");
    let studio: StudioServerHandle | undefined;
    try {
      studio = await startStudioServer({ runsDir, disableAutoNer: true });
      let auth = { "X-Studio-Token": studio.sessionToken };
      const inspect = await fetch(studio.url + "/api/sources/inspect-path", {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ path: source }),
      }).then((r) => r.json()) as { ok: boolean; data: { sourceId: string } };
      assert.equal(inspect.ok, true);
      const opened = await fetch(studio.url + "/api/session/open", {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "path", path: source, privacyMode: "offline", strategy: "non-ai" }),
      }).then((r) => r.json()) as { ok: boolean; data: { runId: string } };
      assert.equal(opened.ok, true);
      const runs = await fetch(studio.url + "/api/runs", { headers: auth }).then((r) => r.json()) as {
        data: { runs: Array<{ runId: string; sourceFile: string }> };
      };
      const targetRun = runs.data.runs.find((run) => run.sourceFile === "deletable.csv");
      assert.ok(targetRun);
      await studio.close();
      studio = await startStudioServer({ runsDir, disableAutoNer: true });
      auth = { "X-Studio-Token": studio.sessionToken };

      const delSource = await fetch(studio.url + "/api/sources/recent/" + inspect.data.sourceId, {
        method: "DELETE",
        headers: auth,
      });
      assert.equal(delSource.ok, true);
      const recentAfter = await fetch(studio.url + "/api/sources/recent", { headers: auth }).then((r) => r.json()) as {
        data: { sources: Array<{ id: string }> };
      };
      assert.equal(recentAfter.data.sources.some((item) => item.id === inspect.data.sourceId), false);

      const delRun = await fetch(studio.url + "/api/runs/" + encodeURIComponent(targetRun.runId), {
        method: "DELETE",
        headers: auth,
      });
      assert.equal(delRun.ok, true);
      assert.equal(fs.existsSync(path.join(runsDir, targetRun.runId)), false);
      const runsAfter = await fetch(studio.url + "/api/runs", { headers: auth }).then((r) => r.json()) as {
        data: { runs: Array<{ runId: string }> };
      };
      assert.equal(runsAfter.data.runs.some((run) => run.runId === targetRun.runId), false);
      assert.equal(fs.readFileSync(source, "utf8"), "id,city\n1,杭州\n2,宁波\n");
    } finally {
      await studio?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cancels an in-progress scan without replacing the existing session", { timeout: 60000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-cancel-"));
    const runsDir = path.join(dir, "runs");
    const source = path.join(dir, "large.csv");
    const original = path.join(dir, "original.csv");
    fs.mkdirSync(runsDir);
    fs.writeFileSync(original, "id,value\n1,10\n2,20\n");
    fs.writeFileSync(source, "id,value\n" + Array.from({ length: 100_000 }, (_, i) => i + "," + (i % 101)).join("\n") + "\n");
    let studio: StudioServerHandle | undefined;
    try {
      studio = await startStudioServer({ runsDir, disableAutoNer: true });
      const auth = { "X-Studio-Token": studio.sessionToken };
      const first = await fetch(studio.url + "/api/session/open", {
        method: "POST", headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "path", path: original, privacyMode: "offline", strategy: "non-ai" }),
      }).then((r) => r.json()) as { ok: boolean; data: { sessionId: string } };
      assert.equal(first.ok, true);
      const existingRuns = fs.readdirSync(runsDir).filter((name) => !name.startsWith(".")).sort();
      const opening = fetch(studio.url + "/api/session/open", {
        method: "POST", headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "path", path: source, privacyMode: "offline", strategy: "non-ai" }),
      });
      let taskId: string | undefined;
      const deadline = Date.now() + 20_000;
      while (!taskId && Date.now() < deadline) {
        const progress = await fetch(studio.url + "/api/progress", { headers: auth }).then((r) => r.json()) as {
          data: { active: boolean; kind: string | null; taskId: string | null };
        };
        if (progress.data.active && progress.data.kind === "scan") taskId = progress.data.taskId ?? undefined;
        else await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.ok(taskId, "scan becomes visible before completion");
      const cancel = await fetch(studio.url + "/api/progress/cancel", {
        method: "POST", headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ taskId }),
      });
      assert.equal(cancel.status, 202);
      const result = await (await opening).json() as { ok: boolean; error: { code: string } };
      assert.equal(result.ok, false);
      assert.equal(result.error.code, "TASK_CANCELLED");
      const progress = await fetch(studio.url + "/api/progress", { headers: auth }).then((r) => r.json()) as {
        data: { active: boolean; status: string };
      };
      assert.equal(progress.data.active, false);
      assert.equal(progress.data.status, "cancelled");
      const state = await fetch(studio.url + "/api/state", { headers: auth }).then((r) => r.json()) as {
        hasSession: boolean; sessionId: string;
      };
      assert.equal(state.hasSession, true);
      assert.equal(state.sessionId, first.data.sessionId);
      assert.ok(fs.existsSync(source));
      assert.deepEqual(fs.readdirSync(runsDir).filter((name) => !name.startsWith(".")).sort(), existingRuns);
      assert.equal((await fetch(studio.url + "/api/progress/cancel", {
        method: "POST", headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ taskId }),
      })).status, 409);
    } finally {
      await studio?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lets a processed privacy decision be undone back to pending without deleting the source", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-case-undo-"));
    const runsDir = path.join(dir, "runs");
    const source = path.join(dir, "masked_applicants.csv");
    fs.mkdirSync(runsDir);
    fs.writeFileSync(
      source,
      [
        "数据主键,申请人",
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaa0001,杭州********",
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaa0002,浙江********",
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
        body: JSON.stringify({ mode: "path", path: source, privacyMode: "offline", strategy: "non-ai" }),
      }).then((r) => r.json()) as { ok: boolean; data: { runId: string } };
      assert.equal(opened.ok, true);

      type State = {
        hasSession: boolean;
        sourceSha256: string;
        cases: Array<{
          caseId: string;
          status: string;
          caseVersion: string;
          allowedTransitions?: string[];
          uiHints?: {
            privacyReview?: unknown;
            selectedOptionKey?: string | null;
            actor?: string;
            approvedOps?: unknown[];
          };
        }>;
      };
      const loadState = async () =>
        (await fetch(studio!.url + "/api/state", { headers: auth }).then((r) => r.json())) as State;
      let state = await loadState();
      let target = state.cases.find((item) => Boolean(item.uiHints?.privacyReview));
      assert.ok(target, "pre-masked 申请人 must create a privacy review case");
      assert.equal(target.status, "AWAITING_HUMAN");
      const targetCaseId = target.caseId;

      const decide = (to: string, caseVersion: string) =>
        fetch(studio!.url + "/api/cases/" + encodeURIComponent(targetCaseId) + "/decide", {
          method: "POST",
          headers: { ...auth, "Content-Type": "application/json" },
          body: JSON.stringify({
            to,
            reason: to === "AWAITING_HUMAN" ? "人工撤销已处理裁决" : undefined,
            sourceSha256: state.sourceSha256,
            caseVersion,
          }),
        }).then((r) => r.json()) as Promise<{
          ok: boolean;
          data?: { status: string; caseVersion: string };
          caseVersion?: string;
        }>;

      const approved = await decide("APPROVED", target.caseVersion);
      assert.equal(approved.ok, true, JSON.stringify(approved));
      assert.equal(approved.data?.status, "APPROVED");
      state = await loadState();
      target = state.cases.find((item) => item.caseId === targetCaseId);
      assert.ok(target);
      assert.equal(target.status, "APPROVED");
      assert.equal(target.uiHints?.selectedOptionKey, "A");
      assert.ok(target.allowedTransitions?.includes("AWAITING_HUMAN"));

      const undone = await decide("AWAITING_HUMAN", target.caseVersion);
      assert.equal(undone.ok, true, JSON.stringify(undone));
      assert.equal(undone.data?.status, "AWAITING_HUMAN");
      state = await loadState();
      target = state.cases.find((item) => item.caseId === targetCaseId);
      assert.ok(target);
      assert.equal(target.status, "AWAITING_HUMAN");
      assert.equal(target.uiHints?.selectedOptionKey, null);
      assert.equal(target.uiHints?.actor, "unassigned");
      assert.deepEqual(target.uiHints?.approvedOps, []);
      assert.equal(fs.existsSync(source), true, "undo must not touch the source file");
    } finally {
      await studio?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("closes the active session cleanly when deleting the currently open historical run", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-delete-active-"));
    const runsDir = path.join(dir, "runs");
    const source = path.join(dir, "active_only.csv");
    fs.mkdirSync(runsDir);
    fs.writeFileSync(source, "id,city\n1,杭州\n2,宁波\n");
    let studio: StudioServerHandle | undefined;
    try {
      studio = await startStudioServer({ runsDir, disableAutoNer: true });
      const auth = { "X-Studio-Token": studio.sessionToken };
      const opened = await fetch(studio.url + "/api/session/open", {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "path", path: source, privacyMode: "offline", strategy: "non-ai" }),
      }).then((r) => r.json()) as { ok: boolean; data: { runId: string } };
      assert.equal(opened.ok, true);
      const runId = opened.data.runId;

      const delRes = await fetch(studio.url + "/api/runs/" + encodeURIComponent(runId), {
        method: "DELETE",
        headers: auth,
      });
      assert.equal(delRes.ok, true);
      const delJson = (await delRes.json()) as {
        ok: boolean;
        data: { deletedRunIds: string[]; closedActiveSession: boolean };
      };
      assert.equal(delJson.ok, true);
      assert.equal(delJson.data.closedActiveSession, true);
      assert.deepEqual(delJson.data.deletedRunIds, [runId]);
      assert.equal(fs.existsSync(path.join(runsDir, runId)), false);

      const state = (await fetch(studio.url + "/api/state", { headers: auth }).then((r) => r.json())) as {
        hasSession: boolean;
        runId: string | null;
      };
      assert.equal(state.hasSession, false);
      assert.equal(state.runId, null);
      assert.equal(fs.existsSync(source), true, "deleting active run must never touch original source file");
    } finally {
      await studio?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
