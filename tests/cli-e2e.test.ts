import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Value } from 'typebox/value';
import { CaseSchema, caseVersion, type Case } from '../src/contracts/case.js';
import { GateReadOnlyEngine } from '../src/mcp/read-only-server.js';
import { isDeterministicProbeFinding, runAgentScan } from '../src/inspect/agent-scan.js';
import { writeReportArtifacts } from '../src/reporter.js';
import { RuleStore } from '../src/rules/store.js';
import { startStudioServer } from '../src/surfaces/studio/index.js';
import { verifyExportFile, verifyGateSafe } from '../src/verify/index.js';
import { createWorkspace } from '../src/workspace.js';
import type { DiagnosticReport } from '../src/types.js';

function cli(...args: string[]) {
  const result = spawnSync(process.execPath, ['--no-warnings', '--import', 'tsx/esm', 'src/cli.ts', ...args], {cwd: process.cwd(), encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

test('CLI gate, Studio rule flywheel and independent verification share one pipeline', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-cli-e2e-'));
  const source = path.join(dir, 'input.csv'), scan = path.join(dir, 'scan'), out = path.join(dir, 'gate');
  fs.writeFileSync(source, 'id,指标,指标值,备注,订单编号,Unnamed_0,附注\n1,人数,100,暂无信息,13800138000,无,电话13800138099\n1,人数,100,暂无信息,13800138000,无,电话13800138099\n2,增长率,20,暂无信息,13800138001,有效,普通\n3,人数,150,暂无信息,13800138002,有效,普通\n4,增长率,30,暂无信息,13800138003,有效,普通\n');
  let ws: Awaited<ReturnType<typeof createWorkspace>> | undefined;
  let studio: Awaited<ReturnType<typeof startStudioServer>> | undefined;
  let gate: Awaited<ReturnType<typeof GateReadOnlyEngine.open>> | undefined;
  try {
    cli('diagnose', source, '--mode', 'offline', '--out', scan);
    const diagnosis = JSON.parse(fs.readFileSync(path.join(scan, 'report.json'), 'utf8')) as DiagnosticReport;
    for (const id of ['nonai-all-sentinel-empty-col', 'nonai-exact-dup-rows', 'nonai-metric-mix-指标值']) assert.ok(diagnosis.findings.some((f) => f.id === id), id);
    cli('gate', source, '--sensitive-cols', 'id', '--out', out);
    const cases = JSON.parse(fs.readFileSync(path.join(out, 'cases_manifest.json'), 'utf8'));
    assert.ok(Array.isArray(cases) && cases.every((c) => Value.Check(CaseSchema, c)));
    assert.ok(fs.existsSync(path.join(out, 'clinic.semantic.yaml')));
    const receipt = JSON.parse(fs.readFileSync(path.join(out, 'gate_receipt.json'), 'utf8'));
    assert.ok(receipt.excluded_sensitive_columns.includes('附注'));
    assert.ok(!receipt.excluded_sensitive_columns.includes('订单编号'));
    assert.deepEqual(receipt.row_conservation, {raw: 5, clean: 4, quarantined: 0, deduplicated: 1, balanced: true});
    const roundtrip = path.join(dir, 'roundtrip');
    const compiledCases = cases.map((c: any) => c.status === 'AUTO_APPROVED' ? {...c, status: 'COMPILED'} : c);
    const compiledManifest = path.join(dir, 'compiled-cases.json');
    fs.writeFileSync(compiledManifest, JSON.stringify(compiledCases));
    cli('gate', source, '--no-auto-approve', '--decisions', compiledManifest, '--out', roundtrip);
    assert.equal(JSON.parse(fs.readFileSync(path.join(roundtrip, 'gate_receipt.json'), 'utf8')).row_conservation.deduplicated, 1);
    assert.ok((await verifyGateSafe({duckdbPath: path.join(out, 'verified_gate.duckdb'), receiptPath: path.join(out, 'gate_receipt.json')})).ok);
    ws = await createWorkspace({sourcePath: source});
    const report = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8')) as DiagnosticReport;
    studio = await startStudioServer({manifestPath: path.join(out, 'cases_manifest.json'), rulesDirOrPath: out, sourcePath: source, outDir: out, ws, findings: report.findings, includeCanary: true, extraSensitiveColumns: ['id']});
    const headers = {'X-Studio-Token': studio.sessionToken, 'Content-Type': 'application/json'};
    const post = async (route: string, body: object = {}) => {
      const res = await fetch(studio!.url + route, {method: 'POST', headers, body: JSON.stringify(body)});
      const json = await res.json() as any;
      assert.equal(res.status, 200, JSON.stringify(json));
      return json;
    };
    const pending = studio.caseStore.read().find((c) => c.findingId === 'nonai-unnamed-cols');
    assert.ok(pending);
    const distilled = await post('/api/rules/distill', {caseId: pending.caseId, reason: "列 Unnamed_0 中的 '无' 是有效业务含义，不是缺失值，保留", rejectFirst: true, sourceSha256: pending.sourceSha256, caseVersion: caseVersion(pending), autoBacktest: true});
    assert.equal(distilled.data.rule.type, 'sentinel_override');
    assert.equal(distilled.data.rule.stage, 'backtested');
    await post(`/api/rules/${encodeURIComponent(distilled.data.ruleId)}/commit`, {caseId: pending.caseId, sourceSha256: pending.sourceSha256, caseVersion: distilled.data.caseVersion, stage: 'canary'});
    const decided = path.join(dir, 'decided');
    cli('gate', source, '--decisions', path.join(out, 'cases_manifest.json'), '--out', decided);
    assert.ok(new RuleStore(decided).readRegressions().length > 0);
    const compiled = await post('/api/compile', {allowPending: true});
    assert.equal(compiled.conservation.deduplicated, 1);
    assert.ok(JSON.parse(fs.readFileSync(path.join(out, 'gate_receipt.json'), 'utf8')).excluded_sensitive_columns.includes('id'));
    assert.ok((await verifyGateSafe({duckdbPath: path.join(out, 'verified_gate.duckdb'), receiptPath: path.join(out, 'gate_receipt.json')})).ok);
    const replay = await fetch(studio.url + '/api/export-replay', {headers});
    assert.equal(replay.status, 200);
    const replayPath = path.join(dir, 'replay.html');
    fs.writeFileSync(replayPath, await replay.text());
    assert.equal(verifyExportFile(replayPath).ok, true);
    const second = path.join(dir, 'second');
    const secondSource = path.join(dir, 'shard-two.csv');
    fs.writeFileSync(secondSource, fs.readFileSync(source, 'utf8').replace('3,人数,150', '33,人数,150'));
    cli('gate', secondSource, '--rules', out, '--include-canary', '--out', second);
    const secondReport = JSON.parse(fs.readFileSync(path.join(second, 'report.json'), 'utf8')) as DiagnosticReport;
    assert.ok(!secondReport.findings.some((f) => f.id === 'nonai-sentinel-Unnamed_0'));
    gate = await GateReadOnlyEngine.open({duckdbPath: path.join(second, 'verified_gate.duckdb'), meteringPath: path.join(dir, 'meter.sqlite')});
    await assert.rejects(() => gate!.queryVerifiedSql('SELECT SUM(CAST("指标值" AS DOUBLE)) FROM clean_verified_view'), /metric_mix_guard/);
    await assert.rejects(() => gate!.queryVerifiedSql('SELECT "指标", SUM(CAST("指标值" AS DOUBLE)) FROM clean_verified_view GROUP BY "指标"'), /metric_mix_guard/);
    const avgGrouped = await gate.queryVerifiedSql('SELECT "指标", AVG(CAST("指标值" AS DOUBLE)) FROM clean_verified_view GROUP BY "指标"');
    assert.equal(avgGrouped.rows.length, 2);
    const filteredSum = await gate.queryVerifiedSql('SELECT SUM(CAST("指标值" AS DOUBLE)) FROM clean_verified_view WHERE "指标" = \'人数\'');
    assert.equal(filteredSum.rows.length, 1);
    assert.ok((await verifyGateSafe({duckdbPath: path.join(second, 'verified_gate.duckdb'), receiptPath: path.join(second, 'gate_receipt.json')})).ok);
    const head = fs.readFileSync(path.join(out, 'gate_receipt.json'), 'utf8');
    fs.appendFileSync(source, '5,人数,1,暂无信息,13800138004,有效,普通\n');
    const drift = await fetch(studio.url + '/api/compile', {method: 'POST', headers, body: '{}'});
    assert.equal(drift.status, 409);
    assert.equal((await drift.json() as any).error.code, 'SOURCE_HASH_DRIFT');
    assert.equal(fs.readFileSync(path.join(out, 'gate_receipt.json'), 'utf8'), head);
  } finally {
    gate?.close();
    await studio?.close();
    await ws?.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('semantic guards accept quoted column names and remove stale generated metrics', async () => {
  const {loadSemanticConfig, resolveQuery} = await import('../src/query-gate/semantic.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-semantic-review-'));
  const mixed = path.join(dir, 'mixed.csv'), clean = path.join(dir, 'clean.csv'), out = path.join(dir, 'gate');
  try {
    fs.writeFileSync(mixed, 'id,指标,指标值(万元)\n1,人数,100\n2,增长率,20\n');
    fs.writeFileSync(clean, 'id,指标,指标值(万元)\n1,人数,100\n2,人数,200\n');
    cli('gate', mixed, '--out', out);
    const semanticFile = path.join(out, 'clinic.semantic.yaml');
    const generated = loadSemanticConfig(semanticFile);
    assert.ok(Object.values(generated.metrics).some((m) => m.column === '指标值(万元)'));
    const custom = {column: '值"额', dimensions: ['指标(类型)'], filters: {'指标(类型)': '人数'}};
    fs.writeFileSync(semanticFile, JSON.stringify({metrics: {...generated.metrics, custom}, templates: {approved: {sql: 'SELECT 1', parameters: []}}}));
    const config = loadSemanticConfig(semanticFile);
    assert.equal(resolveQuery({metric: 'custom', filters: {}}, config).sql, 'SELECT SUM("值""额") AS value FROM clean_verified_view WHERE "指标(类型)" = $d0');
    cli('gate', clean, '--out', out);
    const refreshed = loadSemanticConfig(semanticFile);
    assert.deepEqual(Object.keys(refreshed.metrics), ['custom']);
    assert.deepEqual(refreshed.metrics.custom.filters, {'指标(类型)': '人数'});
    assert.ok(refreshed.templates.approved);
    fs.writeFileSync(semanticFile, JSON.stringify({metrics: {}, templates: {}}));
    cli('gate', clean, '--out', out);
    assert.equal(fs.existsSync(semanticFile), false);
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test('Studio decisions serialize with compile, canary privacy stays closed and reconciliation keeps new findings', async () => {
  const {createRuleDraft} = await import('../src/rules/schema.js');
  const {writeManifest} = await import('../src/cases/store.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-cli-review-'));
  const source = path.join(dir, 'input.csv'), out = path.join(dir, 'gate'), rulesDir = path.join(dir, 'rules');
  fs.writeFileSync(source, 'id,指标,指标值(万元),备注,联系电话\n1,人数,100,未知,13800138000\n1,人数,100,未知,13800138000\n2,增长率,10,有效,13800138001\n2,增长率,10,有效,13800138001\n3,人数,250,有效,13800138002\n4,增长率,20,有效,13800138003\n');
  const store = new RuleStore(rulesDir);
  const promote = (rule: ReturnType<typeof createRuleDraft>) => {
    store.addDraft(rule);
    store.transitionStage(rule.id, 'backtested', {backtestSummary: {passed: 1, failed: 0, contradictions: 0}});
    store.transitionStage(rule.id, 'canary');
  };
  promote(createRuleDraft({id: 'hold-dup', type: 'conflict_routing_policy', findingPattern: 'nonai-exact-dup-rows', route: 'hold_for_human', rationale: '人工复核重复行'}));
  let ws: Awaited<ReturnType<typeof createWorkspace>> | undefined;
  let studio: Awaited<ReturnType<typeof startStudioServer>> | undefined;
  let gate: Awaited<ReturnType<typeof GateReadOnlyEngine.open>> | undefined;
  try {
    cli('gate', source, '--rules', rulesDir, '--include-canary', '--no-auto-approve', '--out', out);
    const report = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8')) as DiagnosticReport;
    ws = await createWorkspace({sourcePath: source});
    studio = await startStudioServer({manifestPath: path.join(out, 'cases_manifest.json'), rulesDirOrPath: rulesDir, sourcePath: source, outDir: out, ws, findings: report.findings, includeCanary: true});
    const headers = {'X-Studio-Token': studio.sessionToken, 'Content-Type': 'application/json'};
    const post = async (route: string, body: object) => {
      const response = await fetch(studio!.url + route, {method: 'POST', headers, body: JSON.stringify(body)});
      return {response, json: await response.json() as any};
    };
    const initial = studio.caseStore.read();
    const duplicate = initial.find((c) => c.findingId === 'nonai-exact-dup-rows');
    const metric = initial.find((c) => c.findingId === 'nonai-metric-mix-指标值(万元)');
    const sentinel = initial.find((c) => c.findingId === 'nonai-sentinel-备注');
    assert.ok(duplicate && metric && sentinel);
    assert.equal(duplicate.status, 'AWAITING_HUMAN');
    const decide = (c: typeof duplicate, to: string) => post(`/api/cases/${encodeURIComponent(c.caseId)}/decide`, {to, sourceSha256: c.sourceSha256, caseVersion: caseVersion(c)});
    const impossible = await decide(metric, 'QUARANTINED');
    assert.equal(impossible.response.status, 400);
    assert.equal(studio.caseStore.read().find((c) => c.caseId === metric.caseId)?.status, 'AWAITING_HUMAN');
    assert.equal((await decide(metric, 'APPROVED')).response.status, 200);
    assert.equal((await decide(duplicate, 'APPROVED')).response.status, 200);
    assert.equal((await decide(sentinel, 'QUARANTINED')).response.status, 200);
    const approvedDuplicate = studio.caseStore.read().find((c) => c.caseId === duplicate.caseId)!;
    studio.caseStore.transition(duplicate.caseId, 'COMPILED', {actualSourceSha256: duplicate.sourceSha256, expectedSourceSha256: duplicate.sourceSha256, expectedCaseVersion: caseVersion(approvedDuplicate)});
    promote(createRuleDraft({id: 'allow-phone', type: 'column_privacy_policy', column: '联系电话', decision: 'allow_expose', rationale: '灰度权限不得放行'}));
    promote(createRuleDraft({id: 'hide-id', type: 'column_privacy_policy', column: 'id', decision: 'force_exclude', rationale: '测试新增排除列'}));
    promote(createRuleDraft({id: 'numeric', type: 'numeric_guard', column: '指标值(万元)', max: 200, action: 'hold_for_human', rationale: '数值范围检查'}));
    const {runAgentScan} = await import('../src/inspect/agent-scan.js');
    await runAgentScan({ws, tools: [], pluginTools: [], budget: {maxTurnsPerAgent: 1}}, {
      modelId: 'deepseek-chat', endpoint: 'https://api.deepseek.com/v1', rules: store.getActiveRules({includeCanary: true}), includeCanary: true,
      agentRunner: async (opts) => {
        assert.ok(!opts.userPrompt.includes('13800138000'));
        const query = opts.tools.find((tool) => tool.name === 'query_sql')!;
        await assert.rejects(() => query.execute('canary-privacy', {sql: 'SELECT "联系电话" FROM dataset'}), /Redaction guard/);
        return {finalText: 'done', turnsUsed: 1, metrics: {model: opts.modelId, llmCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, toolCalls: 0, wallTimeMs: 0}};
      },
    });
    const current = studio.caseStore.read();
    writeManifest(path.join(out, 'cases_manifest.json'), [...current, {caseId: 'archived-suppressed', findingId: 'suppressed-finding', status: 'ARCHIVED', sourceSha256: ws.profile.sourceHash, updatedAt: new Date().toISOString()}]);
    const priorDecisions = path.join(dir, 'prior-decisions.json');
    fs.copyFileSync(path.join(out, 'cases_manifest.json'), priorDecisions);
    const compiled = await post('/api/compile', {allowPending: true});
    assert.equal(compiled.response.status, 200, JSON.stringify(compiled.json));
    assert.deepEqual(compiled.json.conservation, {raw: 6, clean: 3, quarantined: 2, deduplicated: 1});
    assert.ok(studio.engine.auditEntries.some((entry) => entry.command === 'compile' && entry.ok));
    const concurrent = await Promise.all([post('/api/compile', {allowPending: true}), post('/api/compile', {allowPending: true})]);
    assert.deepEqual(concurrent.map((r) => r.response.status), [200, 200]);
    assert.equal(Math.abs(concurrent[0].json.audit.seq - concurrent[1].json.audit.seq), 1);
    const stateResponse = await fetch(studio.url + '/api/state', {headers});
    const state = await stateResponse.json() as any;
    assert.ok(state.excludedColumns.includes('id') && state.excludedColumns.includes('联系电话'));
    assert.equal(typeof state.healthIndex.score, 'number');
    assert.ok(state.cases.some((c: any) => c.findingId === 'rule-numeric-guard-numeric'));
    const replayResponse = await fetch(studio.url + '/api/export-replay?format=json', {headers});
    const replay = await replayResponse.json() as any;
    assert.ok(replay.auditChain.entries.some((entry: any) => entry.command === 'compile' && entry.ok));
    const second = path.join(dir, 'decisions');
    cli('gate', source, '--rules', rulesDir, '--include-canary', '--decisions', priorDecisions, '--out', second);
    const receipt = JSON.parse(fs.readFileSync(path.join(second, 'gate_receipt.json'), 'utf8'));
    assert.ok(receipt.excluded_sensitive_columns.includes('联系电话'));
    const secondCases = JSON.parse(fs.readFileSync(path.join(second, 'cases_manifest.json'), 'utf8')) as Array<{findingId: string}>;
    assert.ok(secondCases.some((c) => c.findingId === 'rule-numeric-guard-numeric'));
    gate = await GateReadOnlyEngine.open({duckdbPath: path.join(second, 'verified_gate.duckdb'), meteringPath: path.join(dir, 'meter.sqlite')});
    await assert.rejects(() => gate!.queryVerifiedSql('SELECT SUM(CAST("指标值(万元)" AS DOUBLE)) FROM clean_verified_view'), /metric_mix_guard/);
    await assert.rejects(() => gate!.queryVerifiedSql('SELECT "指标", SUM(CAST("指标值(万元)" AS DOUBLE)) FROM clean_verified_view GROUP BY "指标"'), /metric_mix_guard/);
    const grouped = await gate.queryVerifiedSql('SELECT "指标", AVG(CAST("指标值(万元)" AS DOUBLE)) FROM clean_verified_view GROUP BY "指标"');
    assert.ok(grouped.rows.length > 0);
    const filtered = await gate.queryVerifiedSql('SELECT SUM(CAST("指标值(万元)" AS DOUBLE)) FROM clean_verified_view WHERE "指标" = \'人数\'');
    assert.equal(filtered.rows.length, 1);
    assert.ok((await verifyGateSafe({duckdbPath: path.join(second, 'verified_gate.duckdb'), receiptPath: path.join(second, 'gate_receipt.json')})).ok);
    store.transitionStage('allow-phone', 'enforced', {actor: 'human-operator', confirmed: true});
    const enforced = path.join(dir, 'enforced');
    cli('gate', source, '--rules', rulesDir, '--include-canary', '--out', enforced);
    assert.ok(!JSON.parse(fs.readFileSync(path.join(enforced, 'gate_receipt.json'), 'utf8')).excluded_sensitive_columns.includes('联系电话'));
  } finally {
    gate?.close();
    await studio?.close();
    await ws?.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('single-agent findings survive gate --report and Studio recompile with mandatory human review', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-single-gate-e2e-'));
  const source = path.join(dir, 'tech.csv');
  const scanDir = path.join(dir, 'scan');
  const gateDir = path.join(dir, 'gate');
  fs.writeFileSync(
    source,
    [
      'id,专利数,有效发明专利数,有效发明专利占比,备注',
      '1,10,5,50,常规',
      '2,20,0,15,暂无信息',
      '3,15,0,25,常规',
      '4,8,4,50,常规',
      '5,12,6,50,常规',
    ].join('\n') + '\n',
    'utf8',
  );

  let ws: Awaited<ReturnType<typeof createWorkspace>> | undefined;
  let studioWs: Awaited<ReturnType<typeof createWorkspace>> | undefined;
  let studio: Awaited<ReturnType<typeof startStudioServer>> | undefined;
  let gate: Awaited<ReturnType<typeof GateReadOnlyEngine.open>> | undefined;

  try {
    ws = await createWorkspace({ sourcePath: source, cacheDir: path.join(dir, 'cache-scan') });
    const scanResult = await runAgentScan(
      { ws, tools: [], pluginTools: [], budget: { maxTurnsPerAgent: 2 } },
      {
        modelId: 'deepseek-chat',
        endpoint: 'https://api.deepseek.com/v1',
        outboundPayloadPath: path.join(scanDir, 'outbound_payload.json'),
        agentRunner: async (opts) => {
          const submit = opts.tools.find((t) => t.name === 'submit_finding')!;
          await submit.execute('tc-ratio', {
            id: 'agent-zero-num-nonzero-ratio',
            kind: 'constraint_ref',
            tier: 'deterministic' as unknown as 'hypothesis',
            severity: 'high',
            columns: ['有效发明专利数', '有效发明专利占比'],
            title: '有效发明专利数为0但占比为正',
            sql: 'SELECT id FROM dataset WHERE CAST("有效发明专利数" AS REAL) = 0 AND CAST("有效发明专利占比" AS REAL) > 0',
            rootCause: '分子为0但占比字段大于0',
            suggestion: '人工核实并隔离异常行',
          });
          await submit.execute('tc-spoof', {
            id: 'nonai-empty-or-unnamed-cols',
            kind: 'schema_slice',
            tier: 'hypothesis',
            severity: 'medium',
            columns: ['专利数'],
            title: '伪造空列探针ID',
            sql: "SELECT id FROM dataset WHERE id = '4'",
            rootCause: '测试伪造探针ID不得自动删列',
            suggestion: '交人工复核',
          });
          return {
            finalText: 'done',
            turnsUsed: 1,
            metrics: {
              model: opts.modelId,
              llmCalls: 1,
              inputTokens: 80,
              outputTokens: 30,
              costUsd: 0,
              toolCalls: 2,
              wallTimeMs: 12,
            },
          };
        },
      },
    );

    const caseA = scanResult.findings.find((f) => f.id === 'agent-zero-num-nonzero-ratio');
    const caseB = scanResult.findings.find((f) => f.id === 'nonai-empty-or-unnamed-cols');
    assert.ok(caseA && caseB);
    assert.equal(caseA.tier, 'hypothesis');
    assert.equal(caseA.affectedCount, 2);
    assert.ok(caseA.sourceRoles?.some((r) => r.startsWith('single:')));
    assert.equal(isDeterministicProbeFinding(caseA), false);
    assert.equal(isDeterministicProbeFinding(caseB), false);

    // Also include a legacy-format agent finding (`tier: "deterministic"` + `single:*`) to verify backward compatibility.
    const legacyAgentFinding = await ws.verifyDraft({
      id: 'agent-legacy-self-labeled',
      kind: 'entity_topology',
      tier: 'deterministic',
      severity: 'low',
      columns: ['备注'],
      title: '旧版自标 deterministic 的单 Agent 发现',
      selector: { type: 'sql', query: "SELECT id FROM dataset WHERE id = '5'" },
      rootCause: '模拟历史 report.json',
      suggestion: '人工核对',
    });
    legacyAgentFinding.sourceRoles = ['single:legacy-model'];

    const { report, jsonPath } = await writeReportArtifacts(scanDir, {
      ws,
      strategyId: 'single:deepseek-chat',
      metrics: scanResult.metrics,
      findings: [...scanResult.findings, legacyAgentFinding],
    });
    report.privacyMode = 'redacted';
    report.outboundPayloadHash = scanResult.outboundAudit.payloadSha256;
    fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8');
    await ws.close();
    ws = undefined;

    cli('gate', source, '--mode', 'redacted', '--report', jsonPath, '--out', gateDir);

    const manifest = JSON.parse(fs.readFileSync(path.join(gateDir, 'cases_manifest.json'), 'utf8')) as Case[];
    for (const id of ['agent-zero-num-nonzero-ratio', 'nonai-empty-or-unnamed-cols', 'agent-legacy-self-labeled']) {
      const c = manifest.find((item) => item.findingId === id);
      assert.ok(c, `missing agent case ${id}`);
      assert.equal(c.status, 'AWAITING_HUMAN', `agent case ${id} must require human review`);
    }
    const spoofCase = manifest.find((item) => item.findingId === 'nonai-empty-or-unnamed-cols')!;
    const spoofOps = ((spoofCase.uiHints?.options ?? []) as Array<{ ops?: Array<{ op?: string }> }>).flatMap(
      (opt) => (opt.ops ?? []).map((op) => op.op),
    );
    assert.equal(spoofOps.includes('DropRedundantColumns'), false);

    const initialReceipt = JSON.parse(fs.readFileSync(path.join(gateDir, 'gate_receipt.json'), 'utf8'));
    assert.deepEqual(initialReceipt.row_conservation, {
      raw: 5,
      clean: 5,
      quarantined: 0,
      deduplicated: 0,
      balanced: true,
    });
    assert.equal(initialReceipt.dropped_redundant_columns.includes('专利数'), false);
    assert.equal(initialReceipt.outbound_payload_sha256, scanResult.outboundAudit.payloadSha256);

    const gateReport = JSON.parse(fs.readFileSync(path.join(gateDir, 'report.json'), 'utf8')) as DiagnosticReport;
    studioWs = await createWorkspace({ sourcePath: source, cacheDir: path.join(dir, 'cache-studio') });
    studio = await startStudioServer({
      manifestPath: path.join(gateDir, 'cases_manifest.json'),
      rulesDirOrPath: gateDir,
      sourcePath: source,
      outDir: gateDir,
      ws: studioWs,
      findings: gateReport.findings,
      privacyMode: 'redacted',
      outboundPayloadHash: gateReport.outboundPayloadHash,
    });

    const headers = { 'X-Studio-Token': studio.sessionToken, 'Content-Type': 'application/json' };
    const ratioCase = studio.caseStore.read().find((c) => c.findingId === 'agent-zero-num-nonzero-ratio')!;
    const decideRes = await fetch(
      `${studio.url}/api/cases/${encodeURIComponent(ratioCase.caseId)}/decide`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          to: 'QUARANTINED',
          sourceSha256: ratioCase.sourceSha256,
          caseVersion: caseVersion(ratioCase),
        }),
      },
    );
    assert.equal(decideRes.status, 200, await decideRes.text());

    const compileRes = await fetch(`${studio.url}/api/compile`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ allowPending: true }),
    });
    const compiledJson = (await compileRes.json()) as {
      conservation: { raw: number; clean: number; quarantined: number; deduplicated: number };
    };
    assert.equal(compileRes.status, 200, JSON.stringify(compiledJson));
    assert.deepEqual(compiledJson.conservation, {
      raw: 5,
      clean: 3,
      quarantined: 2,
      deduplicated: 0,
    });

    const afterCases = studio.caseStore.read();
    for (const id of ['agent-zero-num-nonzero-ratio', 'nonai-empty-or-unnamed-cols', 'agent-legacy-self-labeled']) {
      assert.ok(afterCases.some((c) => c.findingId === id), `Studio recompile dropped ${id}`);
    }

    const receiptAfter = JSON.parse(fs.readFileSync(path.join(gateDir, 'gate_receipt.json'), 'utf8'));
    assert.equal(receiptAfter.outbound_payload_sha256, scanResult.outboundAudit.payloadSha256);
    assert.equal(
      (
        await verifyGateSafe({
          duckdbPath: path.join(gateDir, 'verified_gate.duckdb'),
          receiptPath: path.join(gateDir, 'gate_receipt.json'),
        })
      ).ok,
      true,
    );

    gate = await GateReadOnlyEngine.open({
      duckdbPath: path.join(gateDir, 'verified_gate.duckdb'),
      meteringPath: path.join(dir, 'meter.sqlite'),
    });
    const cleanRows = await gate.queryVerifiedSql('SELECT id FROM clean_verified_view ORDER BY CAST(id AS INT) ASC');
    assert.deepEqual(
      cleanRows.rows.map((r) => String(r.id)),
      ['1', '4', '5'],
    );
  } finally {
    gate?.close();
    await studio?.close();
    await studioWs?.close();
    await ws?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI security & handoff: blocks plugin path traversal, writes run audit/trialDiffs/dimensions, rejects bad flags cleanly, and runs deliver subcommand', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-cli-w1b-'));
  const source = path.join(dir, 'sample.csv');
  const out = path.join(dir, 'gate-out');
  const deliveryOut = path.join(dir, 'delivery');
  fs.writeFileSync(
    source,
    [
      'id,名称,泊位数,联系电话,备注',
      '1,东湖停车场,120.0,13800138000,正常',
      '1,东湖停车场,120.0,13800138000,正常',
      '2,西湖停车场,80,13900139000,暂无',
      '3,南湖停车场,60,13700137000,暂无',
    ].join('\n') + '\n',
    'utf8',
  );

  try {
    // 1. Plugin path traversal RCE blocked
    const evilPlugin = spawnSync(
      process.execPath,
      ['--no-warnings', '--import', 'tsx/esm', 'src/cli.ts', 'diagnose', source, '--plugin', '../package', '--out', path.join(dir, 'bad-plug')],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    assert.notEqual(evilPlugin.status, 0);
    assert.match(evilPlugin.stderr + evilPlugin.stdout, /Invalid plugin name/);

    // 2. CLI unknown flag fails cleanly without writing bogus "invalid" audit entry in fresh cwd
    const isolatedCwd = path.join(dir, 'isolated-cwd');
    fs.mkdirSync(isolatedCwd, { recursive: true });
    const cliEntry = path.resolve('src/cli.ts');
    const badFlag = spawnSync(
      process.execPath,
      ['--no-warnings', '--import', 'tsx/esm', cliEntry, 'gate', source, '--unknown-bogus-flag'],
      { cwd: isolatedCwd, encoding: 'utf8' },
    );
    assert.notEqual(badFlag.status, 0);
    assert.equal(fs.existsSync(path.join(isolatedCwd, 'runs', 'engine_audit.jsonl')), false);

    // 3. gate writes <outDir>/engine_audit.jsonl (with ok=true, command='compile', no errorCode),
    //    redacted trialDiffs in cases_manifest.json, and 4 dimensions + sheet/dedup metadata in gate_summary.json
    cli('gate', source, '--out', out);
    const runAuditPath = path.join(out, 'engine_audit.jsonl');
    assert.ok(fs.existsSync(runAuditPath), 'gate must mirror engine_audit.jsonl into outDir');
    const runAuditLines = fs
      .readFileSync(runAuditPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { ok?: boolean; command?: string; errorCode?: string });
    assert.ok(runAuditLines.length >= 1);
    const compileAudit = runAuditLines[runAuditLines.length - 1];
    assert.equal(compileAudit.ok, true);
    assert.equal(compileAudit.command, 'compile');
    assert.equal(compileAudit.errorCode, undefined);
    const summary = JSON.parse(fs.readFileSync(path.join(out, 'gate_summary.json'), 'utf8')) as {
      dimensions: Array<{ label: string; score: number }>;
      healthIndex: { dimensions: Array<{ label: string; score: number }> };
      sheetName: string | null;
      availableSheets: string[];
      datasetKey: string;
      meta: { deduplicated_rows: number };
    };
    assert.equal(summary.dimensions.length, 4);
    assert.equal(summary.healthIndex.dimensions.length, 4);
    assert.equal(summary.sheetName, null);
    assert.deepEqual(summary.availableSheets, []);
    assert.equal(typeof summary.datasetKey, 'string');
    assert.equal(summary.meta.deduplicated_rows, 1);

    const manifest = JSON.parse(fs.readFileSync(path.join(out, 'cases_manifest.json'), 'utf8')) as Case[];
    const sentinelCase = manifest.find((c) => c.findingId === 'nonai-sentinel-备注');
    assert.ok(sentinelCase);
    assert.ok(Array.isArray(sentinelCase.uiHints?.trialDiffs) && sentinelCase.uiHints.trialDiffs.length > 0);
    assert.ok(!JSON.stringify(manifest).includes('13800138000'));

    // 4. deliver CLI subcommand generates both .xlsx and UTF-8 BOM .csv, and refuses clobbering explicit existing file without --force
    const deliverStdout = cli('deliver', '--run', out, '--format', 'both', '--out', deliveryOut);
    const deliverJson = JSON.parse(deliverStdout) as { ok: boolean; xlsxPath: string; csvPath: string };
    assert.equal(deliverJson.ok, true);
    assert.ok(fs.existsSync(deliverJson.xlsxPath));
    assert.ok(fs.existsSync(deliverJson.csvPath));

    const explicitExisting = path.join(dir, 'existing-export.xlsx');
    fs.writeFileSync(explicitExisting, 'sentinel-content', 'utf8');
    const noForce = spawnSync(
      process.execPath,
      ['--no-warnings', '--import', 'tsx/esm', 'src/cli.ts', 'deliver', '--run', out, '--format', 'xlsx', '--out', explicitExisting],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    assert.notEqual(noForce.status, 0);
    assert.match(noForce.stderr + noForce.stdout, /Refusing to overwrite existing file/);
    assert.equal(fs.readFileSync(explicitExisting, 'utf8'), 'sentinel-content');
    cli('deliver', '--run', out, '--format', 'xlsx', '--out', explicitExisting, '--force');
    assert.notEqual(fs.readFileSync(explicitExisting, 'utf8'), 'sentinel-content');

    // 4b. --no-auto-approve succeeds by default with pendingCaseCount/hasPendingReviews in gate_summary.json,
    //     while --fail-on-pending fails closed cleanly
    const pendingOut = path.join(dir, 'gate-pending');
    cli('gate', source, '--no-auto-approve', '--out', pendingOut);
    const pendingSummary = JSON.parse(fs.readFileSync(path.join(pendingOut, 'gate_summary.json'), 'utf8')) as {
      pendingCaseCount: number;
      pendingCaseIds: string[];
      hasPendingReviews: boolean;
    };
    assert.ok(pendingSummary.pendingCaseCount > 0);
    assert.equal(pendingSummary.hasPendingReviews, true);
    assert.equal(pendingSummary.pendingCaseIds.length, pendingSummary.pendingCaseCount);

    const failOnPending = spawnSync(
      process.execPath,
      ['--no-warnings', '--import', 'tsx/esm', 'src/cli.ts', 'gate', source, '--no-auto-approve', '--fail-on-pending', '--out', path.join(dir, 'gate-strict')],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    assert.notEqual(failOnPending.status, 0);
    assert.match(failOnPending.stderr + failOnPending.stdout, /ILLEGAL_TRANSITION/);
    assert.match(failOnPending.stderr + failOnPending.stdout, /PENDING_REVIEWS/);

    // 4c. Studio Case[] passed to --decisions enforces assertCompileReadiness (rejects STALE/REJECTED)
    const staleManifest = JSON.parse(fs.readFileSync(path.join(out, 'cases_manifest.json'), 'utf8')) as Case[];
    assert.ok(staleManifest.length > 0);
    const stalePath = path.join(dir, 'stale-manifest.json');
    fs.writeFileSync(
      stalePath,
      JSON.stringify(staleManifest.map((c, idx) => (idx === 0 ? { ...c, status: 'STALE' } : c))),
      'utf8',
    );
    const staleRun = spawnSync(
      process.execPath,
      ['--no-warnings', '--import', 'tsx/esm', 'src/cli.ts', 'gate', source, '--decisions', stalePath, '--out', path.join(dir, 'gate-stale')],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    assert.notEqual(staleRun.status, 0);
    assert.match(staleRun.stderr + staleRun.stdout, /ILLEGAL_TRANSITION|not ready for compilation/);

    // 5. Multi-sheet XLSX cross-sheet guard: Sheet A --report / --decisions MUST NOT apply to Sheet B
    const { buildXlsxBuffer } = await import('../src/export/xlsx-writer.js');
    const multiXlsx = path.join(dir, 'multi.xlsx');
    fs.writeFileSync(
      multiXlsx,
      buildXlsxBuffer([
        {
          name: 'SheetA',
          headers: ['id', '名称', '备注'],
          rows: [
            ['1', '东湖', '暂无'],
            ['2', '西湖', '暂无'],
            ['3', '钱塘', '正常'],
          ],
        },
        {
          name: 'SheetB',
          headers: ['id', '名称', '备注'],
          rows: [
            ['10', '南湖', '暂无'],
            ['20', '北湖', '暂无'],
            ['30', '运河', '正常'],
          ],
        },
      ]),
    );
    const sheetAOut = path.join(dir, 'sheetA-gate');
    cli('gate', multiXlsx, '--sheet', 'SheetA', '--out', sheetAOut);

    const crossReport = spawnSync(
      process.execPath,
      [
        '--no-warnings',
        '--import',
        'tsx/esm',
        'src/cli.ts',
        'gate',
        multiXlsx,
        '--sheet',
        'SheetB',
        '--report',
        path.join(sheetAOut, 'report.json'),
        '--out',
        path.join(dir, 'sheetB-bad-report'),
      ],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    assert.notEqual(crossReport.status, 0);
    assert.match(crossReport.stderr + crossReport.stdout, /SHEET_MISMATCH|SOURCE_HASH_DRIFT/);

    const crossDecisions = spawnSync(
      process.execPath,
      [
        '--no-warnings',
        '--import',
        'tsx/esm',
        'src/cli.ts',
        'gate',
        multiXlsx,
        '--sheet',
        'SheetB',
        '--decisions',
        path.join(sheetAOut, 'cases_manifest.json'),
        '--out',
        path.join(dir, 'sheetB-bad-decisions'),
      ],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    assert.notEqual(crossDecisions.status, 0);
    assert.match(crossDecisions.stderr + crossDecisions.stdout, /SHEET_MISMATCH|SOURCE_HASH_DRIFT/);

    // 5b. Unlabelled legacy --report / --decisions (missing sheetName & datasetKey) are REJECTED on multi-sheet XLSX
    const rawSheetAReport = JSON.parse(fs.readFileSync(path.join(sheetAOut, 'report.json'), 'utf8')) as Record<string, unknown>;
    delete rawSheetAReport.datasetKey;
    delete rawSheetAReport.sheetName;
    if (rawSheetAReport.profile && typeof rawSheetAReport.profile === 'object') {
      delete (rawSheetAReport.profile as Record<string, unknown>).sheetName;
    }
    const unlabelledReportPath = path.join(dir, 'unlabelled-report.json');
    fs.writeFileSync(unlabelledReportPath, JSON.stringify(rawSheetAReport), 'utf8');
    const unlabelledReportRun = spawnSync(
      process.execPath,
      ['--no-warnings', '--import', 'tsx/esm', 'src/cli.ts', 'gate', multiXlsx, '--sheet', 'SheetB', '--report', unlabelledReportPath, '--out', path.join(dir, 'sheetB-unlabelled-r')],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    assert.notEqual(unlabelledReportRun.status, 0);
    assert.match(unlabelledReportRun.stderr + unlabelledReportRun.stdout, /SHEET_MISMATCH/);

    const unlabelledDecPath = path.join(dir, 'unlabelled-decisions.json');
    fs.writeFileSync(unlabelledDecPath, JSON.stringify([]), 'utf8');
    const unlabelledDecRun = spawnSync(
      process.execPath,
      ['--no-warnings', '--import', 'tsx/esm', 'src/cli.ts', 'gate', multiXlsx, '--sheet', 'SheetB', '--decisions', unlabelledDecPath, '--out', path.join(dir, 'sheetB-unlabelled-d')],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    assert.notEqual(unlabelledDecRun.status, 0);
    assert.match(unlabelledDecRun.stderr + unlabelledDecRun.stdout, /SHEET_MISMATCH/);

    // 5c. Mixed Studio Case[] on multi-sheet XLSX where one case is tagged and another is untagged MUST fail with SHEET_MISMATCH
    const sheetAManifest = JSON.parse(fs.readFileSync(path.join(sheetAOut, 'cases_manifest.json'), 'utf8')) as Case[];
    assert.ok(sheetAManifest.length > 0);
    const untaggedClone: Case = {
      ...sheetAManifest[0],
      caseId: `${sheetAManifest[0].caseId}-untagged`,
      uiHints: {},
    };
    const mixedDecPath = path.join(dir, 'mixed-decisions.json');
    fs.writeFileSync(mixedDecPath, JSON.stringify([sheetAManifest[0], untaggedClone]), 'utf8');
    const mixedDecRun = spawnSync(
      process.execPath,
      ['--no-warnings', '--import', 'tsx/esm', 'src/cli.ts', 'gate', multiXlsx, '--sheet', 'SheetA', '--decisions', mixedDecPath, '--out', path.join(dir, 'sheetA-mixed-d')],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    assert.notEqual(mixedDecRun.status, 0);
    assert.match(mixedDecRun.stderr + mixedDecRun.stdout, /SHEET_MISMATCH/);

    // 5d. Mixed Studio Case[] where case 1 has only datasetKey and case 2 has only sheetName MUST fail with SHEET_MISMATCH
    const onlyDkCase: Case = {
      ...sheetAManifest[0],
      caseId: `${sheetAManifest[0].caseId}-only-dk`,
      uiHints: { datasetKey: (sheetAManifest[0].uiHints as Record<string, unknown>)?.datasetKey },
    };
    const onlySnCase: Case = {
      ...sheetAManifest[0],
      caseId: `${sheetAManifest[0].caseId}-only-sn`,
      uiHints: { sheetName: 'SheetA' },
    };
    const partialTagPath = path.join(dir, 'partial-tag-decisions.json');
    fs.writeFileSync(partialTagPath, JSON.stringify([onlyDkCase, onlySnCase]), 'utf8');
    const partialTagRun = spawnSync(
      process.execPath,
      ['--no-warnings', '--import', 'tsx/esm', 'src/cli.ts', 'gate', multiXlsx, '--sheet', 'SheetA', '--decisions', partialTagPath, '--out', path.join(dir, 'sheetA-partial-d')],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    assert.notEqual(partialTagRun.status, 0);
    assert.match(partialTagRun.stderr + partialTagRun.stdout, /SHEET_MISMATCH/);

    // 6. All-deleted (is_deleted=1 on 100% of rows) CSV fails closed unconditionally in cli gate,
    //    while partial soft-delete quarantines deleted rows and produces clean live rows
    const allDelCsv = path.join(dir, 'all-deleted.csv');
    fs.writeFileSync(allDelCsv, 'id,is_deleted,val\n1,1,a\n2,1,b\n', 'utf8');
    const allDelRun = spawnSync(
      process.execPath,
      ['--no-warnings', '--import', 'tsx/esm', 'src/cli.ts', 'gate', allDelCsv, '--out', path.join(dir, 'all-del-out')],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    assert.notEqual(allDelRun.status, 0);
    assert.match(allDelRun.stderr + allDelRun.stdout, /ILLEGAL_TRANSITION|soft-deleted/);

    const partialDelCsv = path.join(dir, 'partial-deleted.csv');
    fs.writeFileSync(partialDelCsv, 'id,is_deleted,val\n1,0,live1\n2,1,dead\n3,0,live2\n', 'utf8');
    const partialDelOut = path.join(dir, 'partial-del-out');
    cli('gate', partialDelCsv, '--out', partialDelOut);
    const partialReceipt = JSON.parse(fs.readFileSync(path.join(partialDelOut, 'gate_receipt.json'), 'utf8'));
    assert.deepEqual(partialReceipt.row_conservation, { raw: 3, clean: 2, quarantined: 1, deduplicated: 0, balanced: true });

    // 7. R5 regressions:
    // (a) Custom QuarantineRows targeting wrong row fails closed post-compile and deletes invalid duckdb artifact
    const wrongQOut = path.join(dir, 'wrong-q-out');
    const wrongQDecPath = path.join(dir, 'wrong-q-decisions.json');
    const partialManifest = JSON.parse(fs.readFileSync(path.join(partialDelOut, 'cases_manifest.json'), 'utf8')) as Case[];
    const softDelStudioCase = partialManifest.find((c) => c.findingId === 'nonai-cdc-active-soft-delete')!;
    assert.ok(softDelStudioCase);
    const wrongCustomCases = partialManifest.map((c) =>
      c.findingId === 'nonai-cdc-active-soft-delete'
        ? {
            ...c,
            status: 'QUARANTINED' as const,
            uiHints: {
              ...(c.uiHints ?? {}),
              selectedOptionKey: 'CUSTOM',
              approvedOps: [
                {
                  op: 'QuarantineRows',
                  findingId: 'nonai-cdc-active-soft-delete',
                  conflictKind: 'constraint_ref',
                  selector: { type: 'sql', query: "SELECT id FROM dataset WHERE id = '1'" },
                  reason: 'wrong row',
                },
              ],
            },
          }
        : c,
    );
    fs.writeFileSync(wrongQDecPath, JSON.stringify(wrongCustomCases), 'utf8');
    const wrongQRun = spawnSync(
      process.execPath,
      ['--no-warnings', '--import', 'tsx/esm', 'src/cli.ts', 'gate', partialDelCsv, '--decisions', wrongQDecPath, '--out', wrongQOut],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    assert.notEqual(wrongQRun.status, 0);
    assert.match(wrongQRun.stderr + wrongQRun.stdout, /ILLEGAL_TRANSITION|escaped/);
    assert.equal(fs.existsSync(path.join(wrongQOut, 'verified_gate.duckdb')), false, 'pre-compile CDC check must never write verified_gate.duckdb');
    assert.equal(fs.existsSync(path.join(wrongQOut, 'gate_receipt.json')), false, 'pre-compile CDC check must never write gate_receipt.json');
    assert.equal(fs.existsSync(path.join(wrongQOut, 'clinic.semantic.yaml')), false, 'pre-compile CDC check must never write clinic.semantic.yaml');

    // (b) conflict_routing_policy `skip` rule CANNOT bypass active soft-delete isolation
    const { computeRulesetSha256, createRuleDraft } = await import('../src/rules/schema.js');
    const skipRuleDir = path.join(dir, 'skip-cdc-rules');
    fs.mkdirSync(skipRuleDir, { recursive: true });
    const skipCdcRule = {
      ...createRuleDraft({
        id: 'rule-try-skip-cdc-soft-del',
        type: 'conflict_routing_policy',
        findingPattern: 'nonai-cdc-active-soft-delete',
        route: 'skip',
        rationale: '试图跳过软删除隔离',
      }),
      stage: 'enforced' as const,
    };
    fs.writeFileSync(
      path.join(skipRuleDir, 'clinic.rules.json'),
      JSON.stringify({
        schemaVersion: '1.0',
        version: 1,
        updatedAt: new Date().toISOString(),
        rules_sha256: computeRulesetSha256([skipCdcRule]),
        rules: [skipCdcRule],
      }),
      'utf8',
    );
    const skipCdcNoAutoOut = path.join(dir, 'skip-cdc-no-auto');
    const skipCdcNoAuto = spawnSync(
      process.execPath,
      ['--no-warnings', '--import', 'tsx/esm', 'src/cli.ts', 'gate', partialDelCsv, '--rules', skipRuleDir, '--no-auto-approve', '--out', skipCdcNoAutoOut],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    assert.notEqual(skipCdcNoAuto.status, 0);
    assert.match(skipCdcNoAuto.stderr + skipCdcNoAuto.stdout, /ILLEGAL_TRANSITION|soft-deleted/);

    // (c) Sheet name with trailing space ("Sheet A ") preserved without .trim() corruption across gate + --decisions
    const spacedXlsx = path.join(dir, 'spaced-sheet.xlsx');
    fs.writeFileSync(
      spacedXlsx,
      buildXlsxBuffer([
        {
          name: 'Sheet A ',
          headers: ['id', '名称', '备注'],
          rows: [
            ['1', '东湖', '暂无'],
            ['2', '西湖', '暂无'],
            ['3', '钱塘', '正常'],
          ],
        },
        {
          name: 'Sheet B',
          headers: ['id', '名称', '备注'],
          rows: [
            ['10', '南湖', '正常'],
          ],
        },
      ]),
    );
    const spacedOut1 = path.join(dir, 'spaced-out-1');
    const spacedOut2 = path.join(dir, 'spaced-out-2');
    cli('gate', spacedXlsx, '--sheet', 'Sheet A ', '--out', spacedOut1);
    const spacedSummary = JSON.parse(fs.readFileSync(path.join(spacedOut1, 'gate_summary.json'), 'utf8')) as {
      sheetName: string;
      datasetKey: string;
    };
    assert.equal(spacedSummary.sheetName, 'Sheet A ');
    assert.ok(spacedSummary.datasetKey.endsWith(':sheet:Sheet A '));
    cli('gate', spacedXlsx, '--sheet', 'Sheet A ', '--decisions', path.join(spacedOut1, 'cases_manifest.json'), '--out', spacedOut2);

    // 8. R6 regressions:
    // (a) Active CDC soft-delete detection works even when `--pk is_deleted` actually becomes profile.primaryKey (unique 0/1)
    const pkIsDelCsv = path.join(dir, 'pk-is-deleted.csv');
    fs.writeFileSync(pkIsDelCsv, 'id,is_deleted,val\n1,0,live1\n2,1,dead\n', 'utf8');
    const pkDelNoAutoOut = path.join(dir, 'pk-is-deleted-no-auto');
    const pkDelNoAuto = spawnSync(
      process.execPath,
      ['--no-warnings', '--import', 'tsx/esm', 'src/cli.ts', 'gate', pkIsDelCsv, '--pk', 'is_deleted', '--no-auto-approve', '--out', pkDelNoAutoOut],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    assert.notEqual(pkDelNoAuto.status, 0);
    assert.match(pkDelNoAuto.stderr + pkDelNoAuto.stdout, /ILLEGAL_TRANSITION|soft-deleted/);
    assert.equal(fs.existsSync(path.join(pkDelNoAutoOut, 'verified_gate.duckdb')), false);
    assert.equal(fs.existsSync(path.join(pkDelNoAutoOut, 'gate_receipt.json')), false);

    const pkDelOut = path.join(dir, 'pk-is-deleted-out');
    cli('gate', pkIsDelCsv, '--pk', 'is_deleted', '--out', pkDelOut);
    const pkDelReport = JSON.parse(fs.readFileSync(path.join(pkDelOut, 'report.json'), 'utf8')) as {
      profile: { primaryKey: string };
    };
    assert.equal(pkDelReport.profile.primaryKey, 'is_deleted', 'test fixture must actually bind primaryKey=is_deleted');
    const pkDelReceipt = JSON.parse(fs.readFileSync(path.join(pkDelOut, 'gate_receipt.json'), 'utf8'));
    assert.deepEqual(pkDelReceipt.row_conservation, { raw: 2, clean: 1, quarantined: 1, deduplicated: 0, balanced: true });
    const pkDelManifest = JSON.parse(fs.readFileSync(path.join(pkDelOut, 'cases_manifest.json'), 'utf8')) as Case[];
    assert.ok(
      pkDelManifest.some((c) => c.findingId === 'nonai-cdc-active-soft-delete' && c.status === 'QUARANTINED'),
      'is_deleted=1 must be detected and quarantined even when --pk is_deleted',
    );
    assert.ok(
      !pkDelManifest.some((c) => c.findingId === 'nonai-exposed-cdc-cols'),
      'primary key column is_deleted must remain exempted from nonai-exposed-cdc-cols column-drop',
    );

    // 9. R7 regressions:
    // (a) Major #1: Column matching multiple CDC regexes (`cdc_op_更新前数据`) applies BOTH op-type and mirror predicates
    const multiCdcPartialCsv = path.join(dir, 'multi-cdc-partial.csv');
    fs.writeFileSync(multiCdcPartialCsv, 'id,cdc_op_更新前数据,val\n1,old-a,dirty\n2,,clean\n', 'utf8');
    const multiCdcNoAutoOut = path.join(dir, 'multi-cdc-no-auto');
    const multiCdcNoAuto = spawnSync(
      process.execPath,
      ['--no-warnings', '--import', 'tsx/esm', 'src/cli.ts', 'gate', multiCdcPartialCsv, '--pk', 'cdc_op_更新前数据', '--no-auto-approve', '--out', multiCdcNoAutoOut],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    assert.notEqual(multiCdcNoAuto.status, 0);
    assert.match(multiCdcNoAuto.stderr + multiCdcNoAuto.stdout, /ILLEGAL_TRANSITION|soft-deleted/);
    assert.equal(fs.existsSync(path.join(multiCdcNoAutoOut, 'verified_gate.duckdb')), false);

    const multiCdcAutoOut = path.join(dir, 'multi-cdc-auto');
    cli('gate', multiCdcPartialCsv, '--pk', 'cdc_op_更新前数据', '--out', multiCdcAutoOut);
    const multiCdcReceipt = JSON.parse(fs.readFileSync(path.join(multiCdcAutoOut, 'gate_receipt.json'), 'utf8'));
    assert.deepEqual(multiCdcReceipt.row_conservation, { raw: 2, clean: 1, quarantined: 1, deduplicated: 0, balanced: true });

    // Also verify when `cdc_op_更新前数据` is unique non-empty and literally binds as profile.primaryKey
    const multiCdcPkCsv = path.join(dir, 'multi-cdc-pk.csv');
    fs.writeFileSync(multiCdcPkCsv, 'id,cdc_op_更新前数据,val\n1,old-a,dirty1\n2,old-b,dirty2\n', 'utf8');
    const multiCdcPkNoAutoOut = path.join(dir, 'multi-cdc-pk-no-auto');
    const multiCdcPkNoAuto = spawnSync(
      process.execPath,
      ['--no-warnings', '--import', 'tsx/esm', 'src/cli.ts', 'gate', multiCdcPkCsv, '--pk', 'cdc_op_更新前数据', '--no-auto-approve', '--out', multiCdcPkNoAutoOut],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    assert.notEqual(multiCdcPkNoAuto.status, 0);
    assert.match(multiCdcPkNoAuto.stderr + multiCdcPkNoAuto.stdout, /ILLEGAL_TRANSITION|soft-deleted/);
    assert.equal(fs.existsSync(path.join(multiCdcPkNoAutoOut, 'report.json')), false);

    // (b) Major #5: Failing compile targeting an existing --out directory never overwrites prior report.json or gate artifacts
    const reusedOut = path.join(dir, 'reused-out');
    cli('gate', partialDelCsv, '--out', reusedOut);
    const priorReportBytes = fs.readFileSync(path.join(reusedOut, 'report.json'), 'utf8');
    const priorReceiptBytes = fs.readFileSync(path.join(reusedOut, 'gate_receipt.json'), 'utf8');
    const priorReportObj = JSON.parse(priorReportBytes) as { sourceHash: string };

    // Re-run with a DIFFERENT dataset that fails pre-compile CDC isolation against the SAME --out
    const failDiffDataset = spawnSync(
      process.execPath,
      ['--no-warnings', '--import', 'tsx/esm', 'src/cli.ts', 'gate', allDelCsv, '--out', reusedOut],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    assert.notEqual(failDiffDataset.status, 0);
    assert.equal(
      fs.readFileSync(path.join(reusedOut, 'report.json'), 'utf8'),
      priorReportBytes,
      'failed compile must leave prior report.json byte-for-byte untouched',
    );
    assert.equal(
      (JSON.parse(fs.readFileSync(path.join(reusedOut, 'report.json'), 'utf8')) as { sourceHash: string }).sourceHash,
      priorReportObj.sourceHash,
    );
    assert.equal(
      fs.readFileSync(path.join(reusedOut, 'gate_receipt.json'), 'utf8'),
      priorReceiptBytes,
      'failed compile must leave prior gate_receipt.json untouched',
    );

    // Also verify failing with wrong-quarantine --decisions against reusedOut leaves report.json & golden_regression.jsonl untouched
    const failWrongDec = spawnSync(
      process.execPath,
      ['--no-warnings', '--import', 'tsx/esm', 'src/cli.ts', 'gate', partialDelCsv, '--decisions', wrongQDecPath, '--out', reusedOut],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    assert.notEqual(failWrongDec.status, 0);
    assert.equal(fs.readFileSync(path.join(reusedOut, 'report.json'), 'utf8'), priorReportBytes);
    assert.equal(fs.existsSync(path.join(reusedOut, 'golden_regression.jsonl')), false);

    // 10. R8 regressions:
    // (a) [P1] Corrupt golden_regression.jsonl during re-compile with --decisions aborts BEFORE atomic publish
    //     so ALL prior outDir artifacts remain byte-for-byte unchanged and mutually consistent.
    const corruptRegOut = path.join(dir, 'corrupt-reg-out');
    cli('gate', partialDelCsv, '--out', corruptRegOut);
    const snapDuckdb = fs.readFileSync(path.join(corruptRegOut, 'verified_gate.duckdb'));
    const snapReceipt = fs.readFileSync(path.join(corruptRegOut, 'gate_receipt.json'), 'utf8');
    const snapReport = fs.readFileSync(path.join(corruptRegOut, 'report.json'), 'utf8');
    const snapManifest = fs.readFileSync(path.join(corruptRegOut, 'cases_manifest.json'), 'utf8');
    const snapSummary = fs.readFileSync(path.join(corruptRegOut, 'gate_summary.json'), 'utf8');

    // Corrupt golden_regression.jsonl and pass a valid human decision so appendHumanGoldenRegression runs
    fs.writeFileSync(path.join(corruptRegOut, 'golden_regression.jsonl'), '{corrupt json line\n', 'utf8');
    const validHumanDecPath = path.join(dir, 'valid-human-dec.json');
    const validHumanCases = (JSON.parse(snapManifest) as Case[]).map((c) =>
      c.findingId === 'nonai-exposed-cdc-cols'
        ? {
            ...c,
            status: 'ARCHIVED' as const,
            uiHints: {
              ...(c.uiHints ?? {}),
              actor: 'human-operator',
              selectedOptionKey: 'SKIP',
              note: '保留技术列待核查',
              approvedOps: [],
            },
          }
        : c,
    );
    fs.writeFileSync(validHumanDecPath, JSON.stringify(validHumanCases), 'utf8');
    const corruptRegRun = spawnSync(
      process.execPath,
      ['--no-warnings', '--import', 'tsx/esm', 'src/cli.ts', 'gate', partialDelCsv, '--decisions', validHumanDecPath, '--out', corruptRegOut],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    assert.notEqual(corruptRegRun.status, 0);
    assert.match(corruptRegRun.stderr + corruptRegRun.stdout, /Invalid|JSON|corrupt|Unexpected|regression/i);
    assert.equal(Buffer.compare(fs.readFileSync(path.join(corruptRegOut, 'verified_gate.duckdb')), snapDuckdb), 0);
    assert.equal(fs.readFileSync(path.join(corruptRegOut, 'gate_receipt.json'), 'utf8'), snapReceipt);
    assert.equal(fs.readFileSync(path.join(corruptRegOut, 'report.json'), 'utf8'), snapReport);
    assert.equal(fs.readFileSync(path.join(corruptRegOut, 'cases_manifest.json'), 'utf8'), snapManifest);
    assert.equal(fs.readFileSync(path.join(corruptRegOut, 'gate_summary.json'), 'utf8'), snapSummary);
    assert.equal(
      fs.readdirSync(corruptRegOut).some((n) => n.startsWith('.compile-stage-')),
      false,
      'staging directory must be cleaned up on failure',
    );

    // (b) [P1] Failed `--strategy single` compile preserves actually-dispatched outbound audit to
    //     `outbound_payload.failed-*.json` without overwriting prior `outbound_payload.json` or `verified_gate.duckdb`.
    const http = await import('node:http');
    const { spawn } = await import('node:child_process');
    const mockLlmServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.end(
        'data: {"id":"cmpl-r8","object":"chat.completion.chunk","created":1,"model":"local-test","choices":[{"index":0,"delta":{"role":"assistant","content":"Done."},"finish_reason":"stop"}]}\n\n' +
          'data: [DONE]\n\n',
      );
    });
    await new Promise<void>((resolve) => mockLlmServer.listen(0, '127.0.0.1', resolve));
    try {
      const addr = mockLlmServer.address() as { port: number };
      const mockBaseUrl = `http://127.0.0.1:${addr.port}/v1`;
      const runCliAsync = (args: string[], extraEnv: Record<string, string>) =>
        new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
          const child = spawn(
            process.execPath,
            ['--no-warnings', '--import', 'tsx/esm', 'src/cli.ts', ...args],
            { cwd: process.cwd(), env: { ...process.env, ...extraEnv } },
          );
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (d) => { stdout += String(d); });
          child.stderr.on('data', (d) => { stderr += String(d); });
          child.on('error', reject);
          child.on('close', (code) => resolve({ status: code, stdout, stderr }));
        });

      const singleOut = path.join(dir, 'single-audit-out');
      const okSingle = await runCliAsync(
        ['gate', partialDelCsv, '--mode', 'local-llm', '--strategy', 'single', '--model', 'local-test', '--out', singleOut],
        { DATACLINIC_BASE_URL: mockBaseUrl, DATACLINIC_API_KEY: 'test-key' },
      );
      assert.equal(okSingle.status, 0, okSingle.stderr || okSingle.stdout);
      const priorOutboundBytes = fs.readFileSync(path.join(singleOut, 'outbound_payload.json'), 'utf8');
      const priorSingleDuckdb = fs.readFileSync(path.join(singleOut, 'verified_gate.duckdb'));

      const failedSingle = await runCliAsync(
        ['gate', allDelCsv, '--mode', 'local-llm', '--strategy', 'single', '--model', 'local-test', '--out', singleOut],
        { DATACLINIC_BASE_URL: mockBaseUrl, DATACLINIC_API_KEY: 'test-key' },
      );
      assert.notEqual(failedSingle.status, 0);
      assert.match(failedSingle.stderr + failedSingle.stdout, /ILLEGAL_TRANSITION|soft-deleted/);
      const failedAuditFiles = fs
        .readdirSync(singleOut)
        .filter((f) => f.startsWith('outbound_payload.failed-') && f.endsWith('.json'));
      assert.equal(failedAuditFiles.length, 1, 'failed single-agent compile must preserve outbound_payload.failed-*.json');
      const failedAuditJson = JSON.parse(
        fs.readFileSync(path.join(singleOut, failedAuditFiles[0]), 'utf8'),
      ) as { source_sha256?: string };
      assert.ok(typeof failedAuditJson.source_sha256 === 'string' && failedAuditJson.source_sha256.length === 64);
      assert.equal(
        fs.readFileSync(path.join(singleOut, 'outbound_payload.json'), 'utf8'),
        priorOutboundBytes,
        'failed compile must never overwrite prior successful outbound_payload.json',
      );
      assert.equal(
        Buffer.compare(fs.readFileSync(path.join(singleOut, 'verified_gate.duckdb')), priorSingleDuckdb),
        0,
        'failed compile must never overwrite prior verified_gate.duckdb',
      );
    } finally {
      await new Promise<void>((resolve) => mockLlmServer.close(() => resolve()));
    }

    // (c) `--help` exits 0 with usage, and `diagnose --out <dir>` does not write `<cwd>/runs/engine_audit.jsonl`
    const helpRes = spawnSync(
      process.execPath,
      ['--no-warnings', '--import', 'tsx/esm', 'src/cli.ts', '--help'],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /Usage: dataclinic/);

    const diagIsoCwd = path.join(dir, 'diag-iso-cwd');
    const diagOutDir = path.join(dir, 'diag-explicit-out');
    fs.mkdirSync(diagIsoCwd, { recursive: true });
    const distCli = path.resolve('dist/src/cli.js');
    assert.equal(fs.existsSync(distCli), true, 'Expected compiled dist/src/cli.js before running cli-e2e');
    const diagIsoRes = spawnSync(
      process.execPath,
      [distCli, 'diagnose', partialDelCsv, '--mode', 'offline', '--out', diagOutDir],
      { cwd: diagIsoCwd, encoding: 'utf8' },
    );
    assert.equal(diagIsoRes.status, 0, diagIsoRes.stderr || diagIsoRes.stdout);
    assert.equal(fs.existsSync(path.join(diagIsoCwd, 'runs')), false, 'diagnose with --out must not create CWD ./runs');
    assert.equal(fs.existsSync(path.join(diagOutDir, 'engine_audit.jsonl')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
