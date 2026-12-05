import { parseArgs } from "node:util";
import { exportCompactReportSqlite } from "../../src/ui-data.js";

const { values } = parseArgs({
  options: {
    run: { type: "string" },
  },
});

if (!values.run) {
  throw new Error("Missing --run argument");
}

const buf = exportCompactReportSqlite(values.run);
process.stdout.write(buf);
