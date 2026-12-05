import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PiiKind } from '../../contracts/privacy.js';
import { mergeSpans } from '../merge.js';
import { verifyAstrLinkModel } from './manifest.js';
import { checkedSpans, NerCache, type NerSpan } from './cache.js';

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
      active.span.end = t.end;
      active.span.confidence = Math.min(active.span.confidence, confidence);
    } else {
      const span: NerSpan = { kind, start: t.start, end: t.end, confidence };
      active = { span, rawLabel };
      spans.push(span);
    }
  });
  return spans;
}

/** Run BIO decoding over overlapping token windows and deduplicate overlaps via mergeSpans. */
export async function runSlidingWindowInference(
  tokens: readonly Token[],
  runWindow: (windowTokens: Token[]) => Promise<ArrayLike<number>>,
  threshold = 0.8,
  windowSize = 510,
  stride = 448,
): Promise<NerSpan[]> {
  const out: NerSpan[] = [];
  for (let offset = 0; offset < tokens.length; offset += stride) {
    const part = tokens.slice(offset, offset + windowSize);
    const all: Token[] = [{ id: 0, start: 0, end: 0 }, ...part, { id: 2, start: 0, end: 0 }];
    const logits = await runWindow(all);
    out.push(...aggregateBio(all, logits, threshold));
    if (offset + windowSize >= tokens.length) break;
  }
  // Prefer higher-confidence prediction when identical [start, end) appears in adjacent windows.
  out.sort((a, b) => b.confidence - a.confidence);
  return mergeSpans(out);
}

export class LocalNerRuntime implements LocalNerBackend {
  constructor(
    private readonly backend: LocalNerBackend,
    private readonly cache?: NerCache,
    private readonly onClose?: () => Promise<void>,
  ) {}

  async infer(text: string): Promise<NerSpan[]> {
    const cached = await this.cache?.get(text);
    if (cached) return cached;
    const result = checkedSpans(await this.backend.infer(text), text.length);
    await this.cache?.set(text, result);
    return result;
  }

  async close(): Promise<void> {
    if (this.onClose) await this.onClose();
    else await this.backend.close?.();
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
    create(path: string, options: { executionProviders: string[] }): Promise<OnnxSessionLike>;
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
  const threshold = options.threshold ?? 0.8;
  if (threshold < 0 || threshold > 1 || !Number.isFinite(threshold)) {
    throw new Error('Invalid NER threshold');
  }
  const cache = options.cache?.scoped(`thr=${threshold}`);
  if (options.backend) return new LocalNerRuntime(options.backend, cache);
  await verifyAstrLinkModel(dir);
  const ortName = 'onnxruntime-node';
  let ort: OnnxRuntimeModule;
  try {
    ort = (await import(ortName)) as OnnxRuntimeModule;
  } catch {
    throw new Error(
      'Install optional onnxruntime-node in the host environment, or inject a local backend for offline tests',
    );
  }
  // AstrLink v0.1.3 ships a precompiled SentencePiece normalizer and Unigram vocabulary.
  // A host tokenizer must preserve original UTF-16 offsets; silently substituting WordPiece is unsafe.
  const tokenizer = JSON.parse(await readFile(join(dir, 'tokenizer.json'), 'utf8')) as {
    model: { type: string };
  };
  if (!options.tokenize) {
    throw new Error(
      `AstrLink ${tokenizer.model.type} requires an injected local tokenizer with original UTF-16 offsets (HF tokenizer); WordPiece is not compatible`,
    );
  }
  const tokenize = options.tokenize;
  const session = await ort.InferenceSession.create(join(dir, 'model_int8.onnx'), {
    executionProviders: ['cpu'],
  });
  return new LocalNerRuntime(
    {
      async infer(text) {
        const tokens = await tokenize(text);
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
