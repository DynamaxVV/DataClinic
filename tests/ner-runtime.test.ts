import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeTextBuffer } from '../src/ingest/csv-loader.js';
import {
  ASTRLINK_MANIFEST,
  buildCodePointToUtf16Map,
  buildRedactedOutboundPayload,
  copyAstrLinkModelFromLocal,
  createAstrLinkRuntime,
  createLocalAstrLinkNer,
  mapCodePointOffsetsToUtf16,
  ner,
  NerCache,
  PrivacyChain,
  resolveAstrLinkModelDir,
  runSlidingWindowInference,
  verifyAstrLinkModel,
  verifyAstrLinkModelSync,
  type ModelManifest,
} from '../src/privacy/index.js';

const temp = () => mkdtemp(join(tmpdir(), 'dc-ner-runtime-'));

function readPrefixBytes(filePath: string, maxBytes: number): Buffer {
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    let total = 0;
    while (total < maxBytes) {
      const n = readSync(fd, buf, total, maxBytes - total, total);
      if (n === 0) break;
      total += n;
    }
    return buf.subarray(0, total);
  } finally {
    closeSync(fd);
  }
}

function parseFirstCsvRows(text: string, maxDataRows: number): { headers: string[]; rows: Record<string, string>[] } {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const records: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && clean[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((c) => c.length > 0)) records.push(row);
      row = [];
      if (records.length >= maxDataRows + 1) break;
    } else {
      field += ch;
    }
  }
  if (records.length < maxDataRows + 1 && (field.length > 0 || row.length > 0)) {
    row.push(field);
    if (row.some((c) => c.length > 0)) records.push(row);
  }
  const headers = records[0] ?? [];
  const rows = records.slice(1, maxDataRows + 1).map((cols) => {
    const obj: Record<string, string> = {};
    for (let i = 0; i < headers.length; i++) {
      const h = headers[i];
      if (h) obj[h] = cols[i] ?? '';
    }
    return obj;
  });
  return { headers, rows };
}

test('UTF-16 code-point offset mapping handles CJK, surrogate-pair emoji, Ext-B Han, and bounds', () => {
  const text = '😀张三丰住在𠮷野家🚀13800138000';
  const cpMap = buildCodePointToUtf16Map(text);
  // Code points: 😀(1), 张三丰住在(5), 𠮷(1), 野家(2), 🚀(1), 13800138000(11) => 21 code points
  assert.equal(cpMap.length, 22);
  assert.equal(text.length, 24);

  const nameSpan = mapCodePointOffsetsToUtf16(cpMap, 1, 4);
  assert.equal(text.slice(...nameSpan), '张三丰');

  const extBSpan = mapCodePointOffsetsToUtf16(cpMap, 6, 9);
  assert.equal(text.slice(...extBSpan), '𠮷野家');

  const phoneSpan = mapCodePointOffsetsToUtf16(cpMap, 10, 21);
  assert.equal(text.slice(...phoneSpan), '13800138000');

  assert.throws(() => mapCodePointOffsetsToUtf16(cpMap, -1, 2), /Invalid tokenizer/);
  assert.throws(() => mapCodePointOffsetsToUtf16(cpMap, 3, 2), /Invalid tokenizer/);
  assert.throws(() => mapCodePointOffsetsToUtf16(cpMap, 0, 22), /Invalid tokenizer/);
});

