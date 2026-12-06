import fs from "node:fs";
import path from "node:path";
import type { PrivacyMode, TransformedSensitiveColumnMeta } from "../types.js";

export interface GateRowConservation {
  raw: number;
  clean: number;
  quarantined: number;
  deduplicated: number;
  balanced: boolean;
}

export interface GateReceiptMakerChecker {
  maker: string;
  checker: string;
  human_reviewed_cases: number;
}

/**
 * Independent tamper-evident receipt written next to `verified_gate.duckdb`.
 * `verify` compares every field here against the live DuckDB file, so editing
 * this file alone is detected as `CHAIN_BROKEN`.
 */
export interface GateReceipt {
  gate_version: string;
  verified_at: string;
  source_file: string;
  source_sha256: string;
  rules_sha256: string;
  outbound_payload_sha256?: string;
  chain_head_hash: string;
  audit_entry_count: number;
  row_conservation: GateRowConservation;
  excluded_sensitive_columns: string[];
  transformed_sensitive_columns?: TransformedSensitiveColumnMeta[];
  dropped_redundant_columns: string[];
  applied_repair_ops: number;
  privacy_mode: PrivacyMode;
  maker_checker: GateReceiptMakerChecker;
}

export interface BuildGateReceiptParams {
  gateVersion: string;
  verifiedAt: string;
  sourceFile: string;
  sourceSha256: string;
  rulesSha256: string;
  outboundPayloadSha256?: string;
  chainHeadHash: string;
  auditEntryCount: number;
  rawRows: number;
  cleanRows: number;
  quarantinedRows: number;
  deduplicatedRows: number;
  excludedSensitiveColumns: string[];
  transformedSensitiveColumns?: TransformedSensitiveColumnMeta[];
  droppedRedundantColumns: string[];
  appliedRepairOps: number;
  privacyMode: PrivacyMode;
  humanReviewedCases: number;
  maker?: string;
  checker?: string;
}

export function buildGateReceipt(params: BuildGateReceiptParams): GateReceipt {
  const balanced =
    params.rawRows ===
    params.cleanRows + params.quarantinedRows + params.deduplicatedRows;
  return {
    gate_version: params.gateVersion,
    verified_at: params.verifiedAt,
    source_file: params.sourceFile,
    source_sha256: params.sourceSha256,
    rules_sha256: params.rulesSha256,
    ...(params.outboundPayloadSha256
      ? { outbound_payload_sha256: params.outboundPayloadSha256 }
      : {}),
    chain_head_hash: params.chainHeadHash,
    audit_entry_count: params.auditEntryCount,
    row_conservation: {
      raw: params.rawRows,
      clean: params.cleanRows,
      quarantined: params.quarantinedRows,
      deduplicated: params.deduplicatedRows,
      balanced,
    },
    excluded_sensitive_columns: [...params.excludedSensitiveColumns],
    ...(params.transformedSensitiveColumns?.length
      ? {
          transformed_sensitive_columns: params.transformedSensitiveColumns.map((col) => ({
            ...col,
          })),
        }
      : {}),
    dropped_redundant_columns: [...params.droppedRedundantColumns],
    applied_repair_ops: params.appliedRepairOps,
    privacy_mode: params.privacyMode,
    maker_checker: {
      maker: params.maker ?? "dataclinic-gate-compiler",
      checker:
        params.checker ??
        (params.humanReviewedCases > 0 ? "human-operator" : "deterministic-auto"),
      human_reviewed_cases: params.humanReviewedCases,
    },
  };
}

export function defaultReceiptPath(duckdbPath: string): string {
  return path.join(path.dirname(path.resolve(duckdbPath)), "gate_receipt.json");
}

export function writeGateReceipt(receiptPath: string, receipt: GateReceipt): string {
  const absPath = path.resolve(receiptPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, absPath);
  return absPath;
}

export function readGateReceipt(receiptPath: string): GateReceipt {
  return JSON.parse(fs.readFileSync(path.resolve(receiptPath), "utf8")) as GateReceipt;
}
