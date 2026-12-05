import { createHash, randomBytes } from "node:crypto";
import { Value } from "typebox/value";
import {
  AuditChainSchema,
  AuditEntrySchema,
  CaseSchema,
  ContractError,
  ReplaySchema,
  canonicalJson,
  isJsonInput,
  type AuditChain,
  type AuditEntry,
  type Case,
  type Replay,
} from "../contracts/index.js";
import {
  PrivacyChain,
  isNonPiiColumn,
  mergeSpans,
  pseudonym,
  valueRules,
  type LocalNerBackend,
  type OutboundDetector,
  type PrivacyAudit,
  type RuntimeDetection,
} from "../privacy/index.js";

export const AUDIT_CHAIN_ZERO_HASH = "0".repeat(64);
const SHA256_RE = /^[a-f0-9]{64}$/;

export interface AuditChainVerificationResult {
  valid: boolean;
  entryCount: number;
  headHash: string;
  firstBrokenSeq: number | null;
  errorCode?: "CHAIN_BROKEN";
  reason?: string;
}

export interface BuildReplayInput {
  cases: readonly Case[];
  auditEntries?: readonly AuditEntry[];
  auditChain?: AuditChain;
  conservation: Replay["conservation"];
  excludedColumns?: readonly string[];
  meteringSummary?: Record<string, number>;
}

export interface BuildReplayOptions {
  /** Ephemeral 32+ byte key for deterministic HMAC pseudonyms within this replay export. */
  pseudonymKey?: Buffer;
  /** Optional custom detector chain (defaults to PrivacyChain). */
  chain?: OutboundDetector;
  /** Optional local NER backend passed to PrivacyChain for free-text PII scanning. */
  nerBackend?: LocalNerBackend;
  /** Fail closed with OUTBOUND_BLOCKED if true and no local NER backend / custom chain is provided. */
  requireNer?: boolean;
  /** Additional columns treated as free text for NER / inline scanning. */
  freeTextColumns?: ReadonlySet<string>;
}

export interface BuildReplayResult {
  payload: Replay;
  privacyAudit: PrivacyAudit[];
  chainVerification: AuditChainVerificationResult;
  payloadSha256: string;
  nerEnabled: boolean;
  privacyWarnings: string[];
}

type JsonPrimitive = null | boolean | number | string;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

/**
 * Exact same hash formula as `src/engine.ts:14` and `src/engine.ts:42-43`:
 * `sha256(canonicalJson(omit(entry, 'entryHash')))`.
 */
export function computeAuditEntryHash(body: Omit<AuditEntry, "entryHash">): string {
  return createHash("sha256").update(canonicalJson(body)).digest("hex");
}

/**
 * Deterministically verify a `dataclinic.audit-chain/v1` hash chain.
 * Mirrors `src/engine.ts:41-44` (`ZERO = '0'.repeat(64)`, strict seq continuity, canonicalJson body hash)
 * and rejects empty chains (`entries.length === 0`) as `CHAIN_BROKEN`.
 */
export function verifyAuditChain(chain: unknown): AuditChainVerificationResult {
  if (!isJsonInput(chain) || !chain || typeof chain !== "object" || Array.isArray(chain)) {
    return {
      valid: false,
      entryCount: 0,
      headHash: AUDIT_CHAIN_ZERO_HASH,
      firstBrokenSeq: 1,
      errorCode: "CHAIN_BROKEN",
      reason: "Invalid auditChain container",
    };
  }
  const obj = chain as Record<string, unknown>;
  if (obj.schema !== "dataclinic.audit-chain/v1" || !Array.isArray(obj.entries)) {
    return {
      valid: false,
      entryCount: 0,
      headHash: AUDIT_CHAIN_ZERO_HASH,
      firstBrokenSeq: 1,
      errorCode: "CHAIN_BROKEN",
      reason: "Invalid auditChain schema or entries list",
    };
  }

  const entries = obj.entries as unknown[];
  if (entries.length === 0) {
    return {
      valid: false,
      entryCount: 0,
      headHash: AUDIT_CHAIN_ZERO_HASH,
      firstBrokenSeq: 1,
      errorCode: "CHAIN_BROKEN",
      reason: "Empty audit chain is not permitted",
    };
  }

  let prevHash = AUDIT_CHAIN_ZERO_HASH;

  for (let i = 0; i < entries.length; i += 1) {
    const raw = entries[i];
    const expectedSeq = i + 1;
    if (!Value.Check(AuditEntrySchema, raw)) {
      const seq =
        raw && typeof raw === "object" && Number.isInteger((raw as Record<string, unknown>).seq)
          ? ((raw as Record<string, unknown>).seq as number)
          : expectedSeq;
      return {
        valid: false,
        entryCount: entries.length,
        headHash: prevHash,
        firstBrokenSeq: seq,
        errorCode: "CHAIN_BROKEN",
        reason: `Audit entry #${expectedSeq} failed AuditEntrySchema validation`,
      };
    }
    const entry = raw as AuditEntry;
    if (entry.seq !== expectedSeq) {
      return {
        valid: false,
        entryCount: entries.length,
        headHash: prevHash,
        firstBrokenSeq: expectedSeq,
        errorCode: "CHAIN_BROKEN",
        reason: `Sequence mismatch at position ${expectedSeq}: got seq=${entry.seq}`,
      };
    }
    if (!SHA256_RE.test(entry.previousHash) || entry.previousHash !== prevHash) {
      return {
        valid: false,
        entryCount: entries.length,
        headHash: prevHash,
        firstBrokenSeq: entry.seq,
        errorCode: "CHAIN_BROKEN",
        reason: `Previous hash mismatch at seq=${entry.seq}`,
      };
    }
    const { entryHash, ...body } = entry;
    const recomputed = computeAuditEntryHash(body);
    if (recomputed !== entryHash) {
      return {
        valid: false,
        entryCount: entries.length,
        headHash: prevHash,
        firstBrokenSeq: entry.seq,
        errorCode: "CHAIN_BROKEN",
        reason: `Entry hash mismatch at seq=${entry.seq}`,
      };
    }
    prevHash = entryHash;
  }

  return {
    valid: true,
    entryCount: entries.length,
    headHash: prevHash,
    firstBrokenSeq: null,
  };
}