test('sliding window >510 tokens deduplicates overlap and preserves post-window spans', async () => {
  const tokens = Array.from({ length: 700 }, (_, i) => ({ id: (i % 100) + 10, start: i, end: i + 1 }));
  const windows: number[] = [];
  const spans = await runSlidingWindowInference(
    tokens,
    async (winTokens) => {
      windows.push(winTokens.length);
      const logits = Array(winTokens.length * 21).fill(-20);
      winTokens.forEach((t, idx) => {
        if (t.start >= 10 && t.start < 13) {
          logits[idx * 21 + (t.start === 10 ? 19 : 20)] = 15; // B/I-private_person
        }
        if (t.start >= 460 && t.start < 465) {
          logits[idx * 21 + (t.start === 460 ? 15 : 16)] = windows.length === 1 ? 2 : 18; // overlap window 2 higher conf
        }
        if (t.start >= 650 && t.start < 654) {
          logits[idx * 21 + (t.start === 650 ? 19 : 20)] = 16; // only in window 2
        }
      });
      return logits;
    },
    0.8,
  );
  assert.equal(windows.length, 2);
  assert.deepEqual(
    spans.map((s) => [s.kind, s.start, s.end]),
    [
      ['NAME', 10, 13],
      ['ADDRESS', 460, 465],
      ['NAME', 650, 654],
    ],
  );
  assert.ok(spans[1].confidence > 0.99);
});

test('sliding window coalesces overlapping same-kind partial spans conservatively and preserves 100% cross-kind union', async () => {
  const tokens = Array.from({ length: 550 }, (_, i) => ({ id: (i % 100) + 10, start: i, end: i + 1 }));
  let winIdx = 0;
  const spans = await runSlidingWindowInference(
    tokens,
    async (winTokens) => {
      winIdx++;
      const logits = Array(winTokens.length * 21).fill(-20);
      winTokens.forEach((t, idx) => {
        // Window 1 sees [500, 510) (~0.9999), window 2 sees [501, 520) (~0.88) -> [500, 520) with conservative min conf < 0.95.
        if (winIdx === 1 && t.start >= 500 && t.start < 510) {
          logits[idx * 21 + (t.start === 500 ? 15 : 16)] = 14; // B/I-private_address
        }
        if (winIdx === 2 && t.start >= 501 && t.start < 520) {
          logits[idx * 21 + (t.start === 501 ? 15 : 16)] = 5.0; // softmax ~0.88
          logits[idx * 21 + 0] = 3.0;
        }
      });
      return logits;
    },
    0.8,
  );
  assert.equal(winIdx, 2);
  assert.deepEqual(
    spans.map((s) => [s.kind, s.start, s.end]),
    [['ADDRESS', 500, 520]],
  );
  assert.ok(spans[0].confidence >= 0.8 && spans[0].confidence < 0.95);

  // Cross-kind overlap: NAME [5, 8) (higher conf) + ADDRESS [6, 13) -> NAME [5, 8) + ADDRESS [8, 13), zero leaked tail.
  const crossText = '01234张三丰西湖路90号XYZ';
  const crossTokens = Array.from({ length: crossText.length }, (_, i) => ({ id: i + 10, start: i, end: i + 1 }));
  const crossRuntime = await createAstrLinkRuntime('/unused', {
    mode: 'offline',
    backend: {
      infer: async (text) => {
        if (text !== crossText) return [];
        let crossWin = 0;
        return runSlidingWindowInference(
          crossTokens,
          async (winTokens) => {
            crossWin++;
            const logits = Array(winTokens.length * 21).fill(-20);
            winTokens.forEach((t, idx) => {
              if (crossWin === 1 && t.start >= 5 && t.start < 8) {
                logits[idx * 21 + (t.start === 5 ? 19 : 20)] = 14; // NAME [5, 8)
              }
              if (crossWin === 2 && t.start >= 6 && t.start < 13) {
                logits[idx * 21 + (t.start === 6 ? 15 : 16)] = 10; // ADDRESS [6, 13)
              }
            });
            return logits;
          },
          0.8,
          10,
          5,
        );
      },
    },
  });
  const crossSpans = await crossRuntime.infer(crossText);
  assert.deepEqual(
    crossSpans.map((s) => [s.kind, s.start, s.end, crossText.slice(s.start, s.end)]),
    [
      ['NAME', 5, 8, '张三丰'],
      ['ADDRESS', 8, 13, '西湖路90'],
    ],
  );
  const outDir = await temp();
  try {
    const redacted = await buildRedactedOutboundPayload(
      { 备注: crossText },
      { key: Buffer.alloc(32, 9), outDir, chain: new PrivacyChain(crossRuntime) },
    );
    assert.ok(!redacted.json.includes('张三丰'));
    assert.ok(!redacted.json.includes('西湖路90'));
    assert.ok(!redacted.json.includes('路90'));
  } finally {
    await crossRuntime.close();
    await rm(outDir, { recursive: true, force: true });
  }
});

