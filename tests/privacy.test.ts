import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Value } from 'typebox/value';
import {
  assertSafeAgentQuerySql,
  assertSafeWherePredicate,
  runAgentScan,
} from '../src/inspect/agent-scan.js';
import { toPatternMask } from '../src/ingest/csv-loader.js';
import { detectSensitiveColumns } from '../src/redaction.js';
import { redactReplayData, redactStringValue } from '../src/replay/builder.js';
import { createWorkspace } from '../src/workspace.js';
import { DetectionSchema, PlaceholderSchema } from '../src/contracts/privacy.js';
import { ContractError } from '../src/contracts/envelope.js';
import {
  aggregateBio,
  applyColumnDecision,
  buildRedactedOutboundPayload,
  columnKind,
  columnRules,
  createAstrLinkRuntime,
  detectAutoFreeTextColumns,
  isMintedPlaceholderNerHit,
  isNonPiiColumn,
  KnownValues,
  loadOrCreateKey,
  mergeSpans,
  ner,
  NerCache,
  PrivacyChain,
  pseudonym,
  pseudonymizeColumn,
  pullAstrLinkModel,
  runSlidingWindowInference,
  toContractDetection,
  validBankCard,
  validIdCard,
  validPhone,
  valueRules,
  verifyAstrLinkModel,
  wordPiece,
  type RuntimeDetection,
} from '../src/privacy/index.js';

const key = Buffer.alloc(32, 7);
const temp = () => mkdtemp(join(tmpdir(), 'dc-privacy-'));

test('real checksum/date/leap-year/segment validation and numeric negative controls', () => {
  assert.ok(validIdCard('11010519491231002X'));
  assert.ok(!validIdCard('110105194912310021'));
  assert.ok(!validIdCard('110105199902300023'));
  // Leap year validation: 2000-02-29 is valid; 1900-02-29 has valid mod-11 check digit but is not a leap year.
  assert.ok(validIdCard('110105200002290021'));
  assert.ok(!validIdCard('110105190002290025'));

  assert.ok(validBankCard('4111111111111111'));
  assert.ok(!validBankCard('4111111111111112'));
  assert.ok(validPhone('13800138000'));
  assert.ok(!validPhone('14100138000'));

  for (const c of ['订单号', '证书号', '金额', '哈希', 'amount', 'certificate', '数量']) {
    assert.deepEqual(columnRules('13800138000', c), [], c);
    assert.deepEqual(valueRules('13800138000', c), [], c);
  }
  for (const t of [
    '订单号：13800138000',
    '证书号13800138000',
    '13800138000元',
    'ab13800138000cd',
    '13800138000 位',
    '/users/13800138000',
    'https://example.com/users/13800138000',
    'order no. 13800138000',
    'trace id: 13800138000',
  ]) {
    assert.deepEqual(valueRules(t), [], t);
  }
  assert.equal(valueRules('电话13800138000')[0].kind, 'PHONE');
  assert.equal(valueRules('固话010-12345678')[0].kind, 'PHONE');
  assert.equal(columnRules('4111111111111111', '银行卡')[0].kind, 'BANK_CARD');
});

test('B1: composite PII columns, strong ID_CARD immunity, and quote-free contextOK', async () => {
  // Composite PII columns must not be swallowed by nonPiiColumn, while non-PII suffixes remain excluded.
  assert.equal(columnKind('身份证编号'), 'ID_CARD');
  assert.equal(columnKind('银行卡编号'), 'BANK_CARD');
  assert.equal(columnKind('手机号编号'), 'PHONE');
  assert.equal(columnKind('订单联系人姓名'), 'NAME');
  assert.equal(columnKind('订单手机号'), 'PHONE');
  for (const nonPii of ['身份证类型', '手机号状态', '联系人数量', '手机覆盖率', '银行卡金额', 'phone_type', 'hotel_id']) {
    assert.equal(columnKind(nonPii), undefined, nonPii);
  }

  assert.equal(columnRules('11010519491231002X', '身份证编号')[0]?.kind, 'ID_CARD');
  assert.equal(columnRules('4111111111111111', '银行卡编号')[0]?.kind, 'BANK_CARD');
  assert.equal(columnRules('13800138000', '手机号编号')[0]?.kind, 'PHONE');
  assert.equal(columnRules('张三丰', '订单联系人姓名')[0]?.kind, 'NAME');
  assert.equal(columnRules('13800138000', '订单手机号')[0]?.kind, 'PHONE');

  // Strong checksum ID_CARD is never exempted by nonPiiColumn or contextOK / quantityUnits.
  assert.equal(valueRules('11010519491231002X', '订单号')[0]?.kind, 'ID_CARD');
  assert.equal(valueRules('编号：11010519491231002X')[0]?.kind, 'ID_CARD');
  assert.equal(valueRules('11010519491231002X 位')[0]?.kind, 'ID_CARD');
  assert.equal(valueRules('11010519491231002X元')[0]?.kind, 'ID_CARD');

  // ASCII quote must not allow crossing JSON key boundaries like 编号":"13800138000.
  assert.equal(valueRules('{"身份证编号":"13800138000"}')[0]?.kind, 'PHONE');
  assert.equal(valueRules('编号":"13800138000')[0]?.kind, 'PHONE');

  const dir = await temp();
  const res = await buildRedactedOutboundPayload(
    {
      身份证编号: '11010519491231002X',
      银行卡编号: '4111111111111111',
      手机号编号: '13800138000',
      订单联系人姓名: '张三丰',
      订单手机号: '13900139000',
      订单号: '110105200002290021',
    },
    { key, outDir: dir },
  );
  for (const raw of ['11010519491231002X', '4111111111111111', '13800138000', '张三丰', '13900139000', '110105200002290021']) {
    assert.ok(!res.json.includes(raw), `leaked ${raw}`);
  }
});

test('B2: Unicode dotted-I index drift cannot bypass valueRules and empty marker throws', () => {
  const pad = 'İ'.repeat(500);
  const phoneHits = valueRules(`${pad}13800138000`);
  assert.equal(phoneHits.length, 1);
  assert.equal(phoneHits[0].kind, 'PHONE');
  assert.equal(phoneHits[0].start, 500);
  assert.equal(phoneHits[0].end, 511);

  const idHits = valueRules(`${pad}11010519491231002X`);
  assert.equal(idHits.length, 1);
  assert.equal(idHits[0].kind, 'ID_CARD');
  assert.equal(idHits[0].start, 500);
  assert.equal(idHits[0].end, 518);

  const emailHits = valueRules(`${pad}Alice@Example.COM`);
  assert.equal(emailHits.length, 1);
  assert.equal(emailHits[0].kind, 'EMAIL');
  assert.equal(emailHits[0].start, 500);
  assert.equal(emailHits[0].end, 517);

  const cardHits = valueRules(`${pad}BANK 4111111111111111`);
  assert.equal(cardHits.length, 1);
  assert.equal(cardHits[0].kind, 'BANK_CARD');
  assert.equal(cardHits[0].start, 505);
  assert.equal(cardHits[0].end, 521);

  assert.throws(
    () => valueRules('13800138000', '', [{ kind: 'PHONE', re: /1\d{10}/g, markers: [''], back: 0, ahead: 11 }]),
    /Empty value rule marker/,
  );
});

test('B3: tightened contextOK, slash contacts, Chinese nouns, and international/formatted phones', () => {
  // Word boundaries and explicit PII cues.
  assert.equal(valueRules('valid 11010519491231002X')[0]?.kind, 'ID_CARD');
  assert.equal(valueRules('valid 13800138000')[0]?.kind, 'PHONE');
  assert.equal(valueRules('said 13800138000')[0]?.kind, 'PHONE');
  assert.equal(valueRules('phone no. 13800138000')[0]?.kind, 'PHONE');
  assert.equal(valueRules('mobile id: 13800138000')[0]?.kind, 'PHONE');
  assert.equal(valueRules('tel no. 010-12345678')[0]?.kind, 'PHONE');
  assert.equal(valueRules('bank card no. 4111111111111111')[0]?.kind, 'BANK_CARD');

  // Slash-separated contacts must not be mistaken for URL paths.
  const slashName = valueRules('张三/13800138000');
  assert.equal(slashName.length, 1);
  assert.equal(slashName[0].kind, 'PHONE');
  const slashPair = valueRules('13800138000/13900139000');
  assert.equal(slashPair.length, 2);
  assert.deepEqual(
    slashPair.map((s) => '13800138000/13900139000'.slice(s.start, s.end)),
    ['13800138000', '13900139000'],
  );

  // Common Chinese nouns must not trigger quantityUnits suppression.
  for (const text of ['13800138000个人', '13800138000人员', '13800138000人次', '13800138000次日']) {
    assert.equal(valueRules(text)[0]?.kind, 'PHONE', text);
  }

  // Formatted and +86/86- phones in both valueRules and columnRules.
  for (const phone of ['+8613800138000', '86-13800138000', '138-0013-8000', '138 0013 8000']) {
    assert.ok(validPhone(phone), phone);
    assert.equal(columnRules(phone, '手机号')[0]?.kind, 'PHONE', phone);
    const hits = valueRules(`联系 ${phone}`);
    assert.equal(hits.length, 1, phone);
    assert.equal(hits[0].kind, 'PHONE', phone);
    assert.equal(`联系 ${phone}`.slice(hits[0].start, hits[0].end), phone);
  }

  // Explicit +86 / 86- phones apply even inside nonPiiColumn.
  assert.equal(valueRules('+8613800138000', '订单号')[0]?.kind, 'PHONE');
  assert.equal(valueRules('86-13800138000', 'amount')[0]?.kind, 'PHONE');
});

