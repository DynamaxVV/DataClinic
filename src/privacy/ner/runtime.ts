import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { PiiKind } from '../../contracts/privacy.js';
import {
  ASTRLINK_MANIFEST,
  readVerifiedAstrLinkModel,
  verifyAstrLinkModelSync,
} from './manifest.js';
import { checkedSpans, NerCache, type NerSpan } from './cache.js';
import { loadAstrLinkTokenizerFromBuffer } from './tokenizer.js';

export interface LocalNerBackend {
  infer(text: string): Promise<NerSpan[]>;
  close?(): Promise<void>;
}

/** Optional future stdio adapter. No process is spawned by the default runtime. */
export interface PfServeBackend extends LocalNerBackend {
  readonly transport: 'stdio-little-endian';
  close(): Promise<void>;
}

export interface Token {
  id: number;
  start: number;
  end: number;
}

/** Greedy WordPiece for explicitly WordPiece vocabularies; not used for AstrLink's Unigram model. */
export function wordPiece(text: string, vocab: Record<string, number>, unk = 100): Token[] {
  const out: Token[] = [];
  for (const m of text.matchAll(/[\p{Script=Han}]|[\p{L}\p{N}]+|[^\s]/gu)) {
    const word = m[0];
    const pieces: Token[] = [];
    let start = 0;
    while (start < word.length) {
      let end = word.length;
      while (end > start) {
        const piece = (start ? '##' : '') + word.slice(start, end);
        if (Object.hasOwn(vocab, piece) && typeof vocab[piece] === 'number') break;
        end--;
      }
      if (end === start) {
        pieces.splice(0, pieces.length, { id: unk, start: m.index!, end: m.index! + word.length });
        break;
      }
      const piece = (start ? '##' : '') + word.slice(start, end);
      pieces.push({ id: vocab[piece], start: m.index! + start, end: m.index! + end });
      start = end;
    }
    out.push(...pieces);
  }
  return out;
}

const labels = [
  'O',
  'B-email',
  'I-email',
  'B-phone',
  'I-phone',
  'B-account',
  'I-account',
  'B-payment_card',
  'I-payment_card',
  'B-ip_address',
  'I-ip_address',
  'B-url',
  'I-url',
  'B-common_secret',
  'I-common_secret',
  'B-private_address',
  'I-private_address',
  'B-private_date',
  'I-private_date',
  'B-private_person',
  'I-private_person',
] as const;

const kindMap: Record<string, PiiKind> = {
  email: 'EMAIL',
  phone: 'PHONE',
  account: 'ACCOUNT',
  payment_card: 'BANK_CARD',
  private_address: 'ADDRESS',
  private_person: 'NAME',
  common_secret: 'ACCOUNT',
  ip_address: 'ADDRESS',
  url: 'ADDRESS',
  private_date: 'ACCOUNT',
};

export function aggregateBio(tokens: Token[], logits: ArrayLike<number>, threshold = 0.8): NerSpan[] {
  if (threshold < 0 || threshold > 1 || !Number.isFinite(threshold)) {
    throw new Error('Invalid NER threshold');
  }
  if (logits.length !== tokens.length * labels.length) {
    throw new Error('Invalid local NER tensor shape');
  }
  const spans: NerSpan[] = [];
  let active: { span: NerSpan; rawLabel: string } | undefined;
  tokens.forEach((t, i) => {
    const row = Array.from({ length: labels.length }, (_, j) => Number(logits[i * labels.length + j]));
    if (row.some((n) => !Number.isFinite(n))) throw new Error('Invalid NER logits');
    const max = Math.max(...row);
    const idx = row.indexOf(max);
    const confidence = 1 / row.reduce((s, n) => s + Math.exp(n - max), 0);
    const label = labels[idx];
    const rawLabel = label.slice(2);
    const kind = Object.hasOwn(kindMap, rawLabel) ? kindMap[rawLabel] : undefined;
    if (!kind || confidence < threshold || t.end <= t.start) {
      active = undefined;
      return;
    }
    if (label[0] === 'I' && active?.rawLabel === rawLabel) {
      active.span.end = Math.max(active.span.end, t.end);
      active.span.confidence = Math.min(active.span.confidence, confidence);
    } else {
      const span: NerSpan = { kind, start: t.start, end: t.end, confidence };
      active = { span, rawLabel };
      spans.push(span);
    }
  });
  return spans;
}