test('verifyAstrLinkModel & sync verifier reject tampering, wrong size, and symlinks; fail-closed offline', async () => {
  const dir = await temp();
  const a = Buffer.from('onnx-model-a');
  const b = Buffer.from('onnx-data-b');
  const manifest: ModelManifest = {
    repository: 'test/astrlink',
    revision: 'rev1',
    files: [
      { path: 'int8/a.bin', size: a.length, sha256: createHash('sha256').update(a).digest('hex') },
      { path: 'int8/b.bin', size: b.length, sha256: createHash('sha256').update(b).digest('hex') },
    ],
  };
  await writeFile(join(dir, 'a.bin'), a);
  await writeFile(join(dir, 'b.bin'), b);
  await verifyAstrLinkModel(dir, manifest);
  verifyAstrLinkModelSync(dir, manifest);

  // Tamper 1 byte with same length -> both sync and async reject.
  const tampered = Buffer.from('onnx-model-x');
  await writeFile(join(dir, 'a.bin'), tampered);
  await assert.rejects(verifyAstrLinkModel(dir, manifest), /integrity/);
  assert.throws(() => verifyAstrLinkModelSync(dir, manifest), /integrity/);

  // Symlink rejected synchronously and asynchronously.
  const symDir = await temp();
  const realFile = join(await temp(), 'a.bin');
  await writeFile(realFile, a);
  await symlink(realFile, join(symDir, 'a.bin'));
  await writeFile(join(symDir, 'b.bin'), b);
  await assert.rejects(verifyAstrLinkModel(symDir, manifest));
  assert.throws(() => verifyAstrLinkModelSync(symDir, manifest));

  // Explicit tampered dir passed to createLocalAstrLinkNer fails closed (never falls back to cache).
  const badAstrLinkDir = await temp();
  await writeFile(join(badAstrLinkDir, 'model_int8.onnx'), Buffer.from('bad'));
  await assert.rejects(
    createLocalAstrLinkNer({ modelDir: badAstrLinkDir, mode: 'offline' }),
    /integrity|ENOENT|no such file/i,
  );
  await assert.rejects(
    createAstrLinkRuntime(badAstrLinkDir, { mode: 'invalid' as 'offline' }),
    /Invalid NER mode/,
  );

  // resolveAstrLinkModelDir skips tampered explicitDir & verifies priority when verified dirs exist.
  const prevEnv = process.env.DATACLINIC_NER_MODEL_DIR;
  const prevCraft = process.env.CRAFT_CACHE_ROOT;
  try {
    process.env.DATACLINIC_NER_MODEL_DIR = badAstrLinkDir;
    const resolved = resolveAstrLinkModelDir(badAstrLinkDir);
    assert.notEqual(resolved, badAstrLinkDir);

    if (resolved) {
      // Explicit verified dir takes precedence over env & cache.
      const altExplicit = await temp();
      const altEnv = await temp();
      await copyAstrLinkModelFromLocal(resolved, altExplicit);
      await copyAstrLinkModelFromLocal(resolved, altEnv);
      try {
        process.env.DATACLINIC_NER_MODEL_DIR = altEnv;
        assert.equal(resolveAstrLinkModelDir(altExplicit), altExplicit);
        assert.equal(resolveAstrLinkModelDir(), altEnv);
      } finally {
        await rm(altExplicit, { recursive: true, force: true });
        await rm(altEnv, { recursive: true, force: true });
      }
    }
  } finally {
    if (prevEnv === undefined) delete process.env.DATACLINIC_NER_MODEL_DIR;
    else process.env.DATACLINIC_NER_MODEL_DIR = prevEnv;
    if (prevCraft === undefined) delete process.env.CRAFT_CACHE_ROOT;
    else process.env.CRAFT_CACHE_ROOT = prevCraft;
    await rm(dir, { recursive: true, force: true });
    await rm(symDir, { recursive: true, force: true });
    await rm(badAstrLinkDir, { recursive: true, force: true });
  }
});