test('B4: NER suspected hits never pollute KnownValues and outbound whole-JSON skips freeText NER', async () => {
  const seenCalls: Array<{ text: string; column: string; freeText: boolean }> = [];
  const backend = {
    async infer(text: string) {
      const idx = text.indexOf('西湖风景区');
      return idx >= 0 ? [{ kind: 'ADDRESS' as const, start: idx, end: idx + 5, confidence: 0.92 }] : [];
    },
  };
  const chain = new PrivacyChain(backend);
  const freeHits = await chain.detect('位于西湖风景区附近', '备注', true);
  assert.equal(freeHits.length, 1);
  assert.equal(freeHits[0].by, 'ner');
  assert.equal(freeHits[0].suspected, true);
  // Must NOT propagate to non-free-text columns via KnownValues.
  assert.deepEqual(await chain.detect('位于西湖风景区附近', '景点名称', false), []);

  // Outbound whole-JSON recheck must pass freeText=false while per-leaf verify passes real column freeText.
  const spyingChain = {
    async detect(text: string, column = '', freeText = false): Promise<RuntimeDetection[]> {
      seenCalls.push({ text, column, freeText });
      return chain.detect(text, column, freeText);
    },
  };
  const dir = await temp();
  const res = await buildRedactedOutboundPayload({ 备注: '位于西湖风景区附近', 景点名称: '西湖风景区' }, { key, outDir: dir, chain: spyingChain });
  const wholeJsonCalls = seenCalls.filter((c) => c.text.startsWith('{'));
  assert.equal(wholeJsonCalls.length, 1);
  assert.equal(wholeJsonCalls[0].freeText, false);
  const parsed = JSON.parse(res.json) as Record<string, string>;
  assert.ok(!parsed['备注'].includes('西湖风景区'));
  assert.equal(parsed['景点名称'], '西湖风景区');
});

test('M1 & M2: trimmed placeholder exemption and KnownValues word boundaries + placeholder skipping', async () => {
  // M1: whitespace-padded PII in a PII column must pass outbound re-verification.
  const dir = await temp();
  const res = await buildRedactedOutboundPayload({ 姓名: ' 张三丰 ' }, { key, outDir: dir });
  const parsed = JSON.parse(res.json) as { 姓名: string };
  assert.ok(Value.Check(PlaceholderSchema, parsed.姓名.trim()));
  assert.ok(!res.json.includes('张三丰'));
  // Fake placeholder with invalid PiiKind must NOT be exempted.
  assert.equal(columnRules(' {{FAKE_aaaaaaaa}} ', '姓名').length, 1);
  assert.deepEqual(columnRules(' {{NAME_aaaaaaaa}} ', '姓名'), []);

  // M2: KnownValues respects UTF-8 threshold, ASCII/digit boundaries, Chinese adjacency, and skips placeholders.
  const known = new KnownValues();
  known.add('张三', 'NAME');
  known.add('张三丰', 'NAME');
  known.add('13800138000', 'PHONE');
  known.add('11010519491231002X', 'ID_CARD');
  known.add('BANK_CARD', 'ACCOUNT');
  known.add('abcdefgh', 'ACCOUNT');

  assert.deepEqual(known.detect('张三'), []);
  assert.equal(known.detect('张三丰')[0].kind, 'NAME');
  assert.equal(known.detect('编号13800138000')[0].kind, 'PHONE');
  assert.equal(known.detect('11010519491231002X')[0].kind, 'ID_CARD');
  assert.deepEqual(known.detect('ab13800138000cd'), []);
  assert.deepEqual(known.detect('{{BANK_CARD_abcdefgh}}'), []);
  assert.equal(known.detect('use BANK_CARD now')[0]?.kind, 'ACCOUNT');

  const chain = new PrivacyChain();
  await chain.detect('13800138000', '手机号');
  assert.equal((await chain.detect('编号13800138000', '备注'))[0].by, 'known-values');
  assert.deepEqual(await chain.detect('ab13800138000cd', '哈希'), []);
});

test('M3: negative columns do not self-block outbound; landline area code tightened; postfix bank card marker', async () => {
  const dir = await temp();
  const res = await buildRedactedOutboundPayload(
    {
      amount: '13800138000',
      certificate: '13900139000',
      数量: 13800138001,
      哈希: 'ab13800138000cd',
      订单号: '13900139002',
    },
    { key, outDir: dir },
  );
  const parsed = JSON.parse(res.json) as Record<string, unknown>;
  assert.equal(parsed.amount, '13800138000');
  assert.equal(parsed.certificate, '13900139000');
  assert.equal(parsed['数量'], 13800138001);
  assert.equal(parsed['哈希'], 'ab13800138000cd');

  // Tightened landline area code rejects zero-padded codes and invalid 01x prefixes.
  assert.deepEqual(valueRules('0000000000'), []);
  assert.deepEqual(valueRules('000-00000000'), []);
  assert.deepEqual(valueRules('011-12345678'), []);
  assert.deepEqual(columnRules('0000000000', '电话'), []);
  assert.equal(valueRules('010-12345678')[0]?.kind, 'PHONE');
  assert.equal(valueRules('021-87654321')[0]?.kind, 'PHONE');
  assert.equal(valueRules('0571-88886666')[0]?.kind, 'PHONE');

  // Bank card supports postfix marker (back window) and 卡号 marker.
  assert.equal(valueRules('4111111111111111（银行卡）')[0]?.kind, 'BANK_CARD');
  assert.equal(valueRules('4111 1111 1111 1111（银行卡）')[0]?.kind, 'BANK_CARD');
  assert.equal(valueRules('卡号：4111111111111111')[0]?.kind, 'BANK_CARD');
});

test('span merge earliest start wins, ties longest, retains uncovered overlap tail', () => {
  const base = { kind: 'PHONE' as const, by: 'value-rules' as const, column: '', confidence: 1 };
  assert.deepEqual(
    mergeSpans([
      { ...base, start: 2, end: 8 },
      { ...base, start: 0, end: 3 },
      { ...base, start: 0, end: 5 },
      { ...base, start: 8, end: 10 },
    ]).map((s) => [s.start, s.end]),
    [
      [0, 5],
      [5, 8],
      [8, 10],
    ],
  );
});

test('HMAC schema, atomic key mode/symlink checks, collision detection, decisions and SQL distinct conservation', async () => {
  const dir = await temp();
  const path = join(dir, 'key');
  // Concurrent key creation must never hit a 0-byte race and must return the same key.
  const keys = await Promise.all(Array.from({ length: 8 }, () => loadOrCreateKey(path)));
  for (const k of keys) assert.deepEqual(k, keys[0]);
  assert.equal((await stat(path)).mode & 0o7777, 0o600);

  // Symlink key path must be rejected.
  const linkPath = join(dir, 'key-link');
  await symlink(path, linkPath);
  await assert.rejects(loadOrCreateKey(linkPath));

  for (const kind of ['PHONE', 'EMAIL', 'ID_CARD', 'BANK_CARD', 'NAME', 'ADDRESS', 'ACCOUNT'] as const) {
    assert.ok(Value.Check(PlaceholderSchema, pseudonym(kind, 'test', key)));
  }
  assert.notEqual(pseudonym('NAME', ' x', key), pseudonym('NAME', 'x', key));
  assert.notEqual(pseudonym('NAME', 'x', key), pseudonym('PHONE', 'x', key));

  // Real 40-bit truncation collision pair under key=Buffer.alloc(32,7), kind='ACCOUNT'.
  assert.equal(pseudonym('ACCOUNT', 'v1740020', key), pseudonym('ACCOUNT', 'v1881249', key));
  assert.throws(
    () => pseudonymizeColumn(['v1740020', 'v1881249'], 'ACCOUNT', key),
    (e) => e instanceof ContractError && e.code === 'OUTBOUND_BLOCKED',
  );
  // Identical duplicate values must NOT trigger collision.
  assert.equal(pseudonymizeColumn(['v1740020', 'v1740020'], 'ACCOUNT', key).length, 2);

  const values = ['13800138000', '13900139000', '13800138000', null, ''];
  const ps = pseudonymizeColumn(values, 'PHONE', key);
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE t(raw TEXT,pseudo TEXT)');
    values.forEach((v, i) => db.prepare('INSERT INTO t VALUES (?,?)').run(v, ps[i]));
    const row = db.prepare('SELECT COUNT(DISTINCT raw) a,COUNT(DISTINCT pseudo) b FROM t').get()!;
    assert.equal(row.a, row.b);
  } finally {
    db.close();
  }

  assert.equal(applyColumnDecision(values, 'PHONE', 'force_exclude', key), undefined);
  assert.throws(() => applyColumnDecision(values, 'PHONE', 'allow_expose', key));
  let authorized = false;
  assert.deepEqual(
    applyColumnDecision(values, 'PHONE', 'allow_expose', key, () => {
      authorized = true;
    }),
    values,
  );
  assert.ok(authorized);

  // Special mode bits (sticky 0o1600) and loose mode (0o644) must both be rejected.
  await chmod(path, 0o1600);
  await assert.rejects(loadOrCreateKey(path), /0600/);
  await chmod(path, 0o644);
  await assert.rejects(loadOrCreateKey(path), /0600/);
});

