import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { startStudioServer, type StudioServerHandle } from "../src/surfaces/studio/index.js";

describe("Studio initial multi-table session", () => {
  it("restores the table group when opening an existing grouped run directory", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-initial-group-"));
    const runsDir = path.join(dir, "runs");
    const runIds = ["run-lead", "run-peer"];
    const files = [
      "招标公告信息-01.csv",
      "中标结果信息-01.csv",
    ];
    let studio: StudioServerHandle | undefined;

    try {
      fs.mkdirSync(runsDir, { recursive: true });
      for (const runId of runIds) {
        const runDir = path.join(runsDir, runId);
        fs.mkdirSync(runDir, { recursive: true });
        fs.writeFileSync(path.join(runDir, "cases_manifest.json"), "[]\n", "utf8");
      }

      const groupManifest = {
        schema: "dataclinic.table-group/v1",
        groupId: "grp-initial",
        groupIndex: 0,
        createdAt: "2026-12-07T00:00:00.000Z",
        members: runIds.map((runId, index) => ({
          runId,
          fileName: files[index],
          sourceFormat: "csv",
          sheetName: null,
        })),
      };
      for (const runId of runIds) {
        fs.writeFileSync(
          path.join(runsDir, runId, "group_manifest.json"),
          JSON.stringify(groupManifest),
          "utf8",
        );
      }

      const leadDir = path.join(runsDir, runIds[0]!);
      studio = await startStudioServer({
        manifestPath: path.join(leadDir, "cases_manifest.json"),
        rulesDirOrPath: leadDir,
        runsDir,
        outDir: leadDir,
        sourceFile: files[0],
        disableAutoNer: true,
        port: 0,
      });

      const response = await fetch(studio.url + "/api/state", {
        headers: { "X-Studio-Token": studio.sessionToken },
      });
      assert.equal(response.status, 200);
      const state = (await response.json()) as {
        runId: string;
        tableGroup: {
          groupId: string;
          activeRunId: string;
          tables: Array<{ runId: string; fileName: string }>;
        };
      };
      assert.equal(state.runId, runIds[0]);
      assert.equal(state.tableGroup.groupId, "grp-initial");
      assert.equal(state.tableGroup.activeRunId, runIds[0]);
      assert.deepEqual(
        state.tableGroup.tables.map((table) => table.fileName),
        files,
      );
    } finally {
      await studio?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