test('copyAstrLinkModelFromLocal verifies source and target without network calls', async () => {
  const srcDir = await temp();
  const dstDir = await temp();
  const content = Buffer.from('local-copy-test');
  const manifest: ModelManifest = {
    repository: 'test/local-copy',
    revision: 'rev2',
    files: [
      {
        path: 'int8/weights.bin',
        size: content.length,
        sha256: createHash('sha256').update(content).digest('hex'),
      },
    ],
  };
  await writeFile(join(srcDir, 'weights.bin'), content);
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('Network forbidden');
  };
  try {
    await copyAstrLinkModelFromLocal(srcDir, dstDir, manifest);
    await verifyAstrLinkModel(dstDir, manifest);
    assert.deepEqual(await readFile(join(dstDir, 'weights.bin')), content);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('NerCache uses HMAC-SHA256 keying with 0700/0600 permissions, rejects symlinks, and runtime guards BIO/window bounds', async () => {
  const { stat } = await import('node:fs/promises');
  const { aggregateBio } = await import('../src/privacy/index.js');
  const cacheDir = await temp();
  try {
    const cache = new NerCache(cacheDir, 'hmac-ns');
    const text = '联系人：王建国';
    await cache.set(text, [{ kind: 'NAME', start: 4, end: 7, confidence: 0.94 }]);
    const hit = await cache.get(text);
    assert.deepEqual(hit, [{ kind: 'NAME', start: 4, end: 7, confidence: 0.94 }]);

    // Verify 0700 cache dir & 0600 HMAC key file
    assert.equal((await stat(cacheDir)).mode & 0o777, 0o700);
    const keyDir = join(cacheDir, '.key');
    const keyFile = join(keyDir, 'hmac.key');
    assert.equal((await stat(keyDir)).mode & 0o777, 0o700);
    assert.equal((await stat(keyFile)).mode & 0o7777, 0o600);

    // Cache filename must NOT equal plain unsalted SHA-256 of text
    const plainHash = createHash('sha256').update(text).digest('hex');
    const entries = await readdir(cacheDir);
    const nsDir = entries.find((e) => e !== '.key')!;
    assert.ok(nsDir);
    const files = await readdir(join(cacheDir, nsDir));
    assert.equal(files.length, 1);
    assert.notEqual(files[0], `${plainHash}.json`);

    // Replace cache file with symlink -> get() must fail closed (O_NOFOLLOW)
    const targetFile = join(cacheDir, nsDir, files[0]);
    const decoy = join(cacheDir, 'decoy.json');
    await writeFile(decoy, '[]', 'utf8');
    await rm(targetFile);
    await symlink(decoy, targetFile);
    await assert.rejects(() => cache.get(text), /Invalid local NER cache/);

    // aggregateBio preserves Math.max(active.span.end, t.end) on non-monotonic token offsets
    const logits = Array(42).fill(-20);
    logits[19] = 20; // B-private_person on token [2, 6)
    logits[21 + 20] = 20; // I-private_person on token [3, 5)
    const spans = aggregateBio(
      [
        { id: 1, start: 2, end: 6 },
        { id: 2, start: 3, end: 5 },
      ],
      logits,
    );
    assert.deepEqual(
      spans.map((s) => [s.start, s.end]),
      [[2, 6]],
    );

    // runSlidingWindowInference rejects non-positive windowSize / stride
    await assert.rejects(
      () => runSlidingWindowInference([{ id: 1, start: 0, end: 1 }], async () => [], 0.8, 0, 10),
      /Invalid NER sliding window/,
    );
    await assert.rejects(
      () => runSlidingWindowInference([{ id: 1, start: 0, end: 1 }], async () => [], 0.8, 10, 0),
      /Invalid NER sliding window/,
    );
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('NerCache prevents plaintext leakage and serves hits without invoking backend', async () => {
  const cacheDir = await temp();
  let calls = 0;
  const backend = {
    async infer(text: string) {
      calls++;
      const idx = text.indexOf('郑建华');
      return idx >= 0 ? [{ kind: 'NAME' as const, start: idx, end: idx + 3, confidence: 0.96 }] : [];
    },
  };
  const cache = new NerCache(cacheDir, 'unit-cache');
  const runtime = await createAstrLinkRuntime('/unused', { mode: 'offline', backend, cache });
  const text = '联系人：郑建华';
  const first = await runtime.infer(text);
  const second = await runtime.infer(text);
  assert.equal(calls, 1);
  assert.deepEqual(second, first);

  for (const sub of await readdir(cacheDir)) {
    for (const file of await readdir(join(cacheDir, sub))) {
      const body = await readFile(join(cacheDir, sub, file), 'utf8');
      assert.ok(!body.includes('郑建华'));
    }
  }
  await runtime.close();
  await assert.rejects(runtime.infer(text), /closed/);
  await rm(cacheDir, { recursive: true, force: true });
});

test('LocalNerRuntime.close awaits in-flight infer() before releasing and blocks new calls immediately', async () => {
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  let startedResolve!: () => void;
  const started = new Promise<void>((resolve) => {
    startedResolve = resolve;
  });
  let closedCalls = 0;

  const runtime = await createAstrLinkRuntime('/unused', {
    mode: 'offline',
    backend: {
      async infer(text) {
        startedResolve();
        await gate;
        return [{ kind: 'NAME', start: 0, end: Math.min(3, text.length), confidence: 0.95 }];
      },
      async close() {
        closedCalls++;
      },
    },
  });

  const inFlight = runtime.infer('张三丰测试');
  await started;

  const closing1 = runtime.close();
  const closing2 = runtime.close();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(closedCalls, 0, 'close() must wait for in-flight infer() to settle');
  await assert.rejects(runtime.infer('李四'), /closed/);

  releaseGate();
  const result = await inFlight;
  assert.equal(result.length, 1);
  assert.equal(result[0].kind, 'NAME');
  await Promise.all([closing1, closing2]);
  assert.equal(closedCalls, 1);
});

const verifiedModelDir = resolveAstrLinkModelDir();

test(
  'real AstrLink Guard CPU inference: synthetic Chinese, emoji UTF-16 offsets, >600-token sliding window, cache & offline lock',
  { skip: !verifiedModelDir && 'AstrLink Guard model not installed locally' },
  async () => {
    const cacheDir = await temp();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error('Network forbidden');
    };

    const runtime = await createLocalAstrLinkNer({
      modelDir: verifiedModelDir,
      cachePath: cacheDir,
      threshold: 0.8,
      mode: 'offline',
    });

    try {
      // 1. Synthetic Chinese free-text extraction
      const sample1 =
        '详情请咨询：客服0570-88889008、郑建华 0570-88880600，地址：浙江省杭州市西湖区文三路90号东部软件园3号楼';
      const spans1 = await runtime.infer(sample1);
      const extracted1 = spans1.map((s) => ({ kind: s.kind, text: sample1.slice(s.start, s.end), conf: s.confidence }));
      assert.ok(
        extracted1.some((e) => e.kind === 'NAME' && e.text === '郑建华'),
        `Expected NAME 郑建华, got ${JSON.stringify(extracted1)}`,
      );
      assert.ok(
        extracted1.some((e) => e.kind === 'ADDRESS' && e.text === '浙江省杭州市西湖区文三路90号东部软件园3号楼'),
        `Expected ADDRESS, got ${JSON.stringify(extracted1)}`,
      );
      assert.ok(
        extracted1.some((e) => e.kind === 'PHONE' && e.text === '0570-88889008'),
        `Expected PHONE 0570-88889008, got ${JSON.stringify(extracted1)}`,
      );

      // 2. Surrogate-pair emoji + Chinese + ASCII phone
      const sample2 = '😀张三丰住在北京市海淀区中关村大街1号👍tel: 13800138000';
      const spans2 = await runtime.infer(sample2);
      const extracted2 = spans2.map((s) => ({ kind: s.kind, text: sample2.slice(s.start, s.end) }));
      assert.ok(
        extracted2.some((e) => e.kind === 'NAME' && e.text === '张三丰'),
        `Expected NAME 张三丰 with emoji prefix, got ${JSON.stringify(extracted2)}`,
      );
      assert.ok(
        extracted2.some((e) => e.kind === 'ADDRESS' && e.text === '北京市海淀区中关村大街1号'),
        `Expected ADDRESS with emoji prefix, got ${JSON.stringify(extracted2)}`,
      );
      assert.ok(
        extracted2.some((e) => e.kind === 'PHONE' && e.text === '13800138000'),
        `Expected PHONE after emoji, got ${JSON.stringify(extracted2)}`,
      );

      // 3. Long >600-token text spanning multiple sliding windows
      const filler = '本工程为市政基础设施维护采购项目，依据相关招标规范开展公开遴选。'.repeat(28);
      const longText = `项目联系人：王明远。${filler}递交地址：浙江省杭州市滨江区江南大道3850号。`;
      const longSpans = await runtime.infer(longText);
      const longExtracted = longSpans.map((s) => ({ kind: s.kind, text: longText.slice(s.start, s.end) }));
      assert.ok(
        longExtracted.some((e) => e.kind === 'NAME' && e.text === '王明远'),
        `Expected NAME in window 1, got ${JSON.stringify(longExtracted)}`,
      );
      assert.ok(
        longExtracted.some((e) => e.kind === 'ADDRESS' && e.text.includes('浙江省杭州市滨江区江南大道3850号')),
        `Expected ADDRESS past token 510 in window 2, got ${JSON.stringify(longExtracted)}`,
      );

      // 4. Integration with PrivacyChain freeText gating & empty string handling
      assert.deepEqual(await runtime.infer(''), []);
      assert.deepEqual(await runtime.infer('   \n\t '), []);
      const chain = new PrivacyChain(runtime);
      const chainFreeHits = await chain.detect(sample1, '备注', true);
      assert.ok(chainFreeHits.some((h) => h.kind === 'NAME' && h.by === 'ner' && h.suspected === true));
      // Same text in non-free-text column skips NER
      const chainNonFree = await chain.detect('联系地址备注信息', '说明标题', false);
      assert.deepEqual(chainNonFree, []);

      // 5. Verify closed contract blocks both cached and uncached texts consistently
      await runtime.close();
      await assert.rejects(runtime.infer(sample1), /closed/);
      await assert.rejects(runtime.infer('未缓存的新文本：李四住在上海市浦东新区张江路1号'), /closed/);

      // 6. Verify in-memory verified-byte loading survives deleting source directory immediately after load
      const ephemeralModelDir = await temp();
      const ephemeralCacheDir = await temp();
      await copyAstrLinkModelFromLocal(verifiedModelDir!, ephemeralModelDir);
      const memRuntime = await createLocalAstrLinkNer({
        modelDir: ephemeralModelDir,
        cachePath: ephemeralCacheDir,
        mode: 'offline',
      });
      try {
        await rm(ephemeralModelDir, { recursive: true, force: true });
        const spansAfterDelete = await memRuntime.infer('联系人：郑建华，地址：浙江省杭州市西湖区文三路90号');
        assert.ok(spansAfterDelete.some((s) => s.kind === 'NAME'));
      } finally {
        await memRuntime.close();
        await rm(ephemeralModelDir, { recursive: true, force: true });
        await rm(ephemeralCacheDir, { recursive: true, force: true });
      }
    } finally {
      await runtime.close();
      globalThis.fetch = originalFetch;
      await rm(cacheDir, { recursive: true, force: true });
    }
  },
);

const competitionDataDir =
  process.env.DATACLINIC_COMPETITION_DATA_DIR ||
  resolve(dirname(fileURLToPath(import.meta.url)), '../../第五元素创新赛');

const realDatasets = [
  {
    name: 'quzhou-bidding',
    path: join(competitionDataDir, 'data_extra/01_精选必补包/数据集-跨表宽表-衢州市招投标招标公告信息-01.csv'),
    maxRows: 30,
    columns: [
      '项目概况',
      '招标范围',
      '投标文件递交地址',
      '招标人地址',
      '招标代理机构地址',
      '招标人联系人',
      '招标代理机构联系人',
      '其他内容',
      '行政监督机构全文',
    ],
  },
  {
    name: 'medical-device-filing',
    path: join(competitionDataDir, 'data_extra/02_扩展补充包/数据集-医疗药械-第二类医疗器械经营备案信息-01.csv'),
    maxRows: 30,
    columns: ['库房地址', '住所', '经营场所', '经营范围'],
  },
  {
    name: 'linping-patent-neg-ctrl',
    path: join(competitionDataDir, 'data_extra/01_精选必补包/数据集-科创跨表-临平区知识产权专利公共开放信息-01.csv'),
    maxRows: 50,
    columns: ['名称', '公司名称'],
  },
];

const hasRealDatasets = realDatasets.every((d) => existsSync(d.path));

test(
  'real public-data read-only smoke test (masked count-only summary, zero raw PII logged)',
  { skip: (!verifiedModelDir || !hasRealDatasets) && 'Model or read-only dataset files not available' },
  async () => {
    const cacheDir = await temp();
    const runtime = await createLocalAstrLinkNer({
      modelDir: verifiedModelDir,
      cachePath: cacheDir,
      threshold: 0.8,
      mode: 'offline',
    });

    try {
      const summary: Array<{
        dataset: string;
        encoding: string;
        rowsRead: number;
        scannedColumns: string[];
        cellsEvaluated: number;
        totalSpans: number;
        byKind: Record<string, number>;
        elapsedMs: number;
        msPerCell: number;
      }> = [];

      for (const ds of realDatasets) {
        // Bounded read of at most 512KB so large CSVs are never read into memory in full.
        const rawSlice = readPrefixBytes(ds.path, 512 * 1024);
        const { text, encoding } = decodeTextBuffer(rawSlice);
        const { rows } = parseFirstCsvRows(text, ds.maxRows);

        const byKind: Record<string, number> = {};
        let cellsEvaluated = 0;
        let totalSpans = 0;
        const t0 = performance.now();

        for (const r of rows) {
          for (const col of ds.columns) {
            const cell = (r[col] ?? '').trim();
            if (!cell) continue;
            cellsEvaluated++;
            const spans = await ner(cell, col, true, runtime, 0.8);
            for (const s of spans) {
              assert.ok(s.start >= 0 && s.end > s.start && s.end <= cell.length);
              assert.ok(Number.isFinite(s.confidence) && s.confidence >= 0.8 && s.confidence <= 1);
              byKind[s.kind] = (byKind[s.kind] ?? 0) + 1;
              totalSpans++;
            }
          }
        }

        const elapsedMs = Math.round(performance.now() - t0);
        summary.push({
          dataset: ds.name,
          encoding,
          rowsRead: rows.length,
          scannedColumns: ds.columns,
          cellsEvaluated,
          totalSpans,
          byKind,
          elapsedMs,
          msPerCell: cellsEvaluated > 0 ? Number((elapsedMs / cellsEvaluated).toFixed(2)) : 0,
        });
      }

      // Assert bidding and medical-device slices detect ADDRESS + NAME, while negative control stays clean.
      const bidding = summary.find((s) => s.dataset === 'quzhou-bidding')!;
      const medical = summary.find((s) => s.dataset === 'medical-device-filing')!;
      const patent = summary.find((s) => s.dataset === 'linping-patent-neg-ctrl')!;
      assert.equal(bidding.encoding, 'gb18030');
      assert.ok(bidding.rowsRead === 30 && (bidding.byKind.ADDRESS ?? 0) > 0 && (bidding.byKind.NAME ?? 0) > 0);
      assert.ok(medical.rowsRead === 30 && (medical.byKind.ADDRESS ?? 0) > 0);
      assert.equal(patent.rowsRead, 50);
      assert.equal(patent.totalSpans, 0);

      // Log strictly masked count-only summary (never raw cell text or entity strings).
      console.log('NER_SMOKE_SUMMARY=' + JSON.stringify(summary));
    } finally {
      await runtime.close();
      await rm(cacheDir, { recursive: true, force: true });
    }
  },
);

test('PrivacyChain preserves union tail when deterministic phone overlaps NER address/name', async () => {
  const { buildRedactedOutboundPayload } = await import('../src/privacy/outbound.js');
  const { loadOrCreateKey } = await import('../src/privacy/pseudonym.js');
  const text = '电话:13800138000西湖路';
  // Deterministic value-rules matches phone "13800138000" at [3, 14).
  // Controlled NER backend emits NAME [3, 6) and ADDRESS [6, 17) when the raw text is present.
  const backend = {
    async infer(input: string) {
      const spans: { kind: 'NAME' | 'ADDRESS'; start: number; end: number; confidence: number }[] = [];
      const phoneIdx = input.indexOf('13800138000');
      if (phoneIdx >= 0) {
        spans.push({ kind: 'NAME', start: phoneIdx, end: phoneIdx + 3, confidence: 0.91 });
      }
      const tailIdx = input.indexOf('西湖路');
      if (phoneIdx >= 0 && tailIdx >= 0) {
        spans.push({ kind: 'ADDRESS', start: phoneIdx + 3, end: tailIdx + 3, confidence: 0.93 });
      } else if (tailIdx >= 0) {
        spans.push({ kind: 'ADDRESS', start: tailIdx, end: tailIdx + 3, confidence: 0.93 });
      }
      return spans;
    },
  };
  const chain = new PrivacyChain(backend);
  const detections = await chain.detect(text, '备注', true);

  // Verify non-overlapping, sorted, and 100% union coverage of [3, 17) including tail "西湖路" [14, 17).
  assert.equal(detections.length, 2);
  assert.equal(detections[0].kind, 'PHONE');
  assert.equal(detections[0].start, 3);
  assert.equal(detections[0].end, 14);
  assert.equal(detections[1].kind, 'ADDRESS');
  assert.equal(detections[1].start, 14);
  assert.equal(detections[1].end, 17);
  assert.equal(text.slice(detections[1].start, detections[1].end), '西湖路');

  const tmpDir = await mkdtemp(join(tmpdir(), 'dc-ner-hybrid-'));
  try {
    const key = await loadOrCreateKey(join(tmpDir, 'key.hex'));
    const outbound = await buildRedactedOutboundPayload(
      [{ 备注: text }],
      { key, chain: new PrivacyChain(backend), freeTextColumns: new Set(['备注']), outDir: tmpDir },
    );
    assert.ok(!outbound.json.includes('13800138000'), 'Phone must not leak into outbound payload');
    assert.ok(!outbound.json.includes('西湖路'), 'NER address tail must not leak into outbound payload');
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
