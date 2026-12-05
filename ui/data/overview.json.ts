import { discoverRuns } from "../../src/ui-data.js";

const data = discoverRuns();
process.stdout.write(JSON.stringify(data));