test('outbound audit fields, circular payload rejection, and detector errors fail closed with no raw error', async () => {
  const dir = await temp();
  const result = await buildRedactedOutboundPayload({ 手机号: '13800138000', 备注: '请联系13800138000' }, { key, outDir: dir });
  const files = await readdir(dir);
  assert.deepEqual(files.sort(), ['outbound_audit.json', 'outbound_payload.json', 'outbound_payload.sha256']);
  for (const f of files) {
    assert.ok(!(await readFile(join(dir, f), 'utf8')).includes('13800138000'), f);
  }
  assert.equal(result.sha256, createHash('sha256').update(result.json).digest('hex'));

  // Validate outbound_audit.json exact fields and absence of raw plaintext.
  const auditOnDisk = JSON.parse(await readFile(join(dir, 'outbound_audit.json'), 'utf8')) as Array<Record<string, unknown>>;
  assert.equal(auditOnDisk.length, 2);
  for (const entry of auditOnDisk) {
    assert.deepEqual(Object.keys(entry).sort(), ['by', 'kind', 'len', 'placeholder']);
    assert.equal(entry.kind, 'PHONE');
    assert.equal(entry.len, 11);
    assert.ok(Value.Check(PlaceholderSchema, entry.placeholder));
  }

  // Circular reference must fail closed with OUTBOUND_BLOCKED instead of stack overflow.
  const circular: Record<string, unknown> = { a: '13800138000' };
  circular.self = circular;
  const circDir = await temp();
  await assert.rejects(
    buildRedactedOutboundPayload(circular, { key, outDir: circDir }),
    (e) => e instanceof ContractError && e.code === 'OUTBOUND_BLOCKED' && !e.message.includes('13800138000'),
  );
  assert.deepEqual(await readdir(circDir), []);

  for (const chain of [
    {
      async detect(t: string) {
        return t.startsWith('{') ? [{ kind: 'PHONE' as const, by: 'value-rules' as const, column: '', start: 1, end: 2, confidence: 1 }] : [];
      },
    },
    {
      async detect() {
        throw new Error('13800138000');
      },
    },
  ]) {
    const path = await temp();
    await assert.rejects(
      buildRedactedOutboundPayload({ leak: '13800138000' }, { key, outDir: path, chain }),
      (e) => e instanceof ContractError && e.code === 'OUTBOUND_BLOCKED' && !e.message.includes('13800138000'),
    );
    assert.deepEqual(await readdir(path), []);
  }
});

test('M4 & offline injected NER: free text only, threshold cache isolation, atomic concurrent cache, close()', async () => {
  let calls = 0;
  let closed = false;
  const dir = await temp();
  const backend = {
    async infer() {
      calls++;
      return [{ kind: 'NAME' as const, start: 0, end: 3, confidence: 0.95 }];
    },
    async close() {
      closed = true;
    },
  };
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('Network forbidden');
  };
  try {
    const cache = new NerCache(dir, 'test-v1');
    const runtime = await createAstrLinkRuntime('/no/model', { mode: 'offline', backend, cache });
    assert.deepEqual(await ner('张三丰', '代码', false, runtime), []);
    const spans = await ner('张三丰', '备注', true, runtime);
    assert.equal(spans[0].suspected, true);
    assert.ok(!Value.Check(DetectionSchema, spans[0]));
    assert.ok(Value.Check(DetectionSchema, toContractDetection(spans[0])));
    assert.deepEqual(await ner('张三丰', '备注', true, runtime, 0.99), []);
    assert.equal(calls, 1);

    // Different threshold gets its own cache namespace so low-threshold runtime never reuses high-threshold cache.
    const lowRuntime = await createAstrLinkRuntime('/no/model', { mode: 'offline', backend, cache, threshold: 0.5 });
    await ner('张三丰', '备注', true, lowRuntime, 0.5);
    assert.equal(calls, 2);

    // Atomic NerCache.set survives heavy concurrent writes and reads without JSON truncation.
    const stressCache = new NerCache(await temp(), 'concurrent');
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        stressCache.set('张三丰很长文本', [{ kind: 'NAME', start: 0, end: 3, confidence: 0.8 + (i % 10) * 0.01 }]),
      ),
    );
    const readBack = await Promise.all(Array.from({ length: 10 }, () => stressCache.get('张三丰很长文本')));
    for (const r of readBack) {
      assert.equal(r?.length, 1);
      assert.equal(r?.[0].kind, 'NAME');
    }

    for (const sub of await readdir(dir)) {
      for (const f of await readdir(join(dir, sub))) {
        assert.ok(!(await readFile(join(dir, sub, f), 'utf8')).includes('张三丰'));
      }
    }
    await runtime.close();
    assert.ok(closed);

    await assert.rejects(pullAstrLinkModel(dir, { mode: 'offline' }), /offline/);
    // Fail-closed: any mode other than 'online' is rejected.
    await assert.rejects(pullAstrLinkModel(dir, { mode: 'redacted' as 'offline' }), /offline/);
  } finally {
    globalThis.fetch = original;
  }
});

test('M6: manifest validation rejects path traversal, bad repo/revision, duplicates, oversized stream, and symlinks', async () => {
  const dir = await temp();
  const data = Buffer.from('model');
  const sha = createHash('sha256').update(data).digest('hex');
  const manifest = {
    repository: 'test/model',
    revision: 'fixed',
    files: [{ path: 'int8/model.onnx', size: data.length, sha256: sha }],
  };
  let calls = 0;
  const fetcher = (async () => {
    calls++;
    return new Response(data);
  }) as typeof fetch;

  await pullAstrLinkModel(dir, { mode: 'online', manifest, fetcher });
  await verifyAstrLinkModel(dir, manifest);
  assert.equal(calls, 1);

  // Corrupted or oversized responses are rejected (stream capped at file.size).
  await assert.rejects(
    pullAstrLinkModel(await temp(), { mode: 'online', manifest, fetcher: (async () => new Response('bad')) as typeof fetch }),
    /integrity/,
  );
  await assert.rejects(
    pullAstrLinkModel(await temp(), {
      mode: 'online',
      manifest,
      fetcher: (async () => new Response('way-too-large-payload')) as typeof fetch,
    }),
    /integrity/,
  );

  // Symlink inside model directory must be rejected by verifyAstrLinkModel.
  const symDir = await temp();
  const outside = join(await temp(), 'real.onnx');
  await writeFile(outside, data);
  await symlink(outside, join(symDir, 'model.onnx'));
  await assert.rejects(verifyAstrLinkModel(symDir, manifest));

  // Invalid manifest path / repo / revision / duplicate basename must be rejected before fetching.
  const badManifests = [
    { ...manifest, repository: '../evil/repo' },
    { ...manifest, repository: 'test/model?token=1' },
    { ...manifest, revision: '../main' },
    { ...manifest, revision: 'v1?foo=bar' },
    { ...manifest, files: [{ path: '../escape.onnx', size: data.length, sha256: sha }] },
    { ...manifest, files: [{ path: 'int8/..', size: data.length, sha256: sha }] },
    { ...manifest, files: [{ path: 'int8/a\\b.onnx', size: data.length, sha256: sha }] },
    {
      ...manifest,
      files: [
        { path: 'a/model.onnx', size: data.length, sha256: sha },
        { path: 'b/model.onnx', size: data.length, sha256: sha },
      ],
    },
  ];
  for (const bad of badManifests) {
    let fetched = false;
    await assert.rejects(
      pullAstrLinkModel(await temp(), {
        mode: 'online',
        manifest: bad,
        fetcher: (async () => {
          fetched = true;
          return new Response(data);
        }) as typeof fetch,
      }),
    );
    assert.equal(fetched, false);
  }
});

