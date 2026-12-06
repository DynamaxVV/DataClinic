import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Detection, PiiKind } from '../contracts/privacy.js';
import { ContractError } from '../contracts/envelope.js';
import { PrivacyChain, type RuntimeDetection } from './index.js';
import {
  PLACEHOLDER_EXACT_RE,
  PLACEHOLDER_GLOBAL_RE,
  columnKind,
  columnRules,
  freeTextColumn,
  isNonPiiColumn,
  isNonPiiScalarValue,
  isPrivacySentinel,
  nonPiiSuffix,
  validBankCard,
} from './detectors/column-rules.js';
import { detectValueDrivenShortPiiColumns } from './detectors/free-text.js';
import { valueRules } from './detectors/value-rules.js';
import { pseudonymWithDigest } from './pseudonym.js';
import { mergeSpans } from './merge.js';

const PROVEN_COL_PARTIAL_MASK_RE =
  /^[A-Za-z0-9\u4e00-\u9fff]{1,8}\*{2,}[A-Za-z0-9\u4e00-\u9fff]{0,6}$/;

export type PrivacyAudit = Pick<Detection, 'kind' | 'by'> & { placeholder: string; len: number };
export interface PrivacyAuditSummary {
  total: number;
  byDetector: Record<Detection['by'], number>;
  byKind: Record<string, number>;
}

/** Summarize layered privacy detections by detector tier and entity kind (counts only, zero raw PII). */
export function summarizePrivacyAudit(audit: readonly { kind: string; by: string }[]): PrivacyAuditSummary {
  const byDetector: Record<Detection['by'], number> = {
    'column-rules': 0,
    'value-rules': 0,
    'known-values': 0,
    ner: 0,
  };
  const byKind: Record<string, number> = {};
  for (const item of audit) {
    if (Object.hasOwn(byDetector, item.by)) {
      byDetector[item.by as Detection['by']] += 1;
    }
    byKind[item.kind] = (byKind[item.kind] ?? 0) + 1;
  }
  return {
    total: audit.length,
    byDetector,
    byKind,
  };
}
export interface OutboundDetector {
  detect(text: string, column?: string, freeText?: boolean, registerKnown?: boolean): Promise<RuntimeDetection[]>;
  seed?(text: string, column?: string, freeText?: boolean): Promise<void>;
}

/**
 * Exempt Pass-3 NER hits that fall strictly within placeholders actually minted during Pass-2
 * (ignoring forged `{{KIND_xxxxxxxx}}` strings not present in `mintedPlaceholders`).
 */
export function isMintedPlaceholderNerHit(
  text: string,
  span: Pick<RuntimeDetection, 'start' | 'end' | 'by'>,
  mintedPlaceholders: { has(key: string): boolean },
): boolean {
  if (span.by !== 'ner' || !text.includes('{{')) return false;
  let cursor = span.start;
  for (const m of text.matchAll(PLACEHOLDER_GLOBAL_RE)) {
    if (!mintedPlaceholders.has(m[0])) continue;
    const ms = m.index!;
    const me = ms + m[0].length;
    if (me <= cursor) continue;
    if (ms >= span.end) break;
    if (ms > cursor && /\S/.test(text.slice(cursor, ms))) {
      return false;
    }
    cursor = Math.max(cursor, me);
    if (cursor >= span.end) return true;
  }
  return cursor >= span.end || !/\S/.test(text.slice(cursor, span.end));
}

function collectMintedPlaceholderRanges(
  text: string,
  mintedPlaceholders: ReadonlySet<string>,
): Array<{ start: number; end: number }> {
  if (!text.includes('{{') || mintedPlaceholders.size === 0) return [];
  const ranges: Array<{ start: number; end: number }> = [];
  for (const m of text.matchAll(PLACEHOLDER_GLOBAL_RE)) {
    if (mintedPlaceholders.has(m[0]) && m.index !== undefined) {
      ranges.push({ start: m.index, end: m.index + m[0].length });
    }
  }
  return ranges;
}

