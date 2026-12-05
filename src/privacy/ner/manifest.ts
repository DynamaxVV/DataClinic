import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, posix, resolve, sep } from 'node:path';

// Source: yetone/magpie internal/pii/astrlink.go; upstream QuantumNous/astrlink-guard v0.1.3.
export const ASTRLINK_MANIFEST = {
  repository: 'QuantumNous/astrlink-guard',
  license: 'Apache-2.0',
  revision: '7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4',
  files: [
    {
      path: 'int8/model_int8.onnx',
      size: 330781,
      sha256: '0a070d3113615e33ba3b84d6bd486f663a377c04c4b056e7381732179f51832a',
    },
    {
      path: 'int8/model_int8.onnx_data',
      size: 37124608,
      sha256: '0ba34216ceead01e0ae2dfd8e46d52b67e7aee80b04f722d9b758613a91c0067',
    },
    {
      path: 'int8/tokenizer.json',
      size: 1502881,
      sha256: '0cf3b235ef125658015a6c8026a5fe6f28088bf825101a990ec18a10200feef4',
    },
  ],
} as const;

export type ModelManifest = {
  repository: string;
  revision: string;
  files: readonly { path: string; size: number; sha256: string }[];
};

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;
const SAFE_SHA256 = /^[0-9a-f]{64}$/;

interface ResolvedManifestFile {
  entry: ModelManifest['files'][number];
  name: string;
  target: string;
}

function isSafeSegment(s: string): boolean {
  return SAFE_SEGMENT.test(s) && s !== '.' && s !== '..';
}

function validateManifest(dir: string, manifest: ModelManifest): ResolvedManifestFile[] {
  const repoParts = manifest.repository.split('/');
  if (repoParts.length !== 2 || !repoParts.every(isSafeSegment)) {
    throw new Error('Invalid local NER manifest repository');
  }
  if (!isSafeSegment(manifest.revision) || manifest.revision.includes('..')) {
    throw new Error('Invalid local NER manifest revision');
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error('Invalid local NER manifest files');
  }

  const root = resolve(dir);
  const seen = new Set<string>();
  const resolved: ResolvedManifestFile[] = [];

  for (const f of manifest.files) {
    if (
      !f.path ||
      f.path.includes('\\') ||
      f.path.includes('?') ||
      f.path.includes('#') ||
      f.path.startsWith('/') ||
      !f.path.split('/').every(isSafeSegment)
    ) {
      throw new Error('Invalid local NER manifest file path');
    }
    const name = posix.basename(f.path);
    if (!isSafeSegment(name) || seen.has(name)) {
      throw new Error('Invalid or duplicate local NER manifest filename');
    }
    if (!Number.isInteger(f.size) || f.size < 0 || !SAFE_SHA256.test(f.sha256)) {
      throw new Error('Invalid local NER manifest metadata');
    }
    const target = resolve(root, name);
    if (dirname(target) !== root || !target.startsWith(root + sep)) {
      throw new Error('Local NER model path escapes model directory');
    }
    seen.add(name);
    resolved.push({ entry: f, name, target });
  }
  return resolved;
}

function check(data: Buffer, file: ModelManifest['files'][number]): void {
  if (data.length !== file.size || createHash('sha256').update(data).digest('hex') !== file.sha256) {
    throw new Error('Local NER model integrity check failed');
  }
}

async function readRegularFileNoFollow(target: string, expectedSize?: number): Promise<Buffer> {
  const f = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await f.stat();
    if (!stat.isFile()) throw new Error('Local NER model file must be a regular file');
    if (expectedSize !== undefined && stat.size !== expectedSize) {
      throw new Error('Local NER model integrity check failed');
    }
    return await f.readFile();
  } finally {
    await f.close();
  }
}

function readRegularFileNoFollowSync(target: string, expectedSize?: number): Buffer {
  const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('Local NER model file must be a regular file');
    if (expectedSize !== undefined && stat.size !== expectedSize) {
      throw new Error('Local NER model integrity check failed');
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

async function atomicWriteBuffer(target: string, data: Buffer): Promise<void> {
  const tmp = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, data, { mode: 0o600, flag: 'wx' });
    await rename(tmp, target);
  } finally {
    await rm(tmp, { force: true });
  }
}

async function readBounded(response: Response, maxBytes: number): Promise<Buffer> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null) {
    const parsed = Number(contentLength);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      await response.body?.cancel();
      throw new Error('Local NER model integrity check failed');
    }
  }
  if (!response.body) {
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length > maxBytes) throw new Error('Local NER model integrity check failed');
    return data;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error('Local NER model integrity check failed');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/**
 * Read and verify all manifest files once (single O_NOFOLLOW read + size/SHA-256 check per file),
 * returning in-memory Buffers keyed by filename to prevent TOCTOU races on reload.
 */
export async function readVerifiedAstrLinkModel(
  dir: string,
  manifest: ModelManifest = ASTRLINK_MANIFEST,
): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  for (const { entry, name, target } of validateManifest(dir, manifest)) {
    const data = await readRegularFileNoFollow(target, entry.size);
    check(data, entry);
    files.set(name, data);
  }
  return files;
}

export async function verifyAstrLinkModel(
  dir: string,
  manifest: ModelManifest = ASTRLINK_MANIFEST,
): Promise<void> {
  await readVerifiedAstrLinkModel(dir, manifest);
}

export function verifyAstrLinkModelSync(
  dir: string,
  manifest: ModelManifest = ASTRLINK_MANIFEST,
): void {
  for (const { entry, target } of validateManifest(dir, manifest)) {
    check(readRegularFileNoFollowSync(target, entry.size), entry);
  }
}

/** Explicit local-copy operation only. Verifies source and target integrity with zero network access. */
export async function copyAstrLinkModelFromLocal(
  fromDir: string,
  toDir: string,
  manifest: ModelManifest = ASTRLINK_MANIFEST,
): Promise<void> {
  const srcFiles = validateManifest(fromDir, manifest);
  const dstFiles = validateManifest(toDir, manifest);
  await mkdir(toDir, { recursive: true });
  for (let i = 0; i < srcFiles.length; i++) {
    const data = await readRegularFileNoFollow(srcFiles[i].target, srcFiles[i].entry.size);
    check(data, srcFiles[i].entry);
    await atomicWriteBuffer(dstFiles[i].target, data);
  }
  await verifyAstrLinkModel(toDir, manifest);
}

/** Explicit models-pull operation only. Runtime never calls this function. */
export async function pullAstrLinkModel(
  dir: string,
  options: { mode: 'offline' | 'online'; fetcher?: typeof fetch; manifest?: ModelManifest },
): Promise<void> {
  if (options.mode !== 'online') {
    throw new Error('offline mode forbids model downloads; install verified model files before running');
  }
  const manifest = options.manifest ?? ASTRLINK_MANIFEST;
  const files = validateManifest(dir, manifest);
  await mkdir(dir, { recursive: true });
  for (const { entry, target } of files) {
    const response = await (options.fetcher ?? fetch)(
      `https://huggingface.co/${manifest.repository}/resolve/${manifest.revision}/${entry.path}`,
    );
    if (!response.ok) throw new Error('Local NER model download failed');
    const data = await readBounded(response, entry.size);
    check(data, entry);
    await atomicWriteBuffer(target, data);
  }
  await verifyAstrLinkModel(dir, manifest);
}
