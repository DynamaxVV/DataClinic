import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,stat,readdir,chmod} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Value} from 'typebox/value';
import {PlaceholderSchema} from '../src/contracts/privacy.js';
import {ContractError} from '../src/contracts/envelope.js';
import {columnRules,valueRules,validIdCard,validBankCard,validPhone,KnownValues,mergeSpans,pseudonym,pseudonymizeColumn,loadOrCreateKey,applyColumnDecision,PrivacyChain,buildRedactedOutboundPayload,ner,NerCache,createAstrLinkRuntime,pullAstrLinkModel,verifyAstrLinkModel,aggregateBio,wordPiece} from '../src/privacy/index.js';
const key=Buffer.alloc(32,7), temp=()=>mkdtemp(join(tmpdir(),'dc-privacy-'));
test('real checksum/date/segment validation and numeric negative controls',()=>{
 assert.ok(validIdCard('11010519491231002X'));assert.ok(!validIdCard('110105194912310021'));assert.ok(!validIdCard('110105199902300023'));
 assert.ok(validBankCard('4111111111111111'));assert.ok(!validBankCard('4111111111111112'));
 assert.ok(validPhone('13800138000'));assert.ok(!validPhone('14100138000'));
 for(const c of ['订单号','证书号','金额','哈希']){assert.deepEqual(columnRules('13800138000',c),[]);assert.deepEqual(valueRules('13800138000',c),[]);}
 for(const t of ['订单号：13800138000','证书号13800138000','13800138000元','ab13800138000cd','2048 位','/users/13800138000'])assert.deepEqual(valueRules(t),[],t);
 assert.equal(valueRules('电话13800138000')[0].kind,'PHONE');assert.equal(valueRules('固话010-12345678')[0].kind,'PHONE');assert.equal(columnRules('4111111111111111','银行卡')[0].kind,'BANK_CARD');
});
test('known values obey UTF-8 byte threshold and cross column contagion',async()=>{
 const known=new KnownValues();known.add('张三','NAME');known.add('张三丰','NAME');known.add('13800138000','PHONE');known.add('11010519491231002X','ID_CARD');
 assert.deepEqual(known.detect('张三'),[]);assert.equal(known.detect('张三丰')[0].kind,'NAME');assert.equal(known.detect('编号13800138000')[0].kind,'PHONE');assert.equal(known.detect('11010519491231002X')[0].kind,'ID_CARD');
 const chain=new PrivacyChain();await chain.detect('13800138000','手机号');assert.equal((await chain.detect('编号13800138000','备注'))[0].by,'known-values');
});
test('span merge earliest start wins, ties longest',()=>{
 const base={kind:'PHONE' as const,by:'value-rules' as const,column:'',confidence:1};assert.deepEqual(mergeSpans([{...base,start:2,end:8},{...base,start:0,end:3},{...base,start:0,end:5},{...base,start:8,end:10}]).map(s=>[s.start,s.end]),[[0,5],[8,10]]);
});
test('HMAC schema, key mode, decisions and actual SQL distinct conservation',async()=>{
 const dir=await temp(),path=join(dir,'key');assert.deepEqual(await loadOrCreateKey(path),await loadOrCreateKey(path));assert.equal((await stat(path)).mode&0o777,0o600);
 for(const kind of ['PHONE','EMAIL','ID_CARD','BANK_CARD','NAME','ADDRESS','ACCOUNT'] as const)assert.ok(Value.Check(PlaceholderSchema,pseudonym(kind,'test',key)));
 assert.notEqual(pseudonym('NAME',' x',key),pseudonym('NAME','x',key));assert.notEqual(pseudonym('NAME','x',key),pseudonym('PHONE','x',key));
 const values=['13800138000','13900139000','13800138000',null,''];const ps=pseudonymizeColumn(values,'PHONE',key);const db=new DatabaseSync(':memory:');try{db.exec('CREATE TABLE t(raw TEXT,pseudo TEXT)');values.forEach((v,i)=>db.prepare('INSERT INTO t VALUES (?,?)').run(v,ps[i]));const row=db.prepare('SELECT COUNT(DISTINCT raw) a,COUNT(DISTINCT pseudo) b FROM t').get()!;assert.equal(row.a,row.b);}finally{db.close();}
 assert.equal(applyColumnDecision(values,'PHONE','force_exclude',key),undefined);assert.throws(()=>applyColumnDecision(values,'PHONE','allow_expose',key));let authorized=false;assert.deepEqual(applyColumnDecision(values,'PHONE','allow_expose',key,()=>{authorized=true;}),values);assert.ok(authorized);
 await chmod(path,0o644);await assert.rejects(loadOrCreateKey(path),/0600/);
});
test('outbound full JSON and detector errors fail closed with no raw error',async()=>{
 const dir=await temp();const result=await buildRedactedOutboundPayload({手机号:'13800138000',备注:'请联系13800138000'}, {key,outDir:dir});
 for(const f of await readdir(dir))assert.ok(!(await readFile(join(dir,f),'utf8')).includes('13800138000'));
 assert.equal(result.sha256,createHash('sha256').update(result.json).digest('hex'));
 for(const chain of [{async detect(t:string){return t.startsWith('{')?[{kind:'PHONE' as const,by:'value-rules' as const,column:'',start:1,end:2,confidence:1}]:[];}},{async detect(){throw new Error('13800138000');}}]){
  const path=await temp();await assert.rejects(buildRedactedOutboundPayload({leak:'13800138000'},{key,outDir:path,chain}),e=>e instanceof ContractError&&e.code==='OUTBOUND_BLOCKED'&&!e.message.includes('13800138000'));assert.deepEqual(await readdir(path),[]);
 }
});
test('offline injected NER: free text only, threshold, suspected and cache without text',async()=>{
 let calls=0;const dir=await temp(),backend={async infer(){calls++;return [{kind:'NAME' as const,start:0,end:3,confidence:0.95}];}};
 const original=globalThis.fetch;globalThis.fetch=async()=>{throw new Error('Network forbidden');};
 try{const runtime=await createAstrLinkRuntime('/no/model',{mode:'offline',backend,cache:new NerCache(dir,'test-v1')});assert.deepEqual(await ner('张三丰','代码',false,runtime),[]);const spans=await ner('张三丰','备注',true,runtime);assert.equal(spans[0].suspected,true);assert.deepEqual(await ner('张三丰','备注',true,runtime,0.99),[]);assert.equal(calls,1);
 for(const sub of await readdir(dir))for(const f of await readdir(join(dir,sub)))assert.ok(!(await readFile(join(dir,sub,f),'utf8')).includes('张三丰'));
 await assert.rejects(pullAstrLinkModel(dir,{mode:'offline'}),/offline/);
 }finally{globalThis.fetch=original;}
});
test('manifest verified downloader rejects corruption without network',async()=>{
 const dir=await temp(),data=Buffer.from('model'),manifest={repository:'test/model',revision:'fixed',files:[{path:'int8/model.onnx',size:data.length,sha256:createHash('sha256').update(data).digest('hex')}]};let calls=0;
 const fetcher=(async()=>{calls++;return new Response(data);}) as typeof fetch;
 await pullAstrLinkModel(dir,{mode:'online',manifest,fetcher});await verifyAstrLinkModel(dir,manifest);assert.equal(calls,1);
 await assert.rejects(pullAstrLinkModel(await temp(),{mode:'online',manifest,fetcher:(async()=>new Response('bad')) as typeof fetch}),/integrity/);
});
test('WordPiece offsets and BIO probability aggregation',()=>{
 assert.deepEqual(wordPiece('hello',{he:1,'##llo':2}),[{id:1,start:0,end:2},{id:2,start:2,end:5}]);
 const logits=Array(42).fill(-20);logits[19]=20;logits[21+20]=20;
 assert.deepEqual(aggregateBio([{id:1,start:0,end:1},{id:2,start:1,end:3}],logits).map(s=>[s.kind,s.start,s.end]),[['NAME',0,3]]);
});
test('GC-006 synthetic artifact and free text NER review contract',async()=>{
 const root=new URL('../golden/cases/GC-006-pii-free-text/',import.meta.url);const expected=JSON.parse(await readFile(new URL('expected.json',root),'utf8'));const csv=await readFile(new URL(expected.input,root),'utf8');assert.ok(csv.includes('010-12345678'));
 const chain=new PrivacyChain({async infer(t){const start=t.indexOf('张三丰');return start<0?[]:[{kind:'NAME',start,end:start+3,confidence:0.9}];}});
 const hits=await chain.detect('请联系张三丰 固话010-12345678','备注',true);assert.deepEqual([...new Set(hits.map(s=>s.kind))].sort(),expected.expected.freeTextKinds.sort());assert.ok(hits.some(s=>(s as any).suspected));
});