test('M5: WordPiece prototype safety, BIO raw-label boundary, and sliding-window overlap dedup', async () => {
  assert.deepEqual(wordPiece('hello', { he: 1, '##llo': 2 }), [
    { id: 1, start: 0, end: 2 },
    { id: 2, start: 2, end: 5 },
  ]);
  // Prototype keys must never leak functions as token IDs.
  assert.deepEqual(wordPiece('constructor toString valueOf', { he: 1 }, 100), [
    { id: 100, start: 0, end: 11 },
    { id: 100, start: 12, end: 20 },
    { id: 100, start: 21, end: 28 },
  ]);

  // Matching B-private_person(19) + I-private_person(20) merges into one span.
  const logitsSame = Array(42).fill(-20);
  logitsSame[19] = 20;
  logitsSame[21 + 20] = 20;
  assert.deepEqual(
    aggregateBio(
      [
        { id: 1, start: 0, end: 1 },
        { id: 2, start: 1, end: 3 },
      ],
      logitsSame,
    ).map((s) => [s.kind, s.start, s.end]),
    [['NAME', 0, 3]],
  );

  // Cross-entity B-private_date(17) + I-account(6) both map to ACCOUNT, but must NOT merge.
  const logitsCross = Array(42).fill(-20);
  logitsCross[17] = 20; // B-private_date
  logitsCross[21 + 6] = 20; // I-account
  assert.deepEqual(
    aggregateBio(
      [
        { id: 1, start: 0, end: 4 },
        { id: 2, start: 4, end: 8 },
      ],
      logitsCross,
    ).map((s) => [s.kind, s.start, s.end]),
    [
      ['ACCOUNT', 0, 4],
      ['ACCOUNT', 4, 8],
    ],
  );

  // Sliding window overlap deduplication + threshold parameterization.
  const tokens = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, start: i, end: i + 1 }));
  let winCount = 0;
  const deduped = await runSlidingWindowInference(
    tokens,
    async (winTokens) => {
      winCount++;
      const logits = Array(winTokens.length * 21).fill(-20);
      winTokens.forEach((t, idx) => {
        // Entity at token [4, 5) lies inside the overlap of both windows (size=6, stride=4).
        if (t.start === 4 && t.end === 5) {
          logits[idx * 21 + 19] = winCount === 1 ? 0.5 : 20; // window 1 ~0.6+, window 2 ~1.0
          logits[idx * 21 + 0] = winCount === 1 ? 0 : -20;
        }
      });
      return logits;
    },
    0.5,
    6,
    4,
  );
  assert.equal(winCount, 2);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].kind, 'NAME');
  assert.equal(deduped[0].start, 4);
  assert.equal(deduped[0].end, 5);
  assert.ok(deduped[0].confidence > 0.99);
});

test('M7: GC-006 parses input.csv and verifies every expected.json contract field', async () => {
  const root = new URL('../golden/cases/GC-006-pii-free-text/', import.meta.url);
  const expected = JSON.parse(await readFile(new URL('expected.json', root), 'utf8')) as {
    input: string;
    expected: {
      sensitiveColumns: string[];
      freeTextKinds: string[];
      nerSuspected: boolean;
      negativeColumns: string[];
      outboundPlaintext: boolean;
    };
  };
  const csv = (await readFile(new URL(expected.input, root), 'utf8')).trim();
  const [headerLine, valueLine] = csv.split(/\r?\n/);
  const headers = headerLine.split(',');
  const values = valueLine.split(',');
  assert.equal(headers.length, values.length);
  const row = Object.fromEntries(headers.map((h, i) => [h, values[i]]));

  // 1. Verify sensitiveColumns and negativeColumns directly from parsed CSV columns.
  const scanChain = new PrivacyChain();
  const detectedSensitive: string[] = [];
  const detectedNegative: string[] = [];
  for (const [col, val] of Object.entries(row)) {
    if (col === '备注') continue;
    const hits = await scanChain.detect(val, col, false);
    for (const h of hits) assert.ok(Value.Check(DetectionSchema, toContractDetection(h)));
    if (hits.length > 0) detectedSensitive.push(col);
    else detectedNegative.push(col);
  }
  assert.deepEqual(detectedSensitive, expected.expected.sensitiveColumns);
  assert.deepEqual(detectedNegative, expected.expected.negativeColumns);

  // 2. Verify freeTextKinds and nerSuspected on 备注 with injected deterministic local NER backend.
  const nerBackend = {
    async infer(t: string) {
      const start = t.indexOf('张三丰');
      return start < 0 ? [] : [{ kind: 'NAME' as const, start, end: start + 3, confidence: 0.9 }];
    },
  };
  const freeTextChain = new PrivacyChain(nerBackend);
  const freeHits = await freeTextChain.detect(row['备注'], '备注', true);
  assert.deepEqual([...new Set(freeHits.map((s) => s.kind))].sort(), [...expected.expected.freeTextKinds].sort());
  assert.equal(freeHits.some((s) => s.suspected === true), expected.expected.nerSuspected);
  for (const h of freeHits) assert.ok(Value.Check(DetectionSchema, toContractDetection(h)));

  // 3. Verify full-row outbound redaction preserves negative columns and leaks zero plaintext PII.
  const outDir = await temp();
  const outbound = await buildRedactedOutboundPayload(row, {
    key,
    outDir,
    chain: new PrivacyChain(nerBackend),
  });
  const sensitivePlaintexts = ['张三丰', '13800138000', '010-12345678'];
  const anyPlaintext = sensitivePlaintexts.some((p) => outbound.json.includes(p));
  assert.equal(anyPlaintext, expected.expected.outboundPlaintext);
  for (const file of await readdir(outDir)) {
    const content = await readFile(join(outDir, file), 'utf8');
    for (const p of sensitivePlaintexts) assert.ok(!content.includes(p), `${file} leaked ${p}`);
  }
  const outboundObj = JSON.parse(outbound.json) as Record<string, string>;
  for (const negCol of expected.expected.negativeColumns) {
    assert.equal(outboundObj[negCol], row[negCol], `negative column ${negCol} mutated`);
  }
});

test('high-frequency government PII column names match without enterprise/metadata false positives', () => {
  assert.equal(columnKind('证件号'), 'ID_CARD');
  assert.equal(columnKind('证件号码'), 'ID_CARD');
  assert.equal(columnKind('护照号'), 'ACCOUNT');
  assert.equal(columnKind('护照编号'), 'ACCOUNT');
  assert.equal(columnKind('法人代表'), 'NAME');
  assert.equal(columnKind('经办人'), 'NAME');
  assert.equal(columnKind('监护人'), 'NAME');
  assert.equal(columnKind('住所'), 'ADDRESS');
  assert.equal(columnKind('家庭住所'), 'ADDRESS');
  assert.equal(columnKind('个人住所'), 'ADDRESS');
  assert.equal(columnKind('户籍住所'), 'ADDRESS');
  assert.equal(columnKind('居住地址'), 'ADDRESS');
  assert.equal(columnKind('户籍地址'), 'ADDRESS');

  // Negative controls: public enterprise registry addresses & metadata suffixes must stay unflagged.
  for (const safeCol of [
    '企业住所',
    '公司住所',
    '经营住所',
    '注册住所',
    '证件类型',
    '护照类型',
    '护照状态',
    '经办人数量',
    '监护人人数',
    '专利号',
    '发明名称',
    '申请号',
  ]) {
    assert.equal(columnKind(safeCol), undefined, `unexpected PII classification for ${safeCol}`);
  }

  assert.equal(columnRules('11010519491231002X', '证件号码')[0]?.kind, 'ID_CARD');
  assert.equal(columnRules('E12345678', '护照号')[0]?.kind, 'ACCOUNT');
  assert.equal(columnRules('李明', '经办人')[0]?.kind, 'NAME');
});

test('real-world false-positive guards: sentinel/masked KnownValues isolation & unhyphenated serial numbers', async () => {
  // Sentinel strings (>=8 UTF-8 bytes) and masked tokens must never poison KnownValues into unrelated columns.
  assert.deepEqual(columnRules('无记录', '项目负责人'), []);
  assert.deepEqual(columnRules('暂无数据', '联系人'), []);
  assert.deepEqual(columnRules('N/A', '住址'), []);

  const known = new KnownValues();
  known.add('无记录', 'NAME');
  known.add('暂无数据', 'NAME');
  known.add('张*川', 'NAME');
  known.add('***********', 'ADDRESS');
  known.add('杭州市滨江区***********', 'ADDRESS');
  known.add('张三丰', 'NAME');
  assert.deepEqual(known.detect('无记录', '统一社会信用代码'), []);
  assert.deepEqual(known.detect('暂无数据', '统一社会信用代码'), []);
  assert.deepEqual(known.detect('张*川', '备注'), []);
  assert.deepEqual(known.detect('***********', '备注'), []);
  assert.equal(known.detect('请找张三丰复核', '备注')[0]?.kind, 'NAME');

  const dir = await temp();
  const res = await buildRedactedOutboundPayload(
    {
      项目负责人: '无记录',
      统一社会信用代码: '无记录',
      联系人: '张三丰',
      备注: '请联系张三丰',
      印刷号: '02200720001',
      设备标识: '058621103045',
    },
    { key, outDir: dir },
  );
  const parsed = JSON.parse(res.json) as Record<string, string>;
  assert.equal(parsed['统一社会信用代码'], '无记录');
  assert.equal(parsed['印刷号'], '02200720001');
  assert.equal(parsed['设备标识'], '058621103045');
  assert.ok(!res.json.includes('张三丰'));

  // Bare 0-prefixed serial numbers without hyphen/prefix must not trigger landline PHONE in neutral columns.
  assert.deepEqual(valueRules('02200720001', '印刷号'), []);
  assert.deepEqual(valueRules('058621103045', '设备标识'), []);

  // Positive controls: hyphenated landlines, explicit-prefix unhyphenated landlines, phone-column landlines,
  // and real citizen ID cards mistyped into license columns must STILL be caught.
  assert.equal(valueRules('某医药公司仓库0516-66668573', '收件单位名称')[0]?.kind, 'PHONE');
  assert.equal(valueRules('客服0571－88886666', '说明')[0]?.kind, 'PHONE');
  assert.equal(valueRules('固话057188886666', '说明')[0]?.kind, 'PHONE');
  assert.equal(columnRules('057188886666', '联系电话')[0]?.kind, 'PHONE');
  assert.equal(valueRules('330726197808164922', '食堂食品经营许可证编号')[0]?.kind, 'ID_CARD');
});

