import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { PiiKind } from '../../contracts/privacy.js';

export interface NerSpan {
  kind: PiiKind;
  start: number;
  end: number;
  confidence: number;
}

const kinds = new Set<string>(['PHONE', 'EMAIL', 'ID_CARD', 'BANK_CARD', 'NAME', 'ADDRESS', 'ACCOUNT']);

export function checkedSpans(value: unknown, length: number): NerSpan[] {
  if (!Array.isArray(value)) throw new Error('Invalid local NER output');
  return value.map((s) => {
    if (
      !s ||
      typeof s !== 'object' ||
      !kinds.has((s as { kind?: unknown }).kind as string) ||
      !Number.isInteger((s as { start?: unknown }).start) ||
      !Number.isInteger((s as { end?: unknown }).end) ||
      (s as NerSpan).start < 0 ||
      (s as NerSpan).end <= (s as NerSpan).start ||
      (s as NerSpan).end > length ||
      !Number.isFinite((s as { confidence?: unknown }).confidence) ||
      (s as NerSpan).confidence < 0 ||
      (s as NerSpan).confidence > 1
    ) {
      throw new Error('Invalid local NER span');
    }
    const span = s as NerSpan;
    return { kind: span.kind, start: span.start, end: span.end, confidence: span.confidence };
  });
}

export class NerCache {
  constructor(
    private readonly dir: string,
    private readonly namespace: string,
  ) {}

  scoped(suffix: string): NerCache {
    return new NerCache(this.dir, `${this.namespace}:${suffix}`);
  }

  private path(text: string): string {
    return join(
      this.dir,
      createHash('sha256').update(this.namespace).digest('hex'),
      createHash('sha256').update(text).digest('hex') + '.json',
    );
  }

  async get(text: string): Promise<NerSpan[] | undefined> {
    try {
      return checkedSpans(JSON.parse(await readFile(this.path(text), 'utf8')), text.length);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new Error('Invalid local NER cache');
    }
  }

  async set(text: string, spans: NerSpan[]): Promise<void> {
    const target = this.path(text);
    const payload = JSON.stringify(checkedSpans(spans, text.length));
    await mkdir(dirname(target), { recursive: true });
    const tmp = `${target}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, payload, { flag: 'wx', mode: 0o600 });
      await rename(tmp, target);
    } finally {
      await rm(tmp, { force: true });
    }
  }
}