function coalesceSameKindOverlaps(spans: readonly NerSpan[]): NerSpan[] {
  // First deduplicate exact [kind, start, end) hits across overlapping windows by highest confidence.
  const exactMap = new Map<string, NerSpan>();
  for (const s of spans) {
    const key = `${s.kind}:${s.start}:${s.end}`;
    const existing = exactMap.get(key);
    if (!existing || s.confidence > existing.confidence) {
      exactMap.set(key, { ...s });
    }
  }

  const byKind = new Map<PiiKind, NerSpan[]>();
  for (const s of exactMap.values()) {
    let list = byKind.get(s.kind);
    if (!list) {
      list = [];
      byKind.set(s.kind, list);
    }
    list.push(s);
  }

  // Coalesce remaining partial overlaps of the same kind conservatively with Math.min confidence
  // so a high-confidence head never inflates a lower-confidence tail extension.
  const coalesced: NerSpan[] = [];
  for (const list of byKind.values()) {
    const sorted = list.sort((a, b) => a.start - b.start || b.end - a.end);
    for (const s of sorted) {
      const prev = coalesced[coalesced.length - 1];
      if (prev && prev.kind === s.kind && s.start < prev.end) {
        prev.end = Math.max(prev.end, s.end);
        prev.confidence = Math.min(prev.confidence, s.confidence);
      } else {
        coalesced.push({ ...s });
      }
    }
  }
  return coalesced;
}

function addClaimedInterval(claimed: Array<[number, number]>, start: number, end: number): void {
  claimed.push([start, end]);
  claimed.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const [s, e] of claimed) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1]) {
      last[1] = Math.max(last[1], e);
    } else {
      merged.push([s, e]);
    }
  }
  claimed.splice(0, claimed.length, ...merged);
}

function resolveCrossKindOverlaps(spans: readonly NerSpan[]): NerSpan[] {
  const prioritized = [...spans].sort(
    (a, b) => b.confidence - a.confidence || b.end - b.start - (a.end - a.start) || a.start - b.start,
  );
  const claimed: Array<[number, number]> = [];
  const kept: NerSpan[] = [];

  for (const candidate of prioritized) {
    let remStart = candidate.start;
    const remEnd = candidate.end;
    let emitted = false;

    for (const [cs, ce] of claimed) {
      if (ce <= remStart) continue;
      if (cs >= remEnd) break;
      if (cs > remStart) {
        kept.push({ kind: candidate.kind, start: remStart, end: cs, confidence: candidate.confidence });
        emitted = true;
      }
      remStart = Math.max(remStart, ce);
      if (remStart >= remEnd) break;
    }
    if (remStart < remEnd) {
      kept.push({ kind: candidate.kind, start: remStart, end: remEnd, confidence: candidate.confidence });
      emitted = true;
    }
    if (emitted) {
      addClaimedInterval(claimed, candidate.start, candidate.end);
    }
  }

  return kept.sort((a, b) => a.start - b.start || a.end - b.end);
}

/** Run BIO decoding over overlapping token windows, coalesce same-kind overlaps, and resolve cross-kind conflicts without dropping uncovered tails. */
export async function runSlidingWindowInference(
  tokens: readonly Token[],
  runWindow: (windowTokens: Token[]) => Promise<ArrayLike<number>>,
  threshold = 0.8,
  windowSize = 510,
  stride = 448,
): Promise<NerSpan[]> {
  if (!Number.isInteger(windowSize) || windowSize <= 0 || !Number.isInteger(stride) || stride <= 0) {
    throw new Error('Invalid NER sliding window parameters');
  }
  const out: NerSpan[] = [];
  for (let offset = 0; offset < tokens.length; offset += stride) {
    const part = tokens.slice(offset, offset + windowSize);
    const all: Token[] = [{ id: 0, start: 0, end: 0 }, ...part, { id: 2, start: 0, end: 0 }];
    const logits = await runWindow(all);
    out.push(...aggregateBio(all, logits, threshold));
    if (offset + windowSize >= tokens.length) break;
  }
  const coalesced = coalesceSameKindOverlaps(out);
  return resolveCrossKindOverlaps(coalesced);
}