/**
 * Wrap engine `AuditEntry[]` into a verified non-empty `dataclinic.audit-chain/v1` structure.
 * Fails closed with `CHAIN_BROKEN` if empty, broken, or tampered.
 */
export function buildAuditChain(entries: readonly AuditEntry[]): AuditChain {
  if (!isJsonInput(entries) || !Array.isArray(entries)) {
    throw new ContractError("SCHEMA_INVALID", "Audit entries must be a JSON array");
  }
  const cloned = JSON.parse(JSON.stringify(entries)) as AuditEntry[];
  const chain: AuditChain = {
    schema: "dataclinic.audit-chain/v1",
    entries: cloned,
  };
  if (!Value.Check(AuditChainSchema, chain)) {
    throw new ContractError("CHAIN_BROKEN", "Audit chain does not match AuditChainSchema");
  }
  const check = verifyAuditChain(chain);
  if (!check.valid) {
    throw new ContractError(
      "CHAIN_BROKEN",
      check.reason ?? `Audit chain broken at seq=${check.firstBrokenSeq ?? 1}`,
      { firstBrokenSeq: check.firstBrokenSeq },
    );
  }
  return chain;
}

export const FREE_TEXT_COL_RE =
  /备注|说明|办理记录|理由|标题|摘要|正文|详情|描述|title|reason|rationale|excerpt|text|detail|note|comment|summary|description|message/i;

function isStructuralHashField(key: string, value?: string): boolean {
  const isHashKey =
    key === "sourceSha256" ||
    key === "previousHash" ||
    key === "entryHash" ||
    key === "requestHash";
  if (!isHashKey) return false;
  return value === undefined ? true : SHA256_RE.test(value);
}

interface ScalarRange {
  start: number;
  end: number;
  column: string;
  rawValue: string;
}

function collectJsonScalarRanges(json: string): ScalarRange[] {
  const ranges: ScalarRange[] = [];
  let i = 0;

  const skipWs = (): void => {
    while (i < json.length && (json[i] === " " || json[i] === "\t" || json[i] === "\n" || json[i] === "\r")) {
      i += 1;
    }
  };

  const readString = (): { start: number; end: number; value: string } => {
    const start = i;
    i += 1;
    while (i < json.length) {
      const ch = json[i++];
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') break;
    }
    const end = i;
    return { start, end, value: JSON.parse(json.slice(start, end)) as string };
  };

  const readValue = (column: string): void => {
    skipWs();
    const ch = json[i];
    if (ch === '"') {
      const str = readString();
      if (column) ranges.push({ start: str.start + 1, end: str.end - 1, column, rawValue: str.value });
      return;
    }
    if (ch === "{") {
      i += 1;
      skipWs();
      if (json[i] === "}") {
        i += 1;
        return;
      }
      while (i < json.length) {
        skipWs();
        const key = readString();
        skipWs();
        i += 1;
        readValue(key.value);
        skipWs();
        if (json[i] === ",") {
          i += 1;
          continue;
        }
        if (json[i] === "}") {
          i += 1;
          break;
        }
        break;
      }
      return;
    }
    if (ch === "[") {
      i += 1;
      skipWs();
      if (json[i] === "]") {
        i += 1;
        return;
      }
      while (i < json.length) {
        readValue(column);
        skipWs();
        if (json[i] === ",") {
          i += 1;
          continue;
        }
        if (json[i] === "]") {
          i += 1;
          break;
        }
        break;
      }
      return;
    }
    const start = i;
    while (i < json.length && !",}] \t\n\r".includes(json[i])) i += 1;
    const end = i;
    const raw = json.slice(start, end);
    if (column && raw !== "null" && raw !== "true" && raw !== "false") {
      ranges.push({ start, end, column, rawValue: raw });
    }
  };

  readValue("");
  return ranges;
}