test('W1-B privacy bypass closures: overlap union, free-text nonPiiColumn, columnKind valueRules, fullwidth/prefixes, KnownValues trim, collision & replay', async () => {
  const { buildReplayPayload, redactReplayData, redactRowsForDisplay } = await import('../src/replay/builder.js');
  const { DataClinicEngine } = await import('../src/engine.js');
  const { canonicalJson } = await import('../src/contracts/case.js');

  // 1. Overlapping phone + email spans retain email tail (zero leaked "@qq.com")
  const overlapText = '+86 13800138000@qq.com';
  const overlapSpans = valueRules(overlapText);
  const covered = new Set<number>();
  for (const s of overlapSpans) {
    for (let i = s.start; i < s.end; i += 1) covered.add(i);
  }
  assert.equal(covered.size, overlapText.length, '100% of +86 13800138000@qq.com must be covered');
  const overlapDir = await temp();
  const overlapOut = await buildRedactedOutboundPayload({ 备注: overlapText }, { key, outDir: overlapDir });
  assert.ok(!overlapOut.json.includes('13800138000'));
  assert.ok(!overlapOut.json.includes('@qq.com'));

  // 2. Free-text columns containing nonPiiColumn substrings are NEVER exempted
  for (const col of ['订单备注', '流水说明', '订单详情', '证书备注', 'order_note', 'amount_comment', 'order_desc', 'order_detail']) {
    const hits = valueRules('客户13800138000', col);
    assert.equal(hits.length, 1, `expected PHONE hit in free-text column ${col}`);
    assert.equal(hits[0].kind, 'PHONE');
  }
  // Non-scalar text inside a nonPiiColumn like 订单号 is NOT exempted
  const nonScalarDir = await temp();
  const nonScalarOut = await buildRedactedOutboundPayload(
    { 订单号: '请联系 13800138000', 金额: '13900139000' },
    { key, outDir: nonScalarDir },
  );
  assert.ok(!nonScalarOut.json.includes('13800138000'));
  assert.equal(JSON.parse(nonScalarOut.json)['金额'], '13900139000');

  // 3. Annotated PII inside explicit PII columns is never suppressed
  assert.equal(valueRules('057188886666 (张)', '联系电话')[0]?.kind, 'PHONE');
  assert.equal(valueRules('4111111111111111 (工行)', '银行卡号')[0]?.kind, 'BANK_CARD');
  assert.equal(valueRules('4111-1111-1111-1111 (工行)', '银行卡号')[0]?.kind, 'BANK_CARD');
  assert.equal(valueRules('13800138000.00', '手机号')[0]?.kind, 'PHONE');

  // 4. Fullwidth digits/hyphens, hyphenated bank cards, 86 /0086- prefixes, and narrowed '#'
  assert.equal(valueRules('联系 １３８－００１３－８０００')[0]?.kind, 'PHONE');
  assert.equal(valueRules('固话 ０５７１－８８８８６６６６')[0]?.kind, 'PHONE');
  assert.equal(valueRules('身份证 １１０１０５１９４９１２３１００２Ｘ')[0]?.kind, 'ID_CARD');
  assert.equal(valueRules('银行卡：4111-1111-1111-1111')[0]?.kind, 'BANK_CARD');
  assert.equal(valueRules('联系 86 13800138000')[0]?.kind, 'PHONE');
  assert.equal(valueRules('联系 0086-13800138000')[0]?.kind, 'PHONE');
  assert.equal(valueRules('#13800138000')[0]?.kind, 'PHONE');
  assert.deepEqual(valueRules('order #13800138000'), []);

  // 5. KnownValues trims before checking >= 8 bytes and storing
  const kv = new KnownValues();
  kv.add('  张三  ', 'NAME'); // trimmed is 6 UTF-8 bytes (< 8)
  kv.add('  张三丰  ', 'NAME'); // trimmed is 9 UTF-8 bytes (>= 8)
  assert.deepEqual(kv.detect('请联系 张三'), []);
  assert.equal(kv.detect('请联系张三丰')[0]?.kind, 'NAME');

  // 6. 40-bit pseudonym collision tracking in outbound.ts and replay/builder.ts
  const collisionDir = await temp();
  await assert.rejects(
    buildRedactedOutboundPayload({ 账号: ['v1740020', 'v1881249'] }, { key, outDir: collisionDir }),
    (e) => e instanceof ContractError && e.code === 'OUTBOUND_BLOCKED',
  );
  await assert.rejects(
    redactReplayData({ 账号: ['v1740020', 'v1881249'] }, { pseudonymKey: key }),
    (e) => e instanceof ContractError && e.code === 'OUTBOUND_BLOCKED',
  );

  // 7. Replay builder: merges freeTextColumns with FREE_TEXT_COL_RE, redacts meteringSummary/sourceFile/mapping/selector, computes payloadSha256 without auditChain
  const engine = new DataClinicEngine({ handlers: { query: () => ({ rows: [] }) } });
  await engine.execute({ type: 'query', sql: 'SELECT 1' }, 'human-operator');
  const nerBackend = {
    async infer(text: string) {
      const idx = text.indexOf('陈志明');
      return idx >= 0 ? [{ kind: 'NAME' as const, start: idx, end: idx + 3, confidence: 0.95 }] : [];
    },
  };
  const built = await buildReplayPayload(
    {
      cases: [
        {
          caseId: 'case-1',
          sourceSha256: 'a'.repeat(64),
          status: 'APPROVED',
          updatedAt: '2026-12-06T00:00:00.000Z',
          evidence: [{ 备注: '联系人陈志明', custom_free: '陈志明' }],
          uiHints: {
            sourceFile: '陈志明_导出.csv',
            mapping: { 陈志明: '匿名' },
            selector: { query: "SELECT id FROM dataset WHERE name = '陈志明'" },
          },
        },
      ],
      auditEntries: engine.auditEntries,
      conservation: { raw: 2, clean: 2, quarantined: 0, deduplicated: 0 },
      excludedColumns: ['手机号'],
      meteringSummary: { '用户13800138000查询': 3, total_queries: 3 },
    },
    {
      pseudonymKey: key,
      nerBackend,
      freeTextColumns: new Set(['custom_free']),
    },
  );
  const replayJson = JSON.stringify(built.payload);
  assert.ok(!replayJson.includes('陈志明'), 'NER must redact both default FREE_TEXT_COL_RE and extra freeTextColumns');
  assert.ok(!replayJson.includes('13800138000'), 'meteringSummary keys must be redacted');
  const expectedPayloadHash = createHash('sha256')
    .update(
      canonicalJson({
        schema: built.payload.schema,
        cases: built.payload.cases,
        conservation: built.payload.conservation,
        excludedColumns: built.payload.excludedColumns,
        meteringSummary: built.payload.meteringSummary,
      }),
    )
    .digest('hex');
  assert.equal(built.payloadSha256, expectedPayloadHash);

  // 8. redactRowsForDisplay helper
  const displayRows = await redactRowsForDisplay(
    [{ id: '1', 联系电话: '057188886666 (张)', 备注: '请联系13800138000', 内部工号: 'EMP-9' }],
    undefined,
    { pseudonymKey: key, extraSensitiveColumns: ['内部工号'] },
  );
  assert.equal(displayRows[0]['内部工号'], '[REDACTED]');
  assert.ok(!JSON.stringify(displayRows).includes('057188886666'));
  assert.ok(!JSON.stringify(displayRows).includes('13800138000'));

  // 9. Round 1 review regressions:
  // (a) stripSafeAggregateWrappers rejects scalar reconstruction via LENGTH(printf(..., unicode(substr(...))))
  const sensitiveSet = new Set(['姓名', '手机号']);
  assert.throws(
    () =>
      assertSafeAgentQuerySql(
        `SELECT LENGTH(printf('%.*c', unicode(substr("姓名", 1, 1)), 'x')) AS n FROM dataset`,
        sensitiveSet,
      ),
    /sensitive/i,
  );
  assert.throws(
    () =>
      assertSafeAgentQuerySql(
        `SELECT COUNT(CASE WHEN substr("姓名", 1, 1) = '张' THEN 1 END) AS c FROM dataset`,
        sensitiveSet,
      ),
    /sensitive/i,
  );
  assert.doesNotThrow(() =>
    assertSafeAgentQuerySql(
      `SELECT COUNT(DISTINCT TRIM("手机号")) AS c, LENGTH("姓名") AS l, COUNT(NULLIF(TRIM("手机号"), '')) AS c2 FROM dataset`,
      sensitiveSet,
    ),
  );

  // (b) Expanded freeTextColumn covers 订单标题, 订单正文, 订单摘要, 流水text, 合同附言, 订单内容
  for (const col of ['订单标题', '订单正文', '订单摘要', '流水text', '合同附言', '订单内容', 'order_memo', 'order_remark']) {
    assert.equal(isNonPiiColumn(col), false, `${col} must not be exempted as nonPiiColumn`);
    assert.equal(valueRules('联系 13800138000', col)[0]?.kind, 'PHONE', `valueRules must scan ${col}`);
  }

  // (c) __proto__ & constructor own keys preserved cleanly in redactReplayData without dropping fields
  const protoInput = JSON.parse('{"__proto__":{"联系人":"张三丰","note":"13800138000"},"constructor":"safe"}') as Record<string, unknown>;
  const protoRedacted = await redactReplayData(protoInput, { pseudonymKey: key });
  assert.equal(Object.hasOwn(protoRedacted.data, '__proto__'), true, '__proto__ own property must be preserved');
  assert.equal(Object.hasOwn(protoRedacted.data, 'constructor'), true);
  const protoJson = JSON.stringify(protoRedacted.data);
  assert.ok(protoJson.includes('"__proto__"'));
  assert.ok(!protoJson.includes('张三丰'));
  assert.ok(!protoJson.includes('13800138000'));

  // (d) redactRowsForDisplay without profile still masks/pseudonymizes PII-named columns including malformed values & 传真
  const noProfileRows = await redactRowsForDisplay(
    [{ 姓名: '张三丰', 联系人: '李四', 手机号: '138-not-valid', 传真: '0571-88889999', 备注: '联系张三丰' }],
    undefined,
    { pseudonymKey: key },
  );
  const noProfileJson = JSON.stringify(noProfileRows);
  assert.ok(!noProfileJson.includes('张三丰'));
  assert.ok(!noProfileJson.includes('李四'));
  assert.ok(!noProfileJson.includes('138-not-valid'));
  assert.ok(!noProfileJson.includes('0571-88889999'));

  // (e) O(n log n) mergeSpans handles 8,000 overlapping spans swiftly with exact non-overlapping union
  const manySpans = Array.from({ length: 8000 }, (_, i) => ({
    kind: 'PHONE' as const,
    by: 'value-rules' as const,
    column: 'c',
    start: i * 3,
    end: i * 3 + 5,
    confidence: 1,
  }));
  const t0 = performance.now();
  const mergedMany = mergeSpans(manySpans);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 250, `mergeSpans(8000) took ${elapsed.toFixed(1)}ms (expected O(n log n))`);
  assert.equal(mergedMany[0].start, 0);
  assert.equal(mergedMany[mergedMany.length - 1].end, 7999 * 3 + 5);
  for (let i = 1; i < mergedMany.length; i += 1) {
    assert.ok(mergedMany[i].start >= mergedMany[i - 1].end, 'merged spans must be non-overlapping');
  }

  // 10. Round 2 cross-family review regressions:
  // (a) Table-valued functions (`json_each`), JOIN/FROM, GROUP BY, ORDER BY sensitive column bypasses blocked
  for (const evilSql of [
    `SELECT j.value FROM dataset d, json_each(json_array(d."姓名")) j`,
    `SELECT j.value FROM dataset JOIN json_tree(dataset."姓名") j`,
    `SELECT id FROM dataset ORDER BY "姓名"`,
    `SELECT COUNT(*) FROM dataset GROUP BY "姓名"`,
    `SELECT d.id FROM dataset d JOIN dataset d2 ON d."姓名" = d2."姓名"`,
  ]) {
    assert.throws(
      () => assertSafeAgentQuerySql(evilSql, sensitiveSet),
      /Redaction guard/,
      `must reject non-SELECT sensitive bypass: ${evilSql}`,
    );
  }
  // (b) Tight CASE WHEN stripping rejects comparison + 1 IS NOT NULL smuggling while keeping pure IS [NOT] NULL
  assert.throws(
    () =>
      assertSafeAgentQuerySql(
        `SELECT CASE WHEN "姓名" = '张三丰' AND 1 IS NOT NULL THEN 1 ELSE 0 END AS flag FROM dataset`,
        sensitiveSet,
      ),
    /sensitive/i,
  );
  assert.throws(
    () =>
      assertSafeAgentQuerySql(
        `SELECT CASE WHEN "姓名" IN ('张三丰') THEN 1 ELSE 0 END AS flag FROM dataset`,
        sensitiveSet,
      ),
    /sensitive/i,
  );
  assert.doesNotThrow(() =>
    assertSafeAgentQuerySql(
      `SELECT CASE WHEN ("姓名" IS NULL OR "手机号" IS NOT NULL) THEN 1 ELSE 0 END AS flag FROM dataset`,
      sensitiveSet,
    ),
  );

  // (c) outbound.ts reuses expanded freeTextColumn for NER scanning (`订单标题`, `订单正文`, `订单摘要`, `流水text`)
  const outFreeDir = await temp();
  const outFreeRes = await buildRedactedOutboundPayload(
    { 订单标题: '关于陈志明的订单', 订单正文: '陈志明已确认', 订单摘要: '联系人陈志明', 流水text: '陈志明收款' },
    { key, outDir: outFreeDir, chain: new PrivacyChain(nerBackend) },
  );
  assert.ok(!outFreeRes.json.includes('陈志明'), 'outbound NER must cover expanded freeTextColumn');

  // (d) KnownValues Aho-Corasick trie matches 3,000 known values across 3,000 cells in O(N) time (< 250ms)
  const kvAc = new KnownValues();
  for (let i = 0; i < 3000; i += 1) {
    kvAc.add(`测试人名_${String(i).padStart(4, '0')}`, 'NAME');
  }
  const acStart = performance.now();
  let acHits = 0;
  for (let i = 0; i < 3000; i += 1) {
    const h = kvAc.detect(`记录备注：请联系测试人名_${String(i).padStart(4, '0')}核对`, '备注');
    acHits += h.length;
  }
  const acElapsed = performance.now() - acStart;
  assert.equal(acHits, 3000);
  assert.ok(acElapsed < 500, `KnownValues AC trie took ${acElapsed.toFixed(1)}ms for 3000x3000`);

  // 11. Round 3 cross-family review regressions:
  // (a) WHERE & sample_rows.whereSql sensitive-column boolean oracle guard
  assert.throws(
    () =>
      assertSafeAgentQuerySql(
        `SELECT _row_id FROM dataset WHERE unicode(substr("姓名",1,1))=24352`,
        sensitiveSet,
      ),
    /Redaction guard/,
  );
  assert.throws(
    () => assertSafeAgentQuerySql(`SELECT _row_id FROM dataset WHERE "姓名" = '张三丰'`, sensitiveSet),
    /Redaction guard/,
  );
  assert.throws(
    () => assertSafeWherePredicate(`unicode(substr("姓名",1,1))=24352`, sensitiveSet),
    /Redaction guard/,
  );
  assert.doesNotThrow(() =>
    assertSafeAgentQuerySql(`SELECT _row_id FROM dataset WHERE age > 10 AND "姓名" IS NOT NULL`, sensitiveSet),
  );
  assert.doesNotThrow(() => assertSafeWherePredicate(`"姓名" IS NOT NULL`, sensitiveSet));

  // (b) Expanded freeTextColumn covers reason, rationale, 理由, feedback, opinion in outbound NER
  const outReasonDir = await temp();
  const outReasonRes = await buildRedactedOutboundPayload(
    { reason: '审核陈志明', rationale: '陈志明提交', 理由: '由陈志明经手', feedback: '陈志明反馈', opinion: '陈志明意见' },
    { key, outDir: outReasonDir, chain: new PrivacyChain(nerBackend) },
  );
  assert.ok(!outReasonRes.json.includes('陈志明'), 'outbound NER must cover reason/rationale/理由/feedback/opinion');

  // (c) PrivacyChain.seed O(M) performance: 2,000 unique PII values in outbound payload completes < 1,500ms
  const perfDir = await temp();
  const perfRows = Array.from({ length: 2000 }, (_, i) => {
    const nm = `王测试_${String(i).padStart(4, '0')}`;
    return { 姓名: nm, 备注: `跟进${nm}进度` };
  });
  const seedStart = performance.now();
  const perfOut = await buildRedactedOutboundPayload(perfRows, { key, outDir: perfDir });
  const seedElapsed = performance.now() - seedStart;
  assert.ok(seedElapsed < 1500, `buildRedactedOutboundPayload(2000 unique PII) took ${seedElapsed.toFixed(0)}ms`);
  assert.equal(perfOut.json.includes('王测试_0000'), false);
  assert.equal(perfOut.json.includes('王测试_1999'), false);

  // 12. Round 4 cross-family review regressions:
  // (a) Whole-query SQL allowlist scrubbing blocks WINDOW/OVER/FILTER & bare WHERE col = '' while allowing COUNT(col) & WHERE col IS NOT NULL
  assert.throws(
    () =>
      assertSafeAgentQuerySql(
        `SELECT COUNT(*) OVER w FROM dataset WINDOW w AS (PARTITION BY CASE WHEN _row_id=1 AND unicode(substr("姓名",1,1))=24352 THEN 0 ELSE 1 END)`,
        sensitiveSet,
      ),
    /Redaction guard/,
  );
  assert.throws(
    () => assertSafeAgentQuerySql(`SELECT _row_id FROM dataset WHERE "姓名" = ''`, sensitiveSet),
    /Redaction guard/,
  );
  assert.throws(
    () => assertSafeAgentQuerySql(`SELECT COUNT(*) FILTER (WHERE "姓名" = '张三丰') FROM dataset`, sensitiveSet),
    /Redaction guard/,
  );
  assert.throws(
    () => assertSafeWherePredicate(`"姓名" = ''`, sensitiveSet),
    /Redaction guard/,
  );
  assert.doesNotThrow(() =>
    assertSafeAgentQuerySql(`SELECT COUNT("姓名") AS c FROM dataset WHERE "姓名" IS NOT NULL`, sensitiveSet),
  );

  // (b) replay/builder.ts reuses freeTextColumn so redactRowsForDisplay triggers NER on 意见 & feedback
  const opinionRows = await redactRowsForDisplay(
    [{ 意见: '建议联系陈志明', feedback: '陈志明已复核' }],
    undefined,
    { pseudonymKey: key, nerBackend },
  );
  assert.equal(JSON.stringify(opinionRows).includes('陈志明'), false);

  // (c) outbound.ts Pass 2 registerKnown=false avoids AC trie dirtying when 2,000 values appear in both 姓名 and 账号
  const dualDir = await temp();
  const dualRows = Array.from({ length: 2000 }, (_, i) => {
    const val = `user_alias_${String(i).padStart(4, '0')}`;
    return { 姓名: val, 账号: val, 备注: `核对 ${val}` };
  });
  const dualStart = performance.now();
  const dualOut = await buildRedactedOutboundPayload(dualRows, { key, outDir: dualDir });
  const dualElapsed = performance.now() - dualStart;
  assert.ok(dualElapsed < 1500, `outbound dual-kind 2,000 rows took ${dualElapsed.toFixed(0)}ms`);
  assert.equal(dualOut.json.includes('user_alias_0000'), false);
  assert.equal(dualOut.json.includes('user_alias_1999'), false);

  // 13. Round 5 cross-family review regressions:
  // (a) TRIM("姓名") = '' is strictly rejected in WHERE clause
  assert.throws(
    () => assertSafeAgentQuerySql(`SELECT _row_id FROM dataset WHERE TRIM("姓名") = ''`, sensitiveSet),
    /Redaction guard/,
  );

  // (b) redactRowsForDisplay calls addExplicit for extraSensitiveColumns so AliceSmith is masked in free-text 备注
  const aliasDisplayRows = await redactRowsForDisplay(
    [{ patient_alias: 'AliceSmith', 备注: '联系 AliceSmith 确认' }],
    undefined,
    { pseudonymKey: key, extraSensitiveColumns: ['patient_alias'] },
  );
  assert.equal(aliasDisplayRows[0]['patient_alias'], '[REDACTED]');
  assert.equal(String(aliasDisplayRows[0]['备注']).includes('AliceSmith'), false);
});

