export {
  AUDIT_GENESIS_HASH,
  AuditChainBuilder,
  appendAuditEntry,
  computeAuditEntryHash,
  createAuditChain,
  exportAuditChain,
  parseAuditChain,
  verifyAuditChain,
  verifyAuditEntries,
  type AuditEntryDraft,
  type AuditEntryInput,
} from "./chain.js";
export type { AuditChain } from "../contracts/replay.js";
