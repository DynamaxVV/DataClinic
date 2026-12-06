import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Detection } from '../contracts/privacy.js';
import { ContractError } from '../contracts/envelope.js';
import { PrivacyChain, type RuntimeDetection } from './index.js';
import { freeTextColumn, isNonPiiColumn, isNonPiiScalarValue } from './detectors/column-rules.js';
import { valueRules } from './detectors/value-rules.js';
import { pseudonymWithDigest } from './pseudonym.js';
import { mergeSpans } from './merge.js';

export type PrivacyAudit = Pick<Detection, 'kind' | 'by'> & { placeholder: string; len: number };
export interface OutboundDetector {
  detect(text: string, column?: string, freeText?: boolean, registerKnown?: boolean): Promise<RuntimeDetection[]>;
  seed?(text: string, column?: string, freeText?: boolean): Promise<void>;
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
export async function buildRedactedOutboundPayload(
  input: unknown,
  options: {
    key: Buffer;
    outDir: string;
    chain?: OutboundDetector;
    freeTextColumns?: ReadonlySet<string>;
  },
): Promise<{ json: string; sha256: string; audit: PrivacyAudit[] }> {
  try {
    const chain = options.chain ?? new PrivacyChain();
    const audit: PrivacyAudit[] = [];

    // Snapshot JSON before traversing: reject getters/toJSON/non-JSON/circular objects instead of running caller code twice.
    const active = new WeakSet<object>();
    const validate = (v: unknown): void => {
      if (v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) {
        return;
      }
      if (typeof v !== 'object' || !v || (!Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype)) {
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

    const scan = async (text: string, column: string, registerKnown = true): Promise<RuntimeDetection[]> =>
      chain.detect(
        text,
        column,
        Boolean(options.freeTextColumns?.has(column)) || freeTextColumn.test(column),
        registerKnown,
      );

    const fingerprints = new Map<string, string>();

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
          return v;
        }
        const spans = mergeSpans(await scan(text, column, false));
        let out = text;
        for (const s of [...spans].reverse()) {
          if (s.end > text.length) throw new Error('Invalid detector offset');
          const { placeholder, digest } = pseudonymWithDigest(s.kind, text.slice(s.start, s.end), options.key);
          const existing = fingerprints.get(placeholder);
          if (existing !== undefined && existing !== digest) {
            throw new ContractError('OUTBOUND_BLOCKED', 'Pseudonym collision');
          }
          fingerprints.set(placeholder, digest);
          audit.push({ kind: s.kind, by: s.by, placeholder, len: s.end - s.start });
          out = out.slice(0, s.start) + placeholder + out.slice(s.end);
        }
        return spans.length ? out : v;
      }
      if (Array.isArray(v)) return Promise.all(v.map((x) => visit(x, column, transform)));
      const out: Record<string, JsonValue> = Object.create(null);
      for (const [k, x] of Object.entries(v)) {
        const safeKey = String(await visit(k, '', transform));
        if (Object.hasOwn(out, safeKey)) throw new Error('Redacted key collision');
        out[safeKey] = await visit(x, k, transform);
      }
      return out;
    };

    await visit(snapshot, '', false); // Register all deterministic known values before transforming any column.
    const payload = await visit(snapshot, '', true);
    const json = JSON.stringify(payload);

    // Rewalk parsed values with real column context and free-text NER enabled (read-only, no known mutation).
    const verify = async (v: JsonValue, column = ''): Promise<void> => {
      if (typeof v === 'string' || typeof v === 'number') {
        if ((await scan(String(v), column, false)).length) throw new Error('Residual PII');
      } else if (Array.isArray(v)) {
        for (const x of v) await verify(x, column);
      } else if (v && typeof v === 'object') {
        for (const [k, x] of Object.entries(v)) {
          await verify(k);
          await verify(x, k);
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
    return { json, sha256, audit };
  } catch {
    throw new ContractError('OUTBOUND_BLOCKED', 'Outbound privacy checks failed');
  }
}
