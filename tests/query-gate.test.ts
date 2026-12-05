import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import {DuckDBInstance} from '@duckdb/node-api';
import {ContractError} from '../src/contracts/index.js';
import {runQueryGate,lockQueryConnection,loadSemanticConfig,QueryFeedback,parseConfigText} from '../src/query-gate/index.js';
import {GateMeteringLedger} from '../src/mcp/metering.js';
const fixture='golden/cases/GC-005-metric-mix/';
const rejected=(e:unknown)=>e instanceof ContractError && e.code==='QUERY_REJECTED';
async function database() {
  const instance=await DuckDBInstance.create(':memory:');
  const conn=await instance.connect();
  const csv=fs.readFileSync(fixture+'input.csv','utf8').trim().split('\n').slice(1).map(s=>s.split(','));
  await conn.run('CREATE TABLE clean_verified_view(id INTEGER, metric VARCHAR, value DOUBLE)');
  for(const [id,metric,value] of csv) await conn.run('INSERT INTO clean_verified_view VALUES ($1,$2,$3)',[Number(id),metric,Number(value)]);
  await conn.run('CREATE VIEW quarantine_summary_view AS SELECT id FROM clean_verified_view WHERE false');
  await conn.run('CREATE TABLE audit_lineage_log(event VARCHAR)');
  await lockQueryConnection(conn);
  return {conn,close(){conn.closeSync();instance.closeSync();}};
}
test('adversarial corpus runs through native statement extraction and AST validation',async()=>{
  const db=await database();
  try {
    const cases=parseConfigText(fs.readFileSync('golden/adversarial/query-gate.yaml','utf8')) as {sql:string;allowed:boolean}[];
    for(const c of cases) {
      if(c.allowed) await runQueryGate(db.conn,c.sql);
      else await assert.rejects(()=>runQueryGate(db.conn,c.sql),rejected,c.sql);
    }
    const result=await runQueryGate(db.conn,'SELECT * FROM range(100)',{maxRows:999});
    assert.equal(result.rows.length,50);assert.equal(result.truncated,true);
    for(const cap of [NaN,Infinity,0,-1]) await assert.rejects(()=>runQueryGate(db.conn,'SELECT 1',{maxRows:cap}),rejected);
  } finally {db.close();}
});
test('configuration hard locks and query interruption survive hostile engine SQL',async()=>{
  const db=await database();
  try {
    await assert.rejects(()=>db.conn.run('SET enable_external_access=true'),/locked/);
    await assert.rejects(()=>db.conn.run('SET lock_configuration=false'),/locked/);
    await assert.rejects(()=>db.conn.run("SELECT * FROM read_csv('/etc/passwd')"),/disabled|permission/i);
    await assert.rejects(()=>runQueryGate(db.conn,'SELECT SUM(a.range*b.range) FROM range(1000000) a CROSS JOIN range(1000000) b',{timeoutMs:10}),rejected);
    assert.equal((await runQueryGate(db.conn,'SELECT 42 AS answer')).rows[0].answer,42);
  } finally {db.close();}
});
test('GC-005 blocks mixed metrics and binds reviewed/metric parameters as literal values',async()=>{
  const db=await database(),semantic=loadSemanticConfig(fixture+'clinic.semantic.yaml');
  const expected=JSON.parse(fs.readFileSync(fixture+'expected.json','utf8')).expected;
  try {
    for(const sql of [
      'SELECT SUM(value) FROM clean_verified_view',
      'SELECT SUM(COLUMNS(* EXCLUDE (id, metric))) FROM clean_verified_view',
      "SELECT SUM(value) FROM clean_verified_view WHERE metric='households' OR true",
      'SELECT SUM(value) FROM (SELECT value AS value FROM clean_verified_view) x',
      "SELECT SUM(value) FROM clean_verified_view GROUP BY ROLLUP(metric)",
    ]) await assert.rejects(()=>runQueryGate(db.conn,sql,{semantic}),rejected,sql);
    const grouped=await runQueryGate(db.conn,'SELECT metric,SUM(value) FROM clean_verified_view GROUP BY metric',{semantic});
    assert.equal(grouped.rows.length,expected.group_count);
    const metric=await runQueryGate(db.conn,{metric:'households',filters:{}},{semantic});
    assert.equal(metric.rows[0].value,expected.households_sum);assert.equal(metric.provenance,'metric');
    const template=await runQueryGate(db.conn,{template:'by_metric',parameters:{kind:'growth_percent'}},{semantic});
    assert.equal(template.rows[0].value,expected.growth_percent_sum);assert.equal(template.provenance,'verified');
    const injected=await runQueryGate(db.conn,{template:'by_metric',parameters:{kind:"households' OR true --"}},{semantic});
    assert.equal(injected.rows[0].value,null);
    semantic.templates.unsafe={sql:'SELECT * FROM raw_immutable_snapshot',parameters:[]};
    await assert.rejects(()=>runQueryGate(db.conn,{template:'unsafe',parameters:{}},{semantic}),rejected);
    await assert.rejects(()=>runQueryGate(db.conn,{metric:'households',filters:{unregistered:'x'}},{semantic}),rejected);
    assert.equal((await runQueryGate(db.conn,'SELECT 1')).provenance,'free_sql');
  } finally {db.close();}
});
test('provenance is persisted and feedback emits drafts without mutating configuration',()=>{
  const ledger=new GateMeteringLedger(':memory:'),feedback=new QueryFeedback();
  try {
    for(const provenance of ['verified','metric','free_sql'] as const) {
      const receipt=ledger.recordCall({provenance,toolName:'query',datasetVersion:'v1',status:'ok',rowsScanned:4,rowsReturned:1,responseChars:4,estimatedRawCsvTokens:20,latencyMs:1});
      assert.equal(receipt.provenance,provenance);
      assert.equal(feedback.record(provenance,'down','Use households')?.status,'pending_review');
      assert.equal(ledger.getSummary().byProvenance[provenance].calls,1);
    }
    const summary=feedback.summary();summary.metric.down=999;
    assert.equal(feedback.summary().metric.down,1);
    assert.deepEqual(new Set(ledger.getSummary().recentCalls.map(c=>c.provenance)),new Set(['verified','metric','free_sql']));
    assert.equal(loadSemanticConfig(fixture+'clinic.semantic.yaml').metrics.households.column,'value');
  } finally {ledger.close();}
});
test('real gate receipts retain all provenance buckets across ledger reopen',async()=>{
  const {GateReadOnlyEngine}=await import('../src/mcp/read-only-server.js');
  const {resolveCacheRoot}=await import('../src/cache.js');
  const path=await import('node:path');
  const dir=fs.mkdtempSync(path.join(resolveCacheRoot(),'query-gate-'));
  const file=path.join(dir,'verified_gate.duckdb'),ledgerPath=path.join(dir,'metering.sqlite');
  const instance=await DuckDBInstance.create(file),conn=await instance.connect();
  try {
    await conn.run("CREATE TABLE clean_verified_view AS SELECT 'households' AS metric, 300::DOUBLE AS value");
    await conn.run('CREATE TABLE _gate_metadata(meta_json VARCHAR, clean_view_ddl VARCHAR, estimated_raw_csv_tokens INTEGER)');
    await conn.run('INSERT INTO _gate_metadata VALUES ($1,$2,100)',[JSON.stringify({source_sha256:'a'.repeat(64),clean_row_count:1,quarantined_conflict_rows:0}),'SELECT * FROM clean_verified_view']);
  } finally {conn.closeSync();instance.closeSync();}
  fs.copyFileSync(fixture+'clinic.semantic.yaml',path.join(dir,'clinic.semantic.yaml'));
  let gate:Awaited<ReturnType<typeof GateReadOnlyEngine.open>>|undefined;
  try {
    gate=await GateReadOnlyEngine.open({duckdbPath:file,meteringPath:ledgerPath});
    for(const [request,provenance] of [
      ['SELECT value FROM clean_verified_view','free_sql'],
      [{metric:'households',filters:{}},'metric'],
      [{template:'by_metric',parameters:{kind:'households'}},'verified'],
    ] as const) {
      const result=await gate.queryVerifiedSql(request);
      assert.equal(result.metering_receipt.provenance,provenance);
      assert.equal(result.rows[0].value,300);
    }
    await assert.rejects(()=>gate!.queryVerifiedSql('SELECT SUM(value) FROM clean_verified_view'),rejected);
    gate.close();gate=undefined;
    const ledger=new GateMeteringLedger(ledgerPath);
    try {
      assert.equal(ledger.getSummary().byProvenance.free_sql.calls,2);
      assert.equal(ledger.getSummary().byProvenance.metric.calls,1);
      assert.equal(ledger.getSummary().byProvenance.verified.calls,1);
    } finally {ledger.close();}
  } finally {gate?.close();fs.rmSync(dir,{recursive:true,force:true});}
});
test('semantic configuration JSON and YAML agree and duplicate keys fail closed',()=>{
  const semantic=loadSemanticConfig(fixture+'clinic.semantic.yaml');
  assert.deepEqual(JSON.parse(JSON.stringify(parseConfigText(JSON.stringify(semantic)))),JSON.parse(JSON.stringify(semantic)));
  assert.throws(()=>parseConfigText('metrics:\n  a: one\n  a: two'),/duplicate/);
});
test('legacy ledger migration preserves existing calls and backfills provenance',async()=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {resolveCacheRoot}=await import('../src/cache.js');
  const path=await import('node:path');
  const dir=fs.mkdtempSync(path.join(resolveCacheRoot(),'query-ledger-migration-'));
  const file=path.join(dir,'ledger.sqlite');
  try {
    const old=new GateMeteringLedger(file);
    old.recordCall({toolName:'query',datasetVersion:'v0',status:'ok',rowsScanned:4,rowsReturned:2,responseChars:20,estimatedRawCsvTokens:100,latencyMs:1});
    old.close();
    const legacy=new DatabaseSync(file);
    legacy.exec('ALTER TABLE mcp_call_metering DROP COLUMN provenance');legacy.close();
    const migrated=new GateMeteringLedger(file);
    try {
      const summary=migrated.getSummary();
      assert.equal(summary.totalCalls,1);assert.equal(summary.byProvenance.free_sql.rowsReturned,2);
      assert.equal(summary.recentCalls[0].provenance,'free_sql');
    } finally {migrated.close();}
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