export class LocalNerRuntime implements LocalNerBackend {
  private closed = false;
  private closePromise?: Promise<void>;
  private readonly inFlight = new Set<Promise<unknown>>();

  constructor(
    private readonly backend: LocalNerBackend,
    private readonly cache?: NerCache,
    private readonly onClose?: () => Promise<void>,
  ) {}

  async infer(text: string): Promise<NerSpan[]> {
    if (this.closed) throw new Error('Local NER runtime is closed');
    const run = (async (): Promise<NerSpan[]> => {
      const cached = await this.cache?.get(text);
      if (cached) return cached;
      if (this.closed) throw new Error('Local NER runtime is closed');
      const result = checkedSpans(await this.backend.infer(text), text.length);
      await this.cache?.set(text, result);
      return result;
    })();
    this.inFlight.add(run);
    try {
      return await run;
    } finally {
      this.inFlight.delete(run);
    }
  }

  close(): Promise<void> {
    this.closed = true;
    if (!this.closePromise) {
      this.closePromise = (async () => {
        if (this.inFlight.size > 0) {
          await Promise.allSettled([...this.inFlight]);
        }
        if (this.onClose) await this.onClose();
        else await this.backend.close?.();
      })();
    }
    return this.closePromise;
  }
}

interface OnnxSessionLike {
  inputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<{ logits: { data: ArrayLike<number> } }>;
  release?(): Promise<void>;
  close?(): Promise<void>;
}

interface OnnxRuntimeModule {
  InferenceSession: {
    create(
      model: string | Uint8Array,
      options: {
        executionProviders: string[];
        externalData?: ReadonlyArray<{ path: string; data: Uint8Array }>;
      },
    ): Promise<OnnxSessionLike>;
  };
  Tensor: new (type: 'int64', data: BigInt64Array, dims: [number, number]) => unknown;
}

/** Reads only local files. Optional native packages are never installed or fetched automatically. */
export async function createAstrLinkRuntime(
  dir: string,
  options: {
    mode: 'offline' | 'online';
    backend?: LocalNerBackend;
    cache?: NerCache;
    tokenize?: (text: string) => Promise<Token[]>;
    threshold?: number;
  },
): Promise<LocalNerRuntime> {
  if (options.mode !== 'offline' && options.mode !== 'online') {
    throw new Error('Invalid NER mode');
  }
  const threshold = options.threshold ?? 0.8;
  if (threshold < 0 || threshold > 1 || !Number.isFinite(threshold)) {
    throw new Error('Invalid NER threshold');
  }
  const cache = options.cache?.scoped(`thr=${threshold}`);
  if (options.backend) return new LocalNerRuntime(options.backend, cache);
  const verifiedFiles = await readVerifiedAstrLinkModel(dir);
  const modelBytes = verifiedFiles.get('model_int8.onnx');
  const dataBytes = verifiedFiles.get('model_int8.onnx_data');
  const tokenizerBytes = verifiedFiles.get('tokenizer.json');
  if (!modelBytes || !dataBytes || !tokenizerBytes) {
    throw new Error('Local NER model integrity check failed');
  }
  const ortName = 'onnxruntime-node';
  let ort: OnnxRuntimeModule;
  try {
    ort = (await import(ortName)) as OnnxRuntimeModule;
  } catch {
    throw new Error(
      'Install optional onnxruntime-node in the host environment, or inject a local backend for offline tests',
    );
  }
  const tokenize = options.tokenize ?? (await loadAstrLinkTokenizerFromBuffer(tokenizerBytes));
  const session = await ort.InferenceSession.create(modelBytes, {
    executionProviders: ['cpu'],
    externalData: [{ path: 'model_int8.onnx_data', data: dataBytes }],
  });
  return new LocalNerRuntime(
    {
      async infer(text) {
        const tokens = await tokenize(text);
        if (tokens.length === 0) return [];
        return runSlidingWindowInference(
          tokens,
          async (all) => {
            const tensor = (values: number[]) =>
              new ort.Tensor('int64', BigInt64Array.from(values.map(BigInt)), [1, all.length]);
            const feeds: Record<string, unknown> = {
              input_ids: tensor(all.map((t) => t.id)),
              attention_mask: tensor(all.map(() => 1)),
            };
            if (session.inputNames.includes('token_type_ids')) {
              feeds.token_type_ids = tensor(all.map(() => 0));
            }
            const result = await session.run(feeds);
            return result.logits.data;
          },
          threshold,
        );
      },
    },
    cache,
    async () => {
      if (typeof session.release === 'function') await session.release();
      else if (typeof session.close === 'function') await session.close();
    },
  );
}

