import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, open, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { PiiKind, PrivacyDecision } from '../contracts/privacy.js';
import { ContractError } from '../contracts/envelope.js';
import { maskPartialColumn } from './transforms.js';

async function readVerifiedKey(path: string): Promise<Buffer> {
  const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await f.stat();
    if (!stat.isFile() || (stat.mode & 0o7777) !== 0o600) {
      throw new Error('Privacy key must be a regular file with mode 0600');
    }
    const key = await f.readFile();
    if (key.length !== 32) throw new Error('Privacy key must be 32 bytes');
    return key;
  } finally {
    await f.close();
  }
}

export async function loadOrCreateKey(path: string): Promise<Buffer> {
  try {
    return await readVerifiedKey(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  const tmp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    const f = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      await f.writeFile(randomBytes(32));
    } finally {
      await f.close();
    }
    try {
      await link(tmp, path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  } finally {
    await unlink(tmp).catch((e) => {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    });
  }
  return readVerifiedKey(path);
}

export function pseudonymWithDigest(kind: PiiKind, value: string, key: Buffer): { placeholder: string; digest: string } {
  if (key.length < 32) throw new Error('Privacy key must contain at least 32 bytes');
  const bytes = createHmac('sha256', key).update(kind).update(Buffer.from([0])).update(value).digest();
  let bits = 0;
  let acc = 0;
  let out = '';
  for (const b of bytes.subarray(0, 5)) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += 'abcdefghijklmnopqrstuvwxyz234567'[(acc >>> bits) & 31];
    }
  }
  return { placeholder: `{{${kind}_${out}}}`, digest: bytes.toString('hex') };
}

export function pseudonym(kind: PiiKind, value: string, key: Buffer): string {
  return pseudonymWithDigest(kind, value, key).placeholder;
}

/** Detect the unavoidable 40-bit truncation collision; never silently change cardinality. No raw-value reverse map. */
export function pseudonymizeColumn(
  values: readonly (string | null)[],
  kind: PiiKind,
  key: Buffer,
): (string | null)[] {
  if (key.length < 32) throw new Error('Privacy key must contain at least 32 bytes');
  const fingerprints = new Map<string, string>();
  return values.map((v) => {
    if (v === null) return null;
    const { placeholder, digest } = pseudonymWithDigest(kind, v, key);
    const existing = fingerprints.get(placeholder);
    if (existing !== undefined && existing !== digest) {
      throw new ContractError('OUTBOUND_BLOCKED', 'Pseudonym collision');
    }
    fingerprints.set(placeholder, digest);
    return placeholder;
  });
}

export function applyColumnDecision(
  values: readonly (string | null)[],
  kind: PiiKind,
  decision: PrivacyDecision,
  key: Buffer,
  authorizeExpose?: () => void,
): (string | null)[] | undefined {
  if (decision === 'force_exclude') return undefined;
  if (decision === 'pseudonymize') return pseudonymizeColumn(values, kind, key);
  if (decision === 'mask_partial') return maskPartialColumn(values, kind);
  if (decision !== 'allow_expose' || !authorizeExpose) {
    throw new ContractError('CAPABILITY_REQUIRED', 'Human capability required');
  }
  authorizeExpose();
  return [...values];
}
