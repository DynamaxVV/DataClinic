import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {Value} from 'typebox/value';
import {DataClinicEngine} from '../src/engine.js';
import {ContractError,CapabilityAuthority,caseVersion,canonicalJson,RepairOpSchema,ClinicRuleSchema,PlaceholderSchema,CommandSchema,ALLOWED_TRANSITIONS, type Envelope} from '../src/contracts/index.js';
import {executeCliCommand} from '../src/surfaces/cli.js';
import {executeMcpCommand} from '../src/mcp/read-only-server.js';
const binding={caseId:'case-1',sourceSha256:'a'.repeat(64),caseVersion:'sha256:'+'b'.repeat(64)};
const errorCode=(result:Envelope<unknown>)=>{assert.equal(result.ok,false);return result.ok?undefined:result.error.code;};
test('closed input contracts reject unknown fields and operators; privacy placeholder is base32',()=>{
 assert.equal(Value.Check(CommandSchema,{type:'query',sql:'SELECT 1',principal:'human-operator'}),false);
 assert.equal(Value.Check(CommandSchema,{type:'query',sql:'SELECT 1',limit:1.5}),false);
 assert.equal(Value.Check(RepairOpSchema,{op:'ExecuteSql',sql:'DELETE FROM dataset'}),false);
 assert.equal(Value.Check(RepairOpSchema,{op:'DeduplicateExactRows',findingId:'dup',reason:'exact',columns:['name']}),true);
 assert.equal(Value.Check(ClinicRuleSchema,{type:'arbitrary_sql',sql:'UPDATE dataset'}),false);
 assert.equal(Value.Check(PlaceholderSchema,'{{PHONE_abcdefg2}}'),true);
 assert.equal(Value.Check(PlaceholderSchema,'{{PHONE_12345678}}'),false);
 assert.equal(Value.Check(PlaceholderSchema,'{{PHONE_ABCDEFG2}}'),false);
 assert.deepEqual(ALLOWED_TRANSITIONS.COMPILED,[]);
 assert.equal(ALLOWED_TRANSITIONS.REJECTED.includes('APPROVED'),false);
});
test('case optimistic version ignores display fields, sorts keys recursively, detects evidence changes',()=>{
 const a={...binding,status:'DETECTED',updatedAt:'now',uiHints:{expanded:true},evidence:[{z:2,a:1}]};
 const b={evidence:[{a:1,z:2}],...binding,status:'DETECTED',updatedAt:'later',uiHints:{expanded:false}};
 assert.equal(caseVersion(a),caseVersion(b));
 assert.notEqual(caseVersion(a),caseVersion({...a,evidence:[{z:3,a:1}]}));
 assert.equal(canonicalJson({z:[2,1],a:{b:1,a:0}}),'{"a":{"a":0,"b":1},"z":[2,1]}');
});
test('principal checks run before handlers; rejected requests are chained and persisted without raw input',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dc-contracts-'));
 try{
  let invoked=0;const auditPath=path.join(dir,'audit.jsonl');
  const engine=new DataClinicEngine({auditPath,handlers:{scan:()=>{invoked++;}}});
  assert.equal(errorCode(await engine.execute({type:'scan',sourcePath:'secret.csv'},'downstream-agent')),'CAPABILITY_REQUIRED');
  assert.equal(errorCode(await engine.execute({type:'scan',sourcePath:'secret.csv'},'agent-scanner')),'CAPABILITY_REQUIRED');
  assert.equal(invoked,0);
  assert.equal(errorCode(await engine.execute({type:'query',sql:42},'human-operator')),'SCHEMA_INVALID');
  const entries=engine.auditEntries;assert.equal(entries.length,3);
  assert.equal(entries[1].previousHash,entries[0].entryHash);
  for(const entry of entries){const {entryHash,...body}=entry;assert.equal(entryHash,createHash('sha256').update(canonicalJson(body)).digest('hex'));}
  assert.equal(fs.readFileSync(auditPath,'utf8').includes('secret.csv'),false);
  assert.equal(new DataClinicEngine({auditPath}).auditEntries.length,3);
  fs.appendFileSync(auditPath,'{}\n');assert.throws(()=>new DataClinicEngine({auditPath}),{code:'CHAIN_BROKEN'});
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('one-time capabilities bind purpose, case, source and version, reject expired/tampered/replayed tokens',async()=>{
 let now=100_000;const authority=new CapabilityAuthority(Buffer.alloc(32,7),()=>now);
 assert.throws(()=>authority.issue({...binding,purpose:'allow_expose'},'downstream-agent'));
 let invoked=0;const engine=new DataClinicEngine({authority,handlers:{decide:()=>{invoked++;return {status:'APPROVED',caseVersion:binding.caseVersion};},commit_rule:()=>({committed:true})}});
 const request={type:'decide',...binding,to:'APPROVED',privacyDecision:'allow_expose'};
 assert.equal(errorCode(await engine.execute(request,'human-operator')),'CAPABILITY_REQUIRED');
 const token=authority.issue({...binding,purpose:'allow_expose',to:'APPROVED'},'human-operator');
 assert.equal(errorCode(await engine.execute({...request,caseId:'other',capabilityToken:token},'human-operator')),'CAPABILITY_REQUIRED');
 assert.equal(errorCode(await engine.execute({...request,sourceSha256:'c'.repeat(64),capabilityToken:token},'human-operator')),'CAPABILITY_REQUIRED');
 assert.equal(errorCode(await engine.execute({...request,caseVersion:'sha256:'+'d'.repeat(64),capabilityToken:token},'human-operator')),'CAPABILITY_REQUIRED');
 assert.equal(errorCode(await engine.execute({...request,capabilityToken:token.slice(0,-2)+'zz'},'human-operator')),'CAPABILITY_REQUIRED');
 assert.equal((await engine.execute({...request,capabilityToken:token},'human-operator')).ok,true);
 assert.equal(engine.auditEntries.at(-1)?.jti!==undefined,true);
 assert.equal(errorCode(await engine.execute({...request,capabilityToken:token},'human-operator')),'CAPABILITY_REQUIRED');
 const expiring=authority.issue({...binding,purpose:'allow_expose',to:'APPROVED'},'human-operator',1000);now+=1000;
 assert.equal(errorCode(await engine.execute({...request,capabilityToken:expiring},'human-operator')),'CAPABILITY_REQUIRED');
 const wrongPurpose=authority.issue({...binding,purpose:'force_commit'},'human-operator');
 assert.equal(errorCode(await engine.execute({...request,capabilityToken:wrongPurpose},'human-operator')),'CAPABILITY_REQUIRED');
 assert.equal(invoked,1);
 for(const flags of [{stage:'enforced'},{stage:'canary',force:true}]) assert.equal(errorCode(await engine.execute({type:'commit_rule',...binding,ruleId:'r',...flags},'human-operator')),'CAPABILITY_REQUIRED');
});
test('CLI and MCP adapters return identical errors for the same illegal query, SQL guard errors also use envelope',async()=>{
 const {validateGateMcpSql}=await import('../src/mcp/read-only-server.js');
 const engine=new DataClinicEngine({handlers:{query:c=>c.type==='query'?validateGateMcpSql(c.sql):null}});
 for(const args of [{sql:12},{sql:'SELECT 1',limit:0},{sql:'DELETE FROM clean_verified_view'}]){
  const cli=await executeCliCommand(engine,{type:'query',...args});
  const mcp=await executeMcpCommand(engine,'query_verified_sql',args);
  assert.equal(errorCode(cli),errorCode(mcp));assert.equal(mcp.audit.seq,cli.audit.seq+1);
 }
});
test('consumed capability cannot be reused after restoring the audit chain with the same signing key',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dc-cap-'));
 try{
  const key=Buffer.alloc(32,9),auditPath=path.join(dir,'audit.jsonl');
  const authority=new CapabilityAuthority(key);
  const token=authority.issue({...binding,purpose:'allow_expose',to:'APPROVED'},'human-operator');
  const command={type:'decide',...binding,to:'APPROVED',privacyDecision:'allow_expose',capabilityToken:token};
  const first=new DataClinicEngine({auditPath,authority,handlers:{decide:()=>({status:'APPROVED',caseVersion:binding.caseVersion})}});
  assert.equal((await first.execute(command,'human-operator')).ok,true);
  const restored=new DataClinicEngine({auditPath,authority:new CapabilityAuthority(key),handlers:{decide:()=>{throw new Error('Must never run');}}});
  assert.equal(errorCode(await restored.execute(command,'human-operator')),'CAPABILITY_REQUIRED');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('default scan and compile execute existing deterministic kernels and real MCP uses shared schema/envelope',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dc-engine-'));
 const {GateReadOnlyEngine,createGateMcpServer,createGateFacade}=await import('../src/mcp/read-only-server.js');
 const {Client}=await import('@modelcontextprotocol/sdk/client/index.js');
 const {InMemoryTransport}=await import('@modelcontextprotocol/sdk/inMemory.js');
 let gate:Awaited<ReturnType<typeof GateReadOnlyEngine.open>>|undefined;
 let server:ReturnType<typeof createGateMcpServer>|undefined;
 let client:InstanceType<typeof Client>|undefined;
 try{
  const sourcePath=path.join(dir,'synthetic.csv');fs.writeFileSync(sourcePath,'id,name\n1,Alpha\n2,Beta\n');
  const out=path.join(dir,'out'),engine=new DataClinicEngine();
  const scan=await engine.execute({type:'scan',sourcePath,args:['--out',out]},'human-operator');
  assert.equal(scan.ok,true,JSON.stringify(scan));
  const sourceSha256=createHash('sha256').update(fs.readFileSync(sourcePath)).digest('hex');
  assert.equal(errorCode(await engine.execute({type:'compile',...binding,sourcePath},'human-operator')),'SOURCE_HASH_DRIFT');
  const compile=await engine.execute({type:'compile',...binding,sourceSha256,sourcePath,args:['--out',out,'--report',path.join(out,'report.json')]},'human-operator');
  assert.equal(compile.ok,true,JSON.stringify(compile));
  const {CommandOutputs}=await import('../src/contracts/index.js');
  assert.equal(Value.Check(CommandOutputs.scan,scan),true);
  assert.equal(Value.Check(CommandOutputs.compile,compile),true);
  const ledgerDir=path.join(dir,'ledger');
  gate=await GateReadOnlyEngine.open({duckdbPath:path.join(out,'verified_gate.duckdb'),meteringPath:path.join(ledgerDir,'metering.sqlite')});
  const defaultFacade=createGateFacade(gate);
  assert.equal(errorCode(await defaultFacade.execute({type:'get_case_evidence',caseId:'case-1'},'downstream-agent')),'CAPABILITY_REQUIRED');
  assert.ok(fs.existsSync(path.join(ledgerDir,'engine_audit.jsonl')));
  assert.equal(fs.existsSync(path.join(out,'engine_audit.jsonl')),false);
  const customAudit=path.join(dir,'custom-audit.jsonl');
  const customFacade=createGateFacade(gate,{auditPath:customAudit});
  assert.equal(errorCode(await customFacade.execute({type:'get_case_evidence',caseId:'case-1'},'downstream-agent')),'CAPABILITY_REQUIRED');
  assert.ok(fs.existsSync(customAudit));
  server=createGateMcpServer(gate);client=new Client({name:'contract-test',version:'1'});
  const [ct,st]=InMemoryTransport.createLinkedPair();await server.connect(st);await client.connect(ct);
  const {tools}=await client.listTools();
  assert.equal(tools.some(t=>t.name==='compile'),false);
  assert.equal(tools.some(t=>t.name==='get_case_evidence'),false);
  const queryTool=tools.find(t=>t.name==='query_verified_sql')!;
  const {CommandInputs}=await import('../src/contracts/index.js');
  assert.deepEqual(queryTool.inputSchema,JSON.parse(JSON.stringify(CommandInputs.query)));
  const inspectTool=tools.find(t=>t.name==='inspect_gate_schema')!;
  assert.deepEqual(inspectTool.inputSchema,JSON.parse(JSON.stringify(CommandInputs.inspect_gate_schema)));
  assert.match(inspectTool.description!,/clean_verified_view/);
  assert.match(queryTool.description!,/MAX_ROWS=50/);
  const invalidInspection=await client.callTool({name:'inspect_gate_schema',arguments:{caseId:'case-1'}});
  assert.equal(errorCode(JSON.parse((invalidInspection.content as {text:string}[])[0].text)),'SCHEMA_INVALID');
  const contractRes=await client.callTool({name:'inspect_data_contract',arguments:{}});
  const contractEnv=JSON.parse((contractRes.content as {text:string}[])[0].text);
  assert.equal(contractEnv.ok,true);
  assert.equal(Value.Check(CommandOutputs.inspect_data_contract,contractEnv),true);
  const evidence=await client.callTool({name:'get_case_evidence',arguments:{caseId:'case-1'}});
  assert.equal(errorCode(JSON.parse((evidence.content as {text:string}[])[0].text)),'CAPABILITY_REQUIRED');
  const args={sql:'SELECT 1',limit:0};
  const result=await client.callTool({name:'query_verified_sql',arguments:args});
  const envelope=JSON.parse((result.content as {text:string}[])[0].text);
  assert.equal(errorCode(envelope),errorCode(await executeCliCommand(engine,{type:'query',...args})));
  const success=await client.callTool({name:'query_verified_sql',arguments:{sql:'SELECT COUNT(*) AS n FROM clean_verified_view'}});
  const successEnvelope=JSON.parse((success.content as {text:string}[])[0].text);
  assert.equal(successEnvelope.ok,true);assert.equal(Number(successEnvelope.data.rows[0].n),2);
  assert.equal(Value.Check(CommandOutputs.query,successEnvelope),true);
 }finally{await client?.close();await server?.close();gate?.close();fs.rmSync(dir,{recursive:true,force:true});}
});
test('five rule primitives match the design and reject retired branches',()=>{
 const base={id:'r1',enabled:true,createdAt:'2026-12-04',rationale:'human decision',sourceCaseId:'c1',stage:'canary',backtestSummary:{passed:1,failed:0,contradictions:0}};
 const rules=[
  {type:'sentinel_override',column:'state',excludeTokens:['无']},
  {type:'numeric_guard',column:'count',min:0,max:100,disallowZero:true,disallowSciNotation:true,action:'quarantine'},
  ...['force_exclude','pseudonymize','mask_partial','allow_expose'].map(decision=>({type:'column_privacy_policy',column:'phone',decision})),
  {type:'conflict_routing_policy',findingPattern:'dup-',route:'deduplicate_exact'},
  {type:'metric_mix_guard',valueColumn:'value',dimensionColumn:'unit',requireFilterOnAggregate:true},
 ];
 for(const rule of rules) assert.equal(Value.Check(ClinicRuleSchema,{...base,...rule}),true,JSON.stringify(rule));
 for(const type of ['regex_format_lock','range_bound','cross_col_invariant']) assert.equal(Value.Check(ClinicRuleSchema,{...base,type,column:'count'}),false);
 assert.equal(Value.Check(ClinicRuleSchema,{...base,type:'numeric_guard',column:'count',action:'execute_sql'}),false);
});
test('force commit and enforce require separate steps and capabilities',async()=>{
 const authority=new CapabilityAuthority();let calls=0;
 const engine=new DataClinicEngine({authority,handlers:{commit_rule:c=>{calls++;return {ruleId:'r',stage:c.type==='commit_rule'?c.stage:'draft'};}}});
 const force=authority.issue({...binding,purpose:'force_commit',ruleId:'r',stage:'canary'},'human-operator');
 const request={type:'commit_rule',...binding,ruleId:'r',force:true,stage:'enforced',capabilityToken:force};
 assert.equal(errorCode(await engine.execute(request,'human-operator')),'ILLEGAL_TRANSITION');
 assert.equal(calls,0);
 assert.equal((await engine.execute({...request,stage:'canary'},'human-operator')).ok,true);
 const enforce=authority.issue({...binding,purpose:'enforce_rule',ruleId:'r',stage:'enforced'},'human-operator');
 assert.equal((await engine.execute({...request,force:false,capabilityToken:enforce},'human-operator')).ok,true);
 assert.equal(calls,2);
});
test('non-JSON requests and arbitrary command strings are rejected and audited without raw text',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dc-malformed-'));
 try {
  const auditPath=path.join(dir,'audit.jsonl'),engine=new DataClinicEngine({auditPath});
  const cyclic:Record<string,unknown>={type:'scan',sourcePath:'x'};cyclic.self=cyclic;
  const inputs:unknown[]=[{type:'scan',sourcePath:'x',args:[undefined]},cyclic,1n,()=>{},[undefined],{type:'query',sql:1n},{type:'secret@example.test'}];
  for(const [index,input] of inputs.entries()) {
   const result=await engine.execute(input,'human-operator');
   assert.equal(errorCode(result),'SCHEMA_INVALID');assert.equal(result.audit.seq,index+1);
  }
  const entries=new DataClinicEngine({auditPath}).auditEntries;
  assert.equal(entries.length,inputs.length);
  assert.equal(entries.at(-1)?.command,'invalid');
  assert.equal(fs.readFileSync(auditPath,'utf8').includes('secret@example.test'),false);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('truncated and non-JSON audit records report CHAIN_BROKEN',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dc-broken-'));
 try {
  const auditPath=path.join(dir,'audit.jsonl');
  for(const content of ['not json\n','{"seq":1','{}\n']) {
   fs.writeFileSync(auditPath,content);
   assert.throws(()=>new DataClinicEngine({auditPath}),{code:'CHAIN_BROKEN'});
  }
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('engine passes structured error details and successful caseVersion through the envelope',async()=>{
 const engine=new DataClinicEngine({handlers:{
  decide:()=>({status:'APPROVED',caseVersion:binding.caseVersion}),
  verify:()=>{throw new ContractError('CHAIN_BROKEN','Receipt mismatch',{field:'entryHash'});},
 }});
 const success=await engine.execute({type:'decide',...binding,to:'APPROVED'},'human-operator');
 assert.equal(success.ok&&success.caseVersion,binding.caseVersion);
 const error=await engine.execute({type:'verify',duckdbPath:'x',receiptPath:'receipt.json'},'human-operator');
 assert.equal(errorCode(error),'CHAIN_BROKEN');
 if(!error.ok) assert.deepEqual(error.error.detail,{field:'entryHash'});
});
const cliFile=fileURLToPath(new URL('../src/cli.ts',import.meta.url));
function runCli(cwd:string,args:string[]) {
 return spawnSync(process.execPath,['--no-warnings','--import',import.meta.resolve('tsx/esm'),cliFile,...args],{cwd,encoding:'utf8',timeout:15_000});
}
test('MCP, bench and invalid CLI commands do not create runs in a read-only CWD',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dc-readonly-'));
 try {
  fs.chmodSync(dir,0o555);
  for(const [args,message] of [[['mcp'],'Usage: mcp'],[['bench'],'Usage: bench'],[['unknown'],'Usage: dataclinic']] as const) {
   const result=runCli(dir,[...args]);assert.equal(result.status,1,result.stderr);
   assert.ok(result.stderr.includes(message),result.stderr);
   assert.equal(fs.existsSync(path.join(dir,'runs')),false);
  }
 }finally{fs.chmodSync(dir,0o755);fs.rmSync(dir,{recursive:true,force:true});}
});
test('CLI handles flags before the source, directory inputs, and malformed execute JSON through audited envelopes',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dc-cli-'));
 try {
  const file=path.join(dir,'synthetic.csv');fs.writeFileSync(file,'id,label\n1,Alpha\n');
  const gate=runCli(dir,['gate','--mode','offline',file,'--out',path.join(dir,'output')]);
  assert.equal(gate.status,0,gate.stderr);
  assert.equal(JSON.parse(gate.stdout).ok,true);
  assert.ok(fs.existsSync(path.join(dir,'output','verified_gate.duckdb')));
  const badDirectory=runCli(dir,['gate','--mode','offline',dir]);
  assert.equal(badDirectory.status,1);
  assert.equal(errorCode(JSON.parse(badDirectory.stderr)),'SCHEMA_INVALID');
  for(const args of [['execute'],['execute','{broken']]) {
   const result=runCli(dir,args);assert.equal(result.status,1,result.stderr);
   assert.equal(errorCode(JSON.parse(result.stdout)),'SCHEMA_INVALID');
   assert.equal(result.stderr,'');
  }
  const outEntries=new DataClinicEngine({auditPath:path.join(dir,'output','engine_audit.jsonl')}).auditEntries;
  assert.equal(outEntries.length,1);assert.equal(outEntries[0]?.ok,true);
  const runEntries=new DataClinicEngine({auditPath:path.join(dir,'runs','engine_audit.jsonl')}).auditEntries;
  assert.equal(runEntries.length,3);assert.equal(runEntries.filter(e=>!e.ok).length,3);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('concurrent DataClinicEngine instances lock and tail-reload engine_audit.jsonl without seq collisions or replay',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dc-engine-lock-'));
 try {
  const auditPath=path.join(dir,'engine_audit.jsonl');
  const secret=Buffer.alloc(32,9);
  const authA=new CapabilityAuthority(secret),authB=new CapabilityAuthority(secret);
  const engineA=new DataClinicEngine({auditPath,authority:authA,handlers:{decide:()=>({status:'APPROVED',caseVersion:binding.caseVersion})}});
  const engineB=new DataClinicEngine({auditPath,authority:authB,handlers:{decide:()=>({status:'APPROVED',caseVersion:binding.caseVersion})}});
  const results=await Promise.all([
   engineA.execute({type:'decide',...binding,to:'APPROVED'},'human-operator'),
   engineB.execute({type:'decide',...binding,to:'APPROVED'},'human-operator'),
   engineA.execute({type:'decide',...binding,to:'APPROVED'},'human-operator'),
   engineB.execute({type:'decide',...binding,to:'APPROVED'},'human-operator'),
  ]);
  assert.ok(results.every(r=>r.ok));
  assert.deepEqual(results.map(r=>r.audit.seq).sort((a,b)=>a-b),[1,2,3,4]);
  // Fresh engine verifies unbroken hash chain across all 4 interleaved writes
  const reloaded=new DataClinicEngine({auditPath,authority:new CapabilityAuthority(secret)});
  assert.equal(reloaded.auditEntries.length,4);
  // Cross-instance one-time capability replay is blocked via tail-reload before consumption
  const token=authA.issue({purpose:'allow_expose',...binding,to:'APPROVED'},'human-operator');
  const first=await engineA.execute({type:'decide',...binding,to:'APPROVED',privacyDecision:'allow_expose',capabilityToken:token},'human-operator');
  assert.equal(first.ok,true);
  const replay=await engineB.execute({type:'decide',...binding,to:'APPROVED',privacyDecision:'allow_expose',capabilityToken:token},'human-operator');
  assert.equal(errorCode(replay),'CAPABILITY_REQUIRED');

  // Blocker #4: concurrent cross-engine race with the SAME capabilityToken and async handler must allow strictly 1 execution
  let handlerCalls=0;
  const slowHandler=async()=>{
   handlerCalls+=1;
   await new Promise((r)=>setTimeout(r,60));
   return {status:'APPROVED',caseVersion:binding.caseVersion};
  };
  const raceAuthA=new CapabilityAuthority(secret),raceAuthB=new CapabilityAuthority(secret);
  const raceA=new DataClinicEngine({auditPath,authority:raceAuthA,handlers:{decide:slowHandler}});
  const raceB=new DataClinicEngine({auditPath,authority:raceAuthB,handlers:{decide:slowHandler}});
  const raceToken=raceAuthA.issue({purpose:'allow_expose',...binding,to:'APPROVED'},'human-operator');
  const [resA,resB]=await Promise.all([
   raceA.execute({type:'decide',...binding,to:'APPROVED',privacyDecision:'allow_expose',capabilityToken:raceToken},'human-operator'),
   raceB.execute({type:'decide',...binding,to:'APPROVED',privacyDecision:'allow_expose',capabilityToken:raceToken},'human-operator'),
  ]);
  const winners=[resA,resB].filter((r)=>r.ok);
  const losers=[resA,resB].filter((r)=>!r.ok);
  assert.equal(winners.length,1,'exactly one concurrent caller may consume a one-time capability');
  assert.equal(losers.length,1);
  assert.equal(errorCode(losers[0]),'CAPABILITY_REQUIRED');
  assert.equal(handlerCalls,1,'async handler must execute strictly once for a one-time capability');
  assert.equal(fs.existsSync(`${auditPath}.jti-reserved.json`),false,'reservation sidecar must be cleaned after completion');

  // M13: live-PID audit lock with old mtime must never be stolen
  const lockPath=`${auditPath}.lock`;
  const oldTime=new Date(Date.now()-120_000);
  fs.writeFileSync(lockPath,JSON.stringify({pid:process.pid,lockToken:'live-owner',createdAt:oldTime.toISOString()}));
  fs.utimesSync(lockPath,oldTime,oldTime);
  try {
   await assert.rejects(
    ()=>raceA.execute({type:'decide',...binding,to:'APPROVED'},'human-operator'),
    /Audit log busy/i,
   );
   assert.equal(fs.existsSync(lockPath),true,'live-PID audit lock must not be unlinked');
  } finally {
   fs.rmSync(lockPath,{force:true});
  }

  // R2 B5: dead-PID audit lock recovery serialized via `.recovery` mutex
  const recPath=`${lockPath}.recovery`;
  fs.writeFileSync(lockPath,JSON.stringify({pid:9999999,lockToken:'dead-owner',createdAt:oldTime.toISOString()}));
  fs.writeFileSync(recPath,JSON.stringify({pid:process.pid,lockToken:'active-recovery',createdAt:new Date().toISOString()}));
  try {
   await assert.rejects(
    ()=>raceA.execute({type:'decide',...binding,to:'APPROVED'},'human-operator'),
    /Audit log busy/i,
   );
   assert.equal(fs.existsSync(lockPath),true,'dead audit lock must not be unlinked while another live recovery mutex is held');
  } finally {
   fs.rmSync(recPath,{force:true});
  }
  // Concurrent recovery contention on a dead-PID audit lock succeeds cleanly without breaking chain or leaving lock files
  const [recResA,recResB]=await Promise.all([
   raceA.execute({type:'decide',...binding,to:'APPROVED'},'human-operator'),
   raceB.execute({type:'decide',...binding,to:'APPROVED'},'human-operator'),
  ]);
  assert.equal(recResA.ok,true);
  assert.equal(recResB.ok,true);
  assert.equal(fs.existsSync(lockPath),false);
  assert.equal(fs.existsSync(recPath),false);
  const postRecEngine=new DataClinicEngine({auditPath,authority:new CapabilityAuthority(secret)});
  assert.ok(postRecEngine.auditEntries.length>=8);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('DataClinicEngine default compile forwards --fail-on-pending unless allowPending=true',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dc-engine-allow-pending-'));
 try {
  const { createHash } = await import('node:crypto');
  const csvPath=path.join(dir,'pending.csv');
  fs.writeFileSync(csvPath,'id,is_deleted,val\n1,0,ok\n2,0,ok\n','utf8');
  const sourceSha256=createHash('sha256').update(fs.readFileSync(csvPath)).digest('hex');
  const compileVersion=caseVersion({sourceSha256});
  const engine=new DataClinicEngine();
  const blocked=await engine.execute({
   type:'compile',
   sourcePath:csvPath,
   caseId:'engine-pending-default',
   sourceSha256,
   caseVersion:compileVersion,
   args:['--mode','offline','--no-auto-approve','--out',path.join(dir,'blocked-out')],
  },'human-operator');
  assert.equal(blocked.ok,false);
  if(!blocked.ok) {
   assert.equal(blocked.error.code,'ILLEGAL_TRANSITION');
   assert.match(blocked.error.message,/PENDING_REVIEWS|--fail-on-pending/);
  }
  assert.equal(fs.existsSync(path.join(dir,'blocked-out','verified_gate.duckdb')),false);

  const allowed=await engine.execute({
   type:'compile',
   sourcePath:csvPath,
   caseId:'engine-pending-allowed',
   sourceSha256,
   caseVersion:compileVersion,
   allowPending:true,
   args:['--mode','offline','--no-auto-approve','--out',path.join(dir,'allowed-out')],
  },'human-operator');
  assert.equal(allowed.ok,true);
  assert.equal(fs.existsSync(path.join(dir,'allowed-out','verified_gate.duckdb')),true);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