/**
 * Redact arbitrary JSON data via `src/privacy/` layered PrivacyChain (column-rules + value-rules +
 * known-values + optional local NER) with HMAC pseudonyms, then perform a Fail-Closed residual PII recheck.
 */
export async function redactReplayData<T>(
  input: T,
  options: BuildReplayOptions = {},
): Promise<{ data: T; audit: PrivacyAudit[] }> {
  try {
    if (!isJsonInput(input)) {
      throw new Error("Non-JSON replay input");
    }
    const key = options.pseudonymKey ?? randomBytes(32);
    if (key.length < 32) {
      throw new Error("Pseudonym key must contain at least 32 bytes");
    }
    const chain = options.chain ?? new PrivacyChain(options.nerBackend);
    const audit: PrivacyAudit[] = [];
    const snapshot = JSON.parse(JSON.stringify(input)) as JsonValue;

    const scan = async (
      text: string,
      column: string,
      registerKnown = true,
    ): Promise<RuntimeDetection[]> => {
      if (isStructuralHashField(column, text)) return [];
      const freeText = options.freeTextColumns?.has(column) ?? FREE_TEXT_COL_RE.test(column);
      return chain.detect(text, column, freeText, registerKnown);
    };

    const visit = async (
      value: JsonValue,
      column: string,
      transform: boolean,
    ): Promise<JsonValue> => {
      if (value === null || typeof value === "boolean") return value;
      if (typeof value === "string" || typeof value === "number") {
        const text = String(value);
        const spans = mergeSpans(await scan(text, column, true));
        if (!transform) return value;
        if (spans.length === 0) return value;
        let out = text;
        for (const span of [...spans].reverse()) {
          if (span.end > text.length || span.start < 0 || span.start > span.end) {
            throw new Error("Invalid detector span");
          }
          const placeholder = pseudonym(span.kind, text.slice(span.start, span.end), key);
          audit.push({
            kind: span.kind,
            by: span.by,
            placeholder,
            len: span.end - span.start,
          });
          out = out.slice(0, span.start) + placeholder + out.slice(span.end);
        }
        return out;
      }
      if (Array.isArray(value)) {
        const mapped: JsonValue[] = [];
        for (const item of value) {
          mapped.push(await visit(item, column, transform));
        }
        return mapped;
      }
      const out: Record<string, JsonValue> = {};
      for (const [k, v] of Object.entries(value)) {
        const safeKey = isStructuralHashField(k) ? k : String(await visit(k, "", transform));
        if (Object.hasOwn(out, safeKey)) {
          throw new Error("Redacted key collision");
        }
        out[safeKey] = await visit(v, k, transform);
      }
      return out;
    };

    // Pass 1: register all deterministic known PII values before transforming any field.
    await visit(snapshot, "", false);
    // Pass 2: transform all detected spans to deterministic HMAC placeholders.
    const transformed = await visit(snapshot, "", true);
    const serialized = JSON.stringify(transformed);

    // Pass 3 (Fail-Closed): verify zero residual PII on every scalar field.
    const verify = async (value: JsonValue, column = ""): Promise<void> => {
      if (typeof value === "string" || typeof value === "number") {
        if ((await scan(String(value), column, false)).length > 0) {
          throw new Error("Residual PII detected after redaction");
        }
      } else if (Array.isArray(value)) {
        for (const item of value) {
          await verify(item, column);
        }
      } else if (value && typeof value === "object") {
        for (const [k, v] of Object.entries(value)) {
          if (!isStructuralHashField(k)) {
            await verify(k, "");
          }
          await verify(v, k);
        }
      }
    };
    await verify(JSON.parse(serialized) as JsonValue);

    // Pass 4 (Fail-Closed): whole-JSON recheck against deterministic rules + known values.
    const wholeHits = await chain.detect(serialized, "", false, false);
    if (wholeHits.length > 0) {
      const ranges = collectJsonScalarRanges(serialized);
      for (const hit of wholeHits) {
        if (hit.by !== "value-rules" || hit.kind === "ID_CARD" || hit.kind === "EMAIL") {
          throw new Error("Residual PII detected in serialized replay JSON");
        }
        const owner = ranges.find(
          (r) =>
            hit.start >= r.start &&
            hit.end <= r.end &&
            (isNonPiiColumn(r.column) || isStructuralHashField(r.column, r.rawValue)),
        );
        if (
          !owner ||
          (!isStructuralHashField(owner.column, owner.rawValue) &&
            valueRules(owner.rawValue, owner.column).length > 0)
        ) {
          throw new Error("Residual PII detected in serialized replay JSON");
        }
      }
    }

    return { data: JSON.parse(serialized) as T, audit };
  } catch (err) {
    if (err instanceof ContractError) throw err;
    throw new ContractError(
      "OUTBOUND_BLOCKED",
      err instanceof Error ? `Replay privacy check failed: ${err.message}` : "Replay privacy check failed",
    );
  }
}

