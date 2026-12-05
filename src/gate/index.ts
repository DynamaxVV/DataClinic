export {
  DEFAULT_MAX_MCP_ROWS,
  GATE_VERSION,
  compileVerifiedDuckDbGate,
  type CompileDuckDbGateParams,
  type CompileDuckDbGateResult,
  type GateChainMeta,
  type GateContentHashes,
  type GateMakerCheckerMeta,
  type GateTableRowCounts,
} from "./duckdb-compiler.js";

export {
  GATE_CHAIN_GENESIS,
  computeGateEntryHash,
  computeTableContentSha256,
  createTableContentHasher,
  gateChainPayload,
  linkGateChain,
  normalizeViewSql,
  type GateChainFields,
  type GateChainLink,
  type TableContentHasher,
} from "./hash-chain.js";

export {
  buildGateReceipt,
  defaultReceiptPath,
  readGateReceipt,
  writeGateReceipt,
  type BuildGateReceiptParams,
  type GateReceipt,
  type GateReceiptMakerChecker,
  type GateRowConservation,
} from "./receipt.js";
