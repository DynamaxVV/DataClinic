export {
  AUDIT_CHAIN_ZERO_HASH,
  FREE_TEXT_COL_RE,
  buildAuditChain,
  buildReplayPayload,
  computeAuditEntryHash,
  redactReplayData,
  redactRowsForDisplay,
  verifyAuditChain,
  type AuditChainVerificationResult,
  type BuildReplayInput,
  type BuildReplayOptions,
  type BuildReplayResult,
  type RedactRowsForDisplayOptions,
} from "./builder.js";

export {
  REPLAY_VERIFIER_SCRIPT,
  escapeHtml,
  renderReplayHtml,
  serializeEmbeddedJson,
  type RenderReplayHtmlOptions,
} from "./template.js";
