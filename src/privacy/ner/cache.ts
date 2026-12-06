import { createHmac, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { PiiKind } from '../../contracts/privacy.js';
import { loadOrCreateKey } from '../pseudonym.js';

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

async function readRegularUtf8File(filePath: string): Promise<string> {
  const f = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = await f.stat();
    if (!st.isFile()) {
      throw new Error('Invalid local NER cache');
    }
    return await f.readFile('utf8');
  } finally {
    await f.close();
  }
}

export class NerCache {
  private keyPromise?: Promise<Buffer>;

  constructor(
    private readonly dir: string,
    private readonly namespace: string,
  ) {}

  scoped(suffix: string): NerCache {
    return new NerCache(this.dir, `${this.namespace}:${suffix}`);
  }

  private keyDirPath(): string {
    return join(this.dir, '.key');
  }

  private keyFilePath(): string {
    return join(this.keyDirPath(), 'hmac.key');
  }

  private async ensureKey(): Promise<Buffer> {
    if (!this.keyPromise) {
      this.keyPromise = (async () => {
        await mkdir(this.dir, { recursive: true, mode: 0o700 });
        await chmod(this.dir, 0o700);
        await mkdir(this.keyDirPath(), { recursive: true, mode: 0o700 });
        await chmod(this.keyDirPath(), 0o700);
        return loadOrCreateKey(this.keyFilePath());
      })();
      this.keyPromise.catch(() => {
        this.keyPromise = undefined;
      });
    }
    return this.keyPromise;
  }

  private async readExistingKey(): Promise<Buffer | undefined> {
    if (this.keyPromise) return this.keyPromise;
    try {
      const f = await open(this.keyFilePath(), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const st = await f.stat();
        if (!st.isFile() || (st.mode & 0o7777) !== 0o600) {
          throw new Error('Invalid local NER cache');
        }
        const key = await f.readFile();
        if (key.length !== 32) throw new Error('Invalid local NER cache');
        this.keyPromise = Promise.resolve(key);
        return key;
      } finally {
        await f.close();
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new Error('Invalid local NER cache');
    }
  }

  private computePath(key: Buffer, text: string): string {
    const nsHash = createHmac('sha256', key).update('ns\0').update(this.namespace).digest('hex');
    const textHash = createHmac('sha256', key).update('text\0').update(text).digest('hex');
    return join(this.dir, nsHash, `${textHash}.json`);
  }

  async get(text: string): Promise<NerSpan[] | undefined> {
    try {
      const key = await this.readExistingKey();
      if (!key) return undefined;
      const raw = await readRegularUtf8File(this.computePath(key, text));
      return checkedSpans(JSON.parse(raw), text.length);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new Error('Invalid local NER cache');
    }
  }

  async set(text: string, spans: NerSpan[]): Promise<void> {
    const key = await this.ensureKey();
    const target = this.computePath(key, text);
    const payload = JSON.stringify(checkedSpans(spans, text.length));
    const nsDir = dirname(target);
    await mkdir(nsDir, { recursive: true, mode: 0o700 });
    await chmod(nsDir, 0o700);
    const tmp = `${target}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, payload, { flag: 'wx', mode: 0o600 });
      await rename(tmp, target);
    } finally {
      await rm(tmp, { force: true });
    }
  }
}
