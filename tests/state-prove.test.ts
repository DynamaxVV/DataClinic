import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {ALLOWED_TRANSITIONS,CASE_STATUSES,caseVersion,type Case} from '../src/contracts/case.js';
import type {RepairOp} from '../src/contracts/repair.js';
import {transitionCase,assertCompileReadiness,CaseStore,writeManifest,type CaseAudit} from '../src/cases/index.js';
import {trialCandidate,computeResidual,extractControlTotals,controlTotals,selectAndDecide,parsePlaybook,restrictCandidate,searchRunbooks,type Row} from '../src/prove/index.js';
const sourceSha256='a'.repeat(64);
const fresh=(status:Case['status']='DETECTED'):Case=>({caseId:'c1',sourceSha256,status,updatedAt:'now',evidence:[]});
const input=(c:Case)=>({actualSourceSha256:sourceSha256,expectedSourceSha256:sourceSha256,expectedCaseVersion:caseVersion(c),reason:'核对证据后驳回'});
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
 assert.throws(()=>transitionCase(c,'TRIALED',{actualSourceSha256:sourceSha256,expectedSourceSha256:sourceSha256,expectedCaseVersion:version}),{code:'STALE_CASE_VERSION'});assert.equal(c.status,'DETECTED');
 for(const status of CASE_STATUSES) {const c=fresh(status);if(ALLOWED_TRANSITIONS[status].length){assert.throws(()=>transitionCase(c,'TRIALED',{...input(c),actualSourceSha256:'b'.repeat(64),expectedCaseVersion:'bad'}),{code:'SOURCE_HASH_DRIFT'});assert.equal(c.status,'STALE');}}
 const terminal=fresh('COMPILED');assert.throws(()=>transitionCase(terminal,'STALE',{...input(terminal),actualSourceSha256:'b'.repeat(64)}),{code:'ILLEGAL_TRANSITION'});assert.equal(terminal.status,'COMPILED');
});
test('compile readiness requires quarantine IDs for pending and never admits rejected/stale cases',()=>{
 const cases=[fresh('AUTO_APPROVED'),{...fresh('AWAITING_HUMAN'),caseId:'human'},{...fresh('RULE_DRAFTED'),caseId:'rule'}];
 assert.throws(()=>assertCompileReadiness(cases),{code:'ILLEGAL_TRANSITION'});assert.deepEqual(assertCompileReadiness(cases,{allowPending:true}),{readyCaseIds:['c1'],quarantineCaseIds:['human','rule'],archivedCaseIds:[]});
 for(const status of ['STALE','REJECTED','DETECTED','TRIALED'] as const) assert.throws(()=>assertCompileReadiness([fresh(status)],{allowPending:true}),{code:'ILLEGAL_TRANSITION'});
});
test('store reloads optimistic locks, atomically persists drift and audits rejected transitions',()=>fixture(dir=>{
 const file=path.join(dir,'cases_manifest.json'),events:CaseAudit[]=[];writeManifest(file,[fresh()]);
 const a=new CaseStore(file,e=>events.push(e)),b=new CaseStore(file),old=a.getCaseEvidence('c1');
 b.transition('c1','TRIALED',input(old.case));assert.throws(()=>a.transition('c1','TRIALED',input(old.case)),{code:'STALE_CASE_VERSION'});
 const current=a.getCaseEvidence('c1');assert.throws(()=>a.transition('c1','AUTO_APPROVED',{...input(current.case),actualSourceSha256:'b'.repeat(64)}),{code:'SOURCE_HASH_DRIFT'});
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
function parseCsv(text:string):string[][] {
 const result:string[][]=[];let row:string[]=[],cell='',quoted=false;
 for(let i=0;i<text.length;i++) {const c=text[i];if(c==='"') {if(quoted && text[i+1]==='"') {cell+='"';i++;}else quoted=!quoted;}
 else if(!quoted && c===',') {row.push(cell);cell='';}
 else if(!quoted && (c==='\r'||c==='\n')) {if(c==='\r' && text[i+1]==='\n') i++;row.push(cell);result.push(row);row=[];cell='';}
 else cell+=c;}
 if(quoted) throw new Error('Unclosed CSV quote');if(cell || row.length) {row.push(cell);result.push(row);}return result;
}
function golden(name:string,fn:(file:string,expected:{residual:number;status:string;droppedColumns:string[];ambiguous_tie:boolean;reason:string})=>void) {
 const dir=path.resolve('golden/cases',name),{input,expected}=JSON.parse(fs.readFileSync(path.join(dir,'expected.json'),'utf8'));
 const records=parseCsv(fs.readFileSync(path.join(dir,input),'utf8'));
 const [columns,...lines]=records;
 const rows=lines.map((line,i)=>({_row_id:i+1,...Object.fromEntries(line.map((v,j)=>[columns[j],v]))}));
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

test('B-1 quarantine cannot hide real values from drop proof, including all rows and empty snapshots',()=>fixture((dir,file)=>{
 const drop:RepairOp={...base,op:'DropRedundantColumns',columns:['value']};
 for(const predicate of ['1=1',"value='120.0'"]) {
  const result=trialCandidate(file,[{...base,op:'QuarantineRows',conflictKind:'test',selector:{sql:`SELECT _row_id FROM dataset WHERE ${predicate}`}},drop],'id');
  assert.ok(result.residual>0);assert.equal(selectAndDecide([candidate('bypass',result)]).status,'AWAITING_HUMAN');
 }
 const empty=path.join(dir,'empty.sqlite'),db=new DatabaseSync(empty);db.exec('CREATE TABLE dataset (_row_id INTEGER,id TEXT,value TEXT)');db.close();
 const result=trialCandidate(empty,[drop],'id');assert.ok(result.residual>0);assert.equal(result.rollbackVerified,true);
 assert.ok(computeResidual(drop,[],[]).residual>0);
}));
test('B-1 compound normalization then quarantine retains original records and accounts for dedup removals',()=>fixture((_dir,file)=>{
 const result=trialCandidate(file,[normalize('strip_dot_zero'),{...base,op:'QuarantineRows',conflictKind:'test',selector:{sql:'SELECT _row_id FROM dataset WHERE _row_id=1'}},{...base,op:'DeduplicateExactRows',columns:['id']}],'id');
 assert.equal(result.residual,0);assert.equal(result.quarantined[0].value,'120.0');assert.equal(result.rows[0].value,'120');assert.equal(result.rows.length+result.quarantined.length,3);
 const dedupFirst=trialCandidate(file,[{...base,op:'DeduplicateExactRows',columns:['id']},{...base,op:'QuarantineRows',conflictKind:'test',selector:{sql:'SELECT _row_id FROM dataset'}}],'id');
 assert.equal(dedupFirst.residual,0);assert.equal(dedupFirst.rows.length,0);assert.equal(dedupFirst.quarantined.length,3);
}));
test('M-1 rejection audits retain requested target on busy locks, missing cases and corrupt manifests',()=>fixture(dir=>{
 const file=path.join(dir,'cases.json'),events:CaseAudit[]=[];writeManifest(file,[fresh()]);const store=new CaseStore(file,e=>events.push(e));
 fs.writeFileSync(file+'.lock','busy');assert.throws(()=>store.transition('c1','TRIALED',input(fresh())),{code:'STALE_CASE_VERSION'});assert.throws(()=>writeManifest(file,[fresh('APPROVED')]),{code:'STALE_CASE_VERSION'});assert.equal(store.read()[0].status,'DETECTED');fs.unlinkSync(file+'.lock');
 assert.throws(()=>store.transition('missing','APPROVED',input(fresh())),{code:'SCHEMA_INVALID'});
 fs.writeFileSync(file,'{broken');assert.throws(()=>store.read(),{code:'SCHEMA_INVALID'});assert.throws(()=>store.transition('c1','QUARANTINED',input(fresh())),{code:'SCHEMA_INVALID'});
 assert.deepEqual(events.map(e=>[e.to,e.code]),[['TRIALED','STALE_CASE_VERSION'],['APPROVED','SCHEMA_INVALID'],['QUARANTINED','SCHEMA_INVALID']]);
 writeManifest(file,[fresh()]);const bytes=fs.readFileSync(file);
 for(const value of [NaN,Infinity,()=>1,undefined]) assert.throws(()=>writeManifest(file,[{...fresh(),evidence:[value]}]),{code:'SCHEMA_INVALID'});
 assert.deepEqual(fs.readFileSync(file),bytes);
 let locked=false;
 const audited=new CaseStore(file,()=>{const metadata=JSON.parse(fs.readFileSync(file+'.lock','utf8'));assert.equal(metadata.pid,process.pid);assert.ok(Number.isFinite(Date.parse(metadata.createdAt)));locked=true;assert.equal(store.read()[0].status,'DETECTED');fs.unlinkSync(file+'.lock');});
 audited.transition('c1','TRIALED',input(fresh()));assert.equal(locked,true);assert.equal(store.read()[0].status,'TRIALED');assert.equal(fs.readdirSync(dir).some(n=>n.endsWith('.tmp')),false);
}));
test('M-2 client hash mismatch cannot poison cases; real drift marks every same-source nonterminal',()=>fixture(dir=>{
 const file=path.join(dir,'cases.json'),events:CaseAudit[]=[];
 const cases=[fresh(),{...fresh('APPROVED'),caseId:'sibling'},{...fresh('COMPILED'),caseId:'terminal'},{...fresh(),caseId:'other',sourceSha256:'c'.repeat(64)}];
 writeManifest(file,cases);const store=new CaseStore(file,e=>events.push(e)),bytes=fs.readFileSync(file);
 assert.throws(()=>store.transition('c1','TRIALED',{...input(cases[0]),expectedSourceSha256:'b'.repeat(64)}),{code:'SOURCE_HASH_DRIFT'});assert.deepEqual(fs.readFileSync(file),bytes);
 assert.throws(()=>store.transition('c1','TRIALED',{...input(cases[0]),actualSourceSha256:'bad'}),{code:'SCHEMA_INVALID'});assert.deepEqual(fs.readFileSync(file),bytes);
 assert.throws(()=>store.transition('c1','TRIALED',{...input(cases[0]),actualSourceSha256:'b'.repeat(64)}),{code:'SOURCE_HASH_DRIFT'});
 assert.deepEqual(store.read().map(c=>c.status),['STALE','STALE','COMPILED','DETECTED']);assert.equal(events.at(-1)!.to,'TRIALED');assert.equal(events.at(-1)!.resultingStatus,'STALE');
}));
test('M-3 compile uses a closed whitelist before pending and checks a single current source',()=>{
 for(const status of ['COMPILED','STALE','REJECTED','DETECTED','TRIALED','FUTURE'] as Case['status'][]) {
  assert.throws(()=>assertCompileReadiness([fresh('AWAITING_HUMAN'),fresh(status)],{allowPending:true}),{code:'ILLEGAL_TRANSITION'});
 }
 assert.throws(()=>assertCompileReadiness([fresh('APPROVED'),{...fresh('ARCHIVED'),sourceSha256:'b'.repeat(64)}]),{code:'SOURCE_HASH_DRIFT'});
 assert.throws(()=>assertCompileReadiness([fresh('APPROVED')],{actualSourceSha256:'b'.repeat(64)}),{code:'SOURCE_HASH_DRIFT'});
 assert.deepEqual(assertCompileReadiness([fresh('APPROVED')],{actualSourceSha256:sourceSha256}),{readyCaseIds:['c1'],quarantineCaseIds:[],archivedCaseIds:[]});
});
test('M-4 trims strings only, accounts for all dedup columns and rejects false residual proofs',()=>fixture((dir,file)=>{
 const native=path.join(dir,'native.sqlite'),db=new DatabaseSync(native);db.exec("CREATE TABLE dataset (_row_id INTEGER,id TEXT,value,note);INSERT INTO dataset VALUES(1,'a',120,NULL),(2,'b',' x ',NULL)");db.close();
 const trimmed=trialCandidate(native,[normalize('trim_whitespace')],'id');assert.equal(trimmed.rows[0].value,120);assert.equal(trimmed.rows[1].value,'x');assert.equal(trimmed.rowsChanged,1);
 assert.ok(computeResidual(normalize('trim_whitespace'),[{_row_id:1,value:120}],[{_row_id:1,value:'120'}]).residual>0);
 assert.ok(computeResidual(normalize('trim_whitespace'),[{_row_id:1,value:' x '}],[{_row_id:1,value:' x'}]).residual>0);
 const dedup:RepairOp={...base,op:'DeduplicateExactRows',columns:['id']},result=trialCandidate(file,[dedup],'id');
 assert.ok(result.columns.includes('note'));assert.equal(selectAndDecide([candidate('dedup',result)],{restrictions:[{never_autofix:{column:'note'},reason:'Do not merge notes'}]}).status,'AWAITING_HUMAN');
 const row={_row_id:1,id:'a'};assert.equal(computeResidual(dedup,[row],[row,row,row],[row]).residual,3);
 const drop=trialCandidate(native,[{...base,op:'DropRedundantColumns',columns:['note','note']}],'id');assert.equal(drop.residual,0);assert.deepEqual(drop.cellDiffSamples,[]);
 const mapping:RepairOp={...base,op:'MapDictionaryValue',column:'value',mapping:{x:'y'}};
 assert.ok(computeResidual(mapping,[{_row_id:1,value:'x'}],[{_row_id:1,value:'z'}]).residual>0);
}));
test('M-4 selectors validate empty projection and SQLite errors but allow semicolons within literals',()=>fixture((_dir,file)=>{
 const q=(sql:string):RepairOp=>({...base,op:'QuarantineRows',conflictKind:'test',selector:{sql}});
 for(const sql of ['SELECT value FROM dataset WHERE 0','SELECT absent FROM dataset','SELECT _row_id FROM dataset; DELETE FROM dataset','SELECT _row_id FROM dataset /* unclosed']) assert.throws(()=>trialCandidate(file,[q(sql)],'id'),{code:'SCHEMA_INVALID'});
 assert.throws(()=>trialCandidate(file,[],'missing'),{code:'SCHEMA_INVALID'});
 const result=trialCandidate(file,[q("SELECT _row_id FROM dataset WHERE 'a;b'='a;b'; -- one statement")],'id');assert.equal(result.quarantined.length,3);assert.equal(result.residual,0);
 const mismatch=trialCandidate(file,[q("SELECT CAST(_row_id AS TEXT) AS _row_id FROM dataset")],'id');assert.equal(mismatch.quarantined.length,0);
 const map=trialCandidate(file,[{...base,op:'MapDictionaryValue',column:'value',mapping:{'120.0':'130'},whereSql:'_row_id=1 OR _row_id=3'}],'id');assert.equal(map.rows[0].value,'130');assert.equal(map.rows[1].value,'120.0');
}));
test('M-5 playbook comments, empty lists and strict objects resist malformed or non-JSON restrictions',()=>{
 assert.deepEqual(parsePlaybook('  restrictions: [] # none\n'),{restrictions:[]});
 const book=parsePlaybook(' restrictions: # local\n - never_autofix: { column: "a#b" } # comment\n reason: "keep # literal"\n - escalate_if_ratio_over: 0.5 # threshold');assert.equal(book.restrictions[0].never_autofix!.column,'a#b');assert.equal(book.restrictions[0].reason,'keep # literal');
 for(const text of ['{broken','restrictions:\n - escalate_if_rows_changed_over:   # blank','{"restrictions":[[]]}','{"restrictions":[{}]}','{"restrictions":[{"reason":"none"}]}','{"restrictions":[{"escalate_if_ratio_over":1.01}]}']) assert.throws(()=>parsePlaybook(text),{code:'SCHEMA_INVALID'});
 const c={riskTier:'auto' as const,columns:['a#b'],rowsChanged:1,changeRatio:0.1};let getterCalled=false;
 const unsafe=Object.defineProperty({},'restrictions',{enumerable:true,get(){getterCalled=true;return [];}});
 assert.throws(()=>restrictCandidate(c,unsafe as Parameters<typeof restrictCandidate>[1]),{code:'SCHEMA_INVALID'});assert.equal(getterCalled,false);
 assert.throws(()=>restrictCandidate(c,{restrictions:[{escalate_if_ratio_over:NaN}]}),{code:'SCHEMA_INVALID'});
 const decision=selectAndDecide([{...c,id:'c',residual:0,fingerprint:'x'}],book);assert.equal(decision.restrictionReasons[0].reason,'keep # literal');assert.deepEqual(decision.reasons,['RESTRICTED_BY_PLAYBOOK']);
});
test('M-6 local retrieval bounds roots, depth, files and bytes and recalls single Han characters',()=>fixture(dir=>{
 const root=path.join(dir,'books');fs.mkdirSync(root);fs.writeFileSync(path.join(root,'a.md'),'核查原始记录');fs.writeFileSync(path.join(root,'b.txt'),'核查次要记录');fs.writeFileSync(path.join(root,'large.md'),'核'.repeat(100));
 for(const sub of ['deep','.git','node_modules']) {fs.mkdirSync(path.join(root,sub));fs.writeFileSync(path.join(root,sub,'hidden.md'),'核查隐藏记录');}
 fs.symlinkSync(root,path.join(dir,'root-link'));fs.symlinkSync(path.join(root,'a.md'),path.join(root,'linked.md'));
 assert.throws(()=>searchRunbooks(path.join(dir,'root-link'),'核'),{code:'SCHEMA_INVALID'});
 const matches=searchRunbooks(root,'核',10,{maxDepth:0,maxFileBytes:40});assert.deepEqual(matches.map(m=>m.file).sort(),['a.md','b.txt']);assert.ok(matches.every(m=>!path.isAbsolute(m.file)));
 assert.equal(searchRunbooks(root,'核',10,{maxFiles:1}).length,1);assert.equal(searchRunbooks(root,'核',10,{maxTotalBytes:Buffer.byteLength('核查原始记录')}).length,1);
 assert.deepEqual(searchRunbooks(root,'核',10,{maxFileBytes:1}),[]);
}));
test('Minor candidate validation, escalation explanations, overflow and quoted CRLF CSV',()=>fixture((dir,file)=>{
 const c={id:'a',residual:0,rowsChanged:0,changeRatio:0,fingerprint:'x',riskTier:'auto' as const,columns:[]};
 for(const invalid of [{...c,id:' '},{...c,columns:null},{...c,changeRatio:1.01}]) assert.throws(()=>selectAndDecide([invalid as typeof c]),{code:'SCHEMA_INVALID'});
 assert.deepEqual(selectAndDecide([{...c,riskTier:'escalate'}]).reasons,['RISK_REQUIRES_HUMAN']);
 assert.equal(selectAndDecide([{...c,id:'ä'},{...c,id:'z'}]).selected.id,'z');
 const large=path.join(dir,'overflow.sqlite'),db=new DatabaseSync(large);db.exec('CREATE TABLE dataset (_row_id INTEGER,value REAL); INSERT INTO dataset VALUES(1,1e308),(2,1e308)');db.close();assert.throws(()=>extractControlTotals(large),{code:'SCHEMA_INVALID'});
 assert.throws(()=>extractControlTotals(file,'missing'),{code:'SCHEMA_INVALID'});
 assert.throws(()=>controlTotals([{_row_id:1}], '_row_id', ['missing']),{code:'SCHEMA_INVALID'});
 assert.deepEqual(parseCsv('id,note\r\n1,"a,b"\r\n2,"a""b\r\nc"\r\n'),[['id','note'],['1','a,b'],['2','a"b\r\nc']]);
}));
test('Round 2 polish: ARCHIVED excluded from readyCaseIds, trailing-slash symlink rejected, closed empty playbook, custom sentinel escalates',()=>fixture(dir=>{
 const ready=assertCompileReadiness([
  {...fresh('APPROVED'),caseId:'c1'},
  {...fresh('ARCHIVED'),caseId:'c2'},
  {...fresh('AWAITING_HUMAN'),caseId:'c3'},
 ],{allowPending:true,actualSourceSha256:sourceSha256});
 assert.deepEqual(ready,{readyCaseIds:['c1'],quarantineCaseIds:['c3'],archivedCaseIds:['c2']});
 const root=path.join(dir,'books-r2');fs.mkdirSync(root);fs.writeFileSync(path.join(root,'a.md'),'𠀀核查');
 fs.symlinkSync(root,path.join(dir,'root-link-r2'));
 assert.throws(()=>searchRunbooks(path.join(dir,'root-link-r2')+path.sep,'核'),{code:'SCHEMA_INVALID'});
 const hits=searchRunbooks(root,'𠀀核');assert.equal(hits.length,1);
 assert.throws(()=>parsePlaybook('restrictions: []\n- escalate_if_ratio_over: 0.5\n'),{code:'SCHEMA_INVALID'});
 assert.deepEqual(parsePlaybook('restrictions:   [] # empty\n'),{restrictions:[]});
 const book=parsePlaybook('restrictions:\n - escalate_if_ratio_over: 0.2\n   reason: "foo\\"" # comment\n');
 assert.equal(book.restrictions[0].reason,'foo\\"');
 const customOp:RepairOp={...base,op:'NormalizeColumnFormat',column:'value',rule:'sentinel_to_null',sentinelValues:['真实业务值']};
 const customRes=computeResidual(customOp,[{_row_id:1,value:'真实业务值'}],[{_row_id:1,value:null}]);
 assert.equal(customRes.residual,0);assert.equal(customRes.riskTier,'escalate');
}));

test('Proof sandbox alignment: Drop-before-Dedup hoist, TEXT affinity, whitespace->NULL, 暂无*/excludeSentinels, strip_dot_zero, CDC drop, QuarantineRows raw+never_autofix, and control-totals guards',()=>fixture(dir=>{
 // 1. [DropRedundantColumns, DeduplicateExactRows] hoists DeduplicateExactRows before DropRedundantColumns without crashing
 const compoundFile=path.join(dir,'compound.sqlite');
 {
  const db=new DatabaseSync(compoundFile);
  db.exec("CREATE TABLE dataset (_row_id INTEGER PRIMARY KEY, id TEXT, code TEXT, note TEXT, cdc_op_time TEXT); INSERT INTO dataset VALUES (1,'a','007.0','暂无配建','2026-01-01'),(2,'a','007.0','暂无配建','2026-01-01'),(3,'b','  ','无','2026-01-02'),(4,'c',' 120.0000 ','暂无自定义说明','2026-01-03')");
  db.close();
 }
 const hoisted=trialCandidate(compoundFile,[
  {...base,op:'DropRedundantColumns',columns:['cdc_op_time']},
  {...base,op:'DeduplicateExactRows',columns:['id','code','note','cdc_op_time']},
 ],'id');
 assert.equal(hoisted.residual,0,'non-empty CDC column drop + hoisted dedup must have zero residual');
 assert.equal(hoisted.rows.length,3);
 assert.equal('cdc_op_time' in hoisted.rows[0],false);

 // 2. TEXT affinity preserves leading zeros ("007.0" -> "007"), strip_dot_zero only strips 1-3 zeros ("120.0000" unchanged), trim_whitespace turns blank into NULL
 const normRes=trialCandidate(compoundFile,[
  {...base,op:'NormalizeColumnFormat',column:'code',rule:'trim_whitespace'},
  {...base,op:'NormalizeColumnFormat',column:'code',rule:'strip_dot_zero'},
 ],'id');
 assert.equal(normRes.residual,0);
 assert.equal(normRes.rows.find(r=>r._row_id===1)?.code,'007');
 assert.equal(normRes.rows.find(r=>r._row_id===3)?.code,null);
 assert.equal(normRes.rows.find(r=>r._row_id===4)?.code,'120.0000');

 // Residual rejects leading-zero stripping ("007" -> "7" or "007.0" -> "7") and 4-zero strip ("120.0000" -> "120")
 assert.ok(computeResidual(normalize('strip_dot_zero'),[{_row_id:1,value:'007'}],[{_row_id:1,value:'7'}]).residual>0);
 assert.ok(computeResidual(normalize('strip_dot_zero'),[{_row_id:1,value:'007.0'}],[{_row_id:1,value:'7'}]).residual>0);
 assert.ok(computeResidual(normalize('strip_dot_zero'),[{_row_id:1,value:'120.0000'}],[{_row_id:1,value:'120'}]).residual>0);

 // 3. sentinel_to_null respects 暂无* prefix and excludeSentinels
 const sentRes=trialCandidate(compoundFile,[
  {...base,op:'NormalizeColumnFormat',column:'note',rule:'sentinel_to_null',excludeSentinels:['无']},
 ],'id');
 assert.equal(sentRes.residual,0);
 assert.equal(sentRes.rows.find(r=>r._row_id===1)?.note,null,'暂无配建 matches 暂无* prefix');
 assert.equal(sentRes.rows.find(r=>r._row_id===4)?.note,null,'暂无自定义说明 matches 暂无* prefix');
 assert.equal(sentRes.rows.find(r=>r._row_id===3)?.note,'无','excludeSentinels preserves 无');

 // 4. MapDictionaryValue trims keys and rejects unsafe whereSql SQLi
 const mapRes=trialCandidate(compoundFile,[
  {...base,op:'MapDictionaryValue',column:'code',mapping:{'120.0000':'120'}},
 ],'id');
 assert.equal(mapRes.residual,0);
 assert.equal(mapRes.rows.find(r=>r._row_id===4)?.code,'120');
 assert.throws(
  ()=>trialCandidate(compoundFile,[
   {...base,op:'MapDictionaryValue',column:'code',mapping:{'007.0':'7'},whereSql:'1=1 UNION SELECT _row_id FROM dataset'},
  ],'id'),
  {code:'SCHEMA_INVALID'},
 );

 // 5. QuarantineRows evaluates against untouched raw dataset (survives earlier DropRedundantColumns) and extracts referenced columns for playbook never_autofix
 const qAfterDrop=trialCandidate(compoundFile,[
  {...base,op:'DropRedundantColumns',columns:['cdc_op_time']},
  {...base,op:'QuarantineRows',conflictKind:'entity_topology',selector:{sql:'SELECT _row_id FROM dataset WHERE "cdc_op_time" = \'2026-01-03\''}},
 ],'id');
 assert.equal(qAfterDrop.residual,0);
 assert.equal(qAfterDrop.quarantined.length,1);
 assert.ok(qAfterDrop.columns.includes('cdc_op_time'));
 const qOnly=trialCandidate(compoundFile,[
  {...base,op:'QuarantineRows',conflictKind:'entity_topology',selector:{sql:'SELECT _row_id FROM dataset WHERE "code" = \'007.0\''}},
 ],'id');
 assert.ok(qOnly.columns.includes('code'));
 const pb=parsePlaybook('restrictions:\n  - never_autofix: { column: code }\n');
 assert.equal(selectAndDecide([candidate('q',qOnly)],pb).status,'AWAITING_HUMAN');

  // 6. controlTotals guards against JS Infinity/NaN and hex/octal/Infinity string coercion
 assert.throws(()=>controlTotals([{_row_id:1,id:'a',val:Infinity}],'id',['val']),{code:'SCHEMA_INVALID'});
 assert.throws(()=>controlTotals([{_row_id:1,id:'a',val:NaN}],'id',['val']),{code:'SCHEMA_INVALID'});
 const hexTotals=controlTotals([{_row_id:1,id:'a',hex:'0x10',inf:'Infinity',bin:'0b10',dec:'12.5'}],'id',['hex','inf','bin','dec']);
 assert.equal(hexTotals.numericSums.hex,undefined,'hex string must not coerce to numeric sum');
 assert.equal(hexTotals.numericSums.inf,undefined,'Infinity string must not coerce to numeric sum');
 assert.equal(hexTotals.numericSums.bin,undefined,'binary string must not coerce to numeric sum');
 assert.equal(hexTotals.numericSums.dec,12.5);

 // 7. R1 M4/M5: [NormalizeColumnFormat, DeduplicateExactRows] runs dedup on untouched raw rows so repairs cannot manufacture synthetic duplicates
 const noSynthFile=path.join(dir,'no-synth-dup.sqlite');
 {
  const db=new DatabaseSync(noSynthFile);
  db.exec("CREATE TABLE dataset (_row_id INTEGER PRIMARY KEY, id TEXT, value TEXT); INSERT INTO dataset VALUES (1,'a','120'),(2,'a','120.0')");
  db.close();
 }
 const noSynth=trialCandidate(noSynthFile,[
  {...base,op:'NormalizeColumnFormat',column:'value',rule:'strip_dot_zero'},
  {...base,op:'DeduplicateExactRows',columns:['id','value']},
 ],'id');
 assert.equal(noSynth.residual,0);
 assert.equal(noSynth.rows.length,2,'repairs must not manufacture fake duplicates before DeduplicateExactRows');
 assert.deepEqual(noSynth.rows.map(r=>r.value),['120','120']);

 // 8. R1 M6: QuarantineRows selector column extraction matches SQLite case-insensitively (uppercase "CODE" / CODE triggers never_autofix for lowercase code)
 for (const sql of [
  'SELECT _row_id FROM dataset WHERE "CODE" = \'007.0\'',
  'SELECT _row_id FROM dataset WHERE CODE = \'007.0\'',
 ]) {
  const qUpper=trialCandidate(compoundFile,[
   {...base,op:'QuarantineRows',conflictKind:'entity_topology',selector:{sql}},
  ],'id');
  assert.ok(qUpper.columns.includes('code'),`expected canonical lowercase 'code' in extracted columns for: ${sql}`);
  assert.equal(selectAndDecide([candidate('q-ci',qUpper)],pb).status,'AWAITING_HUMAN');
 }

 // 9. R2 M9: Quarantine ALWAYS runs before DeduplicateExactRows (2 identical rows: quarantine row 1 keeps row 2, 0 deduplicated)
 //    and MapDictionaryValue normalizes whitespace-bearing mapping keys consistently & rejects conflicting trimmed keys
 const identicalTwoFile=path.join(dir,'identical-two.sqlite');
 {
  const db=new DatabaseSync(identicalTwoFile);
  db.exec("CREATE TABLE dataset (_row_id INTEGER PRIMARY KEY, id TEXT, value TEXT); INSERT INTO dataset VALUES (1,'a',' 120.0 '),(2,'a',' 120.0 ')");
  db.close();
 }
 const qBeforeDedup=trialCandidate(identicalTwoFile,[
  {...base,op:'DeduplicateExactRows',columns:['id','value']},
  {...base,op:'QuarantineRows',conflictKind:'test',selector:{sql:'SELECT _row_id FROM dataset WHERE _row_id=1'}},
 ],'id');
 assert.equal(qBeforeDedup.residual,0);
 assert.equal(qBeforeDedup.quarantined.length,1);
 assert.equal(qBeforeDedup.rows.length,1,'QuarantineRows must run before DeduplicateExactRows so row 2 survives instead of being deduped');

 const trimmedKeyMap=trialCandidate(identicalTwoFile,[
  {...base,op:'MapDictionaryValue',column:'value',mapping:{' 120.0 ':'120'}},
 ],'id');
 assert.equal(trimmedKeyMap.residual,0);
 assert.deepEqual(trimmedKeyMap.rows.map(r=>r.value),['120','120']);
 assert.throws(
  ()=>trialCandidate(identicalTwoFile,[
   {...base,op:'MapDictionaryValue',column:'value',mapping:{'120.0':'120',' 120.0 ':'999'}},
  ],'id'),
  {code:'SCHEMA_INVALID'},
 );

 // 10. R3 M11: MapDictionaryValue trims ASCII spaces (0x20) only, preserving tabs ('\tA\t') identically to SQL TRIM
 const tabFile=path.join(dir,'tab-trim.sqlite');
 {
  const db=new DatabaseSync(tabFile);
  db.exec("CREATE TABLE dataset (_row_id INTEGER PRIMARY KEY, id TEXT, value TEXT)");
  const ins=db.prepare("INSERT INTO dataset VALUES (?, ?, ?)");
  ins.run(1,'a','\tA\t');
  ins.run(2,'b','  A  ');
  db.close();
 }
 const asciiTrimTrial=trialCandidate(tabFile,[
  {...base,op:'MapDictionaryValue',column:'value',mapping:{A:'Alpha'}},
 ],'id');
 assert.equal(asciiTrimTrial.residual,0);
 assert.equal(asciiTrimTrial.rows.find(r=>r._row_id===1)?.value,'\tA\t','tabs must not be trimmed by ASCII-space MapDictionaryValue');
 assert.equal(asciiTrimTrial.rows.find(r=>r._row_id===2)?.value,'Alpha');
 const tabKeyTrial=trialCandidate(tabFile,[
  {...base,op:'MapDictionaryValue',column:'value',mapping:{' \tA\t ':'Tabbed',A:'Alpha'}},
 ],'id');
 assert.equal(tabKeyTrial.residual,0);
 assert.equal(tabKeyTrial.rows.find(r=>r._row_id===1)?.value,'Tabbed');
 assert.equal(tabKeyTrial.rows.find(r=>r._row_id===2)?.value,'Alpha');
}));

test('R2 M11 & M12: rule-specific suppression in reconcileStudioCases and ARCHIVED fingerprint reopen without duplicates',async()=>{
 const {reconcileStudioCases}=await import('../src/state-machine.js');
 const {createRuleDraft}=await import('../src/rules/schema.js');

 const makeGateCase=(overrides:Partial<import('../src/types.js').GateCaseFile>={}):import('../src/types.js').GateCaseFile=>({
  caseId:'case-001-nonai-dup-pk-id',
  findingId:'nonai-dup-pk-id',
  sourceSha256,
  kind:'entity_topology',
  severity:'high',
  routingGate:'hold_for_human',
  status:'pending_review',
  title:'主键冲突',
  columns:['id'],
  affectedCount:2,
  findingFingerprint:'fp-v1',
  options:[{key:'Q',label:'隔离',ops:[{op:'QuarantineRows',findingId:'nonai-dup-pk-id',conflictKind:'entity_topology',selector:{type:'ids',rowIds:[1,2]},reason:'conflict'}]}],
  selectedOptionKey:null,
  approvedOps:[],
  actor:'unassigned',
  updatedAt:'2026-12-06T00:00:00Z',
  ...overrides,
 });

 // M11: unrelated active rule MUST NOT allow dropping a missing COMPILED/APPROVED/QUARANTINED case
 const missingCompiled:Case={
  caseId:'case-001-nonai-dup-pk-id',
  findingId:'nonai-dup-pk-id',
  sourceSha256,
  status:'COMPILED',
  updatedAt:'2026-12-06T00:00:00Z',
  uiHints:{columns:['id']},
 };
 const unrelatedRule={
  ...createRuleDraft({id:'r-unrelated',type:'sentinel_override',column:'备注',excludeTokens:['无'],rationale:'无关规则'}),
  stage:'enforced' as const,
 };
 const nonSkipRoutingRule={
  ...createRuleDraft({id:'r-quarantine-only',type:'conflict_routing_policy',findingPattern:'nonai-dup-pk-',route:'quarantine',rationale:'非skip路由不会隐藏病灶'}),
  stage:'enforced' as const,
 };
 assert.throws(
  ()=>reconcileStudioCases([missingCompiled],[],{activeRules:[unrelatedRule]}),
  {code:'ILLEGAL_TRANSITION'},
 );
 assert.throws(
  ()=>reconcileStudioCases([missingCompiled],[],{activeRules:[nonSkipRoutingRule]}),
  {code:'ILLEGAL_TRANSITION'},
 );

 // Matching active skip rule cleanly suppresses the missing COMPILED case
 const matchingSkipRule={
  ...createRuleDraft({id:'r-skip-pk',type:'conflict_routing_policy',findingPattern:'nonai-dup-pk-',route:'skip',rationale:'跳过该主键冲突'}),
  stage:'enforced' as const,
 };
 const suppressedOk=reconcileStudioCases([missingCompiled],[],{activeRules:[matchingSkipRule]});
 assert.equal(suppressedOk.cases.length,0);

 // M12: ARCHIVED case with SAME affectedCount (2 === 2) but CHANGED findingFingerprint MUST reopen and NOT retain stale ARCHIVED
 const archivedSameCountDiffFp:Case={
  caseId:'case-001-nonai-dup-pk-id',
  findingId:'nonai-dup-pk-id',
  sourceSha256,
  status:'ARCHIVED',
  updatedAt:'2026-12-06T00:00:00Z',
  uiHints:{affectedCount:2,findingFingerprint:'fp-v1'},
 };
 const baselineV2=makeGateCase({affectedCount:2,findingFingerprint:'fp-v2'});
 const reopenedRes=reconcileStudioCases([archivedSameCountDiffFp],[baselineV2]);
 assert.equal(reopenedRes.cases.length,1,'must not retain stale ARCHIVED alongside reopened pending_review');
 assert.equal(reopenedRes.cases[0].status,'pending_review');
 assert.equal(reopenedRes.newCases.length,1);
 assert.equal(reopenedRes.reconciledStudioCases.length,1);
 assert.equal(reopenedRes.reconciledStudioCases[0].status,'AWAITING_HUMAN');

 // Second pass when caller persisted both stale ARCHIVED and reopened APPROVED case: drop superseded ARCHIVED without duplicating or reopening again
 const reopenedApproved:Case={
  caseId:reopenedRes.newCases[0].caseId,
  findingId:'nonai-dup-pk-id',
  sourceSha256,
  status:'QUARANTINED',
  updatedAt:'2026-12-06T00:01:00Z',
  uiHints:{affectedCount:2,findingFingerprint:'fp-v2',selectedOptionKey:'Q'},
 };
 const secondPass=reconcileStudioCases([archivedSameCountDiffFp,reopenedApproved],[baselineV2]);
 assert.equal(secondPass.cases.length,1,'superseded ARCHIVED must not duplicate active reopened case');
 assert.equal(secondPass.cases[0].status,'quarantined');
 assert.equal(secondPass.newCases.length,0,'must not re-open an already-reopened finding');
 assert.equal(secondPass.reconciledStudioCases.length,1);

 // R3 M5: exact isFindingSuppressedByActiveRules matching for numeric_guard (min-only must NOT suppress sci-notation or zero-sentinel)
 const missingSciCompiled:Case={
  caseId:'case-sci-amt',
  findingId:'nonai-sci-notation-金额',
  sourceSha256,
  status:'COMPILED',
  updatedAt:'2026-12-06T00:00:00Z',
  uiHints:{columns:['金额']},
 };
 const missingZeroCompiled:Case={
  caseId:'case-zero-amt',
  findingId:'nonai-zero-sentinel-金额',
  sourceSha256,
  status:'COMPILED',
  updatedAt:'2026-12-06T00:00:00Z',
  uiHints:{columns:['金额']},
 };
 const minOnlyGuard={
  ...createRuleDraft({id:'ng-min-only',type:'numeric_guard',column:'金额',min:0,action:'quarantine',rationale:'金额非负'}),
  stage:'enforced' as const,
 };
 const disallowZeroTrueGuard={
  ...createRuleDraft({id:'ng-disallow-zero',type:'numeric_guard',column:'金额',disallowZero:true,action:'quarantine',rationale:'禁止0'}),
  stage:'enforced' as const,
 };
 const allowZeroGuard={
  ...createRuleDraft({id:'ng-allow-zero',type:'numeric_guard',column:'金额',min:0,disallowZero:false,action:'hold_for_human',rationale:'允许0'}),
  stage:'enforced' as const,
 };
 const allowSciGuard={
  ...createRuleDraft({id:'ng-allow-sci',type:'numeric_guard',column:'金额',min:0,disallowSciNotation:false,action:'hold_for_human',rationale:'允许科学计数法'}),
  stage:'enforced' as const,
 };
 assert.throws(()=>reconcileStudioCases([missingSciCompiled],[],{activeRules:[minOnlyGuard]}),{code:'ILLEGAL_TRANSITION'});
 assert.throws(()=>reconcileStudioCases([missingZeroCompiled],[],{activeRules:[minOnlyGuard]}),{code:'ILLEGAL_TRANSITION'});
 assert.throws(()=>reconcileStudioCases([missingZeroCompiled],[],{activeRules:[disallowZeroTrueGuard]}),{code:'ILLEGAL_TRANSITION'});
 assert.throws(()=>reconcileStudioCases([missingSciCompiled],[],{activeRules:[allowZeroGuard]}),{code:'ILLEGAL_TRANSITION'});
 assert.equal(reconcileStudioCases([missingZeroCompiled],[],{activeRules:[allowZeroGuard]}).cases.length,0);
 assert.equal(reconcileStudioCases([missingSciCompiled],[],{activeRules:[allowSciGuard]}).cases.length,0);

 // R3 M6: stale APPROVED / QUARANTINED / COMPILED decisions whose findingFingerprint shifted are invalidated & reopened as pending_review
 for (const staleStatus of ['APPROVED','QUARANTINED','COMPILED'] as const) {
  const staleDecision:Case={
   caseId:`case-stale-${staleStatus}`,
   findingId:'nonai-dup-pk-id',
   sourceSha256,
   status:staleStatus,
   updatedAt:'2026-12-06T00:00:00Z',
   uiHints:{affectedCount:2,findingFingerprint:'fp-v1',selectedOptionKey:'Q'},
  };
  const invRes=reconcileStudioCases([staleDecision],[baselineV2]);
  assert.equal(invRes.cases.length,1,`stale ${staleStatus} must not stay alongside reopened case`);
  assert.equal(invRes.cases[0].status,'pending_review',`stale ${staleStatus} must be invalidated to pending_review`);
  assert.equal(invRes.newCases.length,1);
  assert.equal(invRes.reconciledStudioCases.length,1);
  assert.equal(invRes.reconciledStudioCases[0].status,'AWAITING_HUMAN');
 }

 // R3 Minor #15: multiple ARCHIVED records for the same findingId deduplicate cleanly
 const archivedStale1:Case={
  caseId:'case-arch-1',
  findingId:'nonai-dup-pk-id',
  sourceSha256,
  status:'ARCHIVED',
  updatedAt:'2026-12-06T00:00:00Z',
  uiHints:{affectedCount:2,findingFingerprint:'fp-v0'},
 };
 const archivedStale2:Case={
  caseId:'case-arch-2',
  findingId:'nonai-dup-pk-id',
  sourceSha256,
  status:'ARCHIVED',
  updatedAt:'2026-12-06T00:01:00Z',
  uiHints:{affectedCount:2,findingFingerprint:'fp-v1'},
 };
 const archivedMatching:Case={
  caseId:'case-arch-3',
  findingId:'nonai-dup-pk-id',
  sourceSha256,
  status:'ARCHIVED',
  updatedAt:'2026-12-06T00:02:00Z',
  uiHints:{affectedCount:2,findingFingerprint:'fp-v2'},
 };
 // Prefer matching ARCHIVED when present (1 retained, 0 reopened)
 const dedupMatchRes=reconcileStudioCases([archivedStale1,archivedMatching,archivedStale2],[baselineV2]);
 assert.equal(dedupMatchRes.cases.length,1);
 assert.equal(dedupMatchRes.cases[0].status,'skipped');
 assert.equal(dedupMatchRes.newCases.length,0);
 assert.equal(dedupMatchRes.reconciledStudioCases.length,1);
 assert.equal(dedupMatchRes.reconciledStudioCases[0].caseId,'case-arch-3');
 // When all ARCHIVED entries are stale, reopen at most ONE pending_review and drop duplicates
 const dedupStaleRes=reconcileStudioCases([archivedStale1,archivedStale2],[baselineV2]);
 assert.equal(dedupStaleRes.cases.length,1);
 assert.equal(dedupStaleRes.cases[0].status,'pending_review');
 assert.equal(dedupStaleRes.newCases.length,1);
 assert.equal(dedupStaleRes.reconciledStudioCases.length,1);

 // R4 M2: AUTO_APPROVED case must reopen to pending_review if baseline now requires hold_for_human OR drifted
 const autoBaseHold=makeGateCase({
  caseId:'case-auto-sent',
  findingId:'nonai-sentinel-备注',
  routingGate:'hold_for_human',
  affectedCount:4,
  findingFingerprint:'fp-auto-1',
  options:[{key:'A',label:'归一化',ops:[{op:'NormalizeColumnFormat',findingId:'nonai-sentinel-备注',column:'备注',rule:'sentinel_to_null',reason:'sentinel'}]}],
 });
 const persistedAuto:Case={
  caseId:'case-auto-sent',
  findingId:'nonai-sentinel-备注',
  sourceSha256,
  status:'AUTO_APPROVED',
  updatedAt:'2026-12-06T00:00:00Z',
  uiHints:{affectedCount:4,findingFingerprint:'fp-auto-1',selectedOptionKey:'A'},
 };
 const autoHoldRes=reconcileStudioCases([persistedAuto],[autoBaseHold]);
 assert.equal(autoHoldRes.cases.length,1);
 assert.equal(autoHoldRes.cases[0].status,'pending_review','AUTO_APPROVED must reopen when baseline routingGate becomes hold_for_human');
 assert.equal(autoHoldRes.newCases.length,1);
 assert.equal(autoHoldRes.reconciledStudioCases.length,1);
 assert.equal(autoHoldRes.reconciledStudioCases[0].status,'AWAITING_HUMAN');

 const autoBaseDrifted=makeGateCase({
  caseId:'case-auto-sent',
  findingId:'nonai-sentinel-备注',
  routingGate:'auto_recommend',
  affectedCount:4,
  findingFingerprint:'fp-auto-2',
  options:[{key:'A',label:'归一化',ops:[{op:'NormalizeColumnFormat',findingId:'nonai-sentinel-备注',column:'备注',rule:'sentinel_to_null',reason:'sentinel'}]}],
 });
 const autoDriftRes=reconcileStudioCases([persistedAuto],[autoBaseDrifted]);
 assert.equal(autoDriftRes.cases.length,1);
 assert.equal(autoDriftRes.cases[0].status,'pending_review','AUTO_APPROVED must reopen when findingFingerprint drifted');
 assert.equal(autoDriftRes.newCases.length,1);

 const autoBaseValid=makeGateCase({
  caseId:'case-auto-sent',
  findingId:'nonai-sentinel-备注',
  routingGate:'auto_recommend',
  affectedCount:4,
  findingFingerprint:'fp-auto-1',
  options:[{key:'A',label:'归一化',ops:[{op:'NormalizeColumnFormat',findingId:'nonai-sentinel-备注',column:'备注',rule:'sentinel_to_null',reason:'sentinel'}]}],
 });
 const autoKeepRes=reconcileStudioCases([persistedAuto],[autoBaseValid]);
 assert.equal(autoKeepRes.cases.length,1);
 assert.equal(autoKeepRes.cases[0].status,'approved_auto');
 assert.equal(autoKeepRes.newCases.length,0);

 // R4 Minor #4: affectedCount mismatch MUST still trigger drift even when findingFingerprint strings match
 const sameFpDiffCount:Case={
  caseId:'case-same-fp-diff-cnt',
  findingId:'nonai-dup-pk-id',
  sourceSha256,
  status:'QUARANTINED',
  updatedAt:'2026-12-06T00:00:00Z',
  uiHints:{affectedCount:99,findingFingerprint:'fp-v2',selectedOptionKey:'Q'},
 };
 const diffCountRes=reconcileStudioCases([sameFpDiffCount],[baselineV2]);
 assert.equal(diffCountRes.cases.length,1);
 assert.equal(diffCountRes.cases[0].status,'pending_review','affectedCount mismatch must trigger drift even if findingFingerprint matches');
 assert.equal(diffCountRes.newCases.length,1);
});
