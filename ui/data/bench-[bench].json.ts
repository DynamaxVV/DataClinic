import { parseArgs } from "node:util";
import { buildBenchDetailPayload } from "../../src/ui-data.js";

const { values } = parseArgs({
  options: {
    bench: { type: "string" },
  },
});

if (!values.bench) {
  throw new Error("Missing --bench argument");
}

const payload = buildBenchDetailPayload(values.bench);
process.stdout.write(JSON.stringify(payload));