function subtractMintedRanges(
  text: string,
  span: RuntimeDetection,
  mintedRanges: readonly { start: number; end: number }[],
): RuntimeDetection[] {
  if (span.by !== 'ner' || mintedRanges.length === 0) return [span];
  let cursor = span.start;
  const out: RuntimeDetection[] = [];
  for (const r of mintedRanges) {
    if (r.end <= cursor) continue;
    if (r.start >= span.end) break;
    if (r.start > cursor && text.slice(cursor, r.start).trim().length > 0) {
      out.push({ ...span, start: cursor, end: r.start });
    }
    cursor = Math.max(cursor, r.end);
    if (cursor >= span.end) break;
  }
  if (cursor < span.end && text.slice(cursor, span.end).trim().length > 0) {
    out.push({ ...span, start: cursor, end: span.end });
  }
  return out;
}

function overlapsForgedPlaceholder(
  text: string,
  span: Pick<RuntimeDetection, 'start' | 'end'>,
  mintedPlaceholders: ReadonlySet<string>,
): boolean {
  if (!text.includes('{{')) return false;
  for (const m of text.matchAll(PLACEHOLDER_GLOBAL_RE)) {
    if (mintedPlaceholders.has(m[0]) || m.index === undefined) continue;
    const ms = m.index;
    const me = ms + m[0].length;
    if (span.start < me && span.end > ms) return true;
  }
  return false;
}

export interface BoundedRedactionParams {
  text: string;
  detect: (candidate: string) => Promise<RuntimeDetection[]>;
  pseudonymize: (kind: PiiKind, raw: string) => string;
  audit?: PrivacyAudit[];
  maxPasses?: number;
}

/**
 * Redact detected spans with bounded multi-pass NER convergence (`maxPasses` default 3):
 * resolves context-shift secondary NER hits exposed adjacent to newly minted `{{...}}` placeholders
 * while aborting to the caller's Fail-Closed verification if non-NER rules trigger after pass 0.
 */
export async function redactWithBoundedConvergence(
  params: BoundedRedactionParams,
): Promise<{ text: string; minted: Set<string> }> {
  const maxPasses = Math.max(1, params.maxPasses ?? 3);
  const minted = new Set<string>();
  let cur = params.text;

  for (let pass = 0; pass < maxPasses; pass += 1) {
    const rawSpans = await params.detect(cur);
    let candidateSpans: RuntimeDetection[];
    if (pass === 0) {
      candidateSpans = rawSpans;
    } else {
      const remaining = rawSpans.filter((hit) => !isMintedPlaceholderNerHit(cur, hit, minted));
      if (remaining.length === 0) break;
      if (remaining.some((hit) => hit.by !== 'ner' || overlapsForgedPlaceholder(cur, hit, minted))) {
        break;
      }
      const mintedRanges = collectMintedPlaceholderRanges(cur, minted);
      candidateSpans = remaining.flatMap((span) => subtractMintedRanges(cur, span, mintedRanges));
    }

    const spans = mergeSpans(candidateSpans);
    if (spans.length === 0) break;

    let next = cur;
    for (const s of [...spans].reverse()) {
      if (s.end > next.length || s.start < 0 || s.start > s.end) {
        throw new Error('Invalid detector offset');
      }
      const placeholder = params.pseudonymize(s.kind, next.slice(s.start, s.end));
      minted.add(placeholder);
      params.audit?.push({ kind: s.kind, by: s.by, placeholder, len: s.end - s.start });
      next = next.slice(0, s.start) + placeholder + next.slice(s.end);
    }
    cur = next;
    if (PLACEHOLDER_EXACT_RE.test(cur)) break;
  }

  return { text: cur, minted };
}

type JsonPrimitive = null | boolean | number | string;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

interface JsonScalarRange {
  start: number;
  end: number;
  column: string;
  rawValue: string;
}

function collectJsonScalarRanges(json: string): JsonScalarRange[] {
  const ranges: JsonScalarRange[] = [];
  let i = 0;

  const skipWs = (): void => {
    while (i < json.length && (json[i] === ' ' || json[i] === '\t' || json[i] === '\n' || json[i] === '\r')) i++;
  };

  const readString = (): { start: number; end: number; value: string } => {
    const start = i;
    i++; // opening '"'
    while (i < json.length) {
      const ch = json[i++];
      if (ch === '\\') {
        i++;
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
    if (ch === '{') {
      i++;
      skipWs();
      if (json[i] === '}') {
        i++;
        return;
      }
      while (i < json.length) {
        skipWs();
        const key = readString();
        skipWs();
        i++; // ':'
        readValue(key.value);
        skipWs();
        if (json[i] === ',') {
          i++;
          continue;
        }
        if (json[i] === '}') {
          i++;
          break;
        }
        break;
      }
      return;
    }
    if (ch === '[') {
      i++;
      skipWs();
      if (json[i] === ']') {
        i++;
        return;
      }
      while (i < json.length) {
        readValue(column);
        skipWs();
        if (json[i] === ',') {
          i++;
          continue;
        }
        if (json[i] === ']') {
          i++;
          break;
        }
        break;
      }
      return;
    }
    const start = i;
    while (i < json.length && !',}] \t\n\r'.includes(json[i])) i++;
    const end = i;
    const raw = json.slice(start, end);
    if (column && raw !== 'null' && raw !== 'true' && raw !== 'false') {
      ranges.push({ start, end, column, rawValue: raw });
    }
  };

  readValue('');
  return ranges;
}

async function atomicWrite(target: string, content: string): Promise<void> {
  const tmp = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, content, { flag: 'wx', mode: 0o600 });
    await rename(tmp, target);
  } finally {
    await rm(tmp, { force: true });
  }
}

