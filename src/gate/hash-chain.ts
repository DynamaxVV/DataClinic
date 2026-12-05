import { createHash } from "node:crypto";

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
}

/** Deterministic payload is shared verbatim with `src/verify/verifier.ts` (kept duplicated by design). */
export function gateChainPayload(fields: GateChainFields): string {
  return [
    fields.prevHash,
    String(fields.seq),
    fields.occurredAtIso,
    fields.stage,
    fields.actor,
    fields.sourceSha256,
    fields.actionOp,
    String(fields.affectedRows),
    fields.detailJson,
  ].join("|");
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