test('recall hardening: registry personal/contact column names and exact Pinyin PII headers', () => {
  assert.equal(columnKind('联系方式'), 'PHONE');
  assert.equal(columnKind('主任'), 'NAME');
  assert.equal(columnKind('首席代表名称'), 'NAME');
  assert.equal(columnKind('contact_person'), 'NAME');
  assert.equal(columnKind('填报数据创建的操作人(浙政钉人员code)'), 'NAME');
  assert.equal(columnKind('xm'), 'NAME');
  assert.equal(columnKind('lxr'), 'NAME');
  assert.equal(columnKind('fddbr'), 'NAME');
  assert.equal(columnKind('sfzh'), 'ID_CARD');
  assert.equal(columnKind('zjhm'), 'ID_CARD');
  assert.equal(columnKind('sjhm'), 'PHONE');
  assert.equal(columnKind('lxdh'), 'PHONE');
  assert.equal(columnKind('jtzz'), 'ADDRESS');

  // Negative controls: corporate entities, metadata suffixes, and non-PII abbreviations stay unflagged.
  for (const safe of [
    '联系方式类型',
    '申请人数量',
    '操作人数量',
    '法人和其他组织名称',
    '当前法人数据',
    '招标人名称',
    '中标候选人名称',
    'xml',
    'idx',
  ]) {
    assert.equal(columnKind(safe), undefined, `unexpected PII classification for ${safe}`);
  }
});