/** Output is the exact serialized string callers must send; never send the original object. */
function extractOutboundRowSample(
  snapshot: JsonValue,
  nonColumnKeys?: ReadonlySet<string>,
): { columns: string[]; rows: Record<string, unknown>[] } | null {
  let rawRows: unknown[] | null = null;
  if (Array.isArray(snapshot)) {
    rawRows = snapshot;
  } else if (
    snapshot &&
    typeof snapshot === 'object' &&
    Array.isArray((snapshot as Record<string, unknown>).rows)
  ) {
    rawRows = (snapshot as Record<string, unknown>).rows as unknown[];
  }
  if (!rawRows || rawRows.length === 0) return null;
  const rows: Record<string, unknown>[] = [];
  const colSet = new Set<string>();
  for (const item of rawRows.slice(0, 60)) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      rows.push(rec);
      for (const k of Object.keys(rec)) {
        if (!nonColumnKeys?.has(k)) colSet.add(k);
      }
    }
  }
  if (rows.length === 0 || colSet.size === 0) return null;
  return { columns: [...colSet], rows };
}

function appendShortPiiColumnSpan(
  spans: RuntimeDetection[],
  text: string,
  column: string,
  shortPiiCols: ReadonlyMap<string, 'NAME' | 'ACCOUNT'>,
): RuntimeDetection[] {
  const shortKind = column ? shortPiiCols.get(column) : undefined;
  if (!shortKind) return spans;
  const trimmed = text.trim();
  if (
    !trimmed ||
    isPrivacySentinel(trimmed) ||
    PLACEHOLDER_EXACT_RE.test(trimmed) ||
    columnRules(text, column).length > 0
  ) {
    return spans;
  }
  const start = text.indexOf(trimmed);
  if (start < 0) return spans;
  return [{ kind: shortKind, by: 'column-rules', column, start, end: start + trimmed.length, confidence: 1 }, ...spans];
}

