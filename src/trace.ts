import fs from "node:fs";
import path from "node:path";
import type { TraceEvent, TraceWriter } from "./types.js";

export function createJsonlTraceWriter(tracePath: string): TraceWriter {
  fs.mkdirSync(path.dirname(tracePath), { recursive: true });
  const stream = fs.createWriteStream(tracePath, { flags: "w", encoding: "utf8" });

  return {
    write(event: TraceEvent): void {
      stream.write(`${JSON.stringify(event)}\n`);
    },
    async close(): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        stream.end(() => resolve());
        stream.on("error", reject);
      });
    },
  };
}
