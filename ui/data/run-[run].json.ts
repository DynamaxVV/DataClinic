import { parseArgs } from "node:util";
import { buildRunDetailPayload } from "../../src/ui-data.js";

const { values } = parseArgs({
  options: {
    run: { type: "string" },
  },
});

if (!values.run) {
  throw new Error("Missing --run argument");
}

const payload = buildRunDetailPayload(values.run);
process.stdout.write(JSON.stringify(payload));
