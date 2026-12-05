import { createHash } from "node:crypto";
import { Value } from "typebox/value";
import {
  AuditEntrySchema,
  ContractError,
  canonicalJson,
  type AuditEntry,
  type Principal,
  type ErrorCode,
} from "../contracts/index.js";
import {
  AuditChainSchema,
  type AuditChain,
} from "../contracts/replay.js";

/** Genesis previous-hash shared with the engine audit chain (`src/engine.ts`). */
export const AUDIT_GENESIS_HASH = "0".repeat(64);

export type AuditEntryDraft = Omit<AuditEntry, "entryHash">;

export interface AuditEntryInput {
  timestamp: string;
  principal: Principal;
  command: string;
  requestHash: string;
  ok: boolean;
  errorCode?: ErrorCode;
  jti?: string;
}

function fail(message: string): never {
  throw new ContractError("CHAIN_BROKEN", message);
}

/**
 * Canonical SHA-256 over an audit entry with `entryHash` omitted.
 * This is byte-for-byte the same formula used by `src/engine.ts`.
 */
export function computeAuditEntryHash(entry: AuditEntry | AuditEntryDraft): string {
  const { entryHash: _ignored, ...body } = entry as AuditEntry;
  return createHash("sha256").update(canonicalJson(body)).digest("hex");
}

export function createAuditChain(entries: readonly AuditEntry[] = []): AuditChain {
  return { schema: "dataclinic.audit-chain/v1", entries: [...entries] };
}

/** Append one entry, deriving `seq`, `previousHash` and `entryHash`. Chain input is not mutated. */
export function appendAuditEntry(chain: AuditChain, input: AuditEntryInput): AuditChain {
  const previous = chain.entries.at(-1);
  const draft: AuditEntryDraft = {
    seq: chain.entries.length + 1,
    previousHash: previous?.entryHash ?? AUDIT_GENESIS_HASH,
    timestamp: input.timestamp,
    principal: input.principal,
    command: input.command,
    requestHash: input.requestHash,
    ok: input.ok,
    ...(input.errorCode ? { errorCode: input.errorCode } : {}),
    ...(input.jti ? { jti: input.jti } : {}),
  };
  const entry: AuditEntry = { ...draft, entryHash: computeAuditEntryHash(draft) };
  if (!Value.Check(AuditEntrySchema, entry)) {
    fail("Appended audit entry does not match AuditEntrySchema");
  }
  return createAuditChain([...chain.entries, entry]);
}

/**
 * Recompute the whole chain from scratch and enforce schema, sequence continuity and per-entry hashes.
 * Returns the verified head hash; throws `CHAIN_BROKEN` on the first inconsistency.
 */
export function verifyAuditEntries(
  entries: readonly AuditEntry[],
  label = "audit chain",
): { entryCount: number; chainHeadHash: string } {
  if (entries.length < 1) {
    fail(`${label} must contain at least one entry`);
  }
  let expectedPrevious = AUDIT_GENESIS_HASH;
  let chainHeadHash = AUDIT_GENESIS_HASH;
  entries.forEach((entry, index) => {
    if (!Value.Check(AuditEntrySchema, entry)) {
      fail(`Invalid audit entry schema at ${label} index ${index + 1}`);
    }
    if (entry.seq !== index + 1) {
      fail(`Audit sequence gap at ${label} entry ${index + 1}`);
    }
    if (entry.previousHash !== expectedPrevious) {
      fail(`Audit previousHash discontinuity at ${label} entry ${entry.seq}`);
    }
    if (computeAuditEntryHash(entry) !== entry.entryHash) {
      fail(`Audit entryHash mismatch at ${label} entry ${entry.seq}`);
    }
    expectedPrevious = entry.entryHash;
    chainHeadHash = entry.entryHash;
  });
  return { entryCount: entries.length, chainHeadHash };
}

/** Validate the `dataclinic.audit-chain/v1` document and then recompute the chain. */
export function verifyAuditChain(document: unknown): AuditChain {
  if (!Value.Check(AuditChainSchema, document)) {
    fail("Audit chain document does not match dataclinic.audit-chain/v1");
  }
  const chain = document as AuditChain;
  if (chain.entries.length < 1) {
    fail("dataclinic.audit-chain/v1 must contain at least one entry");
  }
  verifyAuditEntries(chain.entries, "dataclinic.audit-chain/v1");
  return chain;
}

/** Deterministic offline serialization (canonical JSON) for `verify-export`. */
export function exportAuditChain(chain: AuditChain): string {
  return `${canonicalJson(chain)}\n`;
}

export function parseAuditChain(text: string): AuditChain {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail("Audit chain export is not valid JSON");
  }
  return verifyAuditChain(parsed);
}

/** Convenience append-only builder used by compile-time and test fixtures. */
export class AuditChainBuilder {
  private entries: AuditEntry[];

  constructor(entries: readonly AuditEntry[] = []) {
    this.entries = [...entries];
  }

  get length(): number {
    return this.entries.length;
  }

  append(input: AuditEntryInput): AuditEntry {
    const next = appendAuditEntry(this.chain, input);
    this.entries = [...next.entries];
    return this.entries[this.entries.length - 1]!;
  }

  get chain(): AuditChain {
    return createAuditChain(this.entries);
  }

  toJSON(): AuditChain {
    return this.chain;
  }

  export(): string {
    return exportAuditChain(this.chain);
  }
}