/**
 * Resolve the local verified AstrLink Guard model directory without ever downloading.
 * Order: explicitDir -> DATACLINIC_NER_MODEL_DIR -> ${CRAFT_CACHE_ROOT}/dataclinic/models/astrlink-guard
 * -> /Volumes/E/cache/dataclinic/models/astrlink-guard -> local user cache fallbacks.
 */
export function resolveAstrLinkModelDir(explicitDir?: string): string | undefined {
  const craftRoot = process.env.CRAFT_CACHE_ROOT?.trim();
  const xdgCache = process.env.XDG_CACHE_HOME?.trim() || join(homedir(), '.cache');
  const localAppData = process.env.LOCALAPPDATA?.trim();
  const candidates = [
    explicitDir,
    process.env.DATACLINIC_NER_MODEL_DIR,
    craftRoot ? join(craftRoot, 'dataclinic', 'models', 'astrlink-guard') : undefined,
    '/Volumes/E/cache/dataclinic/models/astrlink-guard',
    join(xdgCache, 'dataclinic', 'models', 'astrlink-guard'),
    localAppData ? join(localAppData, 'DataClinic', 'models', 'astrlink-guard') : undefined,
  ];
  const seen = new Set<string>();
  for (const raw of candidates) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    const candidate = resolve(trimmed);
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      verifyAstrLinkModelSync(candidate);
      return candidate;
    } catch {
      // Skip missing or unverified candidates.
    }
  }
  return undefined;
}

export function defaultAstrLinkCacheDir(): string {
  const craftRoot = process.env.CRAFT_CACHE_ROOT?.trim();
  if (craftRoot) return join(craftRoot, 'dataclinic', 'ner-cache');
  const xdgCache = process.env.XDG_CACHE_HOME?.trim() || join(homedir(), '.cache');
  return join(xdgCache, 'dataclinic', 'ner-cache');
}

export async function createLocalAstrLinkNer(options?: {
  modelDir?: string;
  cachePath?: string;
  cache?: NerCache;
  threshold?: number;
  mode?: 'offline' | 'online';
}): Promise<LocalNerRuntime> {
  const mode = options?.mode ?? 'offline';
  if (mode !== 'offline' && mode !== 'online') {
    throw new Error('Invalid NER mode');
  }
  const dir = options?.modelDir !== undefined ? options.modelDir : resolveAstrLinkModelDir();
  if (!dir) {
    throw new Error(
      'Verified AstrLink Guard model not found; install it with "npx tsx scripts/pull-ner-model.ts --from-local <dir>" or "--online"',
    );
  }
  const cache =
    options?.cache ??
    new NerCache(
      options?.cachePath ?? defaultAstrLinkCacheDir(),
      `astrlink-guard:${ASTRLINK_MANIFEST.revision}`,
    );
  return createAstrLinkRuntime(dir, {
    mode,
    cache,
    threshold: options?.threshold,
  });
}
