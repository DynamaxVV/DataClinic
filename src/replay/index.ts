export {
  AUDIT_CHAIN_ZERO_HASH,
  buildAuditChain,
  buildReplayPayload,
  computeAuditEntryHash,
  redactReplayData,
  verifyAuditChain,
  type AuditChainVerificationResult,
  type BuildReplayInput,
  type BuildReplayOptions,
  type BuildReplayResult,
} from "./builder.js";

export {
  REPLAY_VERIFIER_SCRIPT,
  escapeHtml,
  renderReplayHtml,
  serializeEmbeddedJson,
  type RenderReplayHtmlOptions,
} from "./template.js";
