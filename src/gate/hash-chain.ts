import { createHash } from "node:crypto";
import { canonicalJson } from "../contracts/case.js";

/**
 * First link of the `audit_lineage_log` chain. Kept as the literal string
 * `GENESIS` (per DESIGN §6) so the independent verifier can recompute it.
 */
export const GATE_CHAIN_GENESIS = "GENESIS";

export interface GateChainFields {
  seq: number;
  occurredAtIso: string;
  stage: string;
  actor: string;
  sourceSha256: string;
  actionOp: string;
  affectedRows: number;
  detailJson: string;
  prevHash: string;
  rulesSha256: string;
}

/**
 * Deterministic JSON-array encoding shared verbatim with
 * `src/verify/verifier.ts` (kept duplicated by design). Using JSON array
 * encoding removes `join("|")` field-boundary collisions.
 */
export function gateChainPayload(fields: GateChainFields): string {
  return JSON.stringify([
    fields.prevHash,
    fields.seq,
    fields.occurredAtIso,
    fields.stage,
    fields.actor,
    fields.sourceSha256,
    fields.actionOp,
    fields.affectedRows,
    fields.detailJson,
    fields.rulesSha256,
  ]);
}

export function computeGateEntryHash(fields: GateChainFields): string {
  return createHash("sha256").update(gateChainPayload(fields)).digest("hex");
}

export interface GateChainLink {
  seq: number;
  prevHash: string;
  entryHash: string;
}

/** Derive the next link from the running chain head. */
export function linkGateChain(
  prevHash: string,
  entry: Omit<GateChainFields, "prevHash">,
): GateChainLink {
  const entryHash = computeGateEntryHash({ ...entry, prevHash });
  return { seq: entry.seq, prevHash, entryHash };
}

export interface TableContentHasher {
  update(row: Record<string, unknown>): void;
  digest(): string;
}

/**
 * Deterministic content digest for one DuckDB table: SHA-256 over
 * `table:<name>\n` followed by canonical JSON of each row in `_row_id` order.
 * The verifier implements the identical algorithm independently.
 */
export function createTableContentHasher(tableName: string): TableContentHasher {
  const hash = createHash("sha256");
  hash.update(`table:${tableName}\n`);
  return {
    update(row: Record<string, unknown>): void {
      hash.update(canonicalJson(row));
      hash.update("\n");
    },
    digest(): string {
      return hash.digest("hex");
    },
  };
}

export function computeTableContentSha256(
  tableName: string,
  rows: Iterable<Record<string, unknown>>,
): string {
  const hasher = createTableContentHasher(tableName);
  for (const row of rows) hasher.update(row);
  return hasher.digest();
}

/**
 * DuckDB may reorder identifiers inside `EXCLUDE (...)` when a database is
 * reopened. Normalize whitespace and sort the EXCLUDE set so compile-time and
 * verify-time definitions compare semantically.
 */
export function normalizeViewSql(sql: string): string {
  const collapsed = sql.replace(/;\s*$/, "").replace(/\s+/g, " ").trim();
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < collapsed.length; i++) {
    const ch = collapsed[i];
    if (inSingle) {
      if (ch === "'") {
        if (collapsed[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        if (collapsed[i + 1] === '"') i += 1;
        else inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    const prev = i > 0 ? collapsed[i - 1] : " ";
    if (!/[A-Za-z0-9_$]/.test(prev) && /^EXCLUDE\s*\(/i.test(collapsed.slice(i))) {
      const openIdx = collapsed.indexOf("(", i);
      const columns: string[] = [];
      let current = "";
      let depth = 1;
      let quote = false;
      let closeIdx = -1;
      for (let j = openIdx + 1; j < collapsed.length; j++) {
        const c = collapsed[j];
        if (quote) {
          current += c;
          if (c === '"') {
            if (collapsed[j + 1] === '"') {
              current += '"';
              j += 1;
            } else {
              quote = false;
            }
          }
          continue;
        }
        if (c === '"') {
          quote = true;
          current += c;
        } else if (c === "(") {
          depth += 1;
          current += c;
        } else if (c === ")") {
          depth -= 1;
          if (depth === 0) {
            closeIdx = j;
            break;
          }
          current += c;
        } else if (c === "," && depth === 1) {
          if (current.trim()) columns.push(current.trim());
          current = "";
        } else {
          current += c;
        }
      }
      if (closeIdx !== -1) {
        if (current.trim()) columns.push(current.trim());
        columns.sort();
        return (
          collapsed.slice(0, i) +
          `EXCLUDE (${columns.join(", ")})` +
          collapsed.slice(closeIdx + 1)
        );
      }
      break;
    }
  }
  return collapsed;
}