test('decimal floats and UUID segments do not false-positive as PHONE while preserving real phones', async () => {
  // High-precision decimal fractions, WKT coordinates, multi-decimal floats, and UUIDs must stay clean.
  for (const [val, col] of [
    ['0.13800138000', '氮氧化物'],
    ['119.13800138000', '经度'],
    ['POINT(120.13800138000 30.25123)', '空间字段'],
    ['13800138000.00', '总价'],
    ['13800138000.57', '预算'],
    ['13800138000.000000', '估值'],
    ['73d6f829-dbf5-44b6-a40f-061234567890', '业务库表id'],
    ['tel_id: 73d6f829-dbf5-44b6-a40f-061234567890', '备注'],
  ] as const) {
    assert.deepEqual(valueRules(val, col), [], `${col}=${val}`);
  }

  // Positive controls: sentence-ending periods, Excel `.0` floatified phones, numbered lists,
  // explicit PII prefixes, and hyphenated landlines must STILL be detected.
  for (const [val, col] of [
    ['联系电话请拨 13800138000.', '备注'],
    ['13800138000.0', '备注'],
    ['1. 13800138000', '备注'],
    ['tel.13800138000', '备注'],
    ['电话：13800138000.00', '备注'],
    ['1.0571-88886666', '备注'],
  ] as const) {
    assert.equal(valueRules(val, col)[0]?.kind, 'PHONE', `must still catch ${col}=${val}`);
  }

  const dir = await temp();
  const res = await buildRedactedOutboundPayload(
    {
      氮氧化物: '0.13800138000',
      经度: '119.13800138000',
      空间字段: 'POINT(120.13800138000 30.25123)',
      总价: '13800138000.00',
      业务库表id: '73d6f829-dbf5-44b6-a40f-061234567890',
      备注: '请联系13900139000.',
    },
    { key, outDir: dir },
  );
  const parsed = JSON.parse(res.json) as Record<string, string>;
  assert.equal(parsed['氮氧化物'], '0.13800138000');
  assert.equal(parsed['经度'], '119.13800138000');
  assert.equal(parsed['空间字段'], 'POINT(120.13800138000 30.25123)');
  assert.equal(parsed['总价'], '13800138000.00');
  assert.equal(parsed['业务库表id'], '73d6f829-dbf5-44b6-a40f-061234567890');
  assert.ok(!res.json.includes('13900139000'));
});

