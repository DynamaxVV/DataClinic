import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import {DuckDBInstance} from '@duckdb/node-api';
import {ContractError} from '../src/contracts/index.js';
import {runQueryGate,lockQueryConnection,loadSemanticConfig,QueryFeedback,parseConfigText,type QueryRequest} from '../src/query-gate/index.js';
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
  await conn.run("CREATE TABLE raw_immutable_snapshot AS SELECT 'private-raw' AS secret");
  await conn.run("CREATE TABLE quarantine_conflicts AS SELECT 'private-conflict' AS secret");
  await lockQueryConnection(conn);
  return {conn,close(){conn.closeSync();instance.closeSync();}};
}
test('adversarial corpus runs through native statement extraction and AST validation',async()=>{
  const db=await database();
  try {
    const cases=parseConfigText(fs.readFileSync('golden/adversarial/query-gate.yaml','utf8')) as {sql:string;allowed:boolean}[];
    for(const c of cases) {
      if(c.allowed) await runQueryGate(db.conn,c.sql);
      else await assert.rejects(()=>runQueryGate(db.conn,c.sql),(error:unknown)=>rejected(error) && (error as ContractError).detail!==undefined && ((error as ContractError).detail as {stage:string}).stage!=='execution',c.sql);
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
      "SELECT SUM(value) FROM clean_verified_view WHERE metric='households' OR metric='growth_percent'",
      'SELECT SUM(COLUMNS(* EXCLUDE (id, metric))) FROM clean_verified_view',
      "SELECT SUM(value) FROM clean_verified_view WHERE metric='households' OR true",
      'SELECT SUM(value) FROM (SELECT value AS value FROM clean_verified_view) x',
      "SELECT SUM(value) FROM clean_verified_view GROUP BY ROLLUP(metric)",
    ]) await assert.rejects(()=>runQueryGate(db.conn,sql,{semantic}),rejected,sql);
    const grouped=await runQueryGate(db.conn,'SELECT metric,SUM(value) FROM clean_verified_view GROUP BY metric',{semantic});
    assert.equal(grouped.rows.length,expected.group_count);
    assert.equal((await runQueryGate(db.conn,"SELECT SUM(value) AS value FROM clean_verified_view WHERE METRIC='households'",{semantic})).rows[0].value,300);
    assert.equal((await runQueryGate(db.conn,"SELECT METRIC,SUM(value) FROM clean_verified_view GROUP BY METRIC",{semantic})).rows.length,2);
    assert.equal((await runQueryGate(db.conn,"SELECT SUM(value) AS value FROM clean_verified_view WHERE metric='households' OR METRIC='households'",{semantic})).rows[0].value,300);
    for(const sql of [
      'SELECT MIN(event) FROM audit_lineage_log',
      'SELECT (SELECT MIN(event) FROM audit_lineage_log) FROM clean_verified_view',
      'SELECT MIN(id) FROM quarantine_summary_view',
      'WITH x AS (SELECT * FROM audit_lineage_log) SELECT MIN(event) FROM x',
      'SELECT MIN(id) FROM (SELECT * FROM quarantine_summary_view) x',
      "SELECT MIN(event) FROM audit_lineage_log UNION ALL SELECT CAST(SUM(value) AS VARCHAR) FROM clean_verified_view WHERE metric='households'",
    ]) await runQueryGate(db.conn,sql,{semantic});
    for(const request of [
      {template:'constructor',parameters:{}},
      {metric:'toString',filters:{}},
      {metric:'households',filters:{metric:'growth_percent'}},
    ] as QueryRequest[]) await assert.rejects(()=>runQueryGate(db.conn,request,{semantic}),rejected);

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
    await conn.run('CREATE TABLE quarantine_summary_view(_row_id INTEGER, finding_id VARCHAR, conflict_kind VARCHAR, quarantine_reason VARCHAR)');
    await conn.run('CREATE TABLE _gate_metadata(meta_json VARCHAR, clean_view_ddl VARCHAR, estimated_raw_csv_tokens INTEGER)');
    await conn.run('INSERT INTO _gate_metadata VALUES ($1,$2,100)',[JSON.stringify({source_sha256:'a'.repeat(64),clean_row_count:1,quarantined_conflict_rows:0}),'SELECT * FROM clean_verified_view']);
  } finally {conn.closeSync();instance.closeSync();}
  fs.copyFileSync(fixture+'clinic.semantic.yaml',path.join(dir,'clinic.semantic.yaml'));
  let gate:Awaited<ReturnType<typeof GateReadOnlyEngine.open>>|undefined;
  try {
    gate=await GateReadOnlyEngine.open({duckdbPath:file,meteringPath:ledgerPath,queryTimeoutMs:100,skipVerify:true});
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
    const slow=gate.queryVerifiedSql('SELECT SUM(a.range*b.range) FROM range(10000000) a CROSS JOIN range(10000000) b');
    const [,schema,quarantine]=await Promise.all([
      assert.rejects(()=>slow,rejected),gate.inspectSchema(),gate.listQuarantineSummary(),
    ]);
    assert.ok(schema.clean_view_columns.some(c=>c.name==='metric'));
    assert.equal(quarantine.total_quarantined_rows,0);
    assert.equal(schema.metering_receipt.estimated_raw_tokens_saved,0);
    assert.equal(quarantine.metering_receipt.estimated_raw_tokens_saved,0);
    gate.close();gate=undefined;
    const ledger=new GateMeteringLedger(ledgerPath);
    try {
      assert.equal(ledger.getSummary().byProvenance.free_sql.calls,3);
      assert.equal(ledger.getSummary().byProvenance.metric.calls,1);
      assert.equal(ledger.getSummary().byProvenance.verified.calls,3);
      assert.equal(ledger.getSummary().byTool.inspect_gate_schema.calls,1);
      assert.equal(ledger.getSummary().byTool.list_quarantine_summary.calls,1);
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
test('semantic JSON duplicates, inline duplicates and Unicode dimensions fail closed or compile correctly',async()=>{
  const {resolveCacheRoot}=await import('../src/cache.js');
  const path=await import('node:path');
  const dir=fs.mkdtempSync(path.join(resolveCacheRoot(),'semantic-config-'));
  const file=path.join(dir,'clinic.semantic.yaml');
  try {
    for(const text of [
      '{"metrics":{},"metrics":{}}',
      '{"metrics":{"a":{"column":"value","column":"secret","dimensions":["metric"]}}}',
      '{"metrics":{}, "metr\\u0069cs":{}}',
      'metrics: {"a": 1, "a": 2}',
      'templates: {"x": {"sql":"SELECT 1", "sql":"SELECT 2"}}',
    ]) {
      fs.writeFileSync(file,text);
      assert.throws(()=>loadSemanticConfig(file),rejected,text);
    }
    fs.writeFileSync(file,"metrics:\n  户数:\n    column: value\n    dimensions:\n      - 指标类型\n    filters:\n      指标类型: 户数\n");
    const semantic=loadSemanticConfig(file);
    assert.equal(semantic.metrics.户数.filters?.指标类型,'户数');
    {
      // Unicode registered identifiers reach a real prepared DuckDB query.
      // Use a fresh connection because database() already locks configuration.
      const i=await DuckDBInstance.create(':memory:'),c=await i.connect();
      try {
        await c.run('CREATE TABLE clean_verified_view AS SELECT 100 AS value, \'户数\' AS 指标类型');
        const result=await runQueryGate(c,{metric:'户数',filters:{}},{semantic});
        assert.equal(result.rows[0].value,'100');
      } finally {c.closeSync();i.closeSync();}
    }
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
test('window queries preserve metric partitions after grouping and reject column-alias dimensions',async()=>{
  const db=await database(),semantic=loadSemanticConfig(fixture+'clinic.semantic.yaml');
  const semanticRejection=(e:unknown)=>rejected(e) && (e as ContractError).detail!==undefined && ((e as ContractError).detail as {stage:string}).stage==='semantic';
  try {
    for(const sql of [
      'SELECT metric, SUM(SUM(value)) OVER () FROM clean_verified_view GROUP BY metric',
      'SELECT metric, SUM(SUM(value)) OVER (PARTITION BY metric), SUM(SUM(value)) OVER () FROM clean_verified_view GROUP BY metric',
      'SELECT SUM(value) OVER () FROM clean_verified_view',
      'SELECT LAG(metric) OVER () FROM clean_verified_view GROUP BY metric',
      'SELECT SUM(value) FROM clean_verified_view AS c(metric, real_metric, value) WHERE metric = \'HZ\'',
      'SELECT SUM(value) FROM clean_verified_view WHERE metric = NULL',
    ]) await assert.rejects(()=>runQueryGate(db.conn,sql,{semantic}),semanticRejection,sql);
    const grouped=await runQueryGate(db.conn,'SELECT metric, SUM(SUM(value)) OVER (PARTITION BY METRIC) AS value FROM clean_verified_view GROUP BY metric ORDER BY metric',{semantic});
    assert.deepEqual(grouped.rows,[{metric:'growth_percent',value:15},{metric:'households',value:300}]);
    const partitioned=await runQueryGate(db.conn,'SELECT metric, SUM(value) OVER (PARTITION BY metric) AS value FROM clean_verified_view ORDER BY id',{semantic});
    assert.deepEqual(partitioned.rows.map(r=>r.value),[300,300,15,15]);
    const constrained=await runQueryGate(db.conn,"SELECT SUM(SUM(value)) OVER () AS value FROM clean_verified_view WHERE metric='households' GROUP BY metric",{semantic});
    assert.deepEqual(constrained.rows,[{value:300}]);
    const ordinary=await runQueryGate(db.conn,'SELECT metric, SUM(value) AS value FROM clean_verified_view GROUP BY metric ORDER BY metric',{semantic});
    assert.deepEqual(ordinary.rows,grouped.rows);
  } finally {db.close();}
});
test('every window class rejects schema and catalog qualifiers before engine execution',async()=>{
  const db=await database();
  try {
    for(const expression of ['foo.main.lag(value)','main.lead(value)','main.row_number()','main.rank()']) {
      await assert.rejects(()=>runQueryGate(db.conn,'SELECT '+expression+' OVER () FROM clean_verified_view'),(e:unknown)=>rejected(e) && ((e as ContractError).detail as {stage:string}).stage==='allowlist');
    }
    const result=await runQueryGate(db.conn,'SELECT LAG(value) OVER (ORDER BY id) AS previous FROM clean_verified_view ORDER BY id');
    assert.deepEqual(result.rows.map(r=>r.previous),[null,100,200,5]);
  } finally {db.close();}
});
test('metric filters reject array and scalar configuration values',async()=>{
  const {resolveCacheRoot}=await import('../src/cache.js');
  const path=await import('node:path');
  const dir=fs.mkdtempSync(path.join(resolveCacheRoot(),'metric-filters-'));
  const file=path.join(dir,'clinic.semantic.yaml');
  try {
    for(const filters of [[],['households'],'households',42,true]) {
      fs.writeFileSync(file,JSON.stringify({metrics:{households:{column:'value',dimensions:['metric'],filters}}}));
      assert.throws(()=>loadSemanticConfig(file),rejected);
    }
    fs.writeFileSync(file,JSON.stringify({metrics:{households:{column:'value',dimensions:['metric'],filters:{metric:'households'}}}}));
    const db=await database();
    try {
      const result=await runQueryGate(db.conn,{metric:'households',filters:{}},{semantic:loadSemanticConfig(file)});
      assert.deepEqual(result.rows,[{value:300}]);
    } finally {db.close();}
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('hardening: quoted aggregate bypass, VARCHAR metric TRY_CAST, OOM limits, 512 KiB cap, and comment-trailing SQL',async()=>{
  const {validateGateMcpSql,MAX_RESPONSE_BYTES}=await import('../src/query-gate/index.js');
  const semantic=loadSemanticConfig(fixture+'clinic.semantic.yaml');
  const db=await database();
  try {
    // 1. Quoted uppercase aggregate function names cannot bypass metric_mix_guard
    for(const sql of [
      'SELECT "SUM"(value) FROM clean_verified_view',
      'SELECT "AVG"(value) FROM clean_verified_view',
      'SELECT "Max"(value) FROM clean_verified_view',
    ]) {
      await assert.rejects(
        ()=>runQueryGate(db.conn,sql,{semantic}),
        (e:unknown)=>rejected(e) && ((e as ContractError).detail as {stage?:string})?.stage==='semantic',
        sql,
      );
    }

    // 2. Resource/OOM limits configured before lock_configuration=true
    const settings=await db.conn.runAndReadAll("SELECT name, value FROM duckdb_settings() WHERE name IN ('memory_limit','threads','max_temp_directory_size','enable_external_access','lock_configuration')");
    const map=Object.fromEntries((settings.getRowObjectsJson() as Array<{name:string;value:string}>).map(r=>[r.name,r.value]));
    assert.equal(map.enable_external_access,'false');
    assert.equal(map.lock_configuration,'true');
    assert.equal(Number(map.threads),2);
    assert.match(String(map.memory_limit),/(?:512|488)/i);
    assert.match(String(map.max_temp_directory_size),/^0\b/i);

    // 3. Strict response byte cap fails closed with QUERY_REJECTED
    assert.equal(MAX_RESPONSE_BYTES,512*1024);
    const bigLiteral='A'.repeat(2000);
    await assert.rejects(
      ()=>runQueryGate(db.conn,`SELECT '${bigLiteral}' AS blob FROM range(10)`,{maxResponseBytes:4096}),
      (e:unknown)=>rejected(e) && /byte cap/i.test((e as Error).message),
    );

    // 4. validateGateMcpSql canonicalizes trailing semicolon before inline comment cleanly
    const canon=await validateGateMcpSql('SELECT id, value FROM clean_verified_view LIMIT 2; -- trailing comment');
    assert.ok(canon && !canon.includes(';'));
    await assert.rejects(
      ()=>validateGateMcpSql('SELECT 1 FROM clean_verified_view; DROP TABLE clean_verified_view; -- hide'),
      rejected,
    );
  } finally {db.close();}

  // 5. Registered metric on compiled VARCHAR value column uses strict CAST(NULLIF(TRIM(...),'') AS DOUBLE):
  //    treats empty/whitespace/NULL safely as NULL, and fails closed (QUERY_REJECTED) on non-numeric garbage like '200辆' (M10)
  const vInst=await DuckDBInstance.create(':memory:');
  const vConn=await vInst.connect();
  try {
    await vConn.run('CREATE TABLE clean_verified_view(id VARCHAR, metric VARCHAR, value VARCHAR)');
    await vConn.run("INSERT INTO clean_verified_view VALUES ('1','households','100'),('2','households','200.5'),('3','households','  '),('4','households',''),('5','households',NULL),('6','growth_percent','15%')");
    await lockQueryConnection(vConn);
    const metricRes=await runQueryGate(vConn,{metric:'households',filters:{}},{semantic});
    assert.equal(metricRes.rows[0]?.value,300.5);
  } finally {vConn.closeSync();vInst.closeSync();}

  const dirtyInst=await DuckDBInstance.create(':memory:');
  const dirtyConn=await dirtyInst.connect();
  try {
    await dirtyConn.run('CREATE TABLE clean_verified_view(id VARCHAR, metric VARCHAR, value VARCHAR)');
    await dirtyConn.run("INSERT INTO clean_verified_view VALUES ('1','households','100'),('2','households','200辆')");
    await lockQueryConnection(dirtyConn);
    await assert.rejects(
      ()=>runQueryGate(dirtyConn,{metric:'households',filters:{}},{semantic}),
      rejected,
      'non-numeric string in VARCHAR metric column must fail closed instead of silently dropping row via TRY_CAST',
    );
  } finally {dirtyConn.closeSync();dirtyInst.closeSync();}

  // 6. Pre-locked DuckDB connections with loose memory_limit, threads > 2, or non-zero max_temp_directory_size are rejected (Minor #19)
  for (const looseSetup of [
    ["SET memory_limit = '1GB'", 'SET threads = 2', "SET max_temp_directory_size = '0B'"],
    ["SET memory_limit = '512MB'", 'SET threads = 4', "SET max_temp_directory_size = '0B'"],
    ["SET memory_limit = '512MB'", 'SET threads = 2', "SET max_temp_directory_size = '10MB'"],
  ]) {
    const lInst=await DuckDBInstance.create(':memory:');
    const lConn=await lInst.connect();
    try {
      await lConn.run('CREATE TABLE clean_verified_view(id INTEGER, value DOUBLE)');
      for (const stmt of looseSetup) await lConn.run(stmt);
      await lConn.run('SET enable_external_access = false');
      await lConn.run('SET lock_configuration = true');
      await assert.rejects(
        ()=>runQueryGate(lConn,'SELECT COUNT(*) FROM clean_verified_view'),
        (e:unknown)=>rejected(e) && ((e as ContractError).detail as {stage?:string})?.stage==='engine',
        `expected pre-locked loose config to be rejected: ${looseSetup.join('; ')}`,
      );
    } finally {lConn.closeSync();lInst.closeSync();}
  }
});

test('multi-dimension equivalence groups and nonAdditive rules block unsafe SUM/window SUM and allow safe grain queries',async()=>{
  const {resolveCacheRoot}=await import('../src/cache.js');
  const path=await import('node:path');
  const dir=fs.mkdtempSync(path.join(resolveCacheRoot(),'semantic-equiv-'));
  const semanticPath=path.join(dir,'clinic.semantic.yaml');
  const inst=await DuckDBInstance.create(':memory:');
  const conn=await inst.connect();
  try {
    fs.writeFileSync(semanticPath,JSON.stringify({
      metrics:{
        stat_val:{
          column:'数值',
          dimensions:[['计量单位名称','计量单位代码'],['属性','属性代码']],
          nonAdditive:[
            {dimension:'计量单位名称',values:['%','元/平方米'],equivalentValues:{'计量单位代码':['U02','U03']}},
            {dimension:'属性',values:['同比增长率(%)'],equivalentValues:{'属性代码':['A02']}},
          ],
        },
      },
      templates:{},
    }));
    const semantic=loadSemanticConfig(semanticPath);
    await conn.run('CREATE TABLE clean_verified_view("计量单位名称" VARCHAR,"计量单位代码" VARCHAR,"属性" VARCHAR,"属性代码" VARCHAR,"数值" DOUBLE)');
    await conn.run("INSERT INTO clean_verified_view VALUES ('亿元','U01','绝对值','A01',120),('亿元','U01','绝对值','A01',80),('%','U02','同比增长率(%)','A02',5.5),('元/平方米','U03','平均价格','A03',21000)");
    await lockQueryConnection(conn);

    // 1. Missing an orthogonal dimension rejects AVG/SUM
    await assert.rejects(
      ()=>runQueryGate(conn,'SELECT "计量单位名称", AVG("数值") FROM clean_verified_view GROUP BY "计量单位名称"',{semantic}),
      (e:unknown)=>rejected(e) && ((e as ContractError).detail as {stage?:string})?.stage==='semantic',
    );

    // 2. Grouping/filtering across BOTH equivalence groups with AVG passes (using code columns OR name columns)
    const avgByCodes=await runQueryGate(conn,'SELECT "计量单位代码", "属性代码", AVG("数值") AS avg_v FROM clean_verified_view GROUP BY "计量单位代码", "属性代码" ORDER BY "计量单位代码"',{semantic});
    assert.equal(avgByCodes.rows.length,3);

    // 3. Unfiltered SUM, IN including non-additive '%', OR code-column 'U02'/'U03'/'A02', OR NOT IN missing exclusion, OR window SUM are rejected
    for(const unsafeSql of [
      'SELECT "计量单位名称", "属性", SUM("数值") FROM clean_verified_view GROUP BY "计量单位名称", "属性"',
      'SELECT "计量单位代码", "属性代码", SUM("数值") FROM clean_verified_view GROUP BY "计量单位代码", "属性代码"',
      'SELECT SUM("数值") FROM clean_verified_view WHERE "计量单位名称" = \'%\' AND "属性" = \'绝对值\'',
      'SELECT SUM("数值") FROM clean_verified_view WHERE "计量单位代码" IN (\'U01\', \'U02\') AND "属性代码" = \'A01\'',
      'SELECT SUM("数值") FROM clean_verified_view WHERE "计量单位代码" <> \'U02\' AND "属性" = \'绝对值\'',
      'SELECT SUM("数值") FROM clean_verified_view WHERE "计量单位名称" NOT IN (\'%\') AND "属性" = \'绝对值\'',
      'SELECT "计量单位代码", "属性代码", SUM("数值") OVER (PARTITION BY "计量单位代码", "属性代码") FROM clean_verified_view WHERE "计量单位代码" IN (\'U01\', \'U03\') AND "属性代码" = \'A01\'',
    ]) {
      await assert.rejects(
        ()=>runQueryGate(conn,unsafeSql,{semantic}),
        (e:unknown)=>rejected(e) && /non-additive|metric_mix_guard/i.test((e as Error).message),
        unsafeSql,
      );
    }

    // 4. Positive additive filter (both name AND code columns, equality / IN / GROUP BY + NOT IN / <>) allows SUM and window SUM
    for(const safeSql of [
      'SELECT SUM("数值") AS total_v FROM clean_verified_view WHERE "计量单位名称" = \'亿元\' AND "属性" = \'绝对值\'',
      'SELECT "计量单位代码", "属性代码", SUM("数值") AS total_v FROM clean_verified_view WHERE "计量单位代码" IN (\'U01\') AND "属性代码" <> \'A02\' GROUP BY "计量单位代码", "属性代码"',
      'SELECT "计量单位名称", "属性", SUM("数值") AS total_v FROM clean_verified_view WHERE "计量单位名称" NOT IN (\'%\', \'元/平方米\') AND "属性" NOT IN (\'同比增长率(%)\') GROUP BY "计量单位名称", "属性"',
      'SELECT SUM("数值") OVER () AS total_w FROM clean_verified_view WHERE "计量单位代码" = \'U01\' AND "属性代码" = \'A01\'',
    ]) {
      const ok=await runQueryGate(conn,safeSql,{semantic});
      assert.ok(ok.rows.length>=1,safeSql);
    }

    // 5. Structured query `{ metric, filters }` blocks non-additive filter values and allows safe filter values
    await assert.rejects(
      ()=>runQueryGate(conn,{metric:'stat_val',filters:{'计量单位代码':'U02','属性代码':'A02'}},{semantic}),
      (e:unknown)=>rejected(e) && /non-additive/i.test((e as Error).message),
    );
    const structuredOk=await runQueryGate(conn,{metric:'stat_val',filters:{'计量单位代码':'U01','属性代码':'A01'}},{semantic});
    assert.equal(structuredOk.rows[0]?.value,200);
  } finally {
    conn.closeSync();
    inst.closeSync();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('security regression: strict exclusion matching, nonAdditive count, and maxOffset window/QUALIFY guards',async()=>{
  const {resolveCacheRoot}=await import('../src/cache.js');
  const path=await import('node:path');
  const dir=fs.mkdtempSync(path.join(resolveCacheRoot(),'qg-sec-reg-'));
  const semanticPath=path.join(dir,'clinic.semantic.yaml');
  const inst=await DuckDBInstance.create(':memory:');
  const conn=await inst.connect();
  try {
    fs.writeFileSync(semanticPath,JSON.stringify({
      metrics:{
        stat_val:{
          column:'val',
          dimensions:['stat_type'],
          nonAdditive:[
            {dimension:'stat_type',values:['YoY','同比增幅'],forbiddenAggregates:['sum','total','count','count_star']},
          ],
        },
      },
      templates:{},
    }));
    const semantic=loadSemanticConfig(semanticPath);
    await conn.run('CREATE TABLE clean_verified_view(id INTEGER, stat_type VARCHAR, val DOUBLE)');
    await conn.run("INSERT INTO clean_verified_view VALUES (1,'Count',100),(2,'YoY',25.5),(3,'同比增幅',12.5),(4,'Count',50),(5,'Count',25),(6,'Count',10),(7,'Count',5),(8,'Count',2)");
    await lockQueryConnection(conn);

    // 1. Whitespace/case-mismatched negation predicates must NOT pass nonAdditive SUM/COUNT guard
    for (const bypassSql of [
      "SELECT stat_type, SUM(val) AS s FROM clean_verified_view WHERE stat_type <> 'yoy' AND stat_type <> ' 同比增幅 ' GROUP BY stat_type",
      "SELECT stat_type, SUM(val) AS s FROM clean_verified_view WHERE stat_type NOT IN ('yoy', '同比增幅') GROUP BY stat_type",
      'SELECT COUNT(*) AS cnt FROM clean_verified_view',
      "SELECT stat_type, COUNT(*) AS cnt FROM clean_verified_view WHERE stat_type <> 'yoy' AND stat_type <> '同比增幅' GROUP BY stat_type",
    ]) {
      await assert.rejects(
        ()=>runQueryGate(conn,bypassSql,{semantic}),
        (e:unknown)=>rejected(e) && ((e as ContractError).detail as {stage?:string})?.stage==='semantic',
        `Expected nonAdditive rejection for bypass SQL: ${bypassSql}`,
      );
    }

    // Exact exclusion matches DuckDB literal comparison and passes
    const exactOk=await runQueryGate(
      conn,
      "SELECT stat_type, SUM(val) AS s, COUNT(*) AS cnt FROM clean_verified_view WHERE stat_type <> 'YoY' AND stat_type <> '同比增幅' GROUP BY stat_type",
      {semantic},
    );
    assert.equal(exactOk.rows.length,1);
    assert.equal(exactOk.rows[0]?.s,192);
    assert.equal(Number(exactOk.rows[0]?.cnt),6);

    // 2. ROW_NUMBER / QUALIFY / derived window pagination cannot bypass maxOffset
    for (const windowScrape of [
      'SELECT * FROM clean_verified_view QUALIFY row_number() OVER () > 2',
      'SELECT * FROM (SELECT *, row_number() OVER () AS rn FROM clean_verified_view) t WHERE rn > 2',
      'SELECT * FROM (SELECT *, rank() OVER (ORDER BY id) AS r FROM clean_verified_view) t WHERE r > 2',
      'WITH t AS (SELECT *, count(*) OVER (ORDER BY id) AS rn FROM clean_verified_view) SELECT * FROM t WHERE rn > 2',
    ]) {
      await assert.rejects(
        ()=>runQueryGate(conn,windowScrape,{maxOffset:2}),
        (e:unknown)=>rejected(e) && ((e as ContractError).detail as {stage?:string})?.stage==='allowlist',
        `Expected maxOffset window guard rejection: ${windowScrape}`,
      );
    }

    // Top-level partition aggregate window remains allowed when maxOffset is active
    const topWinOk=await runQueryGate(
      conn,
      'SELECT stat_type, AVG(val) OVER (PARTITION BY stat_type) AS avg_v FROM clean_verified_view WHERE id <= 3 ORDER BY id LIMIT 3',
      {semantic,maxOffset:2},
    );
    assert.equal(topWinOk.rows.length,3);
  } finally {
    conn.closeSync();
    inst.closeSync();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