export async function buildRedactedOutboundPayload(
  input: unknown,
  options: {
    key: Buffer;
    outDir: string;
    chain?: OutboundDetector;
    freeTextColumns?: ReadonlySet<string>;
    nonColumnKeys?: ReadonlySet<string>;
  },
): Promise<{ json: string; sha256: string; audit: PrivacyAudit[]; auditSummary: PrivacyAuditSummary }> {
  try {
    const chain = options.chain ?? new PrivacyChain();
    const audit: PrivacyAudit[] = [];

    // Snapshot JSON before traversing: reject getters/toJSON/non-JSON/circular objects instead of running caller code twice.
    const active = new WeakSet<object>();
    const validate = (v: unknown): void => {
      if (v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) {
        return;
      }
      const proto = typeof v === 'object' && v !== null ? Object.getPrototypeOf(v) : undefined;
      if (typeof v !== 'object' || !v || (!Array.isArray(v) && proto !== Object.prototype && proto !== null)) {
        throw new Error('Non-JSON payload');
      }
      if (active.has(v)) throw new Error('Circular payload');
      active.add(v);
      try {
        for (const d of Object.values(Object.getOwnPropertyDescriptors(v))) {
          if (d.get || d.set) throw new Error('Accessor payload');
          validate(d.value);
        }
      } finally {
        active.delete(v);
      }
    };
    validate(input);
    const snapshot = JSON.parse(JSON.stringify(input)) as JsonValue;

    const rowSample = extractOutboundRowSample(snapshot, options.nonColumnKeys);
    const shortPiiCols = rowSample
      ? await detectValueDrivenShortPiiColumns(rowSample.columns, rowSample.rows, {
          nerBackend: chain instanceof PrivacyChain ? chain.getNerBackend() : undefined,
        })
      : new Map<string, 'NAME' | 'ACCOUNT'>();
    const valueRuleSensitiveCols = new Set<string>();
    if (rowSample) {
      for (const col of rowSample.columns) {
        if (!col || columnKind(col) || isNonPiiColumn(col) || nonPiiSuffix.test(col) || freeTextColumn.test(col)) {
          continue;
        }
        const uniqueVals: string[] = [];
        const seenVals = new Set<string>();
        let hasValueRuleHit = false;
        for (const row of rowSample.rows.slice(0, 120)) {
          const raw = row[col];
          if (raw === null || raw === undefined) continue;
          const v = String(raw).trim();
          if (!v || seenVals.has(v) || isPrivacySentinel(v) || PLACEHOLDER_EXACT_RE.test(v)) continue;
          seenVals.add(v);
          uniqueVals.push(v);
          if (valueRules(v, col).length > 0) {
            hasValueRuleHit = true;
            break;
          }
          if (uniqueVals.length >= 60) break;
        }
        if (hasValueRuleHit) {
          valueRuleSensitiveCols.add(col);
          continue;
        }
        if (uniqueVals.length >= 3) {
          const bankCardHits = uniqueVals.filter((v) => validBankCard(v)).length;
          if (bankCardHits >= 3 && bankCardHits / uniqueVals.length >= 0.6) {
            valueRuleSensitiveCols.add(col);
          }
        }
      }
    }

    const scan = async (text: string, column: string, registerKnown = true): Promise<RuntimeDetection[]> => {
      const detected = await chain.detect(
        text,
        column,
        Boolean(options.freeTextColumns?.has(column)) || freeTextColumn.test(column),
        registerKnown,
      );
      const out = appendShortPiiColumnSpan(detected, text, column, shortPiiCols);
      if (column && valueRuleSensitiveCols.has(column)) {
        const trimmed = text.trim();
        if (trimmed && !PLACEHOLDER_EXACT_RE.test(trimmed)) {
          if (validBankCard(trimmed) && !out.some((d) => d.kind === 'BANK_CARD')) {
            const start = text.indexOf(trimmed);
            out.push({
              kind: 'BANK_CARD',
              by: 'value-rules',
              column,
              start,
              end: start + trimmed.length,
              confidence: 1,
            });
            if (registerKnown && chain instanceof PrivacyChain) {
              chain.known.add(trimmed, 'BANK_CARD');
            }
            return mergeSpans(out);
          }
          if (
            !out.some((d) => d.by === 'value-rules' || d.by === 'column-rules') &&
            PROVEN_COL_PARTIAL_MASK_RE.test(trimmed) &&
            trimmed.includes('*') &&
            !isPrivacySentinel(trimmed)
          ) {
            const start = text.indexOf(trimmed);
            out.push({
              kind: 'ACCOUNT',
              by: 'value-rules',
              column,
              start,
              end: start + trimmed.length,
              confidence: 1,
            });
            if (registerKnown && chain instanceof PrivacyChain) {
              chain.known.add(trimmed, 'ACCOUNT');
            }
            return mergeSpans(out);
          }
        }
      }
      return out;
    };

    const fingerprints = new Map<string, string>();
    const trackPseudonym = (kind: PiiKind, raw: string): string => {
      const { placeholder, digest } = pseudonymWithDigest(kind, raw, options.key);
      const existing = fingerprints.get(placeholder);
      if (existing !== undefined && existing !== digest) {
        throw new ContractError('OUTBOUND_BLOCKED', 'Pseudonym collision');
      }
      fingerprints.set(placeholder, digest);
      return placeholder;
    };

    const visit = async (v: JsonValue, column: string, transform: boolean): Promise<JsonValue> => {
      if (v === null || typeof v === 'boolean') return v;
      if (typeof v === 'string' || typeof v === 'number') {
        const text = String(v);
        if (!transform) {
          if (typeof chain.seed === 'function') {
            await chain.seed(
              text,
              column,
              Boolean(options.freeTextColumns?.has(column)) || freeTextColumn.test(column),
            );
          } else {
            await scan(text, column);
          }
          const shortKind = column ? shortPiiCols.get(column) : undefined;
          if (shortKind && chain instanceof PrivacyChain) {
            chain.known.addExplicit(text, shortKind);
          }
          if (column && valueRuleSensitiveCols.has(column) && chain instanceof PrivacyChain) {
            const trimmed = text.trim();
            if (trimmed && !PLACEHOLDER_EXACT_RE.test(trimmed)) {
              if (validBankCard(trimmed)) {
                chain.known.addExplicit(trimmed, 'BANK_CARD');
              } else if (
                PROVEN_COL_PARTIAL_MASK_RE.test(trimmed) &&
                trimmed.includes('*') &&
                !isPrivacySentinel(trimmed)
              ) {
                chain.known.addExplicit(trimmed, 'ACCOUNT');
              }
            }
          }
          return v;
        }
        const colIsFreeText =
          Boolean(options.freeTextColumns?.has(column)) || freeTextColumn.test(column);
        const canTriggerSecondaryNer =
          colIsFreeText && (!(chain instanceof PrivacyChain) || Boolean(chain.getNerBackend()));
        const { text: redacted } = await redactWithBoundedConvergence({
          text,
          detect: (candidate) => scan(candidate, column, false),
          pseudonymize: trackPseudonym,
          audit,
          maxPasses: canTriggerSecondaryNer ? 3 : 1,
        });
        return redacted !== text ? redacted : v;
      }
      if (Array.isArray(v)) return Promise.all(v.map((x) => visit(x, column, transform)));
      const out: Record<string, JsonValue> = Object.create(null);
      for (const [k, x] of Object.entries(v)) {
        const safeKey = String(await visit(k, '', transform));
        if (Object.hasOwn(out, safeKey)) throw new Error('Redacted key collision');
        const childCol = options.nonColumnKeys?.has(k) ? '' : k;
        out[safeKey] = await visit(x, childCol, transform);
      }
      return out;
    };

    await visit(snapshot, '', false); // Register all deterministic known values before transforming any column.
    const payload = await visit(snapshot, '', true);
    const json = JSON.stringify(payload);

    // Rewalk parsed values with real column context and free-text NER enabled (read-only, no known mutation).
    const verify = async (v: JsonValue, column = ''): Promise<void> => {
      if (typeof v === 'string' || typeof v === 'number') {
        const str = String(v);
        const hits = (await scan(str, column, false)).filter(
          (hit) => !isMintedPlaceholderNerHit(str, hit, fingerprints),
        );
        if (hits.length) throw new Error('Residual PII');
      } else if (Array.isArray(v)) {
        for (const x of v) await verify(x, column);
      } else if (v && typeof v === 'object') {
        for (const [k, x] of Object.entries(v)) {
          await verify(k);
          const childCol = options.nonColumnKeys?.has(k) ? '' : k;
          await verify(x, childCol);
        }
      }
    };
    await verify(JSON.parse(json) as JsonValue);

    // Whole-JSON recheck runs deterministic rules + known values (freeText=false, read-only).
    // Exempt only value-rule hits (never ID_CARD/EMAIL/known-values) strictly inside verified non-PII column scalar values.
    const jsonHits = await chain.detect(json, '', false, false);
    if (jsonHits.length) {
      const ranges = collectJsonScalarRanges(json);
      for (const hit of jsonHits) {
        if (hit.by !== 'value-rules' || hit.kind === 'ID_CARD' || hit.kind === 'EMAIL') {
          throw new Error('Residual PII');
        }
        const owner = ranges.find(
          (r) =>
            hit.start >= r.start &&
            hit.end <= r.end &&
            isNonPiiColumn(r.column) &&
            isNonPiiScalarValue(r.rawValue),
        );
        if (!owner || valueRules(owner.rawValue, owner.column).length > 0) {
          throw new Error('Residual PII');
        }
      }
    }

    const sha256 = createHash('sha256').update(json).digest('hex');
    await mkdir(options.outDir, { recursive: true });
    await atomicWrite(join(options.outDir, 'outbound_payload.json'), json);
    await atomicWrite(join(options.outDir, 'outbound_payload.sha256'), sha256 + '\n');
    await atomicWrite(join(options.outDir, 'outbound_audit.json'), JSON.stringify(audit));
    return { json, sha256, audit, auditSummary: summarizePrivacyAudit(audit) };
  } catch {
    throw new ContractError('OUTBOUND_BLOCKED', 'Outbound privacy checks failed');
  }
}