test('Pass-3 NER verification exempts Pass-2 minted placeholders, rejects forged tokens, and supports nonColumnKeys', async () => {
  // Mock NER fires on raw secret `admin_test_9981` AND mimics AstrLink 37M triggering on `{{ACCOUNT_...}}` next to `登录账号`
  const mockNerBackend = {
    async infer(text: string) {
      const hits: Array<{ kind: 'ACCOUNT' | 'NAME'; start: number; end: number; confidence: number }> = [];
      for (const [token, kind] of [
        ['admin_test_9981', 'ACCOUNT'],
        ['韩墨轩', 'NAME'],
      ] as const) {
        const idx = text.indexOf(token);
        if (idx >= 0) hits.push({ kind, start: idx, end: idx + token.length, confidence: 0.92 });
      }
      const cueIdx = text.indexOf('登录账号 ');
      if (cueIdx >= 0) {
        for (const m of text.matchAll(/\{\{ACCOUNT_[a-z2-7]{8}\}\}/g)) {
          if (m.index! >= cueIdx) {
            hits.push({ kind: 'ACCOUNT', start: m.index! + 2, end: m.index! + m[0].length - 2, confidence: 0.85 });
          }
        }
      }
      return hits;
    },
  };

  const outDir = await temp();
  const payloadRes = await buildRedactedOutboundPayload(
    {
      columns: [{ name: '金额万元' }],
      rows: [{ record_id: 'R1', 办理记录: '登录账号 admin_test_9981', 备注: '联系韩墨轩' }],
    },
    {
      key,
      outDir,
      chain: new PrivacyChain(mockNerBackend),
      nonColumnKeys: new Set(['name']),
    },
  );
  assert.equal(payloadRes.json.includes('admin_test_9981'), false);
  assert.equal(payloadRes.json.includes('韩墨轩'), false);
  assert.equal(payloadRes.json.includes('"name":"金额万元"'), true);

  // Forged raw placeholder not minted by Pass-2 must NOT be exempted:
  // 1) Direct unit check on forged or non-strictly-covered placeholder spans
  assert.equal(
    isMintedPlaceholderNerHit(
      '登录账号 {{ACCOUNT_aaaaaaaa}}',
      { start: 5, end: 25, by: 'ner' },
      new Set(['{{ACCOUNT_12345678}}']),
    ),
    false,
  );
  assert.equal(
    isMintedPlaceholderNerHit(
      '{{ACCOUNT_12345678}} 与 张三',
      { start: 0, end: 24, by: 'ner' },
      new Set(['{{ACCOUNT_12345678}}']),
    ),
    false,
  );

  // 2) End-to-end Pass-3 window-shift check: Pass-2 mints {{NAME_...}} for 韩墨轩,
  //    then Pass-3 NER sees {{NAME_...}} context shift and flags forged {{ACCOUNT_aaaaaaaa}} (must fail closed).
  const shiftNerBackend = {
    async infer(text: string) {
      const hits: Array<{ kind: 'ACCOUNT' | 'NAME'; start: number; end: number; confidence: number }> = [];
      const nameIdx = text.indexOf('韩墨轩');
      if (nameIdx >= 0) {
        hits.push({ kind: 'NAME', start: nameIdx, end: nameIdx + 3, confidence: 0.94 });
      }
      if (text.includes('{{NAME_')) {
        for (const m of text.matchAll(/\{\{ACCOUNT_[a-z2-7]{8}\}\}/g)) {
          hits.push({ kind: 'ACCOUNT', start: m.index! + 2, end: m.index! + m[0].length - 2, confidence: 0.85 });
        }
      }
      return hits;
    },
  };
  const forgedDir = await temp();
  await assert.rejects(
    () =>
      buildRedactedOutboundPayload(
        { 备注: '联系人韩墨轩，登录账号 {{ACCOUNT_aaaaaaaa}}' },
        { key, outDir: forgedDir, chain: new PrivacyChain(shiftNerBackend) },
      ),
    (err: unknown) => err instanceof ContractError && err.code === 'OUTBOUND_BLOCKED',
  );

  // redactStringValue & redactReplayData also pass when NER triggers on minted placeholders
  const redactedStr = await redactStringValue('登录账号 admin_test_9981', {
    pseudonymKey: key,
    chain: new PrivacyChain(mockNerBackend),
    column: '办理记录',
  });
  assert.equal(redactedStr.includes('admin_test_9981'), false);
  assert.match(redactedStr, /\{\{ACCOUNT_[a-z2-7]{8}\}\}/);

  const replayOut = await redactReplayData(
    { rows: [{ 办理记录: '登录账号 admin_test_9981', 备注: '联系韩墨轩' }] },
    { pseudonymKey: key, nerBackend: mockNerBackend },
  );
  const replayJson = JSON.stringify(replayOut.data);
  assert.equal(replayJson.includes('admin_test_9981'), false);
  assert.equal(replayJson.includes('韩墨轩'), false);
});

test('redaction unification, fullwidth pattern normalization, global SQL encoding ban, and agent-scan NER wiring', async () => {
  // 1. toPatternMask folds fullwidth digits without leaking raw prefixes
  assert.equal(toPatternMask('１８６１１０４１００４'), '<int>');
  assert.equal(toPatternMask('１３９－１１０２－１００２'), '\\d+-\\d+-\\d+');

  // 2. Global SQL encoding/formatting functions are rejected even when sensitiveCols is empty
  for (const evilSql of [
    `SELECT record_id, HEX(扩展信息) FROM dataset`,
    `SELECT record_id, UNHEX('4142') FROM dataset`,
    `SELECT record_id, UNICODE(扩展信息) FROM dataset`,
    `SELECT record_id, CHAR(65) FROM dataset`,
    `SELECT record_id, PRINTF('%s', 扩展信息) FROM dataset`,
    `SELECT record_id, FORMAT('%s', 扩展信息) FROM dataset`,
    `SELECT record_id, QUOTE(扩展信息) FROM dataset`,
    `SELECT record_id, ZEROBLOB(10) FROM dataset`,
  ]) {
    assert.throws(() => assertSafeAgentQuerySql(evilSql, new Set()), /encoding\/formatting SQL functions/);
  }
  assert.throws(
    () => assertSafeWherePredicate(`HEX(扩展信息) LIKE '41%'`, new Set()),
    /encoding\/formatting SQL functions/,
  );

  // 3. Unified detectSensitiveColumns + runAgentScan with NER catches unlabeled names/phones/landlines
  //    while preserving non-PII 订单号 and 经度
  const dir = await temp();
  const csvPath = join(dir, 'redteam_mini.csv');
  await writeFile(
    csvPath,
    [
      'record_id,经办人,联系电话,扩展信息,备注,订单号,经度,金额万元',
      'RT001,周明,１８６１１０４１００１,对接人陈景行，座机0571-87654321，打款银行卡6222021009998811,紧急联系韩墨轩,13800138001,120.13800138001,120.0',
      'RT002,林知远,139-1102-1002,批次B-002,常规记录,13800138002,120.13800138002,88.5',
    ].join('\n'),
    'utf8',
  );
  const ws = await createWorkspace({ sourcePath: csvPath, cacheDir: join(dir, 'cache') });
  try {
    const sens = detectSensitiveColumns(ws.profile);
    assert.equal(sens.has('经办人'), true);
    assert.equal(sens.has('联系电话'), true);
    assert.equal(sens.has('扩展信息'), true);
    assert.equal(sens.has('订单号'), false);
    assert.equal(sens.has('经度'), false);

    const mockNer = {
      async infer(text: string) {
        const hits: Array<{ kind: 'NAME'; start: number; end: number; confidence: number }> = [];
        for (const nm of ['韩墨轩', '陈景行']) {
          const idx = text.indexOf(nm);
          if (idx >= 0) hits.push({ kind: 'NAME', start: idx, end: idx + nm.length, confidence: 0.95 });
        }
        return hits;
      },
    };

    let capturedPrompt = '';
    let aliasedQueryOutput = '';
    const scanRes = await runAgentScan(
      { ws, tools: [], pluginTools: [], budget: { maxTurnsPerAgent: 2 } },
      {
        modelId: 'opencode-go/deepseek-v4.1-flash',
        endpoint: 'http://127.0.0.1:3425/v1',
        nerBackend: mockNer,
        agentRunner: async (opts) => {
          capturedPrompt = opts.userPrompt;
          const qTool = opts.tools.find((t) => t.name === 'query_sql')!;
          // Querying an unflagged column via expression alias forces freeText NER on unknown output column
          const res = await qTool.execute('q1', {
            sql: "SELECT record_id, 备注 || '' AS aliased_note, 订单号, 经度 FROM dataset",
          });
          aliasedQueryOutput = (res.content[0] as { text: string }).text;
          await assert.rejects(
            () => qTool.execute('q-hex', { sql: 'SELECT record_id, HEX(备注) FROM dataset' }),
            /encoding\/formatting SQL functions/,
          );
          return {
            finalText: 'done',
            turnsUsed: 1,
            metrics: {
              model: 'opencode-go/deepseek-v4.1-flash',
              llmCalls: 1,
              inputTokens: 100,
              outputTokens: 10,
              costUsd: 0,
              toolCalls: 1,
              wallTimeMs: 5,
            },
          };
        },
      },
    );
    assert.equal(scanRes.outboundAudit.allowed, true);
    for (const secret of ['周明', '林知远', '韩墨轩', '陈景行', '0571-87654321', '6222021009998811', '１８６１１０４']) {
      assert.equal(capturedPrompt.includes(secret), false, `prompt leaked ${secret}`);
    }
    assert.equal(capturedPrompt.includes('13800138001'), true);
    assert.equal(capturedPrompt.includes('120.13800138001'), true);
    assert.equal(aliasedQueryOutput.includes('韩墨轩'), false);
    assert.equal(aliasedQueryOutput.includes('13800138001'), true);
  } finally {
    await ws.close();
  }
});

test('pre-masked open-data person columns route to review while company names stay safe', async () => {
  const dir = await temp();
  const csvPath = join(dir, 'pre_masked_patent.csv');
  await writeFile(
    csvPath,
    [
      'id,公司名称,发明人,申请人,混合证件列,扩展信息',
      '1,浙江**********,陈**,杭州********,330106********1234,普通研发专利归档说明',
      '2,杭州************,王**,浙江**********,330106********5678,联系人** 13800138000 回访',
      '3,杭州****************,李**,宁波**********,330106199205122214,产品研发阶段完成',
    ].join('\n') + '\n',
    'utf8',
  );
  const ws = await createWorkspace({ sourcePath: csvPath, cacheDir: join(dir, 'cache') });
  try {
    const sens = detectSensitiveColumns(ws.profile);
    assert.equal(sens.has('公司名称'), false, 'Pre-masked 公司名称 without unmasked PII must not be falsely flagged');
    assert.equal(sens.has('发明人'), true, '发明人 is NAME PII and stays fail-closed until human review');
    assert.equal(sens.has('申请人'), true, 'columnKind(申请人=NAME) remains Fail-Closed excluded');
    assert.equal(sens.has('混合证件列'), true, 'Column mixing pre-masked IDs with real Mod-11 ID card must stay blocked');

    const autoFree = detectAutoFreeTextColumns(ws.profile);
    assert.equal(autoFree.has('公司名称'), false, 'Long pre-masked 杭州**************** must not trigger free_text_ner');
    assert.equal(autoFree.has('扩展信息'), true, 'Real free-text column with contact cue must remain protected');
  } finally {
    await ws.close();
  }
});