/**
 * Construct a schema-validated, PII-redacted `dataclinic.replay/v1` payload ready for offline HTML embedding.
 * - Verifies `auditChain` non-emptiness, continuity, and every `entryHash` against `src/engine.ts:42-43` rules.
 * - Redacts `cases` (`evidence`, `uiHints`, `findingId`) and `excludedColumns` through `src/privacy/`
 *   without touching immutable `auditChain` hashes.
 * - When `requireNer: true` is set without a local NER backend, fails closed with `OUTBOUND_BLOCKED`.
 * - Strictly asserts `Value.Check(ReplaySchema, payload)`.
 */
export async function buildReplayPayload(
  input: BuildReplayInput,
  options: BuildReplayOptions = {},
): Promise<BuildReplayResult> {
  if (!isJsonInput(input)) {
    throw new ContractError("SCHEMA_INVALID", "Replay input must be plain JSON data");
  }

  const nerEnabled = Boolean(options.nerBackend);
  if (options.requireNer && !options.nerBackend && !options.chain) {
    throw new ContractError(
      "OUTBOUND_BLOCKED",
      "Local NER backend is required for replay export when requireNer=true",
    );
  }

  const rawCases = input.cases;
  if (!Array.isArray(rawCases) || !rawCases.every((c) => Value.Check(CaseSchema, c))) {
    throw new ContractError("SCHEMA_INVALID", "One or more cases failed CaseSchema validation");
  }

  const auditChain: AuditChain = input.auditChain
    ? buildAuditChain(input.auditChain.entries)
    : buildAuditChain(input.auditEntries ?? []);
  const chainVerification = verifyAuditChain(auditChain);
  if (!chainVerification.valid) {
    throw new ContractError(
      "CHAIN_BROKEN",
      chainVerification.reason ?? "Invalid audit chain",
      { firstBrokenSeq: chainVerification.firstBrokenSeq },
    );
  }

  const key = options.pseudonymKey ?? randomBytes(32);
  const chain = options.chain ?? new PrivacyChain(options.nerBackend);

  const redactTarget = {
    cases: rawCases.map((c) => ({
      caseId: c.caseId,
      sourceSha256: c.sourceSha256,
      status: c.status,
      ...(c.findingId !== undefined ? { findingId: c.findingId } : {}),
      ...(c.evidence !== undefined ? { evidence: c.evidence } : {}),
      updatedAt: c.updatedAt,
      ...(c.uiHints !== undefined ? { uiHints: c.uiHints } : {}),
    })),
    excludedColumns: [...(input.excludedColumns ?? [])],
  };

  const { data: redacted, audit: privacyAudit } = await redactReplayData(redactTarget, {
    ...options,
    pseudonymKey: key,
    chain,
  });

  const meteringSummary: Record<string, number> = {};
  for (const [k, v] of Object.entries(input.meteringSummary ?? {})) {
    if (typeof v === "number" && Number.isFinite(v)) {
      meteringSummary[k] = v;
    }
  }

  const payload: Replay = {
    schema: "dataclinic.replay/v1",
    cases: redacted.cases,
    auditChain,
    conservation: {
      raw: input.conservation.raw,
      clean: input.conservation.clean,
      quarantined: input.conservation.quarantined,
      deduplicated: input.conservation.deduplicated,
    },
    excludedColumns: redacted.excludedColumns,
    meteringSummary,
  };

  if (!Value.Check(ReplaySchema, payload)) {
    throw new ContractError("SCHEMA_INVALID", "Constructed replay payload failed ReplaySchema validation");
  }

  const privacyWarnings: string[] = [];
  if (!nerEnabled && !options.chain) {
    privacyWarnings.push(
      "未启用本地 NER 后端：已对结构化敏感字段与已知值脱敏，自由文本中的未标注人名或地址仍可能残留，外发前请人工抽检。",
    );
  }

  const payloadSha256 = createHash("sha256").update(canonicalJson(payload)).digest("hex");
  return { payload, privacyAudit, chainVerification, payloadSha256, nerEnabled, privacyWarnings };
}
