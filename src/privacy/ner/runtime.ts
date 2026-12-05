import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {PiiKind} from '../../contracts/privacy.js';
import {verifyAstrLinkModel} from './manifest.js';
import {checkedSpans,NerCache,type NerSpan} from './cache.js';
export interface LocalNerBackend {infer(text:string):Promise<NerSpan[]>}
/** Optional future stdio adapter. No process is spawned by the default runtime. */
export interface PfServeBackend extends LocalNerBackend {readonly transport:'stdio-little-endian';close():Promise<void>}
export interface Token {id:number;start:number;end:number}
/** Greedy WordPiece for explicitly WordPiece vocabularies; not used for AstrLink's Unigram model. */
export function wordPiece(text:string,vocab:Record<string,number>,unk=100):Token[]{
 const out:Token[]=[];
 for(const m of text.matchAll(/[\p{Script=Han}]|[\p{L}\p{N}]+|[^\s]/gu)){
  const word=m[0],pieces:Token[]=[];let start=0;
  while(start<word.length){let end=word.length;while(end>start&&vocab[(start?'##':'')+word.slice(start,end)]===undefined)end--;
   if(end===start){pieces.splice(0,pieces.length,{id:unk,start:m.index!,end:m.index!+word.length});break;}
   pieces.push({id:vocab[(start?'##':'')+word.slice(start,end)],start:m.index!+start,end:m.index!+end});start=end;
  }out.push(...pieces);
 }return out;
}
const labels=['O','B-email','I-email','B-phone','I-phone','B-account','I-account','B-payment_card','I-payment_card','B-ip_address','I-ip_address','B-url','I-url','B-common_secret','I-common_secret','B-private_address','I-private_address','B-private_date','I-private_date','B-private_person','I-private_person'];
const kindMap:Record<string,PiiKind>={email:'EMAIL',phone:'PHONE',account:'ACCOUNT',payment_card:'BANK_CARD',private_address:'ADDRESS',private_person:'NAME',common_secret:'ACCOUNT',ip_address:'ADDRESS',url:'ADDRESS',private_date:'ACCOUNT'};
export function aggregateBio(tokens:Token[],logits:ArrayLike<number>,threshold=0.8):NerSpan[]{
 if(logits.length!==tokens.length*labels.length)throw new Error('Invalid local NER tensor shape');
 const spans:NerSpan[]=[];let active:NerSpan|undefined;
 tokens.forEach((t,i)=>{
  const row=Array.from({length:labels.length},(_,j)=>Number(logits[i*labels.length+j]));if(row.some(n=>!Number.isFinite(n)))throw new Error('Invalid NER logits');
  const max=Math.max(...row),idx=row.indexOf(max),confidence=1/row.reduce((s,n)=>s+Math.exp(n-max),0),label=labels[idx],kind=kindMap[label.slice(2)];
  if(!kind||confidence<threshold||t.start===t.end){active=undefined;return;}
  if(label[0]==='I'&&active?.kind===kind){active.end=t.end;active.confidence=Math.min(active.confidence,confidence);}
  else{active={kind,start:t.start,end:t.end,confidence};spans.push(active);}
 });return spans;
}
export class LocalNerRuntime implements LocalNerBackend {
 constructor(private readonly backend:LocalNerBackend,private readonly cache?:NerCache){}
 async infer(text:string):Promise<NerSpan[]>{const cached=await this.cache?.get(text);if(cached)return cached;const result=checkedSpans(await this.backend.infer(text),text.length);await this.cache?.set(text,result);return result;}
}
/** Reads only local files. Optional native packages are never installed or fetched automatically. */
export async function createAstrLinkRuntime(dir:string,options:{mode:'offline'|'online';backend?:LocalNerBackend;cache?:NerCache;tokenize?:(text:string)=>Promise<Token[]>}):Promise<LocalNerRuntime>{
 if(options.backend)return new LocalNerRuntime(options.backend,options.cache);
 await verifyAstrLinkModel(dir);
 const ortName='onnxruntime-node';let ort:any;
 try{ort=await import(ortName);}catch{throw new Error('Install optional onnxruntime-node in the host environment, or inject a local backend for offline tests');}
 // AstrLink v0.1.3 ships a precompiled SentencePiece normalizer and Unigram vocabulary.
 // A host tokenizer must preserve original UTF-16 offsets; silently substituting WordPiece is unsafe.
 const tokenizer=JSON.parse(await readFile(join(dir,'tokenizer.json'),'utf8'));
 if(!options.tokenize)throw new Error(`AstrLink ${tokenizer.model.type} requires an injected local tokenizer with original UTF-16 offsets (HF tokenizer); WordPiece is not compatible`);
 const tokenize=options.tokenize;
 const session=await ort.InferenceSession.create(join(dir,'model_int8.onnx'),{executionProviders:['cpu']});
 return new LocalNerRuntime({async infer(text){
  const tokens=await tokenize(text),out:NerSpan[]=[];
  for(let offset=0;offset<tokens.length;offset+=448){
   const part=tokens.slice(offset,offset+510),all=[{id:0,start:0,end:0},...part,{id:2,start:0,end:0}];
   const tensor=(values:number[])=>new ort.Tensor('int64',BigInt64Array.from(values.map(BigInt)),[1,all.length]);
   const feeds:Record<string,unknown>={input_ids:tensor(all.map(t=>t.id)),attention_mask:tensor(all.map(()=>1))};
   if(session.inputNames.includes('token_type_ids'))feeds.token_type_ids=tensor(all.map(()=>0));
   const result=await session.run(feeds);out.push(...aggregateBio(all,result.logits.data));
  }return out;
 }},options.cache);
}
