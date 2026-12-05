import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {Value} from 'typebox/value';
import {DataClinicEngine} from '../src/engine.js';
import {CapabilityAuthority,caseVersion,canonicalJson,RepairOpSchema,ClinicRuleSchema,PlaceholderSchema,CommandSchema,ALLOWED_TRANSITIONS, type Envelope} from '../src/contracts/index.js';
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
 assert.equal(Value.Check(PlaceholderSchema,'{{PHONE_ABCDEFG2}}'),true);
 assert.equal(Value.Check(PlaceholderSchema,'{{PHONE_12345678}}'),false);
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
 const token=authority.issue({...binding,purpose:'allow_expose'},'human-operator');
 assert.equal(errorCode(await engine.execute({...request,caseId:'other',capabilityToken:token},'human-operator')),'CAPABILITY_REQUIRED');
 assert.equal(errorCode(await engine.execute({...request,sourceSha256:'c'.repeat(64),capabilityToken:token},'human-operator')),'CAPABILITY_REQUIRED');
 assert.equal(errorCode(await engine.execute({...request,caseVersion:'sha256:'+'d'.repeat(64),capabilityToken:token},'human-operator')),'CAPABILITY_REQUIRED');
 assert.equal(errorCode(await engine.execute({...request,capabilityToken:token.slice(0,-2)+'zz'},'human-operator')),'CAPABILITY_REQUIRED');
 assert.equal((await engine.execute({...request,capabilityToken:token},'human-operator')).ok,true);
 assert.equal(engine.auditEntries.at(-1)?.jti!==undefined,true);
 assert.equal(errorCode(await engine.execute({...request,capabilityToken:token},'human-operator')),'CAPABILITY_REQUIRED');
 const expiring=authority.issue({...binding,purpose:'allow_expose'},'human-operator',1000);now+=1000;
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
  const token=authority.issue({...binding,purpose:'allow_expose'},'human-operator');
  const command={type:'decide',...binding,to:'APPROVED',privacyDecision:'allow_expose',capabilityToken:token};
  const first=new DataClinicEngine({auditPath,authority,handlers:{decide:()=>({status:'APPROVED',caseVersion:binding.caseVersion})}});
  assert.equal((await first.execute(command,'human-operator')).ok,true);
  const restored=new DataClinicEngine({auditPath,authority:new CapabilityAuthority(key),handlers:{decide:()=>{throw new Error('Must never run');}}});
  assert.equal(errorCode(await restored.execute(command,'human-operator')),'CAPABILITY_REQUIRED');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('default scan and compile execute existing deterministic kernels and real MCP uses shared schema/envelope',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dc-engine-'));
 const {GateReadOnlyEngine,createGateMcpServer}=await import('../src/mcp/read-only-server.js');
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
  gate=await GateReadOnlyEngine.open({duckdbPath:path.join(out,'verified_gate.duckdb')});
  server=createGateMcpServer(gate);client=new Client({name:'contract-test',version:'1'});
  const [ct,st]=InMemoryTransport.createLinkedPair();await server.connect(st);await client.connect(ct);
  const {tools}=await client.listTools();
  assert.equal(tools.some(t=>t.name==='compile'),false);
  const queryTool=tools.find(t=>t.name==='query_verified_sql')!;
  const {CommandInputs}=await import('../src/contracts/index.js');
  assert.deepEqual(queryTool.inputSchema,JSON.parse(JSON.stringify(CommandInputs.query)));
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
