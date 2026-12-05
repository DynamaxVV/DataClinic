import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {ALLOWED_TRANSITIONS,CASE_STATUSES,caseVersion,type Case} from '../src/contracts/case.js';
import type {RepairOp} from '../src/contracts/repair.js';
import {transitionCase,assertCompileReadiness,CaseStore,writeManifest,type CaseAudit} from '../src/cases/index.js';
import {trialCandidate,computeResidual,extractControlTotals,selectAndDecide,parsePlaybook,restrictCandidate,searchRunbooks,type Row} from '../src/prove/index.js';
const sourceSha256='a'.repeat(64);
const fresh=(status:Case['status']='DETECTED'):Case=>({caseId:'c1',sourceSha256,status,updatedAt:'now',evidence:[]});
const input=(c:Case)=>({sourceSha256,expectedCaseVersion:caseVersion(c),reason:'核对证据后驳回'});
const base={findingId:'f1',reason:'synthetic proof'};
const normalize=(rule:'strip_dot_zero'|'trim_whitespace'|'sentinel_to_null'):RepairOp=>({...base,op:'NormalizeColumnFormat',column:'value',rule});
function fixture(fn:(dir:string,file:string)=>void, data:Row[]=[{_row_id:1,id:'a',value:'120.0',note:'未知'},{_row_id:2,id:'a',value:'120.0',note:'未知'},{_row_id:3,id:'b',value:'  x  ',note:'暂无信息'}]) {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dc-proof-')),file=path.join(dir,'snapshot.sqlite');
 try {const db=new DatabaseSync(file),cols=Object.keys(data[0]);db.exec('CREATE TABLE dataset ('+cols.map(c=>'"'+c+'"'+(c==='_row_id'?' INTEGER PRIMARY KEY':' TEXT')).join(',')+')');const insert=db.prepare('INSERT INTO dataset VALUES ('+cols.map(()=>'?').join(',')+')');for(const r of data) insert.run(...cols.map(c=>r[c]));db.close();fn(dir,file);} finally {fs.rmSync(dir,{recursive:true,force:true});}
}
const candidate=(id:string,result:ReturnType<typeof trialCandidate>)=>({id,...result});
test('every allowed edge and forbidden edge obeys the contract, terminal states remain closed',()=>{
 for(const from of CASE_STATUSES) for(const to of CASE_STATUSES) {
  const c=fresh(from),before=structuredClone(c);
  if(ALLOWED_TRANSITIONS[from].includes(to)) assert.equal(transitionCase(c,to,input(c)).status,to);
  else {assert.throws(()=>transitionCase(c,to,input(c)),{code:'ILLEGAL_TRANSITION'});assert.deepEqual(c,before);}
 }
 const c=fresh('AWAITING_HUMAN');assert.throws(()=>transitionCase(c,'REJECTED',{...input(c),reason:' '}),{code:'ILLEGAL_TRANSITION'});
 transitionCase(c,'REJECTED',input(c));assert.throws(()=>transitionCase(c,'COMPILED',input(c)),{code:'ILLEGAL_TRANSITION'});
 transitionCase(c,'RULE_DRAFTED',input(c));transitionCase(c,'ARCHIVED',input(c));assert.equal(c.status,'ARCHIVED');
});
test('stale versions reject untouched; source drift wins and marks every nonterminal stale',()=>{
 const c=fresh(),version=caseVersion(c);c.evidence!.push({newEvidence:true});
 assert.throws(()=>transitionCase(c,'TRIALED',{sourceSha256,expectedCaseVersion:version}),{code:'STALE_CASE_VERSION'});assert.equal(c.status,'DETECTED');
 for(const status of CASE_STATUSES) {const c=fresh(status);if(ALLOWED_TRANSITIONS[status].length){assert.throws(()=>transitionCase(c,'TRIALED',{...input(c),sourceSha256:'b'.repeat(64),expectedCaseVersion:'bad'}),{code:'SOURCE_HASH_DRIFT'});assert.equal(c.status,'STALE');}}
 const terminal=fresh('COMPILED');assert.throws(()=>transitionCase(terminal,'STALE',{...input(terminal),sourceSha256:'b'.repeat(64)}),{code:'ILLEGAL_TRANSITION'});assert.equal(terminal.status,'COMPILED');
});
test('compile readiness requires quarantine IDs for pending and never admits rejected/stale cases',()=>{
 const cases=[fresh('AUTO_APPROVED'),{...fresh('AWAITING_HUMAN'),caseId:'human'},{...fresh('RULE_DRAFTED'),caseId:'rule'}];
 assert.throws(()=>assertCompileReadiness(cases),{code:'ILLEGAL_TRANSITION'});assert.deepEqual(assertCompileReadiness(cases,{allowPending:true}),['human','rule']);
 for(const status of ['STALE','REJECTED','DETECTED','TRIALED'] as const) assert.throws(()=>assertCompileReadiness([fresh(status)],{allowPending:true}),{code:'ILLEGAL_TRANSITION'});
});
test('store reloads optimistic locks, atomically persists drift and audits rejected transitions',()=>fixture(dir=>{
 const file=path.join(dir,'cases_manifest.json'),events:CaseAudit[]=[];writeManifest(file,[fresh()]);
 const a=new CaseStore(file,e=>events.push(e)),b=new CaseStore(file),old=a.getCaseEvidence('c1');
 b.transition('c1','TRIALED',input(old.case));assert.throws(()=>a.transition('c1','TRIALED',input(old.case)),{code:'STALE_CASE_VERSION'});
 const current=a.getCaseEvidence('c1');assert.throws(()=>a.transition('c1','AUTO_APPROVED',{...input(current.case),sourceSha256:'b'.repeat(64)}),{code:'SOURCE_HASH_DRIFT'});
 assert.equal(b.read()[0].status,'STALE');assert.deepEqual(events.map(e=>e.code),['STALE_CASE_VERSION','SOURCE_HASH_DRIFT']);
 assert.equal(fs.readdirSync(dir).some(n=>/\.(tmp|lock)$/.test(n)),false);
 writeManifest(file,[fresh()]);const fail=new CaseStore(file,()=>{throw new Error('audit unavailable');});assert.throws(()=>fail.transition('c1','TRIALED',input(fresh())),/audit unavailable/);assert.equal(a.read()[0].status,'DETECTED');
 fs.writeFileSync(file+'.lock','busy');assert.throws(()=>a.transition('c1','TRIALED',input(fresh())),{code:'STALE_CASE_VERSION'});
}));
test('snapshot controls include full-row dedup hashes, groups, numeric sums and catalog mismatches',()=>fixture((_dir,file)=>{
 const totals=extractControlTotals(file,'id',{rowCount:4,fields:['id','value','missing']});
 assert.equal(totals.rowCount,3);assert.equal(totals.primaryKeySet.length,2);assert.equal(totals.rowContentHashSet.length,2);assert.equal(totals.nonNullCount.note,3);assert.equal(totals.groupCounts.id['"a"'],2);assert.equal(totals.catalogMismatch!.rowCount,true);assert.deepEqual(totals.catalogMismatch!.fields,['missing']);
 assert.equal(extractControlTotals(file,'id').numericSums._row_id,undefined);
 const numeric=path.join(_dir,'numeric.sqlite'),db=new DatabaseSync(numeric);db.exec("CREATE TABLE dataset (_row_id INTEGER,id TEXT,value TEXT);INSERT INTO dataset VALUES (1,'a','12.5'),(2,'b','7.5')");db.close();assert.equal(extractControlTotals(numeric,'id').numericSums.value,20);
}));
test('all five operators trial in SAVEPOINT, full content dedup preserves distinct conflicting rows; disk unchanged',()=>fixture((_dir,file)=>{
 const bytes=fs.readFileSync(file);
 const ops:RepairOp[]=[normalize('strip_dot_zero'),normalize('trim_whitespace'),{...base,op:'DeduplicateExactRows',columns:['id']},{...base,op:'DropRedundantColumns',columns:['note']}];
 const result=trialCandidate(file,ops,'id');assert.equal(result.residual,0);assert.equal(result.rows.length,2);assert.equal(result.rows[0].value,'120');assert.equal(result.rows[1].value,'x');assert.equal(result.rollbackVerified,true);assert.equal(result.cellDiffSamples.some(d=>d.before==='120.0' && d.after==='120'),true);
 const sentinel=trialCandidate(file,[{...base,op:'NormalizeColumnFormat',column:'note',rule:'sentinel_to_null'}],'id');assert.ok(sentinel.rows.every(r=>r.note===null));assert.equal(sentinel.residual,0);
 const map=trialCandidate(file,[{...base,op:'MapDictionaryValue',column:'value',mapping:{'120.0':'200'}}],'id');assert.equal(map.riskTier,'escalate');assert.equal(map.rowsChanged,2);assert.equal(selectAndDecide([candidate('map',map)]).status,'AWAITING_HUMAN');
 const mixed=trialCandidate(file,[...ops,{...base,op:'MapDictionaryValue',column:'value',mapping:{x:'y'}}],'id');assert.equal(mixed.riskTier,'escalate');
 assert.deepEqual(fs.readFileSync(file),bytes);
 assert.throws(()=>trialCandidate(file,[{...base,op:'QuarantineRows',conflictKind:'test',selector:{sql:'DELETE FROM dataset RETURNING _row_id'}}]),{code:'SCHEMA_INVALID'});
 assert.throws(()=>trialCandidate(file,[normalize('trim_whitespace'),{...base,op:'DropRedundantColumns',columns:['absent']}]),{code:'SCHEMA_INVALID'});assert.deepEqual(fs.readFileSync(file),bytes);
}));
test('independent residual verifier catches tampering and collateral edits for every promise',()=>{
 const before:Row[]=[{_row_id:1,id:'a',value:'120.0',note:'unknown business text'}];
 for(const [op,next] of [[normalize('strip_dot_zero'),{...before[0],value:'121'}],[normalize('trim_whitespace'),{...before[0],value:'120'}],[normalize('sentinel_to_null'),{...before[0],value:null}]] as const) assert.ok(computeResidual(op,before,[next]).residual>0);
 assert.ok(computeResidual(normalize('strip_dot_zero'),before,[{...before[0],value:'120',id:'b'}]).residual>0);
 assert.ok(computeResidual({...base,op:'DropRedundantColumns',columns:['note']},before,[{_row_id:1,id:'a',value:'120.0'}]).residual>0);
 assert.ok(computeResidual(normalize('strip_dot_zero'),[{_row_id:1,value:'9007199254740993.0'}],[{_row_id:1,value:'9007199254740992'}]).residual>0);
 const dedup:RepairOp={...base,op:'DeduplicateExactRows',columns:['id']};
 assert.ok(computeResidual(dedup,before,[]).residual>0);assert.ok(computeResidual(dedup,before,[...before,...before]).residual>0);
 const q:RepairOp={...base,op:'QuarantineRows',conflictKind:'test',selector:{sql:'SELECT _row_id FROM dataset'}};
 assert.equal(computeResidual(q,before,[],before).residual,0);assert.ok(computeResidual(q,before,[],[{...before[0],value:'999'}]).residual>0);assert.ok(computeResidual(q,before,before,before).residual>0);
});
function golden(name:string,fn:(file:string,expected:any)=>void) {
 const dir=path.resolve('golden/cases',name),{input,expected}=JSON.parse(fs.readFileSync(path.join(dir,'expected.json'),'utf8'));
 const [header,...lines]=fs.readFileSync(path.join(dir,input),'utf8').trim().split('\n'),columns=header.split(',');
 const rows=lines.map((line,i)=>({_row_id:i+1,...Object.fromEntries(line.split(',').map((v,j)=>[columns[j],v]))}));
 fixture((_dir,file)=>fn(file,expected),rows);
}
test('GC-003 all-sentinel columns can be removed automatically with zero residual',()=>golden('GC-003-all-sentinel-columns',(file,expected)=>{
 const result=trialCandidate(file,[{...base,op:'DropRedundantColumns',columns:expected.droppedColumns}],'id');assert.equal(result.residual,expected.residual);assert.equal(selectAndDecide([candidate('drop',result)]).status,expected.status);assert.equal('note' in result.rows[0],false);
}));
test('GC-004 retain-first and retain-last via quarantine both conserve rows but must escalate different fingerprints',()=>golden('GC-004-dup-pk-ambiguous-tie',(file,expected)=>{
 const make=(id:number)=>trialCandidate(file,[{...base,op:'QuarantineRows',conflictKind:'duplicate-key',selector:{sql:`SELECT _row_id FROM dataset WHERE _row_id=${id}`}}],'id');
 const first=make(2),last=make(1);assert.equal(first.residual,0);assert.equal(last.residual,0);assert.notEqual(first.fingerprint,last.fingerprint);
 const result=selectAndDecide([candidate('first',first),candidate('last',last)]);assert.equal(result.status,expected.status);assert.equal(result.ambiguous_tie,expected.ambiguous_tie);assert.ok(result.reasons.includes(expected.reason));assert.equal(result.tiedCandidates.length,2);
 const dedup=trialCandidate(file,[{...base,op:'DeduplicateExactRows',columns:['id']}],'id');assert.equal(dedup.rows.length,2);
}));
test('minimum residual beats edit count, no-op wins same-fingerprint ties, different fingerprints always escalate',()=>{
 const c={id:'a',residual:0,rowsChanged:1,changeRatio:0.5,fingerprint:'a',riskTier:'auto' as const,columns:['value']};
 assert.equal(selectAndDecide([c,{...c,id:'noop',rowsChanged:0}]).selected.id,'noop');
 assert.equal(selectAndDecide([c,{...c,id:'bad',residual:1,rowsChanged:0}]).selected.id,'a');
 assert.equal(selectAndDecide([c,{...c,id:'other',rowsChanged:0,fingerprint:'b'}]).ambiguous_tie,true);
 assert.equal(selectAndDecide([{...c,residual:1}]).status,'AWAITING_HUMAN');
});
test('playbook parses documented YAML/JSON and only tightens, including boundary values',()=>{
 const p=parsePlaybook('restrictions:\n  - never_autofix: { column: 坐标经度 }\n    reason: 人工核对\n  - escalate_if_rows_changed_over: 500\n  - escalate_if_ratio_over: 0.05\n');
 assert.deepEqual(parsePlaybook(JSON.stringify(p)),p);
 const c={riskTier:'auto' as const,columns:['value'],rowsChanged:500,changeRatio:0.05};assert.equal(restrictCandidate(c,p).riskTier,'auto');
 for(const restricted of [{...c,columns:['坐标经度']},{...c,rowsChanged:501},{...c,changeRatio:0.051}]) {const r=restrictCandidate(restricted,p);assert.equal(r.riskTier,'escalate');assert.equal(r.reasons[0].code,'RESTRICTED_BY_PLAYBOOK');}
 assert.equal(restrictCandidate({...c,riskTier:'escalate'},{restrictions:[]}).riskTier,'escalate');
 for(const text of ['restrictions:\n  - allow_autofix: true','{"restrictions":[{"riskTier":"auto"}]}','restrictions:\n  - escalate_if_rows_changed_over: -1','restrictions:\n  - escalate_if_ratio_over: NaN']) assert.throws(()=>parsePlaybook(text),{code:'SCHEMA_INVALID'});
});
test('local BM25 returns unchanged Chinese/English paragraphs and ignores symlinks/unsupported files',()=>fixture(dir=>{
 fs.writeFileSync(path.join(dir,'manual.md'),'# 数据核查\n\n重复主键需要人工核对，不得猜测泊位数。\n\nExact duplicates preserve content hashes.\n');fs.writeFileSync(path.join(dir,'noise.txt'),'Weather forecast\n');fs.symlinkSync(path.join(dir,'manual.md'),path.join(dir,'link.md'));fs.writeFileSync(path.join(dir,'ignored.json'),'重复主键');
 const chinese=searchRunbooks(dir,'重复主键');assert.equal(chinese.length,1);assert.equal(chinese[0].line,3);assert.equal(chinese[0].text,'重复主键需要人工核对，不得猜测泊位数。');
 assert.match(searchRunbooks(dir,'exact duplicates')[0].text,/content hashes/);assert.deepEqual(searchRunbooks(dir,'unmatched'),[]);
}));
