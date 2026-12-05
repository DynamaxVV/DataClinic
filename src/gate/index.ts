export {
  DEFAULT_MAX_MCP_ROWS,
  GATE_VERSION,
  compileVerifiedDuckDbGate,
  type CompileDuckDbGateParams,
  type CompileDuckDbGateResult,
  type GateChainMeta,
} from "./duckdb-compiler.js";

export {
  GATE_CHAIN_GENESIS,
  computeGateEntryHash,
  gateChainPayload,
  linkGateChain,
  type GateChainFields,
  type GateChainLink,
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
